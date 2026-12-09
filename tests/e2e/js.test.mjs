import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startM1, openMcp, agentTab, refs, poll, sleep } from './m1_helpers.mjs';
import { extensionDir } from './harness.mjs';

// javascript_tool (TOOLS.md §3): off by default, MAIN path, csp_blocked, userScripts when granted, timeouts that cannot stop code.
const FFA_ID = 'gillie@gillie';
const FFA_UUID = '7e1f0c52-3d9a-4b6e-9f21-5a8c4d0e6b13';
// m1_helpers pins the inspector's UUID with the same pref; passing it here replaces the whole map, so both are listed
const INSPECTOR = { 'm1-inspector@gillie': '2d7c9a41-0b6e-4f3a-8c15-9e4b7d2a6f10' };
const DISABLED = 'JavaScript execution is disabled in Gillie settings; ask the user to enable it.';
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
const optionalUserScripts = (manifest.optional_permissions ?? []).includes('userScripts');

let h, c, t, popup;
before(async () => {
  h = await startM1({ prefs: {
    'extensions.webextensions.uuids': JSON.stringify({ ...INSPECTOR, [FFA_ID]: FFA_UUID }),
    // grants an optional permission without the doorhanger, so a trusted click on the popup stands in for the user's consent
    'extensions.webextOptionalPermissionPrompts': false,
  } });
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/counter.html`);
});
after(async () => { await h?.close(); });

const js = (tab, text) => c.call('javascript_tool', { action: 'javascript_exec', tabId: tab.tabId, text });
const out = (r) => r.text.split('\n\nTab Context:')[0];
const code = (r) => r._meta?.['gillie/code'];

async function openPopup() {
  if (popup) return popup;
  popup = await h.bidi.createTab({ background: true });
  await h.bidi.navigate(popup, `moz-extension://${FFA_UUID}/pages/popup.html`);
  return popup;
}

async function trustedClick(ctx, sel) {
  // the popup keeps these switches under a collapsed Advanced section; open it the way a user would
  if (await h.page(ctx, `((e) => !e.matches('summary') && !!e.closest('details:not([open])'))(document.querySelector(${JSON.stringify(sel)}))`)) await trustedClick(ctx, 'details:not([open]) > summary');
  const [x, y] = await h.page(ctx, `(({ left, top, width, height }) => [Math.round(left + width / 2), Math.round(top + height / 2)])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);
  await h.bidi.send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await h.bidi.send('input.releaseActions', { context: ctx });
}

test('disabled by default: js_disabled with the CiC-style message, and nothing runs', async () => {
  const r = await js(t, 'window.__ran = 1; 1 + 1');
  assert.equal(r.isError, true, r.text);
  assert.equal(code(r), 'js_disabled', r.text);
  assert.ok(r.text.includes(DISABLED), r.text);
  assert.equal(await h.page(t.ctx, 'window.__ran ?? null'), null);
});

test('enabling it in the popup takes effect for the next call', async () => {
  const p = await openPopup();
  await poll(() => h.page(p, 'document.getElementById("js")?.checked === false'), 'the popup JS switch, off');
  await trustedClick(p, '#js');
  await poll(async () => !(await js(t, '1')).isError, 'javascript_tool enabled');
  assert.equal(await h.page(p, 'document.getElementById("js").checked'), true);
});

test('MAIN world: page globals, last-expression value as pretty JSON, top-level await', async () => {
  let r = await js(t, 'window.__x = 41; window.__x + 1');
  assert.ok(!r.isError, r.text);
  assert.equal(out(r), '42');
  assert.equal(await h.page(t.ctx, 'window.__x'), 41, 'the code ran in the page\'s own world');
  r = await js(t, 'document.title');
  assert.equal(out(r), '"Gillie fixture counter"');
  r = await js(t, '({ a: 1, b: [2] })');
  assert.equal(out(r), '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}');
  r = await js(t, 'const v = await Promise.resolve(7); v * 6');
  assert.equal(out(r), '42');
  r = await js(t, 'undefined');
  assert.ok(!r.isError);
  assert.match(out(r), /undefined/);
  r = await js(t, 'document.getElementById("para")');
  assert.ok(!r.isError);
  assert.match(out(r), /para|HTMLParagraphElement|<p\b/i, 'a DOM node is described, not serialised as {}');
});

test('errors, truncation and redaction', async () => {
  const e = await js(t, 'throw new Error("boom-m3")');
  assert.ok(e.text.includes('JavaScript execution error:') && e.text.includes('boom-m3'), e.text);
  const big = await js(t, '"x".repeat(60000)');
  assert.ok(!big.isError, big.text);
  assert.ok(out(big).includes('[OUTPUT TRUNCATED: Exceeded 50KB limit]'), out(big).slice(-200));
  assert.ok(out(big).length <= 51200 + 100, `${out(big).length} chars`);
  const red = await js(t, '({ user: "ann", password: "hunter2-m3", api_key: "k-m3-secret" })');
  assert.ok(!red.isError, red.text);
  assert.ok(!red.text.includes('hunter2-m3') && !red.text.includes('k-m3-secret'), red.text);
  assert.ok(red.text.includes('ann'));
});

test('csp_blocked on a script-src \'self\' page without unsafe-eval, with the userScripts hint', async () => {
  const s = await agentTab(h, c, `${h.server.a}/m3/csp-strict.html`);
  assert.equal(await h.page(s.ctx, '__strict.evalBlocked'), true, 'the page CSP really forbids eval');
  const r = await js(s, 'document.getElementById("marker").textContent');
  assert.equal(r.isError, true, r.text);
  assert.equal(code(r), 'csp_blocked', r.text);
  assert.match(r.text, /userScripts/);
});

test('userScripts path, once granted, runs in MAIN despite the page CSP', async (tc) => {
  if (!optionalUserScripts) return tc.skip('manifest has no optional userScripts permission (FireDragon/self-distribution flavor only)');
  const p = await openPopup();
  await poll(() => h.page(p, 'document.getElementById("us-row").hidden === false'), 'the popup offers the userScripts grant');
  await trustedClick(p, '#us');
  await poll(() => h.page(p, 'browser.permissions.contains({ permissions: ["userScripts"] })'), 'userScripts granted from the popup');
  await poll(() => h.page(p, 'document.getElementById("us-row").hidden'), 'the grant button hides once granted');
  const s = await agentTab(h, c, `${h.server.a}/m3/csp-strict.html?granted`);
  const r = await poll(async () => { const x = await js(s, 'document.getElementById("marker").textContent'); return !x.isError && x; }, 'userScripts path in use', 5000);
  assert.equal(out(r), '"strict page"');
  assert.equal(await h.page(s.ctx, '__strict.evalBlocked'), true, 'the page CSP itself is unchanged');
});

test('timeouts: a never-settling promise times out and leaves the tab usable; while(true){} wedges only its own tab', async () => {
  const pending = await agentTab(h, c, `${h.server.a}/m3/loop.html?pending`);
  // another site, so it gets its own content process (Fission) and wedging it cannot reach the user tab or the other agent tabs
  const loop = await agentTab(h, c, `${h.server.b}/m3/loop.html`);
  const t0 = performance.now();
  const hang = js(pending, 'await new Promise(() => {})');
  const spin = js(loop, 'while (true) {}');

  await sleep(5000);
  const { Count } = await refs(c, t.tabId, ['Count']);
  const other = await c.call('computer', { action: 'left_click', tabId: t.tabId, ref: Count });
  assert.ok(!other.isError && other.ms < 2000, `another agent tab keeps working: ${other.text} (${Math.round(other.ms)} ms)`);
  assert.equal(await h.page(t.ctx, 'window.__clicks.count'), 1);

  // queued behind the spinning call; its own 15 s deadline outlives the 40 s JS timeout (ADR-36)
  await sleep(Math.max(0, 30000 - (performance.now() - t0)));
  const queuedAt = performance.now();
  const queued = c.call('computer', { action: 'left_click', tabId: loop.tabId, coordinate: [10, 10] });

  const [h1, s1] = await Promise.all([hang, spin]);
  for (const r of [h1, s1]) {
    assert.equal(r.isError, true, r.text);
    assert.ok(r.text.includes('Execution timeout: Code exceeded 40-second limit'), r.text);
    assert.match(r.text, /may still be running/);
  }
  const q = await queued;
  assert.equal(q.isError, true, q.text);
  assert.equal(code(q), 'tab_unresponsive', q.text);
  assert.ok(performance.now() - queuedAt < 14000, 'the queued call failed fast instead of waiting out its own deadline');

  const again = await c.call('read_page', { tabId: loop.tabId });
  assert.equal(code(again), 'tab_unresponsive', again.text);
  assert.ok(again.ms < 2000, `${Math.round(again.ms)} ms`);
  assert.match(again.text, /Reload|Discard|tabs_close_mcp/);

  const fine = await js(pending, '"still usable"');
  assert.equal(out(fine), '"still usable"', 'a timed-out but responsive tab is not marked unresponsive');
  assert.equal(await h.page(h.context, 'document.readyState'), 'complete', 'the user tab still answers');
  await c.ok('tabs_close_mcp', { tabId: loop.tabId });
});
