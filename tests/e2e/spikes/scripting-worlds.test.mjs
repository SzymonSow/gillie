import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../harness.mjs';

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/scripting-worlds');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let h;
before(async () => {
  // the spikes measure scripting, not S1's idle suspension of the event page
  h = await startHarness({ prefs: { 'extensions.background.idle.timeout': 600000 } });
  await h.bidi.installExtension(PROBE);
});
after(async () => { await h?.close(); });

// shortcut: the probe add-on reports over POST /log from tabs.onUpdated, because the harness has no channel into an add-on background yet; replace with the Gillie host once M1 routes calls.
async function runSpike(t, spike, ms = 30000) {
  const nonce = randomBytes(8).toString('hex');
  const url = `${h.server.a}/spikes/scripting-worlds/${spike.toLowerCase()}.html?spike=${spike}&nonce=${nonce}&other=${encodeURIComponent(h.server.b)}`;
  await h.bidi.navigate(h.context, url);
  const end = Date.now() + ms;
  for (;;) {
    const e = h.server.log.find((x) => x?.type === 'scripting-worlds' && x.nonce === nonce);
    if (e) {
      assert.equal(e.result.error, undefined, `${spike} probe threw: ${e.result.error}`);
      t.diagnostic(JSON.stringify(e.result));
      return e.result;
    }
    assert.ok(Date.now() < end, `no ${spike} result from the probe add-on`);
    await sleep(50);
  }
}

test('S3: executeScript({func}) in ISOLATED shares the sandbox of previously injected files', async (t) => {
  const r = await runSpike(t, 'S3');
  assert.match(r.fileMarker, /^S3-[0-9a-f]+$/);
  assert.equal(r.funcSees, r.fileMarker, 'func reads globalThis.__ffa set by the file');
  assert.equal(r.sameGlobal, true, 'globalThis in func is the global the file saw');
  assert.equal(r.stateAfterTwoCalls, 2, 'state mutated by one func call is visible to the next');
  assert.equal(r.fileSeesFuncGlobal, true, 'a later file sees a global a func defined');
  assert.equal(r.mainSees, 'undefined', 'MAIN world does not see __ffa');
  assert.equal(r.pageSees, 'undefined', 'window.wrappedJSObject does not see __ffa');
  assert.equal(new Set(r.documentIds).size, 1, 'one documentId across the calls');
});

test('S4: execCommand("insertText") gives a trusted input from both worlds; beforeinput only from ISOLATED', async (t) => {
  const r = await runSpike(t, 'S4');
  const input = { type: 'input', isTrusted: true, inputType: 'insertText', data: 'abc' };
  const beforeinput = { ...input, type: 'beforeinput' };
  for (const field of ['input', 'contenteditable']) {
    for (const world of ['isolated', 'main']) {
      const x = r[world][field];
      assert.equal(x.ok, true, `${world}/${field}: execCommand returned true`);
      assert.equal(x.value, 'abc', `${world}/${field}: value`);
      assert.equal(x.hasFocus, true, `${world}/${field}: measured in a focused document (background tabs are S16)`);
    }
    assert.deepEqual(r.isolated[field].events, [beforeinput, input], `isolated/${field}`);
    // measured: Gecko fires beforeinput for an extension-principal execCommand only; MAIN runs with the page principal
    assert.deepEqual(r.main[field].events, [input], `main/${field}`);
  }
});

test('S10: runtime.getFrameId agrees with InjectionResult.frameId for cross-origin and sandboxed iframes', async (t) => {
  const r = await runSpike(t, 'S10');
  const byName = Object.fromEntries(r.injected.map((i) => [i.result.name || 'top', i]));
  const top = byName.top;
  assert.equal(top.frameId, 0);
  for (const name of ['same', 'cross', 'sbxScripts', 'sbxNone', 'srcdoc']) {
    const child = byName[name];
    assert.ok(child, `${name}: content script ran (frames: ${Object.keys(byName)})`);
    assert.equal(child.result.self, child.frameId, `${name}: getFrameId(window) === InjectionResult.frameId`);
    assert.equal(top.result.children.find((c) => c.name === name)?.id, child.frameId, `${name}: parent getFrameId(<iframe>) === child frameId`);
    assert.equal(child.result.parent, 0, `${name}: getFrameId(window.parent) from inside`);
    assert.ok(r.frames.some((f) => f.frameId === child.frameId && f.parentFrameId === 0), `${name}: in getAllFrames`);
    assert.deepEqual(r.perFrame.find((f) => f.frameId === child.frameId), { frameId: child.frameId, ok: true, name }, `${name}: frameIds:[id] targets it`);
  }
  assert.equal(r.injected.length, r.frames.length, 'allFrames reaches every frame getAllFrames lists');
});

test('S11: Xrays expose a page-set IDL onclick', async (t) => {
  const r = await runSpike(t, 'S11');
  assert.equal(r.idl.xray, 'function', 'IDL onclick visible through the Xray');
  assert.equal(r.idl.hasAttr, false);
  assert.equal(r.attr.xray, 'function');
  assert.equal(r.listener.xray, 'object');
  assert.equal(r.none.xray, 'object');
});

test('S19: executeScript args are JSON-only; 10 MB of bytes crosses as base64 or via tabs.sendMessage structured clone', { timeout: 180000 }, async (t) => {
  const r = await runSpike(t, 'S19', 170000);
  const get = (kind, mb) => r.runs.find((x) => x.kind === kind && x.mb === mb);
  assert.match(get('Uint8Array', 0.001).error, /Unserializable arguments/);
  assert.deepEqual([get('ArrayBuffer', 0.001).type, get('ArrayBuffer', 0.001).json], ['[object Object]', '{}'], 'an ArrayBuffer arrives as an empty object');
  for (const mb of [1, 4, 8, 10, 16, 32]) {
    const b = get('base64', mb);
    assert.deepEqual([b?.ok, b?.type, b?.lenOk, b?.sumOk], [true, '[object File]', true, true], `base64 ${mb} MB: ${JSON.stringify(b)}`);
    const m = get('sendMessage', mb);
    assert.deepEqual([m?.ok, m?.type, m?.lenOk, m?.sumOk], [true, '[object Uint8Array]', true, true], `sendMessage ${mb} MB: ${JSON.stringify(m)}`);
  }
});
