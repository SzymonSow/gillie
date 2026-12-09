import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { startM1, openMcp, agentTab, tabContext, ctxOf, loaded, uniq, pathOf } from './m1_helpers.mjs';

let h, c, tab;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  tab = await agentTab(h, c, `${h.aux.base}/counter.html`);
});
after(async () => { await h?.close(); });

const nav = (url, extra = {}) => c.call('navigate', { tabId: tab.tabId, url, ...extra });

test('navigate waits for a load that started after the call, even to the URL already loaded', async () => {
  const url = uniq(`${h.aux.base}/counter.html?delay=1500`);
  const first = await nav(url);
  assert.ok(!first.isError, first.text);
  const ctx = await ctxOf(h, url);
  await h.page(ctx, '(window.__mark = 1)');

  const r = await nav(url);
  assert.ok(!r.isError, r.text);
  assert.ok(r.ms >= 1400, `returned after ${Math.round(r.ms)} ms, before the second load could finish`);
  assert.equal(h.aux.hits(pathOf(url)), 2);
  assert.ok(r.text.startsWith(`Navigated to ${url}`), r.text);
  assert.equal(await h.page(ctx, 'window.__mark ?? null'), null, 'result came from the new document, not the old one');
  assert.equal(await h.page(ctx, 'document.readyState'), 'complete');
  const tc = tabContext(r.text);
  assert.equal(tc?.executed, tab.tabId, r.text);
  assert.ok(tc.tabs.some((t) => t.tabId === tab.tabId && t.url === url), r.text);
});

test('navigate reports the final URL after an HTTP redirect', async () => {
  const target = uniq(`${h.aux.base}/readpage.html`);
  const r = await nav(`${h.aux.base}/redirect?to=${encodeURIComponent(pathOf(target))}`);
  assert.ok(!r.isError, r.text);
  assert.ok(r.text.startsWith(`Navigated to ${target}`), r.text);
  assert.equal(await h.page(await loaded(h, target), 'document.title'), 'Gillie fixture read_page');
});

test('back and forward', async () => {
  const p1 = uniq(`${h.aux.base}/counter.html`);
  const p2 = uniq(`${h.aux.base}/keys.html`);
  assert.ok(!(await nav(p1)).isError);
  assert.ok(!(await nav(p2)).isError);
  const back = await nav('back');
  assert.ok(back.text.startsWith(`Navigated back to ${p1}`), back.text);
  await loaded(h, p1);
  const fwd = await nav('forward');
  assert.ok(fwd.text.startsWith(`Navigated forward to ${p2}`), fwd.text);
  await loaded(h, p2);
});

test('back or forward with no history entry is an error, not a full-timeout "still loading"', async () => {
  const fresh = await c.ok('tabs_create_mcp');
  const tabId = Number(fresh.text.match(/Tab ID: (\d+)/)[1]);
  for (const [dir, word] of [['back', 'previous'], ['forward', 'next']]) {
    const r = await c.call('navigate', { tabId, url: dir, timeout_ms: 10000 });
    assert.equal(r.isError, true, r.text);
    assert.equal(r._meta?.['gillie/code'], 'navigation_failed', r.text);
    assert.ok(r.text.startsWith(`No ${word} page in this tab's history`), r.text);
    assert.ok(r.ms < 4000, `${Math.round(r.ms)} ms`);
  }
  await c.ok('tabs_close_mcp', { tabId });
});

test('wait_until domcontentloaded and commit return before load; load waits for it', async () => {
  for (const until of ['domcontentloaded', 'commit']) {
    const url = uniq(`${h.aux.base}/slowload.html?img=3000`);
    const r = await nav(url, { wait_until: until });
    assert.ok(!r.isError, r.text);
    assert.ok(r.ms < 2500, `${until}: took ${Math.round(r.ms)} ms, so it waited for the delayed image`);
    assert.ok(r.text.startsWith(`Navigated to ${url}`), r.text);
    assert.notEqual(await h.page(await ctxOf(h, url), 'document.readyState'), 'complete', until);
    await loaded(h, url);
  }
  const url = uniq(`${h.aux.base}/slowload.html?img=1500`);
  const r = await nav(url, { wait_until: 'load' });
  assert.ok(r.ms >= 1400, `load returned after ${Math.round(r.ms)} ms`);
  assert.equal(await h.page(await ctxOf(h, url), 'document.readyState'), 'complete');
});

test('timeout_ms elapsing is not an error: "still loading" with the current URL', async () => {
  const url = uniq(`${h.aux.base}/slowload.html?img=6000`);
  const r = await nav(url, { timeout_ms: 1000 });
  assert.notEqual(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`^Navigation still loading after \\d+(\\.\\d+)?s; current URL ${url.replace(/[.?]/g, '\\$&')}`));
  assert.ok(r.ms >= 900 && r.ms < 5000, `${Math.round(r.ms)} ms`);
  await loaded(h, url);
});

const closedPort = async () => {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
};

test('a failed load gives navigation_failed with a readable reason, not a hang or a success', async () => {
  const cases = [
    [`http://127.0.0.1:${await closedPort()}/refused.html`, /^Navigation failed: connection refused$/m],
    ['http://127.0.0.1:9/blocked.html', /^Navigation failed: port blocked by the browser$/m],
    [h.aux.base.replace(/^http:\/\//, '') + '/counter.html', /^Navigation failed: secure connection failed \(NSS error -\d+\); if the site has no HTTPS, pass an explicit http:\/\/ URL$/m],
    // host:port with no scheme gets https:// too, rather than being read as scheme "localhost:"
    [h.aux.base.replace(/^http:\/\/127\.0\.0\.1/, 'localhost') + '/counter.html', /^Navigation failed: secure connection failed \(NSS error -\d+\); if the site has no HTTPS, pass an explicit http:\/\/ URL$/m],
  ];
  for (const [url, want] of cases) {
    const r = await nav(url);
    assert.equal(r.isError, true, r.text);
    assert.equal(r._meta?.['gillie/code'], 'navigation_failed', r.text);
    assert.match(r.text, want);
    assert.doesNotMatch(r.text, /Error code|\d{9}/);
    assert.ok(r.ms < 10000, `${Math.round(r.ms)} ms`);
  }
  const ok = await nav(uniq(`${h.aux.base}/counter.html`));
  assert.ok(!ok.isError, `the tab is still usable: ${ok.text}`);
});

test('about:blank reached by navigate stays readable', async () => {
  assert.ok(!(await nav(uniq(`${h.aux.base}/counter.html`))).isError);
  const r = await nav('about:blank');
  assert.ok(!r.isError, r.text);
  const page = await c.call('read_page', { tabId: tab.tabId });
  assert.ok(!page.isError, page.text);
  assert.match(page.text, /^# about:blank \| /);
  const ok = await nav(uniq(`${h.aux.base}/counter.html`));
  assert.ok(!ok.isError, ok.text);
});

test('navigation keeps the agent tab hidden and the user tab selected', async () => {
  assert.equal(await h.activeTabId(), h.userTabId);
  assert.equal(await h.page(await ctxOf(h, (await h.tabs()).find((t) => t.id === tab.tabId).url), 'document.hidden'), true);
  assert.deepEqual((await h.userState()).events, h.userBaseline.events);
});
