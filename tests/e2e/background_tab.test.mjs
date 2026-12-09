import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, jpegSize, CI, median, pixelAt, near, uniq, loaded } from './m1_helpers.mjs';

// ARCHITECTURE.md §8 targets (p50/p95 ms), asserted at the CI factor on wall time through the real MCP path
const TARGET = { click: [60, 150], type50: [100, 200], screenshot: [120, 250] };
const N = 5;

let h, c, lazy, noisy;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  lazy = await agentTab(h, c, `${h.server.a}/lazy.html`);
  noisy = await agentTab(h, c, `${h.server.a}/noisy.html`);
  // S16: refresh-driver work stalls only once a hidden tab is older than about 2 s
  await new Promise((r) => setTimeout(r, 3000));
});
after(async () => { await h?.close(); });

const timed = (label, ms, [p50, p95]) => {
  assert.ok(median(ms) <= CI * p50, `${label} p50 ${Math.round(median(ms))} ms > ${CI}×${p50}: ${ms.map(Math.round)}`);
  assert.ok(Math.max(...ms) <= CI * p95, `${label} max ${Math.round(Math.max(...ms))} ms > ${CI}×${p95}: ${ms.map(Math.round)}`);
};

test('agent tabs are hidden background tabs (precondition of every suite)', async () => {
  for (const t of [lazy, noisy]) {
    assert.deepEqual(await h.page(t.ctx, '({ hidden: document.hidden, focus: document.hasFocus() })'), { hidden: true, focus: false });
  }
  assert.equal(await h.activeTabId(), h.userTabId);
});

test('lazy.html hidden: ref clicks land once each within the click target', async (t) => {
  const { 'Load more': more } = await refs(c, lazy.tabId, ['Load more']);
  const ms = [];
  for (let i = 0; i < N; i++) {
    const r = await c.ok('computer', { action: 'left_click', tabId: lazy.tabId, ref: more });
    ms.push(r.ms);
  }
  assert.equal(await h.page(lazy.ctx, 'window.__more'), N);
  const ev = await h.page(lazy.ctx, 'window.__log.filter((e) => e.type === "more")');
  assert.ok(ev.every((e) => e.hidden && e.isTrusted === false), JSON.stringify(ev));
  t.diagnostic(`click ms ${ms.map(Math.round)}`);
  timed('ref click', ms, TARGET.click);
});

test('lazy.html hidden: a ref below the fold is scrolled to and clicked without rAF or IntersectionObserver', async (t) => {
  const { 'Bottom button': bottom } = await refs(c, lazy.tabId, ['Bottom button']);
  const ms = [];
  for (let i = 0; i < N; i++) {
    await h.page(lazy.ctx, 'scrollTo(0, 0)');
    ms.push((await c.ok('computer', { action: 'left_click', tabId: lazy.tabId, ref: bottom })).ms);
  }
  const ev = await h.page(lazy.ctx, 'window.__log.filter((e) => e.type === "bottom")');
  assert.equal(ev.length, N);
  assert.ok(ev.every((e) => e.scrollY > 0), JSON.stringify(ev));
  const diag = await h.page(lazy.ctx, '({ raf: window.__raf, io: window.__log.filter((e) => e.type === "io").length, img: window.__log.some((e) => e.type === "img-load"), items: document.querySelectorAll("#list li").length })');
  t.diagnostic(`click ms ${ms.map(Math.round)}; hidden-tab page work (not asserted, S16): ${JSON.stringify(diag)}`);
  timed('far ref click', ms, TARGET.click);
});

test('lazy.html hidden: typing 50 chars lands exactly, trusted, within the type target', async (t) => {
  const { Filter } = await refs(c, lazy.tabId, ['Filter']);
  const ms = [];
  for (let i = 0; i < N; i++) {
    await c.ok('form_input', { tabId: lazy.tabId, ref: Filter, value: '' });
    await c.ok('computer', { action: 'left_click', tabId: lazy.tabId, ref: Filter });
    const text = `${i}`.padEnd(50, 'abcdefghij');
    const r = await c.ok('computer', { action: 'type', tabId: lazy.tabId, text });
    ms.push(r.ms);
    assert.equal(await h.page(lazy.ctx, 'document.getElementById("filter").value'), text);
  }
  const inputs = await h.page(lazy.ctx, 'window.__log.filter((e) => e.type === "input" && e.value !== "")');
  assert.ok(inputs.length >= N && inputs.every((e) => e.isTrusted), `${inputs.length} inputs`);
  t.diagnostic(`type50 ms ${ms.map(Math.round)}; focus events ${await h.page(lazy.ctx, 'window.__log.filter((e) => e.type === "filter-focus").length')}`);
  timed('type 50 chars', ms, TARGET.type50);
});

test('hidden-tab screenshots within the screenshot target; the tab stays hidden', async (t) => {
  const ms = [];
  let last;
  for (let i = 0; i < N; i++) {
    last = await c.ok('computer', { action: 'screenshot', tabId: lazy.tabId });
    ms.push(last.ms);
  }
  const size = jpegSize(last.images[0].data);
  const px = await pixelAt(h, last.images[0].data, size.w * 0.8, size.h * 0.5);
  assert.ok(near(px), `the pixels are the hidden agent tab's, not the user tab's: ${px}`);
  assert.equal(await h.page(lazy.ctx, 'document.hidden'), true);
  t.diagnostic(`screenshot ms ${ms.map(Math.round)}`);
  timed('screenshot', ms, TARGET.screenshot);
});

test('noisy.html hidden: the working button counts each ref click once; the trusted gate sees only untrusted attempts', async (t) => {
  const r = await refs(c, noisy.tabId, ['Working button', 'Trusted gate']);
  const ms = [];
  for (let i = 0; i < N; i++) ms.push((await c.ok('computer', { action: 'left_click', tabId: noisy.tabId, ref: r['Working button'] })).ms);
  await c.ok('computer', { action: 'left_click', tabId: noisy.tabId, ref: r['Trusted gate'] });
  assert.equal(await h.page(noisy.ctx, 'window.__work'), N);
  assert.deepEqual(await h.page(noisy.ctx, 'window.__gate'), { attempts: 1, accepted: 0 });
  const noise = await h.page(noisy.ctx, 'window.__noise');
  t.diagnostic(`noisy click ms ${ms.map(Math.round)}; noise ${JSON.stringify(noise)}`);
  assert.ok(noise.ticks > 0, 'the page really is noisy');
  timed('ref click on a noisy page', ms, TARGET.click);
});

test('read_page, form_input and navigate work in a hidden tab', async () => {
  const { text } = await c.ok('read_page', { tabId: noisy.tabId, filter: 'interactive' });
  assert.match(text, /button "Working button" \[ref_\d+\]/);
  const { Filter } = await refs(c, lazy.tabId, ['Filter']);
  await c.ok('form_input', { tabId: lazy.tabId, ref: Filter, value: 'set while hidden' });
  assert.equal(await h.page(lazy.ctx, 'document.getElementById("filter").value'), 'set while hidden');
  const u = uniq(`${h.server.a}/counter.html?hidden-nav`);
  const nav = await c.ok('navigate', { tabId: noisy.tabId, url: u });
  assert.match(nav.text, /^Navigated to /);
  const ctx = await loaded(h, u);
  assert.deepEqual(await h.page(ctx, '({ ready: document.readyState, hidden: document.hidden, title: document.title })'),
    { ready: 'complete', hidden: true, title: 'Gillie fixture counter' });
  const t = (await h.tabs()).find((x) => x.id === noisy.tabId);
  assert.deepEqual([t.url, t.active], [u, false]);
});

test('the user tab was never selected, hidden, focused away or blurred', async () => {
  assert.equal(await h.activeTabId(), h.userTabId);
  const now = await h.userState();
  assert.equal(now.visibility, 'visible');
  assert.equal(now.hasFocus, h.userBaseline.hasFocus);
  assert.deepEqual(now.events, h.userBaseline.events);
});
