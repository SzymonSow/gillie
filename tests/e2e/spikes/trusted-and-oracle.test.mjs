import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness, launchBrowser, killGroup } from '../harness.mjs';
import { connectMarionette } from '../marionette.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const experimentSrc = path.join(here, 'fixtures/trusted-and-oracle/experiment');
const SITE = '/spikes/trusted-and-oracle';
const EXP_ID = 'ffa-spike-experiment@gillie';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

async function poll(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

// The experiment's background long-polls this server: BiDi cannot evaluate in extension background pages.
async function startCommandServer() {
  const hellos = [], queue = [], waiting = [], pending = new Map();
  let seq = 0;
  const srv = createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    let body = '';
    for await (const c of req) body += c;
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/hello') { hellos.push(JSON.parse(body)); res.end(); return; }
    if (p === '/result') { const r = JSON.parse(body); pending.get(r.id)?.(r); pending.delete(r.id); res.end(); return; }
    if (p === '/next') { const c = queue.shift(); if (c) res.end(JSON.stringify(c)); else waiting.push(res); return; }
    res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    hellos,
    async cmd(name, args = {}) {
      const c = { id: ++seq, cmd: name, args };
      const r = await new Promise((resolve, reject) => {
        const t = setTimeout(() => { pending.delete(c.id); reject(new Error(`command ${name} timed out`)); }, 15000);
        pending.set(c.id, (v) => { clearTimeout(t); resolve(v); });
        let w;
        while ((w = waiting.shift()) && w.destroyed);
        if (w) w.end(JSON.stringify(c)); else queue.push(c);
      });
      if (!r.ok) throw new Error(`${name}: ${r.error}`);
      return r.value;
    },
    close() { srv.closeAllConnections(); return new Promise((r) => srv.close(r)); },
  };
}

function buildExperimentXpi(dir, serverUrl) {
  const stage = path.join(dir, 'experiment-src');
  fs.cpSync(experimentSrc, stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'config.json'), JSON.stringify({ server: serverUrl }));
  const xpi = path.join(dir, 'ffa-spike-experiment.xpi');
  const r = spawnSync('zip', ['-qrX', xpi, '.'], { cwd: stage });
  assert.equal(r.status, 0, `zip failed: ${r.stderr}`);
  return xpi;
}

// shortcut: local restart helper because the harness cannot relaunch on the same profile; move into harness.mjs if M1 needs restarts.
async function relaunch(h) {
  for (const f of ['WebDriverBiDiServer.json', 'MarionetteActivePort']) fs.rmSync(path.join(h.dirs.profile, f), { force: true });
  const proc = launchBrowser(h.env, h.dirs.profile, h.logFile);
  const srv = await poll(() => { try { return JSON.parse(fs.readFileSync(path.join(h.dirs.profile, 'WebDriverBiDiServer.json'), 'utf8')); } catch { return null; } }, 'BiDi server after relaunch', 30000);
  h.bidiUrl = `ws://${srv.ws_host}:${srv.ws_port}/session`;
  return proc;
}

describe('S7: unsigned WebExtension Experiment + EventUtils in a JSWindowActor', () => {
  let h, cmds, relaunched, addonState, beforeRestartHellos;
  before(async () => {
    cmds = await startCommandServer();
    h = await startHarness({ bidiSession: false, prefs: { 'extensions.background.idle.timeout': 3600000 } });
    const xpi = buildExperimentXpi(h.root, cmds.url);
    const m = await connectMarionette(h.marionettePort);
    try {
      await m.newSession();
      assert.equal((await m.send('Addon:Install', { path: xpi, temporary: false })).value, EXP_ID);
      await poll(() => cmds.hellos.length >= 1, 'hello from the experiment background before restart');
      await m.setContext('chrome');
      addonState = await m.execute(`
        const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
        return AddonManager.getAddonByID(arguments[0]).then((a) => ({
          temporarilyInstalled: a.temporarilyInstalled, isActive: a.isActive, signedState: a.signedState,
          signaturesRequired: Services.prefs.getBoolPref('xpinstall.signatures.required'),
          experimentsEnabled: Services.prefs.getBoolPref('extensions.experiments.enabled'),
        }));`, [EXP_ID]);
      beforeRestartHellos = cmds.hellos.length;
      await m.send('Marionette:Quit', { flags: ['eAttemptQuit'] }).catch(() => {});
    } finally {
      m.close();
    }
    await poll(() => h.proc.exitCode !== null || h.proc.signalCode !== null, 'browser exit after quit', 20000);
    relaunched = await relaunch(h);
    await h.openBidi();
  });
  after(async () => {
    if (h?.bidi) { await Promise.race([h.bidi.endSession().catch(() => {}), sleep(2000)]); h.bidi.close(); h.bidi = null; }
    await killGroup(relaunched);
    await h?.close();
    await cmds?.close();
  });

  test('installs as a permanent (non-temporary) unsigned add-on and its experiment API is exposed', (t) => {
    t.diagnostic(JSON.stringify({ addonState, hello: cmds.hellos[0] }));
    assert.equal(addonState.temporarilyInstalled, false);
    assert.equal(addonState.isActive, true);
    assert.equal(addonState.signaturesRequired, false);
    assert.equal(addonState.experimentsEnabled, true);
    assert.equal(cmds.hellos[0].experiment, 'object');
  });

  test('survives a browser restart on the same profile with the experiment still available', async () => {
    const hello = await poll(() => cmds.hellos.length > beforeRestartHellos && cmds.hellos.at(-1), 'hello after restart', 20000);
    assert.equal(hello.experiment, 'object');
  });

  async function openTarget(tag, background) {
    const ctx = await h.bidi.createTab({ background });
    const frame = `${h.server.b}${SITE}/frame.html`;
    await h.bidi.navigate(ctx, `${h.server.a}${SITE}/trusted.html?tag=${tag}&frame=${encodeURIComponent(frame)}`);
    await poll(() => h.bidi.evaluate(ctx, 'window.__frameLoaded === true'), 'iframe load');
    const tabId = await poll(() => cmds.cmd('tabId', { tag }), `tabId for ${tag}`);
    const frames = await cmds.cmd('frames', { tabId });
    const child = frames.find((f) => f.url.includes('/frame.html'));
    assert.ok(child, JSON.stringify(frames));
    const tree = await h.bidi.contexts();
    const childCtx = tree.find((c) => c.context === ctx).children[0].context;
    return { ctx, tabId, childFrameId: child.frameId, childCtx };
  }

  const trustedOf = (log, type, target) => log.filter((e) => e.type === type && e.target === target).map((e) => e.trusted);

  test('EventUtils click and sendString in a hidden background tab are isTrusted=true', async (t) => {
    const { ctx, tabId } = await openTarget('bg', true);
    assert.equal(await h.bidi.evaluate(ctx, 'document.visibilityState'), 'hidden');
    const r = await cmds.cmd('mouse', { tabId, frameId: 0, type: 'click', x: 80, y: 40 });
    const hover = await h.bidi.evaluate(ctx, "document.getElementById('btn').matches(':hover')");
    await cmds.cmd('mouse', { tabId, frameId: 0, type: 'click', x: 120, y: 95 });
    await cmds.cmd('text', { tabId, frameId: 0, text: 'hi' });
    const log = await h.bidi.evaluate(ctx, 'window.__log');
    const value = await h.bidi.evaluate(ctx, "document.getElementById('inp').value");
    t.diagnostic(JSON.stringify({ r, hover, value, types: log.map((e) => `${e.type}:${e.target}:${e.trusted}`) }));
    assert.equal(r.visibility, 'hidden');
    assert.deepEqual(trustedOf(log, 'mousedown', 'btn'), [true]);
    assert.deepEqual(trustedOf(log, 'click', 'btn'), [true]);
    assert.deepEqual(trustedOf(log, 'pointerdown', 'btn'), [true]);
    assert.equal(hover, true);
    assert.deepEqual(trustedOf(log, 'keydown', 'inp'), [true, true]);
    assert.deepEqual(trustedOf(log, 'input', 'inp'), [true, true]);
    assert.equal(value, 'hi');
  });

  test('EventUtils click in a cross-site out-of-process iframe (frame-local coordinates) is isTrusted=true', async (t) => {
    const { tabId, childFrameId, childCtx } = await openTarget('oop', true);
    const r = await cmds.cmd('mouse', { tabId, frameId: childFrameId, type: 'click', x: 70, y: 30 });
    const log = await h.bidi.evaluate(childCtx, 'window.__log');
    t.diagnostic(JSON.stringify({ r, types: log.map((e) => `${e.type}:${e.target}:${e.trusted}`) }));
    assert.notEqual(r.osPid, r.topOsPid, 'iframe runs in a different content process (Fission)');
    assert.deepEqual(trustedOf(log, 'click', 'fbtn'), [true]);
  });

  test('the parent refuses a live frameId that belongs to another tab', async () => {
    const a = await openTarget('scope-a', true);
    const b = await openTarget('scope-b', true);
    await assert.rejects(cmds.cmd('mouse', { tabId: a.tabId, frameId: b.childFrameId, type: 'click', x: 70, y: 30 }), /not in tab/);
    const log = await h.bidi.evaluate(b.childCtx, 'window.__log');
    assert.deepEqual(log.filter((e) => e.type === 'click'), []);
    // positive control: the same frameId is accepted with its own tabId, so the refusal above is about scope, not a dead id
    await cmds.cmd('mouse', { tabId: b.tabId, frameId: b.childFrameId, type: 'click', x: 70, y: 30 });
    assert.deepEqual(trustedOf(await h.bidi.evaluate(b.childCtx, 'window.__log'), 'click', 'fbtn'), [true]);
  });
});

describe('S9: Marionette GetComputedRole/GetComputedLabel headless in a temp profile', () => {
  let h, m, caps;
  before(async () => {
    h = await startHarness({ bidiSession: false });
    m = await connectMarionette(h.marionettePort);
    caps = (await m.newSession()).capabilities;
    await m.send('WebDriver:Navigate', { url: `${h.server.a}${SITE}/ax.html` });
  });
  after(async () => {
    await m?.deleteSession().catch(() => {});
    m?.close();
    await h?.close();
  });

  const CASES = [
    ['#save', 'button', 'Save'],
    ['#close', 'button', 'Close dialog'],
    ['#docs', 'link', 'Read the docs'],
    ['h1', 'heading', 'Account settings'],
    ['#name', 'textbox', 'Full name'],
    ['#mail', 'textbox', 'Email address'],
    ['#sub', 'checkbox', 'Subscribe to news'],
    ['#logo', 'image', 'Company logo'],
    // measured: Gecko drops a broken img with alt to generic, an AX allowlist candidate
    ['#broken', 'generic', 'Broken logo'],
    ['nav', 'navigation', 'Main'],
    ['#tabs [role=tab]', 'tab', 'General'],
    ['ul', 'list', ''],
    ['#plain', 'generic', ''],
  ];

  test('computed role and label match the expected table', async (t) => {
    const got = [];
    const t0 = performance.now();
    for (const [sel] of CASES) {
      const id = (await m.send('WebDriver:FindElement', { using: 'css selector', value: sel })).value[ELEMENT];
      const role = (await m.send('WebDriver:GetComputedRole', { id })).value;
      const label = (await m.send('WebDriver:GetComputedLabel', { id })).value;
      got.push([sel, role, label]);
    }
    t.diagnostic(JSON.stringify({ browser: `${caps.browserName} ${caps.browserVersion}`, headless: caps['moz:headless'], msPerElement: +((performance.now() - t0) / CASES.length).toFixed(1), got }));
    assert.equal(caps['moz:headless'], true);
    assert.deepEqual(got, CASES);
  });
});
