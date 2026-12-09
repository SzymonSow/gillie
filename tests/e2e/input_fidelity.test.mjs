import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, poll } from './m1_helpers.mjs';

// The L0 matrix of INPUT.md §3 / S12 as a regression suite; every outcome is read from the page, never from our tools.
const BG_NOTE = '[note: background tab — the page may defer work until the tab is visible]';
const NONE = '[effect: none — the page may ignore synthetic input; try form_input, key "Enter", ';
const effects = (text) => [...text.matchAll(/\[effect: ([^\]]*)\]/g)].map((m) => m[1]);

let h, c, T = {};
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  for (const [k, p] of Object.entries({
    react: 'm3/react-like.html', radix: 'm3/radix-like.html', ce: 'm3/contenteditable.html', dnd: 'm3/dnd.html',
    gate: 'm3/trusted-gate.html', noisyRoot: 'noisy.html', noisy: 'm3/noisy.html', keys: 'm3/keys.html',
  })) T[k] = await agentTab(h, c, `${h.server.a}/${p}`);
  // S16: a hidden tab older than ~2 s is fully throttled, which is the case these assertions must hold in
  await new Promise((r) => setTimeout(r, 2500));
});
after(async () => { await h?.close(); });

const page = (t, expr) => h.page(t.ctx, expr);
const ok = async (t, args) => {
  const r = await c.call('computer', { tabId: t.tabId, ...args });
  assert.ok(!r.isError, `computer ${JSON.stringify(args)} failed: ${r.text}`);
  return r;
};
const centre = (t, sel) => page(t, `(({ left, top, width, height }) => [Math.round(left + width / 2), Math.round(top + height / 2)])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);

async function trustedClickAt(ctx, [x, y]) {
  await h.bidi.send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await h.bidi.send('input.releaseActions', { context: ctx });
}

test('React-like controlled inputs: typing updates state (trusted input), transforms stick, form_input keeps its value', async () => {
  const r = await refs(c, T.react.tabId, ['Name', 'Upper']);
  await ok(T.react, { action: 'left_click', ref: r.Name });
  const typed = await ok(T.react, { action: 'type', text: 'hello' });
  assert.ok(typed.text.startsWith('Typed "hello"'), typed.text);
  assert.ok(effects(typed.text).some((e) => /value changed/.test(e)), typed.text);
  assert.deepEqual(await page(T.react, '__state.name'), { state: 'hello', dom: 'hello', changes: 5, inputTrusted: true });
  await ok(T.react, { action: 'left_click', ref: r.Upper });
  await ok(T.react, { action: 'type', text: 'abc' });
  assert.deepEqual(await page(T.react, '[__state.upper.state, __state.upper.dom]'), ['ABC', 'ABC']);
  await c.ok('form_input', { tabId: T.react.tabId, ref: r.Name, value: 'set' });
  assert.deepEqual(await page(T.react, '[__state.name.state, __state.name.dom]'), ['set', 'set']);
});

let trustedBaseline;
test('Radix-like menu: pointerdown opens with the aria-expanded effect; cancelled pointerdown sends no compatibility events; focus matches a trusted click', async () => {
  const ref = await refs(c, T.radix.tabId, ['Options']);
  const r = await ok(T.radix, { action: 'left_click', ref: ref.Options });
  assert.ok(effects(r.text).some((e) => e.includes('aria-expanded false→true')), r.text);
  const st = await page(T.radix, '__state');
  assert.equal(st.open, true);
  assert.equal(st.mousedownAfterPreventedPointerdown, false, 'no mousedown after a cancelled pointerdown (S12 finding 1)');

  // the reference: a real (BiDi, trusted) click on the same fixture in a hidden tab
  const ref2 = await h.bidi.createTab({ background: true });
  try {
    await h.bidi.navigate(ref2, `${h.server.a}/m3/radix-like.html?trusted`);
    await trustedClickAt(ref2, await page({ ctx: ref2 }, `(({ left, top, width, height }) => [Math.round(left + width / 2), Math.round(top + height / 2)])(document.getElementById('trigger').getBoundingClientRect())`));
    trustedBaseline = await page({ ctx: ref2 }, '__state');
  } finally {
    await h.bidi.closeContext(ref2).catch(() => {});
  }
  assert.equal(trustedBaseline.open, true, JSON.stringify(trustedBaseline));
  assert.equal(st.triggerFocused, trustedBaseline.triggerFocused, `L0 focus ${st.triggerFocused} vs trusted ${trustedBaseline.triggerFocused}`);
  assert.equal(st.mousedownAfterPreventedPointerdown, trustedBaseline.mousedownAfterPreventedPointerdown);
});

test('Radix-like menu: hover highlights an item, click selects it and closes; outside pointerdown dismisses; ctrl+click is ignored', async () => {
  const { Edit } = await refs(c, T.radix.tabId, ['Edit']);
  await ok(T.radix, { action: 'hover', ref: Edit });
  assert.equal(await page(T.radix, '__state.highlighted'), 'item-edit');
  await ok(T.radix, { action: 'left_click', ref: Edit });
  assert.deepEqual(await page(T.radix, '[__state.selected, __state.open]'), ['Edit', false]);

  const { Options } = await refs(c, T.radix.tabId, ['Options']);
  await ok(T.radix, { action: 'left_click', ref: Options });
  assert.equal(await page(T.radix, '__state.open'), true);
  await ok(T.radix, { action: 'left_click', coordinate: await centre(T.radix, '#outside') });
  assert.equal(await page(T.radix, '__state.open'), false, 'outside pointerdown dismissed the menu');

  await ok(T.radix, { action: 'left_click', ref: Options, modifiers: 'ctrl' });
  assert.equal(await page(T.radix, '__state.open'), false, 'the button===0 && !ctrlKey guard holds');
});

test('Radix-like hover: a JS pointerenter menu opens; CSS :hover does not (documented L0 limit)', async () => {
  await ok(T.radix, { action: 'hover', coordinate: await centre(T.radix, '#js-hover') });
  assert.equal(await page(T.radix, '__state.jsHoverOpen'), true);
  await ok(T.radix, { action: 'hover', coordinate: await centre(T.radix, '#css-hover') });
  assert.equal(await page(T.radix, 'getComputedStyle(document.getElementById("css-sub")).display'), 'none');
});

test('Radix-like slider with unguarded setPointerCapture: the capture shim (ADR-33) works end to end', async (t) => {
  const [x0, y0] = await centre(T.radix, '#thumb');
  const [tx, , tw] = await page(T.radix, '(({ left, top, width }) => [left, top, width])(document.getElementById("track").getBoundingClientRect())');
  await ok(T.radix, { action: 'left_click_drag', start_coordinate: [x0, y0], coordinate: [Math.round(tx + tw * 0.75), y0 + 40] });
  const s = await page(T.radix, '__state.slider');
  t.diagnostic(`setPointerCapture under L0: ${JSON.stringify(s)}`);
  assert.equal(s.capture, 'ok', `the shim must make setPointerCapture succeed for the synthetic pointer: ${JSON.stringify(s)}`);
  assert.ok(Math.abs(s.value - 75) <= 3, `the capture shim must retarget moves to the thumb: ${JSON.stringify(s)}`);
});

test('contenteditable, mutation-driven editor: trusted insertText input events, model follows', async () => {
  await ok(T.ce, { action: 'left_click', coordinate: await centre(T.ce, '#mut') });
  await ok(T.ce, { action: 'type', text: 'abc' });
  assert.deepEqual(await page(T.ce, '__state.mut'), { model: 'abc', beforeinput: 3, input: 3, inputTrusted: true, inputType: 'insertText' });
});

test('contenteditable, beforeinput-only editor (Lexical/Slate style): the model gets every character exactly once', async () => {
  await ok(T.ce, { action: 'left_click', coordinate: await centre(T.ce, '#bi') });
  await ok(T.ce, { action: 'type', text: 'abc' });
  const s = await page(T.ce, '__state.bi');
  assert.equal(s.model, 'abc', JSON.stringify(s));
  assert.equal(s.dom, 'abc', JSON.stringify(s));
  assert.equal(s.beforeinputTrusted, true, 'execCommand from ISOLATED fires a trusted beforeinput (S4)');
});

test('Enter submits a form and Tab moves to the next field', async () => {
  const { First } = await refs(c, T.keys.tabId, ['First']);
  await ok(T.keys, { action: 'left_click', ref: First });
  await ok(T.keys, { action: 'type', text: 'x' });
  await ok(T.keys, { action: 'key', text: 'Tab' });
  assert.equal(await page(T.keys, 'document.activeElement.id'), 'b');
  await ok(T.keys, { action: 'type', text: 'y' });
  await ok(T.keys, { action: 'key', text: 'Return' });
  assert.deepEqual((await page(T.keys, 'window.__log.filter((e) => e.type === "submit")')).map((e) => [e.a, e.b]), [['x', 'y']]);
});

test('Enter on a focused checkbox or radio submits its form, as a trusted Enter does', async () => {
  const submits = (t) => page(t, 'window.__log.filter((e) => e.type === "submit").length');
  const focusOn = (t, id) => page(t, `(document.getElementById(${JSON.stringify(id)}).focus(), document.activeElement.id)`);
  for (const id of ['rm', 'r1']) {
    assert.equal(await focusOn(T.keys, id), id);
    const n = await submits(T.keys);
    const r = await ok(T.keys, { action: 'key', text: 'Return' });
    assert.equal(await submits(T.keys), n + 1, `Enter on #${id}: ${r.text}`);
  }

  const ref2 = await h.bidi.createTab({ background: true });
  try {
    await h.bidi.navigate(ref2, `${h.server.a}/m3/keys.html?trusted`);
    for (const id of ['rm', 'r1']) {
      assert.equal(await focusOn({ ctx: ref2 }, id), id);
      await h.bidi.send('input.performActions', { context: ref2, actions: [{ type: 'key', id: 'kb', actions: [{ type: 'keyDown', value: '\uE007' }, { type: 'keyUp', value: '\uE007' }] }] });
      await h.bidi.send('input.releaseActions', { context: ref2 });
    }
    assert.equal(await submits({ ctx: ref2 }), 2, 'the trusted reference: Gecko submits from a checkbox and a radio');
  } finally {
    await h.bidi.closeContext(ref2).catch(() => {});
  }
});

test('DnD: HTML5 drag delivers the DataTransfer payload; a dnd-kit-like pointer sortable reorders', async (t) => {
  await ok(T.dnd, { action: 'left_click_drag', start_coordinate: await centre(T.dnd, '#src'), coordinate: await centre(T.dnd, '#zone') });
  const s = await page(T.dnd, '__state');
  assert.equal(s.dropped, 'payload', JSON.stringify(s));
  for (const e of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) assert.ok(s.html5.includes(e), `${e} missing: ${s.html5}`);

  const [cx, cy] = await centre(T.dnd, '#i-c');
  await ok(T.dnd, { action: 'left_click_drag', start_coordinate: await centre(T.dnd, '#h-a'), coordinate: [cx, cy + 10] });
  const after = await page(T.dnd, '__state');
  t.diagnostic(`sortable setPointerCapture: ${after.capture}`);
  assert.deepEqual(after.order, ['b', 'c', 'a']);
  assert.equal(after.capture, 'ok', 'the setPointerCapture shim ships (ADR-33)');
});

test('trusted-gate: the untrusted click arrives, the page ignores it, and the result says effect: none', async () => {
  const { 'Trusted gate': gate } = await refs(c, T.gate.tabId, ['Trusted gate']);
  const r = await ok(T.gate, { action: 'left_click', ref: gate });
  assert.deepEqual(await page(T.gate, 'window.__gate'), { attempts: 1, accepted: 0 });
  assert.ok(r.text.includes(NONE), r.text);
  assert.match(r.text, /\[effect: none — [^\]]*javascript_tool\]/);
  assert.ok(!r.text.includes('trusted:true'), 'no trusted:true hint without L1a');
  assert.equal(await page(T.gate, 'document.hidden'), true);
  assert.ok(r.text.includes(BG_NOTE), r.text);
});

test('noisy.html: the ignoring button still reports effect: none despite clock, carousel, polling and beacons', async () => {
  for (const t of [T.noisyRoot, T.noisy]) {
    const { 'Trusted gate': gate } = await refs(c, t.tabId, ['Trusted gate']);
    const noise0 = await page(t, 'window.__noise');
    // the hidden tab clamps the page's own clock to about 1 tick/s, so the test also ticks it, unthrottled, before and during
    // every click: each click then provably has noise inside its effect window
    let driving = true;
    const drive = (async () => {
      while (driving) await page(t, '(document.getElementById("clock").textContent = "driven " + (window.__drv = (window.__drv ?? 0) + 1), 1)');
    })();
    try {
      await new Promise((r) => setTimeout(r, 2500));
      for (let i = 0; i < 3; i++) {
        const d0 = await page(t, 'window.__drv');
        const r = await ok(t, { action: 'left_click', ref: gate });
        const d1 = await page(t, 'window.__drv');
        assert.ok(d1 - d0 >= 10, `noise mutations landed during the click (${d1 - d0})`);
        assert.ok(r.text.includes(NONE), `${t.url}: ${r.text}`);
        assert.equal(effects(r.text).length, 1, r.text);
      }
    } finally {
      driving = false;
      await drive;
    }
    assert.deepEqual(await page(t, 'window.__gate'), { attempts: 3, accepted: 0 });
    const noise1 = await poll(async () => { const n = await page(t, 'window.__noise'); return n.ticks > noise0.ticks && n.polls > 0 && n; }, 'page noise');
    assert.ok(noise1.ticks > 0, 'the page really is noisy');
  }
});

test('noisy.html: working buttons report their real effect (ARIA state, new request, live region)', async () => {
  const r = await refs(c, T.noisy.tabId, ['Toggle button', 'Save button', 'Notify button']);
  const toggle = await ok(T.noisy, { action: 'left_click', ref: r['Toggle button'] });
  assert.ok(effects(toggle.text).some((e) => e.includes('aria-pressed false→true')), toggle.text);
  const save = await ok(T.noisy, { action: 'left_click', ref: r['Save button'] });
  assert.ok(effects(save.text).some((e) => /request POST \/m3\/data\.json\b/.test(e)), save.text);
  const notify = await ok(T.noisy, { action: 'left_click', ref: r['Notify button'] });
  assert.ok(effects(notify.text).length && !notify.text.includes('[effect: none'), notify.text);
  assert.deepEqual(await page(T.noisy, 'window.__done'), { toggle: 1, save: 1, notify: 1 });
  for (const x of [toggle, save, notify]) assert.ok(!x.text.includes(BG_NOTE), `a real effect needs no background-tab excuse: ${x.text}`);
});
