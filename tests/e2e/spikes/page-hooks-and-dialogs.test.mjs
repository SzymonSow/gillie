import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../harness.mjs';
import { connectBidi } from '../bidi.mjs';

const ADDON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/page-hooks-and-dialogs/addon');
const P = '/spikes/page-hooks-and-dialogs/';
const RUNS = 8;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(50);
  }
}

let h;
const prompts = [];
let autoAccept = true;

// l0.js runs in the ISOLATED world, where the real L0 input will run; a page-world stand-in would see different Xray/trust rules
const l0 = (ctx, op, ...args) => h.bidi.evaluate(ctx, `new Promise((res) => {
  const id = Math.random().toString(36).slice(2);
  const t = setTimeout(() => res({ error: 'no reply from l0.js' }), 3000);
  addEventListener('message', function f(e) {
    let d; try { d = JSON.parse(e.data); } catch { return; }
    if (d.spike !== 'reply' || d.id !== id) return;
    removeEventListener('message', f); clearTimeout(t); res(d);
  });
  postMessage(JSON.stringify({ spike: 'cmd', id, op: ${JSON.stringify(op)}, args: ${JSON.stringify(args)} }), '*');
})`);

// short-fuse evaluate for pages that may be mid-navigation, where the harness evaluate can hang for its full 30 s
const peek = (ctx, expression) => h.bidi.send('script.evaluate', { expression, target: { context: ctx }, awaitPromise: false, resultOwnership: 'none' }, { timeoutMs: 2000 })
  .then((r) => r.result?.value);

const act = async (ctx, op, ...args) => {
  const r = await l0(ctx, op, ...args);
  if (r.error) throw new Error(`l0 ${op}: ${r.error}`);
  return r.ok;
};

before(async () => {
  // the real event page is pinned by its native port (ARCHITECTURE.md §2.4); an idle wake-up would inflate the S6 gap
  h = await startHarness({ bidiSession: false, prefs: { 'extensions.background.idle.timeout': 3600000 } });
  h.bidi = await connectBidi(h.bidiUrl);
  // 'ignore' keeps native prompts open so S6/S8 can see and count them
  await h.bidi.newSession({ alwaysMatch: { unhandledPromptBehavior: { default: 'ignore', beforeUnload: 'ignore' } } });
  h.context = (await h.bidi.contexts())[0].context;
  await h.bidi.subscribe(['browsingContext.userPromptOpened']);
  h.bidi.on((m) => {
    if (m.method !== 'browsingContext.userPromptOpened') return;
    prompts.push(m.params);
    if (autoAccept) h.bidi.send('browsingContext.handleUserPrompt', { context: m.params.context, accept: true }).catch(() => {});
  });
  await h.bidi.installExtension(ADDON);
  await h.bidi.navigate(h.context, `${h.server.b}${P}blank.html`);
  const ready = await poll(async () => { const r = await l0(h.context, 'ready'); return r.ok && r; }, 'spike add-on ready');
  assert.deepEqual(ready.ok, ['console-buffer'], 'registerContentScripts world:MAIN accepted');
});
after(async () => { await h?.close(); });

// ---------- S6 ----------

const S6_STATE = `JSON.stringify({ href: location.href, page: window.__page ?? null, hook: window.__spikeHook ?? null })`;

// a native dialog within 3 s of another in the same tab becomes "alertCheck"/"confirmCheck", which BiDi neither announces nor handles
async function loadS6(ctx, origin, dialogs) {
  const from = prompts.length;
  const url = `${origin}${P}s6.html?dialogs=${dialogs ? 1 : 0}&n=${Math.random()}`;
  // wait:'none' because BiDi's own wait stalls behind a native prompt; the probe loop below decides when the page is done
  h.bidi.send('browsingContext.navigate', { context: ctx, url, wait: 'none' }, { timeoutMs: 20000 }).catch(() => {});
  const end = Date.now() + 20000;
  let st;
  let stall = null;
  for (let away = 0, stuck = 0; ; await sleep(100)) {
    st = await peek(ctx, S6_STATE).then(JSON.parse).catch(() => null);
    const here = st?.href === url;
    if (here && st.page?.done && st.hook?.dialogs) break;
    away = here ? 0 : away + 1;
    // seen ~1 in 10 runs: the navigation starts but never sends its request; try a page-initiated one, then give up on the tab
    if (away === 30) { stall = 'page-retry'; await peek(ctx, `location.assign(${JSON.stringify(url)})`).catch(() => {}); }
    if (away === 60) return { stalled: true };
    stuck = here && st.page?.pending ? stuck + 1 : 0;
    if (stuck >= 20) break;
    if (Date.now() > end) throw new Error(`s6 load did not finish: ${url} state=${JSON.stringify(st)} prompts=${JSON.stringify(prompts.slice(from))}`);
  }
  const { page, hook } = st;
  const announced = prompts.slice(from).filter((p) => p.context === ctx).map((p) => p.message);
  return {
    stall, log: page.log, hookAt: page.hookAt, dialogs: page.dialogs, dcl: page.dcl, blocked: page.done ? null : page.pending,
    console: (hook?.console ?? []).filter((x) => x.startsWith('s6:')), consoleAt: hook?.consoleAt ?? null,
    hookedDialogs: hook?.dialogs ?? [], native: page.done ? announced : [...new Set([...announced, page.pending])],
  };
}

test('S6: commit-time MAIN injection gap vs registerContentScripts(document_start, MAIN) buffer', async (t) => {
  let bg = await h.bidi.createTab({ background: true });
  const rows = [];
  const stalls = [];
  try {
    for (const tab of ['foreground', 'background']) {
      for (const [mode, origin] of [['exec', h.server.a], ['rcs', h.server.b]]) {
        let ctx = tab === 'foreground' ? h.context : bg;
        const runs = [];
        while (runs.length < RUNS) {
          const r = await loadS6(ctx, origin, false);
          if (!r.stalled) { runs.push(r); continue; }
          stalls.push({ tab, mode, at: runs.length, recovered: 'new tab' });
          assert.ok(stalls.length < 10, JSON.stringify(stalls));
          const next = await h.bidi.createTab({ background: tab === 'background' });
          await h.bidi.closeContext(ctx).catch(() => {});
          ctx = next;
          if (tab === 'foreground') h.context = next;
          else bg = next;
        }
        stalls.push(...runs.filter((r) => r.stall).map((r) => ({ tab, mode, recovered: r.stall })));
        const dRuns = [];
        for (let i = 0; i < RUNS; i++) {
          // fresh tab: dom.successive_dialog_time_limit (3 s) is tracked per tab
          const fresh = await h.bidi.createTab({ background: tab === 'background' });
          try {
            const r = await loadS6(fresh, origin, true);
            if (!r.stalled) dRuns.push(r);
            else { stalls.push({ tab, mode, dialogs: true, recovered: 'retry' }); assert.ok(stalls.length < 10, JSON.stringify(stalls)); i--; }
          } finally { await h.bidi.closeContext(fresh); }
        }
        for (const r of [...runs, ...dRuns]) {
          const missed = r.log.length - r.console.length;
          assert.ok(missed >= 0, JSON.stringify(r));
          assert.deepEqual(r.console, r.log.slice(missed).map((s) => `s6:${s}`));
        }
        for (const r of dRuns) {
          assert.equal(r.hookedDialogs.length + r.native.length, r.dialogs.length, JSON.stringify(r));
        }
        const missedConsole = runs.map((r) => r.log.length - r.console.length);
        const missedConsoleFreshTab = dRuns.map((r) => r.log.length - r.console.length);
        // exec injects both hooks in one call, so a missed head-1 mark means the head dialog would have escaped too
        const inferredHeadDialogMissed = runs.filter((r) => !r.hookAt[0]).length;
        const missedDialogsFreshTab = dRuns.map((r) => r.native.length);
        const missedWhich = [...new Set(dRuns.flatMap((r) => r.native))];
        const blockedUnannounced = dRuns.filter((r) => r.blocked).length;
        const hookMs = runs.map((r) => Math.round(r.consoleAt.t));
        const dclMs = runs.map((r) => Math.round(r.dcl));
        rows.push({ tab, mode, marks: runs[0].log.length, missedConsole, missedConsoleFreshTab, inferredHeadDialogMissed, dialogsPerPage: 3, missedDialogsFreshTab, missedWhich, blockedUnannounced, hookMs, dclMs });
      }
    }
  } finally {
    await h.bidi.closeContext(bg).catch(() => {});
  }
  for (const r of rows) t.diagnostic(`S6 ${JSON.stringify(r)}`);
  t.diagnostic(`S6 navigation stalls ${JSON.stringify(stalls)}`);
  for (const r of rows.filter((x) => x.mode === 'rcs')) {
    assert.deepEqual(r.missedConsole, Array(RUNS).fill(0), `registerContentScripts buffer missed console output (${r.tab})`);
    assert.deepEqual(r.missedConsoleFreshTab, Array(RUNS).fill(0), `registerContentScripts buffer missed console output in a fresh tab (${r.tab})`);
  }
  const exec = rows.filter((x) => x.mode === 'exec');
  assert.ok(exec.some((r) => r.missedConsole.some((n) => n > 0)), 'commit-time injection showed no gap at all; S6 fallback would be unnecessary');
});

// ---------- S8 ----------

async function trustedClick(ctx) {
  await h.bidi.send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x: 40, y: 40 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await h.bidi.send('input.releaseActions', { context: ctx });
}

// tabs.update from the background, as the real navigate tool will do
async function leave(ctx) {
  const target = `${h.server.a}${P}blank.html?n=${Math.random().toString(36).slice(2)}`;
  const from = prompts.length;
  await peek(ctx, `postMessage(JSON.stringify({ spike: 'cmd', id: 'nav', op: 'navigate', args: [${JSON.stringify(target)}] }), '*')`);
  const outcome = await poll(async () => {
    const p = prompts.slice(from).find((x) => x.context === ctx);
    if (p) return { prompt: p.type };
    return (await peek(ctx, 'location.href')) === target && { prompt: null };
  }, 'prompt or navigation', 8000);
  if (outcome.prompt) {
    await h.bidi.send('browsingContext.handleUserPrompt', { context: ctx, accept: true });
    await poll(async () => (await peek(ctx, 'location.href')) === target, 'navigation after accepting the prompt');
  }
  return outcome.prompt;
}

async function openBu(ctx, via) {
  await h.bidi.navigate(ctx, `${h.server.a}${P}bu.html?via=${via}`);
  // 'late' registers only once the commit-time hook is in place, i.e. a handler added after injection
  await poll(() => h.bidi.evaluate(ctx, '!!window.__spikeHook?.neutralise'), `hook in bu.html (${via})`);
  await h.bidi.evaluate(ctx, '__bu.arm()');
}

const VIAS = ['listener', 'capture', 'property', 'attribute', 'late'];

test('S8: beforeunload prompt needs sticky activation; L0 synthetic click gives none', async (t) => {
  autoAccept = false;
  try {
    const rows = [];
    for (const via of VIAS) {
      await openBu(h.context, via);
      const none = { active: await h.bidi.evaluate(h.context, 'navigator.userActivation.hasBeenActive'), prompt: await leave(h.context) };
      await openBu(h.context, via);
      await act(h.context, 'click', 'p');
      const synthetic = { active: await h.bidi.evaluate(h.context, 'navigator.userActivation.hasBeenActive'), prompt: await leave(h.context) };
      await openBu(h.context, via);
      await trustedClick(h.context);
      const trusted = { active: await h.bidi.evaluate(h.context, 'navigator.userActivation.hasBeenActive'), prompt: await leave(h.context) };
      rows.push({ via, none, synthetic, trusted });
    }
    for (const r of rows) t.diagnostic(`S8 ${JSON.stringify(r)}`);
    for (const r of rows) {
      assert.deepEqual(r.none, { active: false, prompt: null }, r.via);
      assert.deepEqual(r.synthetic, { active: false, prompt: null }, r.via);
      assert.deepEqual(r.trusted, { active: true, prompt: 'beforeunload' }, r.via);
    }
  } finally {
    autoAccept = true;
  }
});

test('S8: force neutraliser (MAIN hook) suppresses the prompt after real activation', async (t) => {
  autoAccept = false;
  try {
    const rows = [];
    for (const layered of [false, true]) {
      for (const via of VIAS) {
        await openBu(h.context, via);
        await trustedClick(h.context);
        const active = await h.bidi.evaluate(h.context, 'navigator.userActivation.hasBeenActive');
        const tracked = await h.bidi.evaluate(h.context, '__spikeHook.beforeunloadCount()');
        await h.bidi.evaluate(h.context, `__spikeHook.neutralise(${layered})`);
        rows.push({ layered, via, active, tracked, prompt: await leave(h.context) });
      }
    }
    for (const r of rows) t.diagnostic(`S8-force ${JSON.stringify(r)}`);
    for (const r of rows) {
      assert.equal(r.active, true, r.via);
      if (r.layered) assert.equal(r.prompt, null, `layered force did not neutralise ${r.via}`);
      // removal alone only beats handlers the hook saw being added; listeners added before commit-time injection survive
      else if (r.via === 'property' || r.via === 'attribute') assert.equal(r.prompt, null, JSON.stringify(r));
      else assert.equal(r.prompt, r.tracked ? null : 'beforeunload', JSON.stringify(r));
    }
  } finally {
    autoAccept = true;
  }
});

// ---------- S12 ----------

const page = (ctx, name) => h.bidi.navigate(ctx, `${h.server.a}${P}${name}`);
const state = (ctx) => h.bidi.evaluate(ctx, 'window.__state');
const matrix = [];
const cell = (fixture, action, expected, observed, note = '') => {
  matrix.push({ fixture, action, observed, note });
  assert.deepEqual(observed, expected, `${fixture} / ${action}`);
};

test('S12: React-like controlled input', async () => {
  await page(h.context, 'react-like.html');
  const typed = await act(h.context, 'type', '#name', 'Ada');
  const s1 = await state(h.context);
  cell('react-like', 'type (keydown/keypress/execCommand insertText/keyup)', { value: 'Ada', state: 'Ada', changes: 3 },
    { value: s1.name.dom, state: s1.name.state, changes: s1.name.changes }, `execCommand=${typed.exec.join(',')} inputTrusted=${s1.name.inputTrusted}`);
  await act(h.context, 'type', '#upper', 'ab');
  const s2 = await state(h.context);
  cell('react-like', 'type into transforming input (state uppercases)', { value: 'AB', state: 'AB' }, { value: s2.upper.dom, state: s2.upper.state });

  for (const [mode, expectChange] of [['xray', true], ['page', false], ['native', true]]) {
    await page(h.context, 'react-like.html');
    await act(h.context, 'setValue', '#name', 'Bob', mode);
    const s = await state(h.context);
    cell('react-like', `setValue via ${mode} + input/change`, { changed: expectChange }, { changed: s.name.state === 'Bob' },
      { xray: 'el.value= from ISOLATED: Xray hits the native setter, React tracker stays stale', page: 'el.wrappedJSObject.value= goes through the tracker: React sees no change (the classic bug)', native: 'HTMLInputElement.prototype value setter' }[mode]);
  }
});

test('S12: Radix-like pointer menu, JS and CSS hover, trusted gate', async () => {
  await page(h.context, 'radix-like.html');
  await act(h.context, 'click', '#trigger', { ctrlKey: true });
  cell('radix-like', 'ctrl+click trigger (button===0 && !ctrlKey guard)', { open: false }, { open: (await state(h.context)).open });
  await act(h.context, 'click', '#trigger');
  const s1 = await state(h.context);
  cell('radix-like', 'click trigger (opens on pointerdown)', { open: true }, { open: s1.open });
  cell('radix-like', 'compat mouse events after a prevented pointerdown', { mousedownAfterPreventedPointerdown: true, triggerFocused: true },
    { mousedownAfterPreventedPointerdown: s1.mousedownAfterPreventedPointerdown, triggerFocused: s1.triggerFocused },
    'fidelity gap: real browsers send no mousedown after pointerdown.preventDefault(), so the trigger would not take focus');
  await act(h.context, 'hover', '#item-delete');
  cell('radix-like', 'hover item (pointermove pointerType=mouse highlights)', { highlighted: 'item-delete' }, { highlighted: (await state(h.context)).highlighted });
  await act(h.context, 'click', '#item-delete');
  const s2 = await state(h.context);
  cell('radix-like', 'click item (pointerup no-op, click selects, menu closes)', { selected: 'Delete', open: false }, { selected: s2.selected, open: s2.open });
  await act(h.context, 'click', '#trigger');
  await act(h.context, 'click', '#outside');
  cell('radix-like', 'pointerdown outside dismisses', { open: false }, { open: (await state(h.context)).open });
  await act(h.context, 'hover', '#js-hover');
  cell('radix-like', 'hover JS menu (pointerenter/mouseover)', { jsHoverOpen: true }, { jsHoverOpen: (await state(h.context)).jsHoverOpen });
  await act(h.context, 'hover', '#css-hover');
  const cssShown = await h.bidi.evaluate(h.context, "getComputedStyle(document.querySelector('#css-hover .sub')).display !== 'none'");
  cell('radix-like', 'hover CSS :hover menu', { cssHoverOpen: false }, { cssHoverOpen: cssShown }, 'documented L0 limit (INPUT.md §3.7)');
  await act(h.context, 'click', '#gate');
  const s3 = await state(h.context);
  cell('trusted-gate', 'click isTrusted-gated button', { trustedClicks: 0, untrustedClicks: 1 }, { trustedClicks: s3.gate.trusted, untrustedClicks: s3.gate.untrusted }, 'must surface as effect: none');
});

test('S12: contenteditable editors', async () => {
  await page(h.context, 'contenteditable.html');
  const r1 = await act(h.context, 'type', '#mut', 'hi');
  const s1 = await state(h.context);
  cell('contenteditable', 'type into mutation-driven editor', { model: 'hi', inputs: 2 }, { model: s1.mut.model, inputs: s1.mut.input },
    `beforeinput=${s1.mut.beforeinput} inputTrusted=${s1.mut.inputTrusted} inputType=${s1.mut.inputType} execCommand=${r1.exec.join(',')}`);
  await act(h.context, 'type', '#bi', 'hi');
  const s2 = await state(h.context);
  const biExec = { beforeinput: s2.bi.beforeinput, model: s2.bi.model, dom: s2.bi.dom };
  await page(h.context, 'contenteditable.html');
  await act(h.context, 'beforeinput', '#bi', 'hi');
  const s3 = await state(h.context);
  cell('contenteditable', 'type into beforeinput-only editor (execCommand)', { beforeinput: 2, model: 'hi', dom: 'hi' }, biExec,
    'Firefox 161 fires beforeinput for execCommand insertText; INPUT.md §3.2 item 6 says it does not');
  cell('contenteditable', 'beforeinput-only editor: synthetic beforeinput fallback', { model: 'hi', dom: 'hi' }, { model: s3.bi.model, dom: s3.bi.dom });
});

test('S12: drag and drop (HTML5 and pointer sensor)', async () => {
  await page(h.context, 'dnd.html');
  await act(h.context, 'drag', '#src', '#zone');
  const s1 = await state(h.context);
  cell('dnd', 'HTML5 drag (shared constructed DataTransfer)', { dropped: 'payload' }, { dropped: s1.dropped }, `events=${s1.html5.join('>')}`);
  await act(h.context, 'drag', '#h-a', '#i-c');
  const s2 = await state(h.context);
  cell('dnd', 'pointer-sensor sortable (5px activation, elementFromPoint)', { order: ['b', 'c', 'a'] }, { order: s2.order });
  cell('dnd', 'setPointerCapture with a synthetic pointerId', { capture: 'NotFoundError' }, { capture: s2.capture },
    'pointerId 1 and 0 both throw: no active pointer; widgets calling it unguarded (Radix Slider) break under L0');
});

after(() => {
  for (const r of matrix) console.log(`S12 | ${r.fixture} | ${r.action} | ${JSON.stringify(r.observed)} | ${r.note}`);
});
