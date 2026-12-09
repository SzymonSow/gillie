import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startM1, openMcp, contextJson, poll, hostPid, nextHost } from './m1_helpers.mjs';
import { extensionDir } from './harness.mjs';

// TEST-PLAN tabs rows added in M4 (ARCHITECTURE §4): the agent tab ignores the user's container, and Gillie groups no
// session maps to are cleaned up when the background starts.
let h, c;
before(async () => {
  h = await startM1({ prefs: { 'privacy.userContext.enabled': true } });
  c = await openMcp(h);
});
after(async () => h?.close());

const stores = async () => h.ext(`browser.tabs.query({}).then((ts) => ts.map((t) => ({ id: t.id, url: t.url, store: t.cookieStoreId, groupId: t.groupId })))`);

test('a user tab in a container is focused: the agent tab still opens in the default container', async () => {
  const { userContext } = await h.bidi.send('browser.createUserContext', {});
  const ctx = (await h.bidi.send('browsingContext.create', { type: 'tab', userContext, background: false })).context;
  try {
    const url = `${h.server.a}/title.html?container`;
    await h.bidi.navigate(ctx, url);
    await h.bidi.send('browsingContext.activate', { context: ctx });
    const mine = (await stores()).find((t) => t.url === url);
    assert.match(mine.store, /^firefox-container-/, `the user tab really is in a container: ${mine.store}`);
    const g = contextJson(await c.ok('tabs_context_mcp', { createIfEmpty: true }));
    const agent = (await stores()).filter((t) => t.groupId === g.tabGroupId);
    assert.deepEqual(agent.map((t) => t.store), ['firefox-default']);
  } finally {
    await h.bidi.closeContext(ctx);
  }
});

// runs last: it restarts the extension's background, which is what a browser start does to it
test('orphan Gillie groups at background start: an all-blank one is closed, one with a page is ungrouped and kept', { timeout: 60000 }, async () => {
  const orphan = (url) => h.ext(`(async () => {
    const t = await browser.tabs.create({ url: ${JSON.stringify(url)}, active: false });
    const g = await browser.tabs.group({ tabIds: [t.id] });
    await browser.tabGroups.update(g, { title: 'Gillie·dead' });
    return { tab: t.id, group: g };
  })()`);
  const blank = await orphan('about:blank');
  const page = await orphan(`${h.server.a}/title.html?orphan`);
  const pid = hostPid(h);
  await h.bidi.installExtension(extensionDir);
  await nextHost(h, pid);
  await poll(async () => {
    const ts = await h.tabs();
    return !ts.some((t) => t.id === blank.tab) && ts.find((t) => t.id === page.tab)?.groupId === -1;
  }, 'the orphan sweep', 15000);
  assert.ok(!(await h.groups()).some((g) => g.id === blank.group || g.id === page.group), 'both orphan groups are gone');
  await poll(() => !fs.existsSync(`/proc/${pid}`), 'the old host to exit');
});
