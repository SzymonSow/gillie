import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, gillieBin, extensionDir } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

let h, instDir;
before(async () => {
  assert.ok(fs.existsSync(gillieBin), `${gillieBin} missing: run make test-e2e (it builds first)`);
  h = await startHarness();
  instDir = path.join(h.dirs.run, 'gillie');
  await h.bidi.installExtension(extensionDir);
});
after(async () => { await h?.close(); });

const hostLog = () => { try { return fs.readFileSync(path.join(h.dirs.state, 'gillie/logs/gillie.log'), 'utf8').slice(-4000); } catch (e) { return e.message; } };

const instances = () => (fs.existsSync(instDir) ? fs.readdirSync(instDir) : [])
  .filter((n) => /^\d+\.json$/.test(n)).map((n) => readJson(path.join(instDir, n))).filter(Boolean);

test('S2: NM manifest under the temp HOME is found for a BiDi-temporary add-on and the host records hello', async () => {
  const [inst] = await poll(() => { const l = instances(); return l.length && l; }, 'instance file after hello');
  assert.equal(inst.proto, 1);
  assert.match(inst.instanceId, /^[0-9a-f]{32}$/);
  assert.equal(inst.tools_hash, createHash('sha256').update(fs.readFileSync(path.join(extensionDir, 'tools.json'))).digest('hex'));
  assert.equal(fs.statSync(path.join(instDir, `${inst.pid}.json`)).mode & 0o777, 0o600);
  assert.equal(fs.readlinkSync(`/proc/${inst.pid}/exe`), gillieBin);
  const log = fs.readFileSync(path.join(h.dirs.state, 'gillie/logs/gillie.log'), 'utf8');
  assert.ok(log.includes(`hello instanceId=${inst.instanceId}`), log);
});

test('instanceId stable across a host respawn', async () => {
  const [first] = instances();
  assert.ok(first, 'no instance from the previous test');
  // pid verified above to be our Gillie binary, a child of the test browser inside the harness pid namespace
  process.kill(first.pid, 'SIGTERM');
  const next = await poll(() => instances().find((i) => i.pid !== first.pid), 'a new host after reconnect')
    .catch((e) => { throw new Error(`${e.message}\nhost log:\n${hostLog()}\nbrowser log:\n${fs.readFileSync(h.logFile, 'utf8').slice(-4000)}`); });
  assert.equal(next.instanceId, first.instanceId);
  assert.equal(next.proto, 1);
});

test('instanceId persists in storage.local across an extension reload (fresh background page)', async () => {
  const [prev] = instances();
  assert.ok(prev, 'no instance from the previous test');
  await h.bidi.installExtension(extensionDir);
  const next = await poll(() => instances().find((i) => i.pid !== prev.pid), 'a host from the reloaded extension');
  await poll(() => !fs.existsSync(`/proc/${prev.pid}`), 'the old page\'s host to exit');
  assert.equal(next.instanceId, prev.instanceId);
});
