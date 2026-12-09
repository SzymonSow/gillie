import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolate, isForbiddenRoot, namespaced, realHome, repoRoot } from './guard.mjs';
import { connectBidi } from './bidi.mjs';
import { startServer } from './server.mjs';

isolate();

export { namespaced, realHome, repoRoot };
// S2 fallback: the system native-messaging dir may be written only inside the namespace, where it is a tmpfs.
export const systemNmDirAllowed = namespaced;
// set but empty or not executable is an error, never a silent fallback to FireDragon (a failed fetch-firefox.mjs looks like that)
export const browserPath = (() => {
  const v = process.env.GILLIE_FIREFOX;
  if (v === undefined) return '/usr/lib/firedragon/firedragon';
  try {
    fs.accessSync(v, fs.constants.X_OK);
  } catch {
    throw new Error(`GILLIE_FIREFOX=${JSON.stringify(v)} is not an executable browser`);
  }
  return v;
})();
// stock release builds (MOZ_REQUIRE_SIGNING) refuse unsigned non-temporary installs and experiment APIs (the L1a flavor);
// false when omni.ja cannot be read, so an unknown browser fails those tests instead of skipping them
export const requiresSigning = (() => {
  const r = spawnSync('unzip', ['-p', path.join(path.dirname(fs.realpathSync(browserPath)), 'omni.ja'), 'modules/AppConstants.sys.mjs'], { encoding: 'utf8', maxBuffer: 1 << 24 });
  return /^\s*MOZ_REQUIRE_SIGNING:\s*true,/m.test(r.stdout ?? '');
})();
export const TEST_EXTENSION_ID = 'gillie@gillie';
export const gillieBin = path.join(repoRoot, 'target/debug/gillie');
export const extensionDir = path.join(repoRoot, 'extension');

const userPrefs = (root) => ({
  'remote.prefs.recommended': false,
  'xpinstall.signatures.required': false,
  'browser.download.useDownloadDir': true,
  'browser.download.dir': path.join(root, 'dl'),
  'browser.download.folderList': 2,
  'browser.shell.checkDefaultBrowser': false,
  'browser.aboutwelcome.enabled': false,
  // stock Firefox: the first-run terms-of-use spotlight is window-modal and blocks every tab switch; FireDragon has none
  'browser.preonboarding.enabled': false,
  'termsofuse.bypassNotification': true,
  'browser.startup.page': 0,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.enabled': false,
  'app.update.auto': false,
  'network.captive-portal-service.enabled': false,
  'extensions.background.idle.timeout': 1000,
  'extensions.experiments.enabled': true,
  // parallel e2e files each launch a browser; the fixed default 2828 would collide
  'marionette.port': 0,
});

const liveRoots = new Set();
const liveGroups = new Set();
// detached browsers never see the terminal's SIGINT; outside the pid namespace (GILLIE_E2E_NO_NS=1) nothing else would reap them
process.on('exit', () => {
  for (const pid of liveGroups) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
  if (process.env.GILLIE_E2E_KEEP !== '1') for (const r of liveRoots) fs.rmSync(r, { recursive: true, force: true });
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(128 + os.constants.signals[sig]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms, proc, logFile) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`browser exited (${proc.exitCode ?? proc.signalCode}) before ${what}\n${fs.readFileSync(logFile, 'utf8')}`);
    }
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}\n${fs.readFileSync(logFile, 'utf8')}`);
    await sleep(100);
  }
}

const readIf = (file, parse) => { try { return parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

const alive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };

export function launchBrowser(env, profile, logFile) {
  const logFd = fs.openSync(logFile, 'a');
  const proc = spawn(browserPath, [
    ...(env.WAYLAND_DISPLAY ? [] : ['--headless']), '--no-remote', '--new-instance', '--profile', profile,
    '--remote-debugging-port=0', '--marionette', '--window-size=1280,800',
  ], { env, detached: true, stdio: ['ignore', logFd, logFd] });
  fs.closeSync(logFd);
  liveGroups.add(proc.pid);
  // a dead, emptied group's id can be reused by an unrelated process; never SIGKILL it on exit
  proc.on('exit', () => { if (!alive(proc.pid)) liveGroups.delete(proc.pid); });
  return proc;
}

export async function killGroup(proc) {
  if (!proc?.pid) return;
  if (!alive(proc.pid)) { liveGroups.delete(proc.pid); return; }
  process.kill(-proc.pid, 'SIGTERM');
  for (let i = 0; i < 50 && alive(proc.pid); i++) await sleep(100);
  if (alive(proc.pid)) process.kill(-proc.pid, 'SIGKILL');
  for (let i = 0; i < 50 && alive(proc.pid); i++) await sleep(100);
  liveGroups.delete(proc.pid);
}

export async function startHarness({ prefs = {}, bidiSession = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gillie-e2e-'));
  if (isForbiddenRoot(root) || root === realHome) throw new Error(`refusing temp root ${root}`);
  liveRoots.add(root);
  const dirs = { profile: 'profile', run: 'run', tmp: 'tmp', dl: 'dl', config: '.config', cache: '.cache', state: '.local/state', nm: '.mozilla/native-messaging-hosts' };
  for (const k of Object.keys(dirs)) {
    dirs[k] = path.join(root, dirs[k]);
    fs.mkdirSync(dirs[k], { recursive: true, mode: 0o700 });
  }

  // written here, not via `install --no-claude`, so the host runs target/debug/gillie in place (tests match /proc/<pid>/exe)
  fs.writeFileSync(path.join(dirs.nm, 'gillie.json'), JSON.stringify({
    name: 'gillie', description: 'Gillie native host (e2e)', path: gillieBin, type: 'stdio', allowed_extensions: [TEST_EXTENSION_ID],
  }));

  const secret = randomBytes(16).toString('hex');
  const testConfig = path.join(root, 'test_config.json');
  fs.writeFileSync(testConfig, JSON.stringify({
    run_secret: secret, auto_approve: ['127.0.0.1', 'localhost'], approval_timeout_ms: 3000, ax_probe: true,
  }), { mode: 0o600 });

  const env = {
    ...process.env,
    HOME: root,
    XDG_RUNTIME_DIR: dirs.run,
    // the host's fallback runtime dir is $TMPDIR/gillie-$UID; the real /tmp one may hold the user's live host
    TMPDIR: dirs.tmp,
    XDG_CONFIG_HOME: dirs.config,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    GILLIE_TEST_CONFIG: testConfig,
    GILLIE_TEST_SECRET: secret,
    // Gecko 161 refuses Marionette chrome context without it; the self-test reads prefs there
    MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
  };
  // keep the test browser away from the user's session bus and compositor
  for (const k of ['DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY', 'GILLIE_E2E_NS', 'GILLIE_E2E_STAGE', 'GILLIE_E2E_WAYLAND_DISPLAY']) delete env[k];
  // TEST-PLAN §4.5 headed run: only the private nested compositor of tools/e2e-headed.sh, never the user's own session socket
  const headed = process.env.GILLIE_E2E_WAYLAND_DISPLAY;
  if (headed) {
    if (!path.isAbsolute(headed) || headed.startsWith('/run/user/') || !path.basename(headed).startsWith('ffa-e2e')) throw new Error(`refusing GILLIE_E2E_WAYLAND_DISPLAY=${headed}: not a private ffa-e2e compositor socket`);
    Object.assign(env, { WAYLAND_DISPLAY: headed, MOZ_ENABLE_WAYLAND: '1' });
  }
  if (env.HOME === realHome) throw new Error('refusing to run with the real HOME');

  fs.writeFileSync(path.join(dirs.profile, 'user.js'),
    Object.entries({ ...userPrefs(root), ...prefs }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));

  const server = await startServer();
  const logFile = path.join(root, 'browser.log');
  const proc = launchBrowser(env, dirs.profile, logFile);

  const h = { root, env, dirs, testConfig, secret, server, proc, logFile, bidi: null, context: null, marionettePort: null, bidiUrl: null };
  // Gecko allows one WebDriver session at a time: a Marionette session must be deleted before this runs.
  h.openBidi = async () => {
    h.bidi = await connectBidi(h.bidiUrl);
    await h.bidi.newSession();
    h.context = (await h.bidi.contexts())[0].context;
    return h.bidi;
  };
  h.close = async () => {
    if (h.bidi) {
      await Promise.race([h.bidi.endSession().catch(() => {}), sleep(2000)]);
      h.bidi.close();
    }
    await killGroup(proc);
    await server.close();
    if (process.env.GILLIE_E2E_KEEP === '1') process.stderr.write(`Gillie e2e: kept ${root}\n`);
    else fs.rmSync(root, { recursive: true, force: true });
    liveRoots.delete(root);
  };

  try {
    const srv = await waitFor(() => readIf(path.join(dirs.profile, 'WebDriverBiDiServer.json'), JSON.parse), 'WebDriverBiDiServer.json', 30000, proc, logFile);
    h.bidiUrl = `ws://${srv.ws_host}:${srv.ws_port}/session`;
    h.marionettePort = await waitFor(() => readIf(path.join(dirs.profile, 'MarionetteActivePort'), Number), 'MarionetteActivePort', 30000, proc, logFile);
    if (bidiSession) await h.openBidi();
  } catch (e) {
    await h.close();
    throw e;
  }
  return h;
}
