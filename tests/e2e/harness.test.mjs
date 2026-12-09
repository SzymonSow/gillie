import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, namespaced, realHome, systemNmDirAllowed } from './harness.mjs';
import { PROTECTED, postCheck, snapshot, systemNmDirs } from './guard.mjs';
import { connectMarionette } from './marionette.mjs';
import { spawnMcp } from './mcp_client.mjs';

const PREFS = ['focusmanager.testmode', 'dom.disable_open_during_load', 'browser.tabs.unloadOnLowMemory', 'remote.prefs.recommended'];
let h, prefs, unload;
before(async () => {
  h = await startHarness({ bidiSession: false });
  const m = await connectMarionette(h.marionettePort);
  try {
    await m.newSession();
    await m.setContext('chrome');
    prefs = await m.execute('return Object.fromEntries(arguments[0].map((n) => [n, Services.prefs.getBoolPref(n)]));', [PREFS]);
    unload = await m.execute("const n = 'browser.tabs.unloadOnLowMemory'; return { value: Services.prefs.getBoolPref(n), release: Services.prefs.getDefaultBranch('').getBoolPref(n), user: Services.prefs.prefHasUserValue(n) };");
    await m.deleteSession();
  } finally {
    m.close();
  }
  await h.openBidi();
});
after(async () => { await h?.close(); });

test('release defaults hold with remote.prefs.recommended=false (Marionette chrome context)', () => {
  assert.deepEqual(prefs, {
    'focusmanager.testmode': false,
    'dom.disable_open_during_load': true,
    'browser.tabs.unloadOnLowMemory': unload.release,
    'remote.prefs.recommended': false,
  });
  // the build's own default (true on FireDragon, false on stock Linux release), never overridden by the harness
  assert.equal(unload.user, false);
});

test('fixture page loads on both origins and POST /log reaches the server', async () => {
  for (const origin of [h.server.a, h.server.b]) {
    await h.bidi.navigate(h.context, `${origin}/index.html`);
    assert.equal(await h.bidi.evaluate(h.context, 'document.title'), 'Gillie fixture index');
    assert.equal(await h.bidi.evaluate(h.context, 'location.origin'), origin);
    const deadline = Date.now() + 5000;
    while (!h.server.log.some((e) => e.type === 'load' && e.origin === origin)) {
      assert.ok(Date.now() < deadline, `no POST /log from ${origin}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
});

test('load-time window.open is blocked (behavioural release-default check)', async () => {
  const before = (await h.bidi.contexts()).length;
  await h.bidi.navigate(h.context, `${h.server.a}/newtab.html`);
  const log = await h.bidi.evaluate(h.context, 'window.__log');
  assert.deepEqual(log.filter((e) => e.type === 'load-open').map((e) => e.opened), [false]);
  assert.equal((await h.bidi.contexts()).length, before);
});

test('BiDi webExtension.install loads a temporary add-on from a path', async () => {
  const dir = path.join(h.root, 'probe-ext');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'harness probe', version: '1.0',
    browser_specific_settings: { gecko: { id: 'harness-probe@gillie' } },
  }));
  assert.equal(await h.bidi.installExtension(dir), 'harness-probe@gillie');
  await h.bidi.uninstallExtension('harness-probe@gillie');
});

test('guard: the real home is an empty tmpfs inside the namespace and protected paths are absent', { skip: !namespaced && 'GILLIE_E2E_NO_NS=1: only the post-check protects the user' }, () => {
  const fstype = new Map(fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map((l) => {
    const f = l.split(' ');
    return [f[4], f[f.indexOf('-') + 1]];
  }));
  const home = fs.realpathSync(realHome);
  assert.equal(fstype.get(home), 'tmpfs');
  for (const p of PROTECTED) assert.equal(fs.existsSync(path.join(realHome, p)), false, `~/${p} is not visible`);
  for (const d of systemNmDirs()) {
    assert.equal(fstype.get(d), 'tmpfs', `${d} is tmpfs`);
    assert.deepEqual(fs.readdirSync(d), [], `${d} is empty`);
  }
  assert.equal(systemNmDirAllowed, true);

  // The outer post-check hashes the real ~/.mozilla/native-messaging-hosts listing, so this write must not reach it.
  const nm = path.join(realHome, '.mozilla/native-messaging-hosts');
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(nm, 'gillie_guard_probe.json'), '{}');
  fs.writeFileSync(path.join(realHome, '.claude.json'), '{"mcpServers":{"guard-probe":{}}}');
});

test('mcp_client speaks newline-delimited JSON-RPC over stdio', async () => {
  const fake = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', (l) => {
      const m = JSON.parse(l);
      if (m.id == null) return;
      const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } }
        : m.method === 'tools/call' ? { content: [{ type: 'text', text: 'echo ' + m.params.arguments.x }] } : {};
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { n: m.id } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
    });`;
  const c = spawnMcp(process.execPath, ['-e', fake], { env: h.env });
  try {
    assert.equal((await c.initialize()).serverInfo.name, 'fake');
    assert.deepEqual(await c.callTool('t', { x: 7 }), { content: [{ type: 'text', text: 'echo 7' }] });
    assert.equal(c.notifications.length, 2);
  } finally {
    assert.equal((await c.close()).code, 0);
  }
});

test('post-check flags native-messaging and mcpServers changes, ignores the rest of .claude.json', () => {
  const home = fs.mkdtempSync(path.join(h.root, 'fake-home-'));
  const nm = path.join(home, '.mozilla/native-messaging-hosts');
  fs.mkdirSync(nm, { recursive: true });
  fs.writeFileSync(path.join(nm, 'a.json'), '{}');
  const claude = path.join(home, '.claude.json');
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { a: {} }, numStartups: 1 }));
  const before = snapshot(home);
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { a: {} }, numStartups: 2 }));
  assert.equal(postCheck(before, home), null);
  fs.writeFileSync(path.join(nm, 'a.json'), '{"x":1}');
  assert.match(postCheck(before, home), /nativeMessagingHosts/);
  fs.writeFileSync(path.join(nm, 'a.json'), '{}');
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { a: {}, gillie: {} } }));
  assert.match(postCheck(before, home), /mcpServers/);
});
