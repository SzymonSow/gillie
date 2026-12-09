import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, gillieBin, requiresSigning } from './harness.mjs';
import { openMcp, agentTab, contextJson, poll, sleep } from './m1_helpers.mjs';
import { m4Prefs, origin, grantedTab, answer, DENIED } from './site/m4/m4_lib.mjs';
import { build } from '../../extension-experiment/build.mjs';

// L1a flavor (INPUT.md §5, TEST-PLAN.md §5): the real extension plus experiment_apis.ffTrusted, in hidden agent tabs.
const NONE = '[effect: none';
const CHORD_NOTE = '[note: chord sent as synthetic input]';
const body = (r) => r.text.split('\n\nTab Context:')[0];

async function startTrusted(opts) {
  assert.ok(fs.existsSync(gillieBin), `${gillieBin} missing: run make test-e2e (it builds first)`);
  const h = await startHarness({ prefs: m4Prefs() });
  h.mcps = [];
  const closeHarness = h.close;
  h.close = async () => {
    for (const c of h.mcps) await c.close().catch(() => {});
    await closeHarness();
  };
  try {
    h.page = (ctx, expr) => h.bidi.evaluate(ctx, expr);
    const instDir = path.join(h.dirs.run, 'gillie');
    // an .xpi, as users install it: content processes cannot load the actor from an unpacked directory
    await h.bidi.installArchive(build(path.join(h.root, 'gillie-trusted.xpi'), opts));
    await poll(() => fs.existsSync(instDir) && fs.readdirSync(instDir).some((n) => /^\d+\.json$/.test(n)), 'Gillie host hello');
  } catch (e) {
    await h.close();
    throw e;
  }
  return h;
}

const pageUrl = (h) => `${h.server.a}/m5/trusted/page.html?frame=${encodeURIComponent(`${h.server.b}/m5/trusted/frame.html`)}`;
const centre = (h, ctx, sel) => h.page(ctx, `(({ left, top, width, height }) => [Math.round(left + width / 2), Math.round(top + height / 2)])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);
const events = (h, ctx, id) => h.page(ctx, `window.__log.filter((e) => e.id === ${JSON.stringify(id)}).map((e) => e.type + ':' + e.isTrusted)`);
// L1a is a self-distributed flavor: release builds ignore extensions.experiments.enabled
const l1a = { skip: requiresSigning && 'release builds refuse experiment APIs (L1a)' };
const frameCtx = async (h, ctx) => (await h.bidi.contexts()).find((c) => c.context === ctx).children[0].context;

describe('L1a trusted flavor', l1a, () => {
  let h, c, t;
  const act = async (args, tab = t) => {
    const r = await c.call('computer', { tabId: tab.tabId, ...args });
    assert.ok(!r.isError, `computer ${JSON.stringify(args)}: ${r.text}`);
    return body(r);
  };
  before(async () => {
    h = await startTrusted();
    c = await openMcp(h);
    t = await agentTab(h, c, pageUrl(h));
    await poll(() => h.page(t.ctx, 'window.__frameLoaded === true'), 'iframe load');
  });
  after(async () => { await h?.close(); });

  test('tabs_context_mcp reports inputMode L1a; the page can reach neither the API nor the actor module', async () => {
    assert.equal(contextJson(await c.ok('tabs_context_mcp')).inputMode, 'L1a');
    assert.equal(await h.page(t.ctx, 'typeof browser + typeof chrome'), 'undefinedundefined');
    assert.equal(await h.page(t.ctx, 'fetch("resource://gillie-trusted/experiment/child.sys.mjs").then(() => "loaded", () => "blocked")'), 'blocked');
  });

  test('left_click in a hidden tab gives isTrusted=true events and real :hover', async () => {
    assert.equal(await h.page(t.ctx, 'document.visibilityState'), 'hidden');
    const text = await act({ action: 'left_click', coordinate: await centre(h, t.ctx, '#btn') });
    assert.match(text, /^Clicked at \(\d+, \d+\)/);
    assert.deepEqual(await events(h, t.ctx, 'btn'), ['pointerdown:true', 'mousedown:true', 'mouseup:true', 'click:true']);
    assert.equal(await h.page(t.ctx, 'document.getElementById("btn").matches(":hover")'), true);
  });

  test('double_click is a trusted dblclick; hover gives the CSS :hover style', async () => {
    await h.page(t.ctx, '(window.__log.length = 0, 1)');
    await act({ action: 'double_click', coordinate: await centre(h, t.ctx, '#btn') });
    const log = await h.page(t.ctx, 'window.__log.filter((e) => e.id === "btn" && /click/.test(e.type)).map((e) => `${e.type}:${e.detail}:${e.isTrusted}`)');
    assert.deepEqual(log, ['click:1:true', 'click:2:true', 'dblclick:2:true']);
    assert.match(await act({ action: 'hover', coordinate: await centre(h, t.ctx, '#hov') }), /^Hovered at/);
    assert.equal(await h.page(t.ctx, 'getComputedStyle(document.getElementById("hov")).backgroundColor'), 'rgb(0, 128, 0)');
  });

  test('type and key reach the focused field as trusted key events with native defaults', async () => {
    await act({ action: 'left_click', coordinate: await centre(h, t.ctx, '#inp') });
    const typed = await act({ action: 'type', text: 'Hi there' });
    assert.match(typed, /^Typed "Hi there" \[effect: value changed\]/);
    assert.equal(await h.page(t.ctx, 'document.getElementById("inp").value'), 'Hi there');
    const ev = await events(h, t.ctx, 'inp');
    assert.ok(ev.length >= 16 && ev.every((e) => e.endsWith(':true')), JSON.stringify(ev));
    await act({ action: 'key', text: 'ctrl+a BackSpace' });
    assert.equal(await h.page(t.ctx, 'document.getElementById("inp").value'), '');
    await act({ action: 'key', text: 'x Left y', repeat: 1 });
    assert.equal(await h.page(t.ctx, 'document.getElementById("inp").value'), 'yx');
  });

  test('trusted-gate: the isTrusted-checking button accepts the click, so no effect: none', async () => {
    const g = await agentTab(h, c, `${h.server.a}/m3/trusted-gate.html`);
    const text = await act({ action: 'left_click', coordinate: await centre(h, g.ctx, '#gate') }, g);
    assert.deepEqual(await h.page(g.ctx, 'window.__gate'), { attempts: 1, accepted: 1 });
    assert.ok(!text.includes(NONE), text);
    const l0 = await act({ action: 'left_click', coordinate: await centre(h, g.ctx, '#gate'), trusted: false }, g);
    assert.deepEqual(await h.page(g.ctx, 'window.__gate'), { attempts: 2, accepted: 1 }, 'trusted:false is synthetic');
    assert.ok(l0.includes(`${NONE} — the page may ignore synthetic input; try form_input, key "Enter", javascript_tool, or trusted:true]`), l0);
  });

  test('a cross-site out-of-process iframe gets trusted clicks and typing at frame-local coordinates', async () => {
    const fctx = await frameCtx(h, t.ctx);
    // the frame's button centre is (70, 30) inside the frame, whose box starts at (20, 200)
    await act({ action: 'left_click', coordinate: [20 + 70, 200 + 30] });
    assert.deepEqual(await events(h, fctx, 'fb'), ['pointerdown:true', 'click:true']);
    await act({ action: 'left_click', coordinate: [20 + 85, 200 + 90] });
    await act({ action: 'type', text: 'ok' });
    assert.equal(await h.page(fctx, 'document.getElementById("fi").value'), 'ok');
    assert.deepEqual(await events(h, fctx, 'fi'), ['keydown:true', 'input:true', 'keydown:true', 'input:true']);
  });

  test('left_click_drag drives a slider that only follows trusted pointer events', async () => {
    const [x, y] = await centre(h, t.ctx, '#thumb');
    assert.match(await act({ action: 'left_click_drag', start_coordinate: [x, y], coordinate: [x + 200, y] }), /^Dragged from/);
    assert.equal(await h.page(t.ctx, 'document.getElementById("thumb").offsetLeft'), 200);
  });

  test('chords off the allowlist are synthetic: the browser keeps its tabs and windows', async () => {
    const tree = async () => (await h.bidi.contexts()).map((x) => x.context).sort();
    const before = await tree();
    await act({ action: 'left_click', coordinate: await centre(h, t.ctx, '#inp') });
    await h.page(t.ctx, '(window.__log.length = 0, 1)');
    for (const text of ['ctrl+w', 'ctrl+t', 'ctrl+n', 'ctrl+q', 'ctrl+shift+Delete', 'F12', 'ctrl+l', 'alt+Home']) {
      const r = await act({ action: 'key', text });
      assert.ok(r.includes(CHORD_NOTE), `${text}: ${r}`);
    }
    await sleep(500);
    assert.deepEqual(await tree(), before);
    const ev = await h.page(t.ctx, 'window.__log.filter((e) => e.id === "inp" && e.type === "keydown" && ["w", "t", "n", "q", "Delete", "F12", "l", "Home"].includes(e.key)).map((e) => e.isTrusted)');
    assert.ok(ev.length === 8 && ev.every((v) => v === false), JSON.stringify(ev));
  });

  test('protected fields, right clicks and scroll stay L0', async () => {
    await act({ action: 'left_click', coordinate: await centre(h, t.ctx, '#pw') });
    await act({ action: 'type', text: 'pw' });
    assert.equal(await h.page(t.ctx, 'document.getElementById("pw").value'), 'pw');
    assert.deepEqual(await h.page(t.ctx, 'window.__log.filter((e) => e.id === "pw" && e.type === "keydown").map((e) => e.isTrusted)'), [false, false]);
    assert.match(await act({ action: 'right_click', coordinate: await centre(h, t.ctx, '#btn'), trusted: true }), /\[note: right click sent as synthetic input/);
    assert.match(await act({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'down', trusted: true }), /^Scrolled down by 3 ticks/);
  });
});

describe('L1a policy', l1a, () => {
  let h, c, o;
  before(async () => {
    h = await startTrusted();
    c = await openMcp(h);
    o = await origin(31);
  });
  after(async () => {
    await o?.close();
    await h?.close();
  });

  test('a trusted click still needs the site approval: deny leaves the page untouched, once lets it through', async () => {
    const t = await grantedTab(h, c, `${o.base}/m5/trusted/page.html`);
    const at = await centre(h, t.ctx, '#btn');
    const denied = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: at });
    await answer(h, 'deny');
    const d = await denied;
    assert.equal(d.isError, true, d.text);
    assert.ok(d.text.includes(DENIED), d.text);
    assert.deepEqual(await events(h, t.ctx, 'btn'), []);
    const allowed = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: at });
    await answer(h, 'once');
    assert.ok(!(await allowed).isError);
    assert.deepEqual(await events(h, t.ctx, 'btn'), ['pointerdown:true', 'mousedown:true', 'mouseup:true', 'click:true']);
  });
});

describe('L1a on an untested Gecko version', l1a, () => {
  let h, c;
  before(async () => {
    h = await startTrusted({ geckoTested: [1, 1] });
    c = await openMcp(h);
  });
  after(async () => { await h?.close(); });

  test('auto falls back to L0 with a note; trusted:true fails with unsupported', async () => {
    assert.equal(contextJson(await c.ok('tabs_context_mcp', { createIfEmpty: true })).inputMode, 'L0');
    const g = await agentTab(h, c, `${h.server.a}/m3/trusted-gate.html`);
    const at = await centre(h, g.ctx, '#gate');
    const r = await c.ok('computer', { action: 'left_click', tabId: g.tabId, coordinate: at });
    assert.match(body(r), /\[input: L0 \(trusted unavailable: Gecko [\d.]+ is outside the tested range 1-1\)\]/);
    assert.deepEqual(await h.page(g.ctx, 'window.__gate'), { attempts: 1, accepted: 0 });
    const forced = await c.call('computer', { action: 'left_click', tabId: g.tabId, coordinate: at, trusted: true });
    assert.equal(forced.isError, true);
    assert.match(forced.text, /trusted input is unavailable: Gecko/);
    assert.deepEqual(await h.page(g.ctx, 'window.__gate'), { attempts: 1, accepted: 0 });
  });
});
