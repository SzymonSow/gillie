import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openMcp, contextJson, tabContext, refOf, poll, loaded } from './m1_helpers.mjs';
import { startM4, contextMatching, ready, clickText, gone, PICK_RE, NOT_IN_GROUP, APPROVAL_TIMEOUT_MS } from './site/m4/m4_lib.mjs';

// request_user_tab (TOOLS.md §1): the pick-tab window lists the user's tabs filtered by hint; a trusted click adopts one.
let h, c, alpha, beta, alphaUrl, betaUrl;
before(async () => {
  h = await startM4();
  c = await openMcp(h);
  await c.ok('tabs_context_mcp', { createIfEmpty: true });
  alphaUrl = `${h.server.a}/m4/pick.html?t=alpha`;
  betaUrl = `${h.server.a}/m4/pick.html?t=beta`;
  for (const u of [alphaUrl, betaUrl]) await h.bidi.navigate(await h.bidi.createTab({ background: true }), u);
  [alpha, beta] = await Promise.all([alphaUrl, betaUrl].map((u) => loaded(h, u)));
});
after(async () => { await h?.close(); });

const tabOf = async (url) => (await h.tabs()).find((x) => x.url === url);
const pickWindow = async () => {
  const ctx = await contextMatching(h, PICK_RE);
  await ready(h, ctx);
  return ctx;
};

test('the pick window lists user tabs matching the hint; a trusted click adopts the tab into the group with the agent injected', async () => {
  const group = contextJson(await c.ok('tabs_context_mcp')).tabGroupId;
  const p = c.call('request_user_tab', { hint: 'alpha' });
  const win = await pickWindow();
  const shown = await h.page(win, 'document.body.innerText');
  assert.ok(shown.includes('Pick alpha fixture'), shown);
  assert.ok(!shown.includes('Pick beta fixture'), `the hint filters the list: ${shown}`);
  assert.ok(!shown.includes('about:blank'), `agent tabs are not offered: ${shown}`);
  await clickText(h, win, /Pick alpha fixture/);
  const r = await p;
  assert.ok(!r.isError, r.text);
  const tab = await tabOf(alphaUrl);
  assert.ok(r.text.startsWith(`Tab ${tab.id} shared by the user: "Pick alpha fixture" (${alphaUrl})`), r.text);
  assert.ok(tabContext(r.text)?.tabs.some((x) => x.tabId === tab.id), r.text);
  await gone(h, win);
  assert.equal((await tabOf(alphaUrl)).groupId, group, 'the adopted tab moved into the session group');
  assert.ok(contextJson(await c.ok('tabs_context_mcp')).availableTabs.some((x) => x.tabId === tab.id));

  const { text } = await c.ok('read_page', { tabId: tab.id, filter: 'interactive' });
  await c.ok('computer', { action: 'left_click', tabId: tab.id, ref: refOf(text, 'Shared tab button') });
  assert.equal(await h.page(alpha, 'window.__clicks'), 1, 'the agent acts in the adopted tab');
  assert.equal(await h.page(beta, 'window.__clicks'), 0);
});

test('tabs_close_mcp releases an adopted tab instead of closing it', async () => {
  const tab = await tabOf(alphaUrl);
  const closed = await c.ok('tabs_close_mcp', { tabId: tab.id });
  assert.ok(closed.text.startsWith(`Tab ${tab.id} is the user's own tab, so it stays open.`), closed.text);
  const after = await tabOf(alphaUrl);
  assert.ok(after, 'the user\'s tab still exists');
  assert.equal(after.groupId, -1, 'and is out of the agent group');
  const r = await c.call('read_page', { tabId: tab.id });
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes(NOT_IN_GROUP), r.text);
  assert.equal(await h.page(alpha, 'document.title'), 'Pick alpha fixture', 'the page was not reloaded or navigated');
});

test('no pick within the timeout gives permission_denied and closes the window; nothing is adopted', async () => {
  const t0 = performance.now();
  const p = c.call('request_user_tab', { hint: 'beta' });
  const win = await pickWindow();
  const r = await p;
  const ms = performance.now() - t0;
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /permission|denied/i);
  assert.ok(ms >= APPROVAL_TIMEOUT_MS - 500 && ms < APPROVAL_TIMEOUT_MS + 10000, `${Math.round(ms)} ms`);
  await gone(h, win);
  assert.equal((await tabOf(betaUrl)).groupId, -1);
  await poll(async () => !(await h.page(beta, 'typeof window.__ffa === "object" && !!window.__ffa.hook')), 'no MAIN hook in an unadopted tab', 1000);
});
