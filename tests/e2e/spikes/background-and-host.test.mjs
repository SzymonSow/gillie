import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness, gillieBin, extensionDir, namespaced, repoRoot } from '../harness.mjs';
import { systemNmDirs } from '../guard.mjs';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/background-and-host');
const IDLE_MS = 1000;
const WINDOW_MS = 8000;
const PROBE_HOST = 'ffa_s1_probe';
const UBLOCK = 'uBlock0@raymondhill.net';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const uidOf = (pid) => Number(fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^Uid:\s+(\d+)/m)[1]);

async function poll(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

let h, instDir;
const instances = () => (fs.existsSync(instDir) ? fs.readdirSync(instDir) : [])
  .filter((n) => /^\d+\.json$/.test(n)).map((n) => readJson(path.join(instDir, n))).filter(Boolean);
const hostLog = () => fs.readFileSync(path.join(h.dirs.state, 'gillie/logs/gillie.log'), 'utf8');

// The probe is copied per mode so each copy has its own gecko id and its own config.json (server URL, mode).
function probeAddon(mode) {
  const id = `s1-probe-${mode}@gillie`;
  const dir = path.join(h.root, `s1-probe-${mode}`);
  fs.cpSync(path.join(FIXTURES, 's1-probe'), dir, { recursive: true });
  const manifest = readJson(path.join(dir, 'manifest.json'));
  manifest.browser_specific_settings.gecko.id = id;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: h.server.a, mode, host: PROBE_HOST }));
  return { id, dir };
}

before(async () => {
  assert.ok(fs.existsSync(gillieBin), `${gillieBin} missing: run make test-e2e (it builds first)`);
  h = await startHarness();
  instDir = path.join(h.dirs.run, 'gillie');
  // Gillie without a hello just holds the port; a `#!/bin/sh exec cat` host saw an immediate clean disconnect
  fs.writeFileSync(path.join(h.dirs.nm, `${PROBE_HOST}.json`), JSON.stringify({
    name: PROBE_HOST, description: 'S1 probe host', path: gillieBin, type: 'stdio',
    allowed_extensions: ['s1-probe-port@gillie', 's1-probe-noport@gillie'],
  }));
});
after(async () => { await h?.close(); });

test('S1: the real extension keeps its event page and host alive past 6x the idle timeout', async () => {
  await h.bidi.installExtension(extensionDir);
  const [inst] = await poll(() => { const l = instances(); return l.length && l; }, 'instance file after hello');
  await sleep(6 * IDLE_MS);
  assert.ok(alive(inst.pid), `host ${inst.pid} died: the event page was suspended and its port closed`);
  assert.deepEqual(instances().map((i) => i.pid), [inst.pid]);
  assert.equal(hostLog().match(/host start /g).length, 1, hostLog());
});

test('S1: a probe event page with an open native port is never restarted; without one it is (control)', async (t) => {
  const port = probeAddon('port');
  const noport = probeAddon('noport');
  const t0 = Date.now();
  await h.bidi.installExtension(port.dir);
  await h.bidi.installExtension(noport.dir);
  await sleep(WINDOW_MS);
  const events = (mode) => h.server.log.filter((e) => e?.mode === mode && e.t >= t0);
  const boots = (mode) => new Set(events(mode).map((e) => e.bootId));

  const p = events('port');
  assert.ok(p.some((e) => e.type === 'connected'), JSON.stringify(p));
  assert.equal(p.filter((e) => e.type === 'port-down').length, 0, JSON.stringify(p));
  assert.ok(p.filter((e) => e.type === 'tick').length >= 2, `alarm ticks reach the page: ${JSON.stringify(p)}`);
  assert.equal(boots('port').size, 1, `port mode booted more than once: ${JSON.stringify(p)}`);

  // the control proves the measurement can fail: the idle timeout is in force and suspension is observable
  const n = events('noport');
  assert.ok(boots('noport').size >= 2, `control page was never suspended: ${JSON.stringify(n)}`);
  t.diagnostic(`port boots=${boots('port').size} ticks=${p.filter((e) => e.type === 'tick').length}; noport boots=${boots('noport').size}`);
  await h.bidi.uninstallExtension(port.id);
  await h.bidi.uninstallExtension(noport.id);
});

test('S2: the manifest came from the temp HOME, not a system dir (system NM dirs are empty inside the namespace)', { skip: !namespaced && 'GILLIE_E2E_NO_NS=1: system dirs are the real ones' }, () => {
  assert.ok(instances().length >= 1, 'hello recorded (S1 test installed the extension)');
  for (const d of systemNmDirs()) assert.deepEqual(fs.readdirSync(d), [], d);
  assert.ok(fs.existsSync(path.join(h.env.HOME, '.mozilla/native-messaging-hosts/gillie.json')));
});

test('S18: the browser and the host run as the real uid, not uid 0 of the outer namespace', { skip: !namespaced && 'GILLIE_E2E_NO_NS=1: no namespace' }, () => {
  const uid = process.getuid();
  assert.notEqual(uid, 0);
  assert.equal(uidOf(h.proc.pid), uid);
  const [inst] = instances();
  assert.equal(uidOf(inst.pid), uid);
});

test('online run: record whether the distribution policy installed uBlock into the test profile', async (t) => {
  const addons = readJson(path.join(h.dirs.profile, 'extensions.json'))?.addons ?? [];
  const ids = addons.map((a) => a.id);
  t.diagnostic(`online profile: uBlock ${ids.includes(UBLOCK) ? 'installed' : 'absent'}; add-ons: ${ids.join(', ')}`);
  assert.ok(Array.isArray(addons));
});

test('S14: GILLIE_E2E_OFFLINE=1 (unshare -rn, lo up) launches the browser, serves fixtures and runs the host', { timeout: 120000, skip: !namespaced && 'GILLIE_E2E_NO_NS=1: offline mode needs the namespace' }, async () => {
  const env = { ...process.env, GILLIE_E2E_OFFLINE: '1' };
  delete env.GILLIE_E2E_NS;
  delete env.GILLIE_E2E_STAGE;
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(FIXTURES, 'offline-probe.mjs')], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0, out);
  assert.match(out, /\bpass [1-9]/, out);
  assert.match(out, /\bfail 0\b/, out);
});
