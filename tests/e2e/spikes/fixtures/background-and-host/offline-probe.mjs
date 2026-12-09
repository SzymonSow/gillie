// Run as a child of background-and-host.test.mjs with GILLIE_E2E_OFFLINE=1: it isolates itself into its own namespaces.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, extensionDir, namespaced } from '../../../harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

let h;
before(async () => { h = await startHarness(); });
after(async () => { await h?.close(); });

test('runs offline inside its own namespace: the only interface is lo', () => {
  assert.equal(namespaced, true);
  assert.equal(process.env.GILLIE_E2E_OFFLINE, '1');
  const ifaces = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map((l) => l.split(':')[0].trim()).filter(Boolean);
  assert.deepEqual(ifaces, ['lo']);
});

test('fixture pages load on both loopback origins', async () => {
  for (const origin of [h.server.a, h.server.b]) {
    await h.bidi.navigate(h.context, `${origin}/index.html`);
    assert.equal(await h.bidi.evaluate(h.context, 'document.title'), 'Gillie fixture index');
  }
});

test('a public address is unreachable from the page', async () => {
  const r = await h.bidi.evaluate(h.context, `fetch('http://1.1.1.1/', { mode: 'no-cors' }).then(() => 'reached', (e) => e.name)`);
  assert.equal(r, 'TypeError');
});

test('the extension connects and the host records hello', async () => {
  await h.bidi.installExtension(extensionDir);
  const dir = path.join(h.dirs.run, 'gillie');
  const end = Date.now() + 15000;
  while (!(fs.existsSync(dir) && fs.readdirSync(dir).some((n) => /^\d+\.json$/.test(n)))) {
    assert.ok(Date.now() < end, 'no instance file offline');
    await sleep(100);
  }
});

test('the distribution policy could not install uBlock', () => {
  const ids = (readJson(path.join(h.dirs.profile, 'extensions.json'))?.addons ?? []).map((a) => a.id);
  assert.ok(!ids.includes('uBlock0@raymondhill.net'), ids.join(', '));
  process.stdout.write(`# offline profile add-ons: ${ids.join(', ')}\n`);
});
