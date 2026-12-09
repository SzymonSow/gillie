import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startHarness, repoRoot } from '../harness.mjs';

const ADDON_ID = 'spike-capture@gillie';
// pinned so BiDi can navigate to the runner page; the add-on id alone does not give the moz-extension host
const UUID = '6f1c1e0a-5b2d-4c1e-9a7e-0c2a1b3d4e5f';
const ADDON = path.join(repoRoot, 'tests/e2e/spikes/fixtures/capture-and-tabs/addon');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let h, base;
const ext = (expr) => h.bidi.evaluate(h.context, expr);
const page = (ctx, expr) => h.bidi.evaluate(ctx, expr);
const red = [255, 0, 0], green = [0, 255, 0], blue = [0, 0, 255], magenta = [255, 0, 255], white = [255, 255, 255];

async function contextOf(url) {
  const c = (await h.bidi.contexts()).find((x) => x.url === url);
  assert.ok(c, `no BiDi context for ${url}`);
  return c;
}

async function openTab(url, { window = false } = {}) {
  const r = await ext(`(async () => {
    const w = ${window} && await browser.windows.create({ focused: false, url: ${JSON.stringify(url)} });
    const t = w ? w.tabs[0] : await browser.tabs.create({ active: false, url: ${JSON.stringify(url)} });
    return { tabId: (await loaded(t.id)).id, windowId: t.windowId };
  })()`);
  return { ...r, ctx: (await contextOf(url)).context };
}

before(async () => {
  h = await startHarness({ prefs: { 'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: UUID }) } });
  assert.equal(await h.bidi.installExtension(ADDON), ADDON_ID);
  await h.bidi.navigate(h.context, `moz-extension://${UUID}/runner.html`);
  base = `${h.server.a}/spikes/capture-and-tabs`;
});
after(async () => { await h?.close(); });

test('S5: captureTab on a hidden tab; output size = rect × scale × devicePixelRatio; tab.width is the CSS viewport only at zoom 1', async (t) => {
  const { tabId } = await openTab(`${base}/grid.html`);
  const r = await ext(`(async () => {
    const id = ${tabId};
    const inPage = async (func) => (await browser.scripting.executeScript({ target: { tabId: id }, func }))[0].result;
    const vp = () => inPage(() => ({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, hidden: document.hidden }));
    const size = async () => { const t = await browser.tabs.get(id); return [t.width, t.height]; };
    const cap = async (opts, pts) => probe(await browser.tabs.captureTab(id, { format: 'png', ...opts }), pts);
    const out = { z1: { tab: await size(), vp: await vp() } };
    const [w, h] = out.z1.tab;
    out.z1.full = await cap({}, [[50, 50], [250, 150], [w - 5, h - 5]]);
    out.z1.jpeg = await probe(await browser.tabs.captureTab(id, { format: 'jpeg', quality: 80 }));
    out.z1.half = await cap({ scale: 0.5 }, [[25, 25], [125, 75]]);
    out.z1.rect = await cap({ rect: { x: 200, y: 100, width: 100, height: 100 } }, [[0, 0], [99, 99]]);
    await inPage(() => scrollTo(0, 1400));
    out.scrolled = {
      rectDoc: await cap({ rect: { x: 0, y: 1500, width: 100, height: 100 } }, [[50, 50]]),
      rectTop: await cap({ rect: { x: 0, y: 0, width: 100, height: 100 } }, [[50, 50]]),
      full: await cap({}, [[50, 150], [50, 50]]),
    };
    await inPage(() => scrollTo(0, 0));
    await browser.tabs.setZoom(id, 1.5);
    while ((await vp()).dpr !== 1.5) await new Promise((r) => setTimeout(r, 50));
    out.z15 = {
      zoom: await browser.tabs.getZoom(id), tab: await size(), vp: await vp(),
      full: await cap({}, [[75, 75], [375, 225]]),
      rect: await cap({ rect: { x: 200, y: 100, width: 100, height: 100 } }, [[0, 0], [149, 149]]),
      rectHalf: await cap({ rect: { x: 200, y: 100, width: 100, height: 100 }, scale: 0.5 }, [[37, 37]]),
    };
    await browser.tabs.setZoom(id, 1);
    out.after = { active: (await browser.tabs.get(id)).active, hidden: (await vp()).hidden };
    await browser.tabs.remove(id);
    return out;
  })()`);
  t.diagnostic(JSON.stringify({ z1: [r.z1.tab, r.z1.vp], z15: [r.z15.tab, r.z15.vp] }));

  assert.equal(r.z1.vp.hidden, true, 'captured tab is a hidden background tab');
  assert.deepEqual(r.z1.tab, [r.z1.vp.iw, r.z1.vp.ih], 'zoom 1: tab.width/height equal innerWidth/innerHeight');
  assert.equal(r.z1.vp.dpr, 1);
  assert.deepEqual([r.z1.full.w, r.z1.full.h], r.z1.tab);
  assert.deepEqual(r.z1.full.px, [red, green, magenta], 'background tab is rendered, fixed corner at the viewport edge');
  assert.deepEqual([r.z1.jpeg.w, r.z1.jpeg.h], r.z1.tab);
  assert.deepEqual([r.z1.half.w, r.z1.half.h], r.z1.tab.map((v) => v / 2));
  assert.deepEqual(r.z1.half.px, [red, green]);
  assert.deepEqual(r.z1.rect, { w: 100, h: 100, px: [green, green] });

  assert.deepEqual(r.scrolled.rectDoc.px, [blue], 'rect is document-relative, not viewport-relative');
  assert.deepEqual(r.scrolled.rectTop.px, [red], 'rect captures off-viewport document content');
  assert.deepEqual(r.scrolled.full.px, [blue, white], 'no rect = the scrolled viewport');

  assert.equal(r.z15.zoom, 1.5);
  assert.equal(r.z15.vp.dpr, 1.5, 'page zoom shows up as devicePixelRatio');
  assert.deepEqual(r.z15.tab, r.z1.tab, 'zoom 1.5: tab.width/height stay in device px, not the CSS viewport');
  assert.ok(Math.abs(r.z15.tab[0] - r.z15.vp.iw * 1.5) <= 1 && Math.abs(r.z15.tab[1] - r.z15.vp.ih * 1.5) <= 1, 'CSS viewport = tab size / zoom (±1 px rounding)');
  assert.deepEqual([r.z15.full.w, r.z15.full.h], r.z15.tab);
  assert.deepEqual(r.z15.full.px, [red, green], 'CSS (50,50) and (250,150) land at ×1.5 in the frame');
  assert.deepEqual(r.z15.rect, { w: 150, h: 150, px: [green, green] }, 'zoom 1.5: rect output is rect × scale × zoom');
  assert.deepEqual(r.z15.rectHalf, { w: 75, h: 75, px: [green] });
  assert.deepEqual(r.after, { active: false, hidden: true }, 'capture never activated the tab');
});

test('S13: tabs.group / tabGroups work headless on hidden tabs without changing the active tab', async () => {
  const r = await ext(`(async () => {
    const removed = [];
    browser.tabGroups.onRemoved.addListener((g) => removed.push(g.id));
    const a = await browser.tabs.create({ active: false, url: 'about:blank' });
    const b = await browser.tabs.create({ active: false, url: 'about:blank' });
    const gid = await browser.tabs.group({ tabIds: [a.id] });
    const fresh = await browser.tabGroups.get(gid);
    await browser.tabGroups.update(gid, { title: 'Gillie·s13', color: 'orange' });
    await browser.tabs.group({ tabIds: [b.id], groupId: gid });
    const out = {
      fresh: { title: fresh.title, windowId: fresh.windowId === a.windowId },
      titled: await browser.tabGroups.get(gid).then((g) => ({ title: g.title, color: g.color, collapsed: g.collapsed })),
      members: (await browser.tabs.query({ groupId: gid })).map((t) => t.id).sort(),
      ids: [a.id, b.id].sort(),
      byTitle: (await browser.tabGroups.query({ title: 'Gillie·s13' })).map((g) => g.id === gid),
      active: (await browser.tabs.query({ active: true, currentWindow: true }))[0].url,
    };
    await browser.tabs.ungroup([a.id, b.id]);
    for (let i = 0; i < 40 && !removed.length; i++) await new Promise((r) => setTimeout(r, 50));
    out.ungrouped = (await browser.tabs.get(a.id)).groupId === browser.tabGroups.TAB_GROUP_ID_NONE;
    out.removed = removed.includes(gid);
    await browser.tabs.remove([a.id, b.id]);
    return out;
  })()`);
  assert.deepEqual(r.fresh, { title: '', windowId: true }, 'a new group has no title (two calls needed)');
  assert.deepEqual(r.titled, { title: 'Gillie·s13', color: 'orange', collapsed: false });
  assert.deepEqual(r.members, r.ids);
  assert.deepEqual(r.byTitle, [true]);
  assert.equal(r.active, `moz-extension://${UUID}/runner.html`, 'grouping hidden tabs leaves the active tab alone');
  assert.equal(r.ungrouped, true);
  assert.equal(r.removed, true, 'tabGroups.onRemoved fires when the last tab leaves');
});

async function measureThrottling({ tabId, ctx }) {
  const p = (e) => page(ctx, e);
  const m = { state: await p('({ hidden: document.hidden, hasFocus: document.hasFocus(), age: Math.round(performance.now()) })') };
  await p('(__startRaf(), __startTimers([0, 16, 250], 4))');
  await sleep(2000);
  m.raf2s = await p('__rafN');
  await sleep(2500);
  m.timers = await p('__timers');
  m.scrollY = await p('(() => { window.__t0 = performance.now(); scrollTo(0, 1000); return scrollY; })()');
  await sleep(1500);
  m.scrollEv = await p('__log.filter((e) => e.type === "scroll" && e.t > __t0).map((e) => Math.round(e.t - __t0))');
  m.targetTop = await p('(() => { window.__t1 = performance.now(); document.getElementById("target").scrollIntoView({ behavior: "instant" }); return Math.round(document.getElementById("target").getBoundingClientRect().top); })()');
  await sleep(5000);
  const seen = await p('__log.filter((e) => (e.type === "io" || e.type === "img-load") && e.t > __t1).map((e) => [e.type, Math.round(e.t - __t1)])');
  m.io = seen.find(([k]) => k === 'io')?.[1] ?? null;
  m.lazy = seen.find(([k]) => k === 'img-load')?.[1] ?? null;
  m.focus = await p('(() => { document.getElementById("ta").focus(); return { active: document.activeElement.id, events: __log.filter((e) => e.type === "ta-focus").length }; })()');
  m.exec = await ext(`(async () => {
    const r = {};
    for (const world of ['ISOLATED', 'MAIN']) {
      r[world] = (await browser.scripting.executeScript({ target: { tabId: ${tabId} }, world, args: [world], func: (w) => {
        const ta = document.getElementById('ta');
        ta.focus();
        return { ok: document.execCommand('insertText', false, w + ';'), hasFocus: document.hasFocus() };
      } }))[0].result;
    }
    return r;
  })()`);
  m.inputs = await p('__log.filter((e) => e.type === "input").map((e) => [e.isTrusted, e.inputType, e.value])');
  return m;
}

const chained = (timers) => Object.values(timers).flatMap((l) => l.slice(1));

// IO, lazy-load and scroll-event timing in a hidden tab varied run to run (stalled >5 s at some tab ages), so they are recorded, not asserted
const S16_AGE_MS = 3000;

async function measureAlone(url, opts) {
  const tab = await openTab(url, opts);
  while ((await page(tab.ctx, 'performance.now()')) < S16_AGE_MS) await sleep(100);
  try {
    return { tab, m: await measureThrottling(tab) };
  } finally {
    if (!opts?.window) await ext(`browser.tabs.remove(${tab.tabId})`);
  }
}

test('S16: background-tab throttling in a hidden agent tab vs a dedicated agent window (no focusmanager.testmode)', async (t) => {
  const { m: hid } = await measureAlone(`${base}/throttle.html?k=hidden`);
  const { tab: agentWin, m: win } = await measureAlone(`${base}/throttle.html?k=window`, { window: true });
  const wins = await ext(`(async () => (await browser.windows.getAll()).map((w) => ({ id: w.id, focused: w.focused })))()`);
  await ext(`browser.windows.remove(${agentWin.windowId})`);
  t.diagnostic(`hidden ${JSON.stringify(hid)}`);
  t.diagnostic(`window ${JSON.stringify(win)}`);

  assert.deepEqual([hid.state.hidden, hid.state.hasFocus], [true, false]);
  assert.ok(hid.raf2s <= 2, `rAF is effectively stopped in a hidden tab: ${hid.raf2s} in 2 s`);
  assert.ok(chained(hid.timers).every((d) => d >= 900), `timers clamped to ~1 s: ${JSON.stringify(hid.timers)}`);
  assert.equal(hid.scrollY, 1000, 'scroll position is synchronous');
  assert.equal(hid.targetTop, 0, 'getBoundingClientRect after an instant scroll is synchronous');
  assert.deepEqual(hid.focus, { active: 'ta', events: 0 }, 'focus() moves activeElement but fires no focus event');
  for (const w of ['ISOLATED', 'MAIN']) assert.deepEqual(hid.exec[w], { ok: true, hasFocus: false }, `execCommand in an unfocused document (${w})`);
  assert.deepEqual(hid.inputs, [[true, 'insertText', 'ISOLATED;'], [true, 'insertText', 'ISOLATED;MAIN;']]);

  assert.equal(win.state.hidden, false, 'the active tab of a dedicated agent window is not hidden');
  assert.ok(win.raf2s >= 30, `rAF runs in the agent window: ${win.raf2s}`);
  assert.ok(win.timers['0'].every((d) => d < 50) && win.timers['250'].slice(1).every((d) => d >= 240 && d < 400), JSON.stringify(win.timers));
  assert.equal(win.scrollY, 1000);
  assert.equal(win.focus.active, 'ta');
  assert.deepEqual(win.inputs.map(([trusted]) => trusted), [true, true]);
  // headless only: a real compositor may honour focused:false, which the headed run (TEST-PLAN §4.5) must re-check
  assert.deepEqual(wins.map((w) => w.focused), wins.map((w) => w.id === agentWin.windowId), 'headless ignores focused:false: the agent window takes focus from the user window');
});

test('S17: BiDi reaches a windows.create popup extension page: getTree, script.evaluate, trusted input.performActions', async () => {
  const before = await contextOf(`moz-extension://${UUID}/runner.html`);
  const win = await ext(`(async () => (await browser.windows.create({ type: 'popup', focused: false, url: browser.runtime.getURL('approve.html'), width: 400, height: 300 })).id)()`);
  try {
    const url = `moz-extension://${UUID}/approve.html`;
    let popup;
    for (let i = 0; i < 100 && !popup; i++) {
      popup = (await h.bidi.contexts()).find((c) => c.url === url);
      if (!popup) await sleep(50);
    }
    assert.ok(popup, 'popup context listed by browsingContext.getTree');
    assert.notEqual(popup.clientWindow, before.clientWindow, 'popup is its own client window');
    for (let i = 0; i < 100 && (await page(popup.context, 'document.readyState')) !== 'complete'; i++) await sleep(50);
    const s = await page(popup.context, `(() => { const r = document.getElementById('allow').getBoundingClientRect(); return { title: document.title, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    assert.equal(s.title, 'spike approval');
    assert.equal(await ext(`browser.windows.get(${win}).then((w) => w.focused)`), true, 'headless ignores focused:false: the popup takes focus');
    await h.bidi.send('input.performActions', { context: popup.context, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', x: s.x, y: s.y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
    assert.deepEqual((await page(popup.context, 'window.__log')).filter((e) => e.type === 'click'), [{ type: 'click', isTrusted: true }]);
  } finally {
    await ext(`browser.windows.remove(${win})`);
  }
});
