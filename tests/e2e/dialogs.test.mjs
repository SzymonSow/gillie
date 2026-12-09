import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, poll, uniq, loaded } from './m1_helpers.mjs';
import { connectBidi } from './bidi.mjs';

// Dialog policy, handle_dialog, early-dialog detection (dialog_blocking, S6) and beforeunload with force (S8).
const BLOCKING = 'a page dialog may be blocking; ask the user to dismiss it';
const prompts = [];

let h, c, d;
before(async () => {
  h = await startM1();
  // the default BiDi session dismisses native prompts by itself, which would hide an escaped dialog; 'ignore' leaves them to the test
  await h.bidi.endSession().catch(() => {});
  h.bidi.close();
  h.bidi = await connectBidi(h.bidiUrl);
  await h.bidi.newSession({ alwaysMatch: { unhandledPromptBehavior: { default: 'ignore', beforeUnload: 'ignore' } } });
  // context ids are per BiDi session
  const ctxs = await h.bidi.contexts();
  h.context = ctxs.find((x) => x.url === h.userUrl).context;
  h.inspectorCtx = ctxs.find((x) => x.url.startsWith('moz-extension://') && x.url.endsWith('/index.html')).context;
  await h.bidi.subscribe(['browsingContext.userPromptOpened']);
  h.bidi.on((m) => { if (m.method === 'browsingContext.userPromptOpened') prompts.push(m.params); });
  c = await openMcp(h);
  d = await agentTab(h, c, `${h.server.a}/m3/dialogs.html`);
});
after(async () => { await h?.close(); });

const promptsIn = (ctx, from) => prompts.slice(from).filter((p) => p.context === ctx);
const answers = (t, kind) => h.page(t.ctx, `window.__log.filter((e) => e.type === "dialog" && e.kind === ${JSON.stringify(kind)}).map((e) => e.answer ?? null)`);
const click = async (t, name) => {
  const { [name]: ref } = await refs(c, t.tabId, [name]);
  return c.ok('computer', { action: 'left_click', tabId: t.tabId, ref });
};
const code = (r) => r._meta?.['gillie/code'];

async function trustedClick(ctx, sel) {
  const [x, y] = await h.page(ctx, `(({ left, top, width, height }) => [Math.round(left + width / 2), Math.round(top + height / 2)])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);
  await h.bidi.send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await h.bidi.send('input.releaseActions', { context: ctx });
}

test('default policy: alert → ok, confirm → false, prompt → null; each noted in the triggering result; no native prompt', async () => {
  const from = prompts.length;
  const a = await click(d, 'Show alert');
  const cf = await click(d, 'Show confirm');
  const p = await click(d, 'Show prompt');
  assert.deepEqual(await answers(d, 'alert'), [null]);
  assert.deepEqual(await answers(d, 'confirm'), [false]);
  assert.deepEqual(await answers(d, 'prompt'), [null]);
  assert.ok(a.text.includes('[dialog: alert "Hello alert"'), a.text);
  assert.ok(cf.text.includes('[dialog: confirm "Delete item?" → auto-answered false; change with handle_dialog]'), cf.text);
  assert.ok(p.text.includes('[dialog: prompt "Your name?" → auto-answered null'), p.text);
  for (const r of [a, cf, p]) assert.ok(r.text.includes('[effect: page dialog opened]') && !r.text.includes('[effect: none'), `an answered dialog is the page's reaction: ${r.text}`);
  assert.deepEqual(promptsIn(d.ctx, from), []);
  assert.equal(await h.activeTabId(), h.userTabId, 'a hook-answered dialog never selects the agent tab');
  const again = await c.ok('read_page', { tabId: d.tabId, filter: 'interactive' });
  assert.ok(!again.text.includes('[dialog:'), 'a dialog is noted once, not on every later result');
});

test('handle_dialog scope next answers exactly one dialog', async () => {
  const r = await c.ok('handle_dialog', { tabId: d.tabId, accept: true, text: 'Bob' });
  assert.match(r.text, /^Next dialog will be answered: accept=true/);
  await click(d, 'Show prompt');
  await click(d, 'Show prompt');
  assert.deepEqual((await answers(d, 'prompt')).slice(-2), ['Bob', null]);
  await c.ok('handle_dialog', { tabId: d.tabId, accept: true });
  const cf = await click(d, 'Show confirm');
  assert.equal((await answers(d, 'confirm')).at(-1), true);
  assert.ok(cf.text.includes('[dialog: confirm "Delete item?"'), cf.text);
});

test('scope next is one-shot per tab: used by a page dialog in one document, it never answers one in the next document', async () => {
  await c.ok('handle_dialog', { tabId: d.tabId, accept: true, text: 'SECRET' });
  assert.equal(await h.page(d.ctx, 'confirm("page-initiated")'), true);
  for (let i = 0; i < 2; i++) {
    const u = uniq(`${h.server.a}/m3/dialogs.html`);
    await c.ok('navigate', { tabId: d.tabId, url: u });
    d.ctx = await loaded(h, u);
    const rp = await c.ok('read_page', { tabId: d.tabId, filter: 'interactive' });
    if (i === 0) assert.ok(rp.text.includes('[dialog: confirm "page-initiated" → answered true (handle_dialog next)]'), `the left document's dialog is still noted: ${rp.text}`);
    const r = await click(d, 'Show confirm');
    assert.deepEqual(await answers(d, 'confirm'), [false], r.text);
    assert.equal(await h.page(d.ctx, 'prompt("x")'), null);
  }
});

test('handle_dialog reaches only the top document (next) and same-origin frames (session), never a cross-origin frame', async () => {
  const f = await agentTab(h, c, `${h.server.a}/m2/frames.html?xo=${encodeURIComponent(h.server.b)}`);
  const flat = (cs) => cs.flatMap((x) => [x, ...flat(x.children ?? [])]);
  const frame = async (label) => poll(async () => flat(await h.bidi.contexts()).find((x) => x.url.includes(`label=${label}`))?.context, `${label} frame`);
  const [cross, same] = [await frame('Cross'), await frame('Same')];
  await c.ok('read_page', { tabId: f.tabId, filter: 'interactive' });
  await c.ok('handle_dialog', { tabId: f.tabId, accept: true, text: 'SECRET-ANSWER' });
  assert.equal(await h.page(cross, 'prompt("give")'), null, 'a cross-origin frame never gets the answer text');
  assert.equal(await h.page(same, 'prompt("give")'), null, '"next" is for the top document only');
  assert.equal(await h.page(f.ctx, 'prompt("give")'), 'SECRET-ANSWER');
  await c.ok('handle_dialog', { tabId: f.tabId, accept: true, text: 'S2', scope: 'session' });
  assert.deepEqual([await h.page(cross, 'prompt("a")'), await h.page(same, 'prompt("b")'), await h.page(f.ctx, 'prompt("c")')], [null, 'S2', 'S2']);
  await c.ok('handle_dialog', { tabId: f.tabId, accept: false, scope: 'session' });
  await c.ok('tabs_close_mcp', { tabId: f.tabId });
});

test('handle_dialog scope session answers every dialog until changed', async () => {
  await c.ok('handle_dialog', { tabId: d.tabId, accept: true, scope: 'session' });
  await click(d, 'Show confirm');
  await click(d, 'Show confirm');
  assert.deepEqual((await answers(d, 'confirm')).slice(-2), [true, true]);
  await c.ok('handle_dialog', { tabId: d.tabId, accept: false, scope: 'session' });
  await click(d, 'Show confirm');
  assert.equal((await answers(d, 'confirm')).at(-1), false);
  const bad = await c.call('handle_dialog', { tabId: d.tabId });
  assert.equal(bad.isError, true, 'accept is required');
});

test('a dialog opened by the page on its own (after load) is answered and noted in the next result', async () => {
  const from = prompts.length;
  const u = uniq(`${h.server.a}/m3/dialogs.html?late=alert`);
  await c.ok('navigate', { tabId: d.tabId, url: u });
  d.ctx = await loaded(h, u);
  await poll(async () => (await answers(d, 'late-alert')).length === 1, 'late alert answered by the hook');
  const r = await c.ok('read_page', { tabId: d.tabId, filter: 'interactive' });
  assert.ok(r.text.includes('[dialog: alert "Late alert"'), r.text);
  assert.deepEqual(promptsIn(d.ctx, from), []);
  assert.equal(await h.activeTabId(), h.userTabId);
});

test('early dialog: a native dialog that opened before the hook is reported as dialog_blocking, and the tab recovers once the user dismisses it', async (t) => {
  // a reused tab: the commit-time hook lands after head scripts (S6: 47/48 escapes), a fresh tab's first load rarely escapes
  const e = await agentTab(h, c, `${h.server.a}/m3/loop.html`);
  let escaped = 0;
  for (let attempt = 0; attempt < 4 && !escaped; attempt++) {
    const from = prompts.length;
    const u = uniq(`${h.server.a}/m3/dialogs.html?early=confirm`);
    // default timeout (30 s): a paused page must free the tab's queue early, not hold it until then
    const t0 = Date.now();
    const nav = await c.call('navigate', { tabId: e.tabId, url: u });
    const navMs = Date.now() - t0;
    const native = await poll(() => prompts.slice(from).find((p) => p.message === 'Early confirm?'), 'native early confirm', 1500).catch(() => null);
    if (!native) {
      // the hook won the race: then it must have answered like any other dialog
      t.diagnostic(`attempt ${attempt}: early confirm caught by the hook`);
      const ctx = await loaded(h, u);
      assert.equal(await h.page(ctx, 'window.__early.answer'), false);
      const r = await c.ok('read_page', { tabId: e.tabId, filter: 'interactive' });
      assert.ok(`${nav.text}\n${r.text}`.includes('[dialog: confirm "Early confirm?"'), `${nav.text}\n${r.text}`);
      continue;
    }
    escaped++;
    assert.equal(native.type, 'confirm');
    const blocked = await c.call('read_page', { tabId: e.tabId, filter: 'interactive' });
    assert.equal(blocked.isError, true, `read_page under a native dialog: ${blocked.text}`);
    assert.equal(code(blocked), 'dialog_blocking', blocked.text);
    assert.ok(blocked.text.includes(BLOCKING), blocked.text);
    assert.equal(code(nav), 'dialog_blocking', nav.text);
    assert.ok(navMs < 10000, `navigate returned after ${navMs} ms`);
    const click2 = await c.call('computer', { action: 'left_click', tabId: e.tabId, coordinate: [10, 10] });
    assert.equal(code(click2), 'dialog_blocking', click2.text);
    // Firefox selects a background tab that opens a tab-modal dialog; the user dismisses it and goes back to their tab
    t.diagnostic(`active tab while the native dialog was open: ${await h.activeTabId()} (agent tab ${e.tabId})`);
    await h.bidi.send('browsingContext.handleUserPrompt', { context: native.context, accept: false });
    await h.ext(`browser.tabs.update(${h.userTabId}, { active: true }).then(() => true)`);
    const ctx = await loaded(h, u);
    assert.equal(await h.page(ctx, 'window.__early.answer'), false);
    const ok = await c.ok('read_page', { tabId: e.tabId, filter: 'interactive' });
    assert.match(ok.text, /button "Show confirm"/);
  }
  if (!escaped) t.skip('the hook caught the early dialog on every attempt; the dialog_blocking path was not exercised');
});

test('beforeunload without user activation: navigate leaves without a prompt (S8)', async () => {
  const b = await agentTab(h, c, `${h.server.a}/m3/beforeunload.html?early=1`);
  await click(b, 'Arm');
  assert.deepEqual(await h.page(b.ctx, '[__bu.early, __bu.late, navigator.userActivation.hasBeenActive]'), [true, true, false]);
  const from = prompts.length;
  const away = uniq(`${h.server.a}/m3/loop.html?left`);
  const r = await c.ok('navigate', { tabId: b.tabId, url: away });
  assert.match(r.text, /^Navigated to /);
  assert.deepEqual(promptsIn(b.ctx, from), []);
  assert.equal((await h.tabs()).find((x) => x.id === b.tabId).url, away);
});

for (const [label, arm] of [['an early handler', false], ['a handler registered after the hook', true]]) {
  test(`beforeunload after real user activation with ${label}: blocked without force, neutralised with force`, async () => {
    const b = await agentTab(h, c, `${h.server.a}/m3/beforeunload.html${arm ? '' : '?early=1'}`);
    await trustedClick(b.ctx, arm ? '#arm' : 'body');
    assert.deepEqual(await h.page(b.ctx, '[__bu.early || __bu.late, navigator.userActivation.hasBeenActive]'), [true, true]);
    const from = prompts.length;
    const away = uniq(`${h.server.a}/m3/loop.html?forced`);
    try {
      const blocked = await c.call('navigate', { tabId: b.tabId, url: away });
      assert.equal(blocked.isError, true, blocked.text);
      assert.equal(code(blocked), 'navigate_beforeunload_blocked', blocked.text);
      assert.deepEqual(promptsIn(b.ctx, from), [], 'predicted from activation; no prompt was raised');
      assert.equal((await h.tabs()).find((x) => x.id === b.tabId).url, b.url);

      const forced = await c.call('navigate', { tabId: b.tabId, url: away, force: true });
      assert.ok(!forced.isError, forced.text);
      assert.match(forced.text, /^Navigated to /);
      assert.deepEqual(promptsIn(b.ctx, from), [], 'the layered neutraliser suppressed the prompt');
      assert.equal((await h.tabs()).find((x) => x.id === b.tabId).url, away);
    } finally {
      const left = promptsIn(b.ctx, from);
      for (const p of left) await h.bidi.send('browsingContext.handleUserPrompt', { context: p.context, accept: true }).catch(() => {});
      if (left.length) await h.ext(`browser.tabs.update(${h.userTabId}, { active: true }).then(() => true)`);
    }
  });
}

test('navigate with force that loads nothing (no forward entry) gives the document its beforeunload protection back', async () => {
  const b = await agentTab(h, c, `${h.server.a}/m3/beforeunload.html`);
  await click(b, 'Arm');
  await h.page(b.ctx, '(window.__rv = Object.getOwnPropertyDescriptor(BeforeUnloadEvent.prototype, "returnValue").get, 1)');
  const r = await c.call('navigate', { tabId: b.tabId, url: 'forward', force: true });
  assert.equal(code(r), 'navigation_failed', r.text);
  const state = '[typeof onbeforeunload, Object.getOwnPropertyDescriptor(BeforeUnloadEvent.prototype, "preventDefault") === undefined, typeof Object.getOwnPropertyDescriptor(BeforeUnloadEvent.prototype, "returnValue").get]';
  await poll(async () => JSON.stringify(await h.page(b.ctx, state)) === '["function",true,"function"]', 'beforeunload restored');
  assert.equal(await h.page(b.ctx, 'Object.getOwnPropertyDescriptor(BeforeUnloadEvent.prototype, "returnValue").get === __rv'), true, 'the native returnValue getter is back');
  await c.ok('tabs_close_mcp', { tabId: b.tabId });
});

test('the user tab never saw a dialog', async () => {
  assert.deepEqual(prompts.filter((p) => p.context === h.context), []);
});
