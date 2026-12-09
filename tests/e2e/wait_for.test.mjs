import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, sleep, poll } from './m1_helpers.mjs';

// ★wait_for (TOOLS.md §4): every condition kind and state, in a hidden agent tab, triggered from the page side via BiDi.
const BG_NOTE = '[note: background tab — the page may defer work until the tab is visible]';
const MET = /^Condition met after (\d+) ms\b/;
const TRIGGER_MS = 400;

let h, c, w;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  // the aux server delays responses (?delay=ms), which network_idle_ms needs
  w = await agentTab(h, c, `${h.aux.base}/m3/wait.html`);
  await sleep(2500);
});
after(async () => { await h?.close(); });

const page = (expr) => h.page(w.ctx, expr);
const reset = () => page('(document.getElementById("slot").replaceChildren(), document.getElementById("status").textContent = "Loading", true)');

// starts wait_for, fires `trigger` in the page after TRIGGER_MS, and returns the result with the measured times
async function waitWith(args, trigger, delay = TRIGGER_MS) {
  const t0 = performance.now();
  const call = c.call('wait_for', { tabId: w.tabId, ...args });
  let firedAt = null;
  if (trigger) {
    await sleep(delay);
    firedAt = performance.now() - t0;
    await page(trigger);
  }
  const r = await call;
  return { r, firedAt, total: performance.now() - t0, met: Number(r.text.match(MET)?.[1] ?? NaN) };
}

const metPromptly = ({ r, firedAt, met, total }) => {
  assert.ok(!r.isError, r.text);
  assert.match(r.text, MET);
  assert.ok(met >= firedAt - 150, `met after ${met} ms but the trigger fired at ${Math.round(firedAt)} ms`);
  // the hidden page's own timers are clamped to ~1 s (S16); a microtask observer plus a 100 ms background poll is not
  assert.ok(total - firedAt <= 600, `resolved ${Math.round(total - firedAt)} ms after the trigger`);
};

test('the agent tab is hidden (every wait_for below runs in the throttled path)', async () => {
  assert.equal(await page('document.hidden'), true);
});

test('text: met when the text appears; the result names the matching node', async () => {
  await reset();
  const x = await waitWith({ text: 'Ready now' }, 'document.getElementById("status").textContent = "Ready now"');
  metPromptly(x);
  assert.ok(x.r.text.includes('Ready now'), x.r.text);
});

test('text already present is met at once', async () => {
  const x = await waitWith({ text: 'Remove me' });
  assert.ok(!x.r.isError, x.r.text);
  assert.ok(x.met < 200, x.r.text);
});

test('selector with state attached / visible / hidden', async () => {
  await reset();
  metPromptly(await waitWith({ selector: '#late', state: 'attached' }, '__add(`<p id="late" style="display:none">late</p>`)'));

  await reset();
  await page('__add(`<p id="late" style="display:none">late</p>`)');
  const vis = await waitWith({ selector: '#late' }, 'document.getElementById("late").style.display = ""', 700);
  metPromptly(vis);
  assert.ok(vis.met >= 500, `visible is the default state and a display:none element must not satisfy it: ${vis.r.text}`);

  const hid = await waitWith({ selector: '#late', state: 'hidden' }, 'document.getElementById("late").style.visibility = "hidden"');
  metPromptly(hid);
});

test('ref: met when the referenced element becomes hidden; ref_gone: met when it is removed', async () => {
  await page('(document.getElementById("gone").hidden = false, document.getElementById("hideable").style.visibility = "")');
  const r = await refs(c, w.tabId, ['Hide me', 'Remove me']);
  metPromptly(await waitWith({ ref: r['Hide me'], state: 'hidden' }, 'document.getElementById("hideable").style.visibility = "hidden"'));
  metPromptly(await waitWith({ ref_gone: r['Remove me'] }, 'document.getElementById("gone").remove()'));
});

test('url: substring and /regex/', async () => {
  metPromptly(await waitWith({ url: 'step=2' }, 'history.pushState({}, "", location.pathname + "?step=2")'));
  metPromptly(await waitWith({ url: '/step=3[a-z]$/' }, 'history.pushState({}, "", location.pathname + "?step=3x")'));
});

test('network_idle_ms: waits for an in-flight request to finish plus the idle window', async () => {
  const x = await waitWith({ network_idle_ms: 500 }, 'void fetch("/m3/data.json?delay=900")', 100);
  assert.ok(!x.r.isError, x.r.text);
  assert.match(x.r.text, MET);
  assert.ok(x.met >= 100 + 900 + 500 - 150, `idle reported before the slow request finished: ${x.r.text}`);
  assert.ok(x.met <= 100 + 900 + 500 + 800, x.r.text);
});

test('timeout: the timeout string with the background-tab note, after about timeout_ms', async () => {
  const t0 = performance.now();
  const r = await c.call('wait_for', { tabId: w.tabId, text: 'never appears anywhere', timeout_ms: 1000 });
  const ms = performance.now() - t0;
  assert.match(r.text, /timeout/i);
  assert.ok(!MET.test(r.text), r.text);
  assert.ok(r.text.includes(BG_NOTE), r.text);
  assert.ok(ms >= 950 && ms < 3000, `${Math.round(ms)} ms`);
});

test('bad args: none or two conditions are refused without waiting', async () => {
  for (const args of [{}, { text: 'a', selector: '#b' }]) {
    const r = await c.call('wait_for', { tabId: w.tabId, ...args });
    assert.equal(r.isError, true, `${JSON.stringify(args)}: ${r.text}`);
    assert.ok(r.ms < 2000);
  }
});

test('a client cancel ends the wait: the page-side observer is disconnected, no response for the cancelled id, and the tab keeps serving calls', async () => {
  const sent = [];
  const write = c.proc.stdin.write.bind(c.proc.stdin);
  c.proc.stdin.write = (line, ...rest) => { try { sent.push(JSON.parse(line)); } catch {} return write(line, ...rest); };
  let call;
  try {
    call = c.callTool('wait_for', { tabId: w.tabId, text: 'cancelled condition', timeout_ms: 20000 }, { timeoutMs: 4000 });
  } finally {
    c.proc.stdin.write = write;
  }
  const id = sent.find((m) => m.method === 'tools/call')?.id;
  assert.ok(id != null);
  const probe = async () => JSON.parse((await c.ok('_ax_probe', { tabId: w.tabId, selectors: [], waits: true })).text);
  await poll(async () => (await probe()).waits === 1, 'the wait observer armed in the page');
  const late0 = (await probe()).late;
  c.notify('notifications/cancelled', { requestId: id, reason: 'test' });
  await poll(async () => (await probe()).waits === 0, 'the page-side wait gone after cancel');
  await page('document.getElementById("status").textContent = "cancelled condition"');
  await assert.rejects(call, /timed out/, 'MCP sends no response for a cancelled request');
  assert.equal((await probe()).late, late0, 'the stopped wait\'s MutationObserver no longer fires on page mutations');
  const r = await c.call('wait_for', { tabId: w.tabId, text: 'cancelled condition' });
  assert.match(r.text, MET);
  assert.ok(r.ms < 1000);
  // a met wait stops its observer too
  await page('(document.getElementById("status").textContent = "met and stopped", 1)');
  await c.ok('wait_for', { tabId: w.tabId, text: 'met and stopped' });
  const late1 = (await probe()).late;
  await page('(document.getElementById("status").textContent = "mutated after the wait", 1)');
  assert.equal((await probe()).late, late1, 'a met wait\'s observer is disconnected');
});
