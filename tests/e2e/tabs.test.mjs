import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, contextJson, tabContext, agentTab, loaded, uniq, pathOf, poll, sleep } from './m1_helpers.mjs';

const NOT_IN_GROUP = 'Must be a tab in the current group. Use tabs_context_mcp first';
const GROUP_TITLE = /^Gillie·[0-9a-f]{4}$/;

let h, a, groupA, firstTab;
before(async () => {
  h = await startM1();
  a = await openMcp(h);
});
after(async () => { await h?.close(); });

async function assertUserUntouched() {
  assert.equal(await h.activeTabId(), h.userTabId, 'the user tab stays the selected tab');
  const now = await h.userState();
  assert.equal(now.hasFocus, h.userBaseline.hasFocus, 'document.hasFocus() of the user tab unchanged');
  assert.equal(now.visibility, 'visible');
  assert.deepEqual(now.events, h.userBaseline.events, 'no focus, blur or visibilitychange on the user tab');
}

test('tabs_context_mcp without a group gives the CiC no-group text and creates nothing', async () => {
  const r = await a.call('tabs_context_mcp');
  assert.match(r.text, /No MCP tab groups found/);
  assert.match(r.text, /createIfEmpty: true/);
  assert.deepEqual((await h.groups()).filter((g) => g.title.startsWith('Gillie')), []);
});

test('tabs_context_mcp{createIfEmpty} creates one hidden about:blank tab in an orange Gillie group, no focus steal', async () => {
  const ctx = contextJson(await a.ok('tabs_context_mcp', { createIfEmpty: true }));
  assert.equal(ctx.availableTabs.length, 1);
  firstTab = ctx.availableTabs[0].tabId;
  assert.equal(ctx.availableTabs[0].url, 'about:blank');
  assert.equal(ctx.selectedTabId, firstTab);
  assert.equal(ctx.inputMode, 'L0');
  groupA = ctx.tabGroupId;

  const groups = await h.groups();
  const g = groups.find((x) => x.id === groupA);
  assert.ok(g, `group ${groupA} exists: ${JSON.stringify(groups)}`);
  assert.match(g.title, GROUP_TITLE);
  assert.equal(g.color, 'orange');
  const tab = (await h.tabs()).find((t) => t.id === firstTab);
  assert.equal(tab.groupId, groupA);
  assert.equal(tab.active, false);
  assert.equal(g.windowId, (await h.tabs()).find((t) => t.id === h.userTabId).windowId, 'no new window (ADR-14)');
  const page = await a.call('read_page', { tabId: firstTab });
  assert.ok(!page.isError && /^# about:blank \| /.test(page.text), `the new blank tab is readable: ${page.text}`);
  await assertUserUntouched();
});

test('a second tabs_context_mcp{createIfEmpty} reuses the session group', async () => {
  const ctx = contextJson(await a.ok('tabs_context_mcp', { createIfEmpty: true }));
  assert.equal(ctx.tabGroupId, groupA);
  assert.deepEqual(ctx.availableTabs.map((t) => t.tabId), [firstTab]);
  assert.equal((await h.groups()).filter((g) => GROUP_TITLE.test(g.title)).length, 1);
});

test('tabs_create_mcp adds a hidden tab to the group and answers with the Tab Context suffix', async () => {
  const r = await a.ok('tabs_create_mcp');
  const m = r.text.match(/^Created new tab\. Tab ID: (\d+)/);
  assert.ok(m, r.text);
  const id = Number(m[1]);
  const tc = tabContext(r.text);
  assert.ok(tc, `Tab Context suffix missing:\n${r.text}`);
  assert.equal(tc.executed, id);
  assert.deepEqual(tc.tabs.map((t) => t.tabId).sort(), [firstTab, id].sort());
  const tab = (await h.tabs()).find((t) => t.id === id);
  assert.equal(tab.groupId, groupA);
  assert.equal(tab.active, false);
  await assertUserUntouched();

  await a.ok('tabs_close_mcp', { tabId: id });
  await poll(async () => !(await h.tabs()).some((t) => t.id === id), `tab ${id} closed`);
  const ctx = contextJson(await a.ok('tabs_context_mcp'));
  assert.deepEqual(ctx.availableTabs.map((t) => t.tabId), [firstTab]);
  const gone = await a.call('read_page', { tabId: id });
  assert.equal(gone.isError, true, 'a closed tab is no longer addressable');
  assert.equal(gone._meta?.['gillie/code'], 'no_such_tab', gone.text);
  assert.ok(gone.text.startsWith(`No tab with id: ${id}`), gone.text);
  await assertUserUntouched();
});

test('page tools refuse a tab outside the session group (the user tab)', async () => {
  for (const [name, args] of [['read_page', {}], ['computer', { action: 'screenshot' }], ['navigate', { url: `${h.server.a}/index.html` }], ['tabs_close_mcp', {}]]) {
    const r = await a.call(name, { ...args, tabId: h.userTabId });
    assert.equal(r.isError, true, `${name} on the user tab must fail: ${r.text}`);
    assert.ok(r.text.includes(NOT_IN_GROUP), `${name}: ${r.text}`);
  }
  assert.equal(await h.page(h.context, 'location.href'), h.userUrl);
  assert.ok((await h.tabs()).some((t) => t.id === h.userTabId), 'the user tab was not closed');
  await assertUserUntouched();
});

test('Tab Context escapes < > U+2028 in titles', async () => {
  const url = uniq(`${h.server.a}/title.html`);
  const r = await a.ok('navigate', { tabId: firstTab, url });
  const tc = tabContext(r.text);
  assert.ok(tc, r.text);
  const line = tc.tabs.find((t) => t.tabId === firstTab);
  assert.equal(line.title.toLowerCase(), 'a \\u003cb\\u003e c\\u2028d');
  assert.equal(line.url, url);
  assert.ok(!r.text.includes('<b>') && !r.text.includes(' '), r.text);
});

test('two MCP sessions get separate groups and cannot use each other\'s tabs', async () => {
  const b = await openMcp(h);
  const ctxB = contextJson(await b.ok('tabs_context_mcp', { createIfEmpty: true }));
  assert.notEqual(ctxB.tabGroupId, groupA);
  const titles = (await h.groups()).filter((g) => GROUP_TITLE.test(g.title));
  assert.equal(titles.length, 2, JSON.stringify(titles));
  assert.notEqual(titles[0].title, titles[1].title, 'group titles carry distinct session ids');
  const r = await b.call('read_page', { tabId: firstTab });
  assert.equal(r.isError, true);
  assert.ok(r.text.includes(NOT_IN_GROUP), r.text);
  const back = await a.call('read_page', { tabId: ctxB.availableTabs[0].tabId });
  assert.ok(back.isError && back.text.includes(NOT_IN_GROUP), back.text);
  await assertUserUntouched();
  await b.close();
});

test('session_end: clicks queued by a session that exits never run', { timeout: 60000 }, async () => {
  const b = await openMcp(h);
  const { tabId } = await agentTab(h, b, `${h.aux.base}/counter.html`);
  const slow = uniq(`${h.aux.base}/counter.html?delay=3000`);
  const settle = (p) => p.then((r) => r, (e) => ({ rejected: e.message }));
  const nav = settle(b.call('navigate', { tabId, url: slow }));
  await poll(() => h.aux.hits(pathOf(slow)) >= 1, 'slow navigation reached the server');
  const clicks = [1, 2, 3].map(() => settle(b.call('computer', { action: 'left_click', tabId, coordinate: [100, 100] })));
  await sleep(300);
  await b.close();
  for (const r of [await nav, ...(await Promise.all(clicks))]) assert.doesNotMatch(r.text ?? '', /^Clicked/, JSON.stringify(r));

  await loaded(h, slow);
  await sleep(1500);
  assert.deepEqual(h.aux.log.filter((e) => e.type === 'click'), [], 'no queued click ran after session_end');
  assert.equal(h.aux.hits(pathOf(slow)), 1, 'the navigation was not replayed');
  contextJson(await a.ok('tabs_context_mcp'));
  await assertUserUntouched();
});
