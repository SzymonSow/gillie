import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs } from './m1_helpers.mjs';

// browser_batch (TOOLS.md §3): sequential items in one call, stop on the first error, host-hook items refused up front.
let h, c, t, other, btn, tools;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/m3/actions.html`);
  other = await agentTab(h, c, `${h.server.a}/m3/actions.html?other`);
  ({ 'Action button': btn } = await refs(c, t.tabId, ['Action button']));
  tools = new Set((await c.listTools()).tools.map((x) => x.name));
});
after(async () => { await h?.close(); });

const clicks = (tab = t) => h.page(tab.ctx, 'window.__clicks');
const batch = (actions) => c.call('browser_batch', { actions });
const click = (extra = {}) => ({ name: 'computer', input: { action: 'left_click', tabId: t.tabId, ref: btn, ...extra } });
const texts = (r) => r.content.map((x) => (x.type === 'text' ? x.text : `<${x.type}>`));

test('items run in order; outputs are [name:action] blocks with images interleaved; effect detection only on the last item', async () => {
  const n0 = await clicks();
  const r = await batch([click(), { name: 'computer', input: { action: 'screenshot', tabId: t.tabId } }, click()]);
  assert.ok(!r.isError, r.text);
  assert.equal(await clicks(), n0 + 2);
  const parts = texts(r);
  const first = parts.findIndex((x) => x.startsWith(`[computer:left_click] Clicked on element ${btn}`));
  const shot = parts.findIndex((x) => /^\[computer:screenshot\] Successfully captured screenshot \(\d+x\d+, jpeg\) - ID: ss_/.test(x));
  const img = parts.indexOf('<image>');
  const last = parts.findLastIndex((x) => x.startsWith(`[computer:left_click] Clicked on element ${btn}`));
  assert.ok(first >= 0 && first < shot && shot < img && img < last, JSON.stringify(parts));
  assert.equal(r.images.length, 1);
  assert.ok(!parts[first].includes('[effect:'), `no effect detection before the last item: ${parts[first]}`);
  assert.ok(parts[last].includes('[effect:'), `the last item reports its effect: ${parts[last]}`);
});

test('stop on the first error: CiC text with counts, partial outputs kept, later items never run', async () => {
  const n0 = await clicks();
  const r = await batch([click(), click({ ref: 'ref_99999' }), click()]);
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes('actions[1] (computer:left_click) failed:'), r.text);
  assert.ok(r.text.includes('(1 completed, 1 remaining)'), r.text);
  assert.ok(r.text.includes(`[computer:left_click] Clicked on element ${btn}`), 'the completed item\'s output is kept');
  assert.equal(await clicks(), n0 + 1);
});

test('per-item policy: a restricted target fails that item and stops the batch', async () => {
  const n0 = await clicks();
  const r = await batch([click(), { name: 'navigate', input: { tabId: t.tabId, url: 'about:config' } }, click()]);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /actions\[1\] \(navigate[^)]*\) failed:/);
  assert.equal(await clicks(), n0 + 1);
  assert.equal((await h.tabs()).find((x) => x.id === t.tabId).url, t.url);
});

test('a tab outside the session group is refused per item with the CiC message', async () => {
  const r = await batch([{ name: 'computer', input: { action: 'screenshot', tabId: h.userTabId } }]);
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes('Must be a tab in the current group. Use tabs_context_mcp first'), r.text);
  assert.equal(r.images.length, 0);
});

test('items on different tabs are refused and nothing runs', async () => {
  const [a, b] = [await clicks(), await clicks(other)];
  const r = await batch([click(), { name: 'computer', input: { action: 'left_click', tabId: other.tabId, coordinate: [100, 40] } }]);
  assert.equal(r.isError, true, r.text);
  assert.deepEqual([await clicks(), await clicks(other)], [a, b]);
});

test('host-hook and browser-selection items are rejected with bad_args naming the index, and nothing runs', async () => {
  const banned = [
    { name: 'computer', input: { action: 'screenshot', tabId: t.tabId, save_to_disk: true } },
    { name: 'file_upload', input: { tabId: t.tabId, ref: btn, paths: ['/etc/hostname'] } },
    { name: 'browser_batch', input: { actions: [click()] } },
    { name: 'list_connected_browsers', input: {} },
    { name: 'select_browser', input: { deviceId: 'x' } },
    { name: 'switch_browser', input: {} },
    { name: 'request_user_tab', input: {} },
    ...(tools.has('gif_creator') ? [{ name: 'gif_creator', input: { action: 'export', tabId: t.tabId } }] : []),
  ];
  for (const item of banned) {
    const n0 = await clicks();
    const r = await batch([click(), item]);
    assert.equal(r.isError, true, `${item.name}: ${r.text}`);
    assert.ok(r.text.includes(`actions[1]: ${item.name} is not allowed in browser_batch; call it on its own`), `${item.name}: ${r.text}`);
    assert.equal(await clicks(), n0, `${item.name}: the first item must not run either`);
  }
});

test('a schema-invalid item fails the whole batch before anything runs', async () => {
  const n0 = await clicks();
  for (const bad of [
    { name: 'computer', input: { action: 'fly', tabId: t.tabId } },
    { name: 'no_such_tool', input: { tabId: t.tabId } },
    { name: 'computer', input: { tabId: t.tabId } },
  ]) {
    const r = await batch([click(), bad]);
    assert.equal(r.isError, true, `${JSON.stringify(bad)}: ${r.text}`);
    assert.match(r.text, /actions\[1\]/, r.text);
  }
  assert.equal(await clicks(), n0);
  const empty = await c.call('browser_batch', { actions: [] });
  assert.equal(empty.isError, true, empty.text);
});

test('coordinates refer to the screenshot taken before the batch, not to one taken inside it', async () => {
  const pre = await c.ok('computer', { action: 'screenshot', tabId: t.tabId, scale: 0.5 });
  const [w] = pre.text.match(/\((\d+)x(\d+), jpeg\)/).slice(1).map(Number);
  const vw = await h.page(t.ctx, 'innerWidth');
  assert.ok(Math.abs(w - vw / 2) <= 1, `half-scale frame ${w} for viewport ${vw}`);
  assert.match(pre.text, / — 0\.5-scale view; coordinate frame: \d+x\d+\./, 'CiC 1.0.111 scale suffix (ADR-37)');
  const n = await h.page(t.ctx, 'window.__log.length');
  const r = await batch([
    { name: 'computer', input: { action: 'screenshot', tabId: t.tabId } },
    { name: 'computer', input: { action: 'left_click', tabId: t.tabId, coordinate: [50, 20] } },
  ]);
  assert.ok(!r.isError, r.text);
  const got = await h.page(t.ctx, `window.__log.slice(${n}).filter((e) => e.type === "click" && e.id === "btn")`);
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.ok(Math.abs(got[0].x - 50 * vw / w) <= 1 && Math.abs(got[0].y - 20 * vw / w) <= 1, JSON.stringify(got[0]));
});

test('the batch deadline is the sum of its items (two 8 s waits exceed any single item\'s maximum)', async () => {
  const r = await batch([
    { name: 'computer', input: { action: 'wait', tabId: t.tabId, duration: 8 } },
    { name: 'computer', input: { action: 'wait', tabId: t.tabId, duration: 8 } },
  ]);
  assert.ok(!r.isError, r.text);
  assert.ok(r.ms >= 16000, `${Math.round(r.ms)} ms`);
  assert.equal((r.text.match(/\[computer:wait\] Waited for 8/g) ?? []).length, 2, r.text);
});
