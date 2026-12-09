import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, CI, median, sleep, poll } from './m1_helpers.mjs';

// Every M3 action in a hidden, fully throttled agent tab (ARCHITECTURE.md §2.7, S16): it completes without rAF, page timers
// or scroll events, within the §8 targets at the CI factor, and the background-tab note appears exactly when specified.
const BG_NOTE = '[note: background tab — the page may defer work until the tab is visible]';
const TARGET = { effect: [60, 150], none: [280, 320] };
const N = 5;

let h, c, A, Nz, D, W;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  A = await agentTab(h, c, `${h.server.a}/m3/actions.html`);
  Nz = await agentTab(h, c, `${h.server.a}/m3/noisy.html`);
  D = await agentTab(h, c, `${h.server.a}/m3/dialogs.html`);
  W = await agentTab(h, c, `${h.server.a}/m3/wait.html`);
  // S16: refresh-driver work stalls only once a hidden tab is older than about 2 s
  await sleep(3000);
});
after(async () => { await h?.close(); });

const page = (t, expr) => h.page(t.ctx, expr);
const ok = async (t, args) => {
  const r = await c.call('computer', { tabId: t.tabId, ...args });
  assert.ok(!r.isError, `computer ${JSON.stringify(args)} failed: ${r.text}`);
  return r;
};
const timed = (label, ms, [p50, p95]) => {
  assert.ok(median(ms) <= CI * p50, `${label} p50 ${Math.round(median(ms))} ms > ${CI}×${p50}: ${ms.map(Math.round)}`);
  assert.ok(Math.max(...ms) <= CI * p95, `${label} max ${Math.round(Math.max(...ms))} ms > ${CI}×${p95}: ${ms.map(Math.round)}`);
};
const mark = (t) => page(t, 'window.__log.length');

test('precondition: every agent tab is hidden and unfocused; the user tab is selected', async () => {
  for (const t of [A, Nz, D, W]) assert.deepEqual(await page(t, '({ hidden: document.hidden, focus: document.hasFocus() })'), { hidden: true, focus: false });
  assert.equal(await h.activeTabId(), h.userTabId);
});

test('clicks with an effect resolve at the first counted change, within the click target, without the note', async (t) => {
  const { 'Toggle button': toggle } = await refs(c, Nz.tabId, ['Toggle button']);
  const ms = [];
  for (let i = 0; i < N; i++) {
    const r = await ok(Nz, { action: 'left_click', ref: toggle });
    assert.match(r.text, /\[effect: [^\]]*aria-pressed (false→true|true→false)/);
    assert.ok(!r.text.includes(BG_NOTE), r.text);
    ms.push(r.ms);
  }
  assert.equal(await page(Nz, '__done.toggle'), N);
  t.diagnostic(`effect click ms ${ms.map(Math.round)}`);
  timed('click with effect', ms, TARGET.effect);
});

test('clicks with no effect resolve after the background-timed 250 ms window, with the note', async (t) => {
  const { 'Trusted gate': gate } = await refs(c, Nz.tabId, ['Trusted gate']);
  const ms = [];
  for (let i = 0; i < N; i++) {
    const r = await ok(Nz, { action: 'left_click', ref: gate });
    assert.ok(r.text.includes('[effect: none'), r.text);
    assert.ok(r.text.includes(BG_NOTE), r.text);
    ms.push(r.ms);
  }
  assert.ok(Math.min(...ms) >= 240, `the no-effect window is 250 ms: ${ms.map(Math.round)}`);
  t.diagnostic(`no-effect click ms ${ms.map(Math.round)}`);
  timed('click without effect', ms, TARGET.none);
});

test('right, double and triple click land exactly once each', async () => {
  const { 'Action button': btn } = await refs(c, A.tabId, ['Action button']);
  const n = await mark(A);
  await ok(A, { action: 'right_click', ref: btn });
  await ok(A, { action: 'double_click', ref: btn });
  await ok(A, { action: 'triple_click', coordinate: [60, 90] });
  const ev = await page(A, `window.__log.slice(${n}).filter((e) => ["contextmenu", "click", "dblclick"].includes(e.type)).map((e) => [e.id, e.type, e.detail, e.hidden])`);
  assert.deepEqual(ev, [['btn', 'contextmenu', 1, true], ['btn', 'click', 1, true], ['btn', 'click', 2, true], ['btn', 'dblclick', 2, true],
    // a real triple click fires dblclick after its second click too (INPUT.md §3.1: double, then one more press)
    ['para', 'click', 1, true], ['para', 'click', 2, true], ['para', 'dblclick', 2, true], ['para', 'click', 3, true]]);
  assert.equal(await page(A, 'getSelection().toString().trim()'), 'Triple click selects this whole paragraph.');
});

test('hover opens a JS hover menu in a hidden tab', async () => {
  await ok(A, { action: 'hover', coordinate: [300, 40] });
  assert.equal(await page(A, 'document.getElementById("hover-sub").hidden'), false);
});

test('drag steps keep 16 ms pacing ±10 ms (page log), paced by the background, not the throttled page', async (t) => {
  const n = await mark(A);
  await ok(A, { action: 'left_click_drag', start_coordinate: [40, 340], coordinate: [340, 400] });
  const moves = await page(A, `window.__log.slice(${n}).filter((e) => e.id === "pad" && e.type === "pointermove" && e.buttons === 1).map((e) => e.pt)`);
  assert.ok(moves.length >= 5, `${moves.length} moves`);
  const gaps = moves.slice(1).map((x, i) => x - moves[i]);
  t.diagnostic(`drag step gaps ms ${gaps.map((g) => g.toFixed(1))}`);
  assert.ok(gaps.every((g) => g >= 6 && g <= 26), `gaps ${gaps.map(Math.round)}`);
});

test('scroll measures movement synchronously; reached end carries the note, a real scroll does not', async () => {
  await page(A, 'scrollTo({ left: 0, top: 0, behavior: "instant" })');
  const r = await ok(A, { action: 'scroll', coordinate: [300, 600], scroll_direction: 'down', scroll_amount: 3 });
  assert.equal(await page(A, 'scrollY'), 300);
  assert.ok(!r.text.includes(BG_NOTE), r.text);
  assert.equal(r.images.length, 1);
  await page(A, 'scrollTo({ left: 0, top: 0, behavior: "instant" })');
  const end = await ok(A, { action: 'scroll', coordinate: [300, 600], scroll_direction: 'up' });
  assert.ok(end.text.includes('[note: reached end]') && end.text.includes(BG_NOTE), end.text);
});

test('scroll_to, zoom and wait work without the page clock', async () => {
  const { 'Far target': far } = await refs(c, A.tabId, ['Far target']);
  await ok(A, { action: 'scroll_to', ref: far });
  const d = await page(A, '(({ top, height }) => Math.abs(top + height / 2 - innerHeight / 2))(document.getElementById("far").getBoundingClientRect())');
  assert.ok(d <= 2, `${d} px off centre`);
  await page(A, 'scrollTo({ left: 0, top: 0, behavior: "instant" })');
  const z = await ok(A, { action: 'zoom', region: [500, 200, 600, 300] });
  assert.equal(z.images.length, 1);
  const w = await ok(A, { action: 'wait', duration: 0.5 });
  assert.ok(w.ms >= 450 && w.ms < 1200, `wait 0.5 s took ${Math.round(w.ms)} ms (a page timer would be clamped to ~1 s)`);
});

test('key: Tab moves focus in a hidden document (activeElement, no focus events needed)', async () => {
  await page(A, 'document.getElementById("field").focus()');
  await ok(A, { action: 'key', text: 'Tab' });
  assert.notEqual(await page(A, 'document.activeElement.id'), 'field');
});

test('wait_for: met within the polling budget, timeout carries the note', async () => {
  const call = c.call('wait_for', { tabId: W.tabId, text: 'Hidden ready' });
  await sleep(300);
  const firedAt = performance.now();
  await page(W, 'document.getElementById("status").textContent = "Hidden ready"');
  const r = await call;
  assert.match(r.text, /^Condition met after \d+ ms/);
  assert.ok(!r.text.includes(BG_NOTE), r.text);
  assert.ok(performance.now() - firedAt <= 600, 'no 1 s page-timer clamp in the loop');
  const to = await c.call('wait_for', { tabId: W.tabId, text: 'never there', timeout_ms: 800 });
  assert.ok(to.text.includes(BG_NOTE), to.text);
});

test('browser_batch, dialogs, console and network work in a hidden tab', async () => {
  const { 'Show confirm': cf } = await refs(c, D.tabId, ['Show confirm']);
  const b = await c.call('browser_batch', { actions: [
    { name: 'computer', input: { action: 'left_click', tabId: D.tabId, ref: cf } },
    { name: 'computer', input: { action: 'screenshot', tabId: D.tabId } },
  ] });
  assert.ok(!b.isError, b.text);
  assert.ok(b.text.includes('[dialog: confirm "Delete item?"'), b.text);
  assert.deepEqual(await page(D, 'window.__log.filter((e) => e.type === "dialog").map((e) => e.answer)'), [false]);

  await page(D, '(console.log("m3:hidden-log"), fetch("../poll.json?hidden-net=1").then((r) => r.status))');
  const con = await c.ok('read_console_messages', { tabId: D.tabId, pattern: 'm3:hidden-log' });
  assert.match(con.text, /^Found 1 console message/);
  const net = await c.ok('read_network_requests', { tabId: D.tabId, urlPattern: 'hidden-net=1' });
  assert.match(net.text, /^Found 1 network request/);
});

test('resize_window works while every agent tab is hidden', async () => {
  const r = await c.ok('resize_window', { tabId: A.tabId, width: 1100, height: 760 });
  const [, w, hh] = r.text.match(/\(viewport: (\d+)[x×](\d+)\)/).map(Number);
  await poll(async () => JSON.stringify(await page(A, '[innerWidth, innerHeight]')) === JSON.stringify([w, hh]), `hidden page viewport ${w}x${hh}`, 3000);
  await c.ok('resize_window', { tabId: A.tabId, width: 1280, height: 800 });
});

test('the user tab was never selected, hidden, focused away or blurred, and the agent tabs stayed hidden', async () => {
  assert.equal(await h.activeTabId(), h.userTabId);
  const now = await h.userState();
  assert.equal(now.visibility, 'visible');
  assert.equal(now.hasFocus, h.userBaseline.hasFocus);
  assert.deepEqual(now.events, h.userBaseline.events);
  for (const t of [A, Nz, D, W]) assert.equal(await page(t, 'document.hidden'), true);
});
