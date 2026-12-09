import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startM1, openMcp, agentTab, refs, poll, tabContext } from './m1_helpers.mjs';

// M3 `computer` actions (TOOLS.md §3, INPUT.md §3): every action through the real MCP path, page truth read via BiDi.
const BG_NOTE = '[note: background tab — the page may defer work until the tab is visible]';

let h, c, act, keys;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  act = await agentTab(h, c, `${h.server.a}/m3/actions.html?b=${encodeURIComponent(h.server.b)}`);
  keys = await agentTab(h, c, `${h.server.a}/m3/keys.html`);
});
after(async () => { await h?.close(); });

const page = (t, expr) => h.page(t.ctx, expr);
const run = (t, args) => c.call('computer', { tabId: t.tabId, ...args });
const ok = async (t, args) => {
  const r = await run(t, args);
  assert.ok(!r.isError, `computer ${JSON.stringify(args)} failed: ${r.text}`);
  return r;
};
const mark = (t) => page(t, 'window.__log.length');
const logSince = (t, n, types) => page(t, `window.__log.slice(${n})${types ? `.filter((e) => ${JSON.stringify(types)}.includes(e.type))` : ''}`);
const resetScroll = (t) => page(t, '(scrollTo({ left: 0, top: 0, behavior: "instant" }), document.getElementById("scroller").scrollTop = 0, [scrollX, scrollY])');
const focus = (t, id, caret) => page(t, `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.focus(); ${caret === undefined ? '' : `el.setSelectionRange(${caret}, ${caret});`} return document.activeElement.id; })()`);

test('right_click by coordinate: one contextmenu with button 2, no click, CiC text', async () => {
  const n = await mark(act);
  const r = await ok(act, { action: 'right_click', coordinate: [100, 40] });
  assert.match(r.text, /^Right-clicked at \(100, 40\)/);
  const ev = await logSince(act, n);
  const btn = ev.filter((e) => e.id === 'btn');
  assert.deepEqual(btn.filter((e) => e.type === 'contextmenu').map((e) => [e.button, e.x, e.y, e.isTrusted]), [[2, 100, 40, false]]);
  assert.equal(btn.filter((e) => e.type === 'click').length, 0, 'a right click never sends click');
  assert.deepEqual(btn.filter((e) => e.type === 'pointerdown').map((e) => [e.button, e.buttons]), [[2, 2]]);
  assert.equal(await page(act, 'window.__clicks'), 0);
});

test('double_click by ref: click detail 1 and 2, then one dblclick; exactly two activations', async () => {
  const { 'Action button': btn } = await refs(c, act.tabId, ['Action button']);
  const n = await mark(act);
  const r = await ok(act, { action: 'double_click', ref: btn });
  assert.match(r.text, new RegExp(`^Double-clicked on element ${btn}\\b`));
  const ev = (await logSince(act, n)).filter((e) => e.id === 'btn');
  assert.deepEqual(ev.filter((e) => ['mousedown', 'click', 'dblclick'].includes(e.type)).map((e) => [e.type, e.detail]),
    [['mousedown', 1], ['click', 1], ['mousedown', 2], ['click', 2], ['dblclick', 2]]);
  assert.ok(ev.every((e) => e.isTrusted === false && e.hidden === true), JSON.stringify(ev));
  assert.equal(await page(act, 'window.__clicks'), 2);
});

test('triple_click selects the whole paragraph (page getSelection) and a field\'s whole value', async () => {
  const n = await mark(act);
  const r = await ok(act, { action: 'triple_click', coordinate: [60, 90] });
  assert.match(r.text, /^Triple-clicked at \(60, 90\)/);
  assert.equal(await page(act, 'getSelection().toString().trim()'), 'Triple click selects this whole paragraph.');
  const clicks = (await logSince(act, n, ['click'])).filter((e) => e.id === 'para');
  assert.deepEqual(clicks.map((e) => e.detail), [1, 2, 3]);

  const { Field } = await refs(c, act.tabId, ['Field']);
  const f = await ok(act, { action: 'triple_click', ref: Field });
  assert.match(f.text, new RegExp(`^Triple-clicked on element ${Field}\\b`));
  assert.deepEqual(await page(act, '(({ selectionStart: s, selectionEnd: e, value: v }) => [document.activeElement.id, s, e, v.length])(document.getElementById("field"))'),
    ['field', 0, 18, 18]);
});

test('hover by coordinate: over/enter/move only (no press, no click); a JS hover menu opens', async () => {
  const n = await mark(act);
  const r = await ok(act, { action: 'hover', coordinate: [300, 40] });
  assert.match(r.text, /^Hovered at \(300, 40\)/);
  const types = (await logSince(act, n)).filter((e) => e.id === 'hover').map((e) => e.type);
  for (const t of ['pointerover', 'pointerenter', 'mouseover', 'pointermove', 'mousemove']) assert.ok(types.includes(t), `${t} missing: ${types}`);
  for (const t of ['pointerdown', 'mousedown', 'click']) assert.ok(!types.includes(t), `hover sent ${t}`);
  assert.equal(await page(act, 'document.getElementById("hover-sub").hidden'), false);
});

test('hover by ref sends no click to the element', async () => {
  const { 'Action button': btn } = await refs(c, act.tabId, ['Action button']);
  const before = await page(act, 'window.__clicks');
  const n = await mark(act);
  const r = await ok(act, { action: 'hover', ref: btn });
  assert.match(r.text, new RegExp(`^Hovered over element ${btn}\\b`));
  assert.ok(r.text.includes(btn), r.text);
  assert.equal((await logSince(act, n, ['pointerdown', 'mousedown', 'click'])).length, 0);
  assert.equal(await page(act, 'window.__clicks'), before);
});

test('left_click_drag (pointer kind): down at start, ≥5 interpolated moves, up at the end, background-paced', async () => {
  const n = await mark(act);
  const r = await ok(act, { action: 'left_click_drag', start_coordinate: [40, 340], coordinate: [340, 400] });
  assert.match(r.text, /^Dragged from \(40, 340\) to \(340, 400\)/);
  const ev = (await logSince(act, n)).filter((e) => e.id === 'pad');
  const of = (t) => ev.filter((e) => e.type === t);
  assert.deepEqual(of('pointerdown').map((e) => [e.x, e.y, e.button]), [[40, 340, 0]]);
  assert.deepEqual(of('pointerup').map((e) => [e.x, e.y]), [[340, 400]]);
  assert.equal(of('mousedown').length, 1);
  assert.equal(of('mouseup').length, 1);
  // hover moves before the press are allowed; the drag is what happens while the button is down
  const moves = of('pointermove').filter((e) => e.t > of('pointerdown')[0].t);
  assert.ok(moves.length >= 5, `${moves.length} pointermoves`);
  const xs = moves.map((e) => e.x);
  assert.deepEqual(xs, [...xs].sort((a, b) => a - b), 'moves progress from start to end');
  assert.deepEqual([moves.at(-1).x, moves.at(-1).y], [340, 400]);
  assert.ok(moves.every((e) => e.buttons === 1 && e.isTrusted === false), JSON.stringify(moves));
  const gaps = moves.slice(1).map((e, i) => e.pt - moves[i].pt);
  assert.ok(gaps.every((g) => g >= 6), `moves are paced (16 ms steps), not one burst: ${gaps.map(Math.round)}`);
  assert.ok(moves.at(-1).t < of('pointerup')[0].t);
});

test('left_click_drag (HTML5 kind): draggable source to a drop zone with one shared DataTransfer', async () => {
  await page(act, '(__dnd.html5 = [], __dnd.dropped = null)');
  const r = await ok(act, { action: 'left_click_drag', start_coordinate: [70, 225], coordinate: [375, 240] });
  assert.match(r.text, /^Dragged from \(70, 225\) to \(375, 240\)/);
  const dnd = await page(act, 'window.__dnd');
  assert.equal(dnd.dropped, 'payload', JSON.stringify(dnd));
  const order = ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend'].map((t) => dnd.html5.indexOf(t));
  assert.ok(order.every((i) => i >= 0), JSON.stringify(dnd.html5));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), `HTML5 order: ${dnd.html5}`);
  assert.equal(dnd.html5.filter((t) => t === 'dragstart').length, 1);
});

test('modifiers set ctrl/shift/alt/meta on every event; cmd is Ctrl on Linux', async () => {
  for (const [mods, want] of [['ctrl+shift', [true, true, false, false]], ['alt+meta', [false, false, true, true]], ['cmd', [true, false, false, false]]]) {
    const n = await mark(act);
    const r = await ok(act, { action: 'left_click', coordinate: [300, 155], modifiers: mods });
    assert.match(r.text, /^Clicked at \(300, 155\)/);
    const ev = (await logSince(act, n)).filter((e) => e.id === 'mods');
    assert.equal(ev.filter((e) => e.type === 'click').length, 1, mods);
    for (const e of ev) assert.deepEqual([e.ctrl, e.shift, e.alt, e.meta], want, `${mods} on ${e.type}`);
  }
});

test('a coordinate inside a cross-origin iframe is forwarded with frame-local coordinates', async () => {
  await poll(() => h.bidi.contexts().then((cs) => JSON.stringify(cs).includes('/m3/frame.html')), 'cross-origin frame loaded');
  const from = h.server.log.length;
  const r = await ok(act, { action: 'left_click', coordinate: [550, 360] });
  assert.match(r.text, /^Clicked at \(550, 360\)/);
  const got = await poll(() => h.server.log.slice(from).find((e) => e.type === 'frame-click'), 'frame click logged');
  assert.deepEqual([got.x, got.y, got.isTrusted, got.origin], [50, 30, false, h.server.b]);
});

test('scroll: instant (despite scroll-behavior:smooth), measured movement, automatic screenshot', async () => {
  assert.deepEqual(await resetScroll(act), [0, 0]);
  const r = await ok(act, { action: 'scroll', coordinate: [300, 600], scroll_direction: 'down', scroll_amount: 3 });
  assert.match(r.text, /^Scrolled down by 3 ticks at \(300, 600\)/);
  assert.equal(await page(act, 'scrollY'), 300, 'one tick is 100 px and the scroll is instant');
  assert.equal(r.images.length, 1, 'scroll attaches a screenshot');
  assert.ok(!r.text.includes('[note: reached end]'), r.text);

  const right = await ok(act, { action: 'scroll', coordinate: [300, 600], scroll_direction: 'right', scroll_amount: 2 });
  assert.match(right.text, /^Scrolled right by 2 ticks at \(300, 600\)/);
  assert.equal(await page(act, 'scrollX'), 200);

  const dflt = await ok(act, { action: 'scroll', coordinate: [300, 600], scroll_direction: 'down' });
  assert.match(dflt.text, /^Scrolled down by 3 ticks/);
  assert.equal(await page(act, 'scrollY'), 600, 'scroll_amount defaults to 3');
});

test('scroll targets the scrollable ancestor under the point, not the document', async () => {
  assert.deepEqual(await resetScroll(act), [0, 0]);
  await ok(act, { action: 'scroll', coordinate: [600, 90], scroll_direction: 'down', scroll_amount: 5 });
  assert.deepEqual(await page(act, '[document.getElementById("scroller").scrollTop, scrollY]'), [500, 0]);
});

test('scroll with nothing left to move reports reached end (and the background-tab note in a hidden tab)', async () => {
  assert.deepEqual(await resetScroll(act), [0, 0]);
  const r = await ok(act, { action: 'scroll', coordinate: [300, 600], scroll_direction: 'up', scroll_amount: 2 });
  assert.match(r.text, /^Scrolled up by 2 ticks at \(300, 600\)/);
  assert.ok(r.text.includes('[note: reached end]'), r.text);
  assert.equal(await page(act, 'document.hidden'), true);
  assert.ok(r.text.includes(BG_NOTE), r.text);
  assert.equal(await page(act, 'scrollY'), 0);
});

test('scroll_to centres the element instantly', async () => {
  await resetScroll(act);
  const { 'Far target': far } = await refs(c, act.tabId, ['Far target']);
  const r = await ok(act, { action: 'scroll_to', ref: far });
  assert.match(r.text, new RegExp(`^Scrolled to element ${far}\\b`));
  const d = await page(act, '(({ top, height }) => Math.abs(top + height / 2 - innerHeight / 2))(document.getElementById("far").getBoundingClientRect())');
  assert.ok(d <= 2, `far button is ${d} px off the viewport centre`);
  const bad = await run(act, { action: 'scroll_to', ref: 'ref_99999' });
  assert.equal(bad.isError, true, bad.text);
});

async function pngPixel(b64, x, y) {
  return h.ext(`new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => {
      const c = Object.assign(document.createElement('canvas'), { width: i.width, height: i.height });
      const g = c.getContext('2d');
      g.drawImage(i, 0, 0);
      res({ w: i.width, h: i.height, px: [...g.getImageData(${x} * i.width, ${y} * i.height, 1, 1).data].slice(0, 3) });
    };
    i.onerror = () => rej(new Error('PNG did not decode'));
    i.src = 'data:image/png;base64,${b64}';
  })`);
}

test('zoom captures the region as PNG at the reported size, with the region\'s pixels', async () => {
  await resetScroll(act);
  const r = await ok(act, { action: 'zoom', region: [500, 200, 600, 300] });
  const m = r.text.match(/^Successfully captured zoomed screenshot of region \(500,200\) to \(600,300\) - (\d+)x(\d+) pixels/);
  assert.ok(m, r.text);
  assert.equal(r.images.length, 1);
  assert.equal(r.images[0].mimeType, 'image/png');
  const { w, h: hh, px } = await pngPixel(r.images[0].data, 0.5, 0.5);
  assert.deepEqual([w, hh], [Number(m[1]), Number(m[2])]);
  assert.ok(px.every((v, i) => Math.abs(v - [200, 30, 30][i]) <= 30), `swatch colour expected, got ${px}`);
});

test('wait sleeps for the duration; over 10 s is refused', async () => {
  const r = await ok(act, { action: 'wait', duration: 1 });
  assert.match(r.text, /^Waited for 1(\.0)? seconds?\b/);
  assert.ok(r.ms >= 950 && r.ms < 3000, `${Math.round(r.ms)} ms`);
  const bad = await run(act, { action: 'wait', duration: 11 });
  assert.equal(bad.isError, true, bad.text);
});

test('save_to_disk writes a 0600 JPEG under the runtime dir and returns the path instead of an image', async () => {
  const r = await ok(act, { action: 'screenshot', save_to_disk: true });
  const m = r.text.match(/^Screenshot saved to: (\S+)/);
  assert.ok(m, r.text);
  assert.equal(r.images.length, 0);
  const file = m[1];
  assert.equal(path.dirname(file), path.join(h.dirs.run, 'gillie', 'shots'));
  assert.match(path.basename(file), /^ss_[0-9a-z]{8}\.jpg$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const b = fs.readFileSync(file);
  assert.ok(b[0] === 0xff && b[1] === 0xd8 && b.length > 1000, 'a JPEG');
});

test('a click that opens a tab: new-tab effect and CiC note, and the tab joins the session group', async () => {
  await resetScroll(act);
  const before = new Set((await h.tabs()).map((t) => t.id));
  // a real user gesture gives transient activation; L0 input has none, so window.open is otherwise blocked (INPUT.md §3.7)
  await h.bidi.send('input.performActions', { context: act.ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x: 900, y: 600 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await h.bidi.send('input.releaseActions', { context: act.ctx });
  const { 'Open tab': open } = await refs(c, act.tabId, ['Open tab']);
  const r = await ok(act, { action: 'left_click', ref: open });
  const tabs = await poll(async () => { const ts = await h.tabs(); return ts.some((t) => !before.has(t.id)) && ts; }, 'the opened tab');
  const opened = tabs.find((t) => !before.has(t.id));
  const mine = tabs.find((t) => t.id === act.tabId);
  assert.ok(r.text.includes(`[note: the link opened in a new tab (tab ID ${opened.id}); pass that tab ID to interact with it]`), r.text);
  assert.ok(r.text.includes(`[effect: new tab ${opened.id}]`), r.text);
  await poll(async () => (await h.tabs()).find((t) => t.id === opened.id)?.groupId === mine.groupId, 'the new tab auto-grouped');
  const ctx = await c.ok('tabs_context_mcp');
  assert.ok(JSON.parse(ctx.text.split('\n\nTab Context:')[0]).availableTabs.some((t) => t.tabId === opened.id));
  await c.ok('tabs_close_mcp', { tabId: opened.id });
});

test('key: Tab and shift+Tab follow sequential focus order', async () => {
  assert.equal(await focus(keys, 'a'), 'a');
  await ok(keys, { action: 'key', text: 'Tab' });
  assert.equal(await page(keys, 'document.activeElement.id'), 'b');
  const r = await ok(keys, { action: 'key', text: 'shift+Tab' });
  assert.match(r.text, /^Pressed 1 key: shift\+Tab\b/);
  assert.equal(await page(keys, 'document.activeElement.id'), 'a');
});

test('key: Delete, Home, End and arrows edit and move the caret in a text field; repeat applies', async () => {
  await focus(keys, 'nav', 0);
  await ok(keys, { action: 'key', text: 'Delete' });
  assert.equal(await page(keys, 'document.getElementById("nav").value'), 'bcdef');
  const caret = () => page(keys, '[document.getElementById("nav").selectionStart, document.getElementById("nav").selectionEnd]');
  await ok(keys, { action: 'key', text: 'End' });
  assert.deepEqual(await caret(), [5, 5]);
  const left = await ok(keys, { action: 'key', text: 'Left', repeat: 2 });
  assert.match(left.text, /^Pressed 1 key: Left \(repeated 2 times\)/);
  assert.deepEqual(await caret(), [3, 3]);
  await ok(keys, { action: 'key', text: 'Right' });
  assert.deepEqual(await caret(), [4, 4]);
  await ok(keys, { action: 'key', text: 'Home' });
  assert.deepEqual(await caret(), [0, 0]);
});

test('key: Enter in a textarea inserts a line break; in a contenteditable a new paragraph or break', async () => {
  await focus(keys, 'ta');
  await ok(keys, { action: 'key', text: 'Return' });
  assert.equal(await page(keys, 'document.getElementById("ta").value'), '\n');
  assert.equal((await page(keys, 'window.__log.filter((e) => e.type === "submit")')).length, 0, 'Enter in a textarea never submits');
  await page(keys, '(() => { const ce = document.getElementById("ce"); ce.focus(); getSelection().selectAllChildren(ce); getSelection().collapseToEnd(); })()');
  const html0 = await page(keys, 'document.getElementById("ce").innerHTML');
  await ok(keys, { action: 'key', text: 'Return' });
  const html1 = await page(keys, 'document.getElementById("ce").innerHTML');
  assert.notEqual(html1, html0);
  assert.match(html1, /<(div|p|br)\b/);
});

test('key: Space toggles a checkbox and clicks a button', async () => {
  await focus(keys, 'cb');
  await ok(keys, { action: 'key', text: 'space' });
  assert.equal(await page(keys, 'document.getElementById("cb").checked'), true);
  await focus(keys, 'sp');
  const n = await mark(keys);
  await ok(keys, { action: 'key', text: 'space' });
  assert.equal((await logSince(keys, n, ['click'])).filter((e) => e.id === 'sp').length, 1);
});

test('key: arrows in a listbox are dispatched only, the widget handles them; Escape is dispatch only', async () => {
  await focus(keys, 'lb');
  const r = await ok(keys, { action: 'key', text: 'Down Down' });
  assert.match(r.text, /^Pressed 2 keys: Down Down/);
  assert.equal(await page(keys, 'document.getElementById("lb").getAttribute("aria-activedescendant")'), 'o3');
  const n = await mark(keys);
  await ok(keys, { action: 'key', text: 'Escape' });
  const ev = await logSince(keys, n);
  assert.deepEqual(ev.filter((e) => e.type === 'keydown').map((e) => [e.key, e.isTrusted]), [['Escape', false]]);
  assert.equal(await page(keys, 'document.activeElement.id'), 'lb');
});

test('key: a keydown the page cancels gets no emulated default and a preventDefault note', async () => {
  await focus(keys, 'pd', 4);
  const r = await ok(keys, { action: 'key', text: 'BackSpace' });
  assert.equal(await page(keys, 'document.getElementById("pd").value'), 'keep');
  assert.ok(r.text.includes('[note: page called preventDefault]'), r.text);
});

test('key: F5 and ctrl+r reload the tab; page-zoom chords are refused', async () => {
  const loads = await page(keys, 'window.__loads');
  const r = await ok(keys, { action: 'key', text: 'F5' });
  assert.match(r.text, /^Pressed 1 key: F5\b/);
  await poll(() => page(keys, 'document.readyState === "complete" && window.__loads').catch(() => 0).then((v) => v === loads + 1), 'reload by F5');
  await ok(keys, { action: 'key', text: 'ctrl+r' });
  await poll(() => page(keys, 'document.readyState === "complete" && window.__loads').catch(() => 0).then((v) => v === loads + 2), 'reload by ctrl+r');
  for (const chord of ['ctrl+=', 'ctrl+-', 'ctrl+0']) {
    const z = await run(keys, { action: 'key', text: chord });
    assert.equal(z.isError, true, z.text);
    assert.equal(z._meta?.['gillie/code'], 'page_zoom_shortcut_unsupported', z.text);
  }
});

test('results carry the Tab Context suffix and the agent tab stays hidden and unselected', async () => {
  const r = await ok(act, { action: 'hover', coordinate: [10, 10] });
  assert.equal(tabContext(r.text)?.executed, act.tabId, r.text);
  assert.equal(await page(act, 'document.hidden'), true);
  assert.equal(await h.activeTabId(), h.userTabId);
});
