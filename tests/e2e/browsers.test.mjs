import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openMcp, poll, uniq, sleep } from './m1_helpers.mjs';
import { launchBrowser, killGroup, extensionDir, gillieBin } from './harness.mjs';
import { connectBidi } from './bidi.mjs';
import { startM4, openExtPage, clickText, allContexts, tabIdOf } from './site/m4/m4_lib.mjs';

// Two harness browsers with distinct profiles share one temp HOME and runtime dir, so one `gillie mcp` sees both hosts
// (ARCHITECTURE §2.2). Routing is proved by where the agent tab's page actually loads (each browser's own BiDi tree).
let h, B;
before(async () => {
  h = await startM4();
  B = await startSecond(h);
});
after(async () => {
  B?.bidi?.close();
  await killGroup(B?.proc);
  await h?.close();
});

async function startSecond(h) {
  const profile = path.join(h.root, 'profile2');
  fs.mkdirSync(profile, { mode: 0o700 });
  fs.copyFileSync(path.join(h.dirs.profile, 'user.js'), path.join(profile, 'user.js'));
  const logFile = path.join(h.root, 'browser2.log');
  const proc = launchBrowser(h.env, profile, logFile);
  const b = { proc, profile, logFile };
  try {
    const srv = await poll(() => { try { return JSON.parse(fs.readFileSync(path.join(profile, 'WebDriverBiDiServer.json'), 'utf8')); } catch { return null; } }, 'second browser BiDi', 30000);
    b.bidi = await connectBidi(`ws://${srv.ws_host}:${srv.ws_port}/session`);
    await b.bidi.newSession();
    const before = new Set(h.instances().map((i) => i.instanceId));
    await b.bidi.installExtension(extensionDir);
    b.instanceId = (await poll(() => h.instances().find((i) => !before.has(i.instanceId)), 'second browser host hello')).instanceId;
  } catch (e) {
    b.bidi?.close();
    await killGroup(proc);
    throw new Error(`${e.message}\n${fs.readFileSync(logFile, 'utf8').slice(-3000)}`);
  }
  return b;
}

const A = () => h.instances().find((i) => i.instanceId !== B.instanceId).instanceId;
const list = async (c) => {
  const r = await c.ok('list_connected_browsers');
  return JSON.parse(r.text.slice(r.text.indexOf('['), r.text.lastIndexOf(']') + 1));
};
const urls = async (bidi) => (await bidi.contexts()).map((x) => x.url);

// creates an agent tab and loads a unique page in whichever browser the session is routed to
async function landsIn(c, tag) {
  await c.ok('tabs_context_mcp', { createIfEmpty: true });
  const tabId = tabIdOf((await c.ok('tabs_create_mcp')).text);
  const url = uniq(`${h.server.a}/title.html?${tag}`);
  await c.ok('navigate', { tabId, url });
  const [inA, inB] = [(await urls(h.bidi)).includes(url), (await urls(B.bidi)).includes(url)];
  assert.ok(inA !== inB, `${tag}: the page loaded in exactly one browser (A ${inA}, B ${inB})`);
  return inA ? 'A' : 'B';
}

test('list_connected_browsers shows both browsers with distinct deviceIds (their instanceIds)', async () => {
  const c = await openMcp(h);
  const l = await list(c);
  assert.equal(l.length, 2, JSON.stringify(l));
  assert.deepEqual(new Set(l.map((x) => x.deviceId)), new Set([A(), B.instanceId]));
  for (const x of l) {
    assert.equal(x.isLocal, true);
    assert.equal(x.onThisComputer, true);
    assert.equal(typeof x.name, 'string');
  }
});

test('without a pin a page call errors listing both browsers and runs nowhere', async () => {
  const c = await openMcp(h);
  const before = [(await allContexts(h)).length, (await allContexts(h, B.bidi)).length];
  const r = await c.call('tabs_context_mcp', { createIfEmpty: true });
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes(A()) && r.text.includes(B.instanceId), r.text);
  assert.deepEqual([(await allContexts(h)).length, (await allContexts(h, B.bidi)).length], before, 'no tab was created in either browser');
});

test('select_browser routes the session to the chosen browser; switch_browser{deviceId} moves it', async () => {
  const c = await openMcp(h);
  await c.ok('select_browser', { deviceId: B.instanceId });
  assert.equal(await landsIn(c, 'selB'), 'B');
  assert.equal((await list(c)).find((x) => x.deviceId === B.instanceId).inUse, true);
  await c.ok('switch_browser', { deviceId: A() });
  assert.equal(await landsIn(c, 'switchA'), 'A');
  const bad = await c.call('select_browser', { deviceId: 'nope' });
  assert.equal(bad.isError, true, bad.text);
});

test('switch_browser without a deviceId waits for the user to confirm in that browser\'s popup', async () => {
  const c = await openMcp(h);
  const p = c.call('switch_browser', {});
  await sleep(500);
  const pop = await openExtPage(h, undefined, B.bidi);
  try {
    await clickText({ bidi: B.bidi }, pop, /^(Connect|Confirm|Use this browser)\b/i, { bidi: B.bidi });
    const r = await p;
    assert.ok(!r.isError, r.text);
  } finally {
    await B.bidi.closeContext(pop).catch(() => {});
  }
  assert.equal(await landsIn(c, 'confirmB'), 'B');
});

test('a pin survives killing that browser\'s host: the extension reconnects, a new host, same instanceId', async () => {
  const c = await openMcp(h);
  await c.ok('select_browser', { deviceId: B.instanceId });
  assert.equal(await landsIn(c, 'pin1'), 'B');
  const old = h.instances().find((i) => i.instanceId === B.instanceId);
  assert.equal(fs.readlinkSync(`/proc/${old.pid}/exe`).replace(/ \(deleted\)$/, ''), gillieBin);
  process.kill(old.pid, 'SIGKILL');
  await poll(() => h.instances().some((i) => i.instanceId === B.instanceId && i.pid !== old.pid && fs.existsSync(`/proc/${i.pid}`)), 'B\'s new host');
  assert.equal(await landsIn(c, 'pin2'), 'B');
});

test('an extension reload never shows the same browser twice', async () => {
  const c = await openMcp(h);
  const old = h.instances().find((i) => i.instanceId === B.instanceId);
  await B.bidi.installExtension(extensionDir);
  const end = Date.now() + 5000;
  let sawOverlap = false;
  while (Date.now() < end) {
    sawOverlap ||= h.instances().filter((i) => i.instanceId === B.instanceId).length > 1;
    // B may be briefly absent between its old host exiting and the new one's hello; it must never appear twice
    const l = await list(c);
    assert.ok(l.length <= 2 && new Set(l.map((x) => x.deviceId)).size === l.length, JSON.stringify(l));
    await sleep(150);
  }
  await poll(() => !fs.existsSync(`/proc/${old.pid}`), 'the old host to exit');
  await poll(async () => (await list(c)).some((x) => x.deviceId === B.instanceId), 'B listed again under the same instanceId');
  assert.equal((await list(c)).length, 2);
  if (!sawOverlap) process.stderr.write('browsers.test: no overlapping host files were observed during the reload\n');
});
