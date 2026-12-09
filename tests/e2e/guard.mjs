import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const realHome = os.userInfo().homedir;
export const namespaced = process.env.GILLIE_E2E_NS === '1';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PROTECTED = ['.mozilla', '.config/firedragon', '.claude', '.claude.json'];

export const systemNmDirs = () => [...new Set(['/usr/lib/mozilla/native-messaging-hosts', '/usr/lib64/mozilla/native-messaging-hosts']
  .filter((p) => fs.existsSync(p)).map((p) => fs.realpathSync(p)))];

// The namespace replaces the whole home with an empty tmpfs and binds back only what the suite needs:
// a bind mount over ~/.claude.json alone is silently bypassed once Claude Code atomically renames a new file over it (S18).
export function keptHomePaths() {
  const home = fs.realpathSync(realHome);
  const candidates = [
    repoRoot,
    process.env.CARGO_HOME || path.join(realHome, '.cargo'),
    process.env.RUSTUP_HOME || path.join(realHome, '.rustup'),
    path.dirname(path.dirname(process.execPath)),
    process.env.GILLIE_FIREFOX && path.dirname(process.env.GILLIE_FIREFOX),
  ];
  const rel = candidates.filter((p) => p && fs.existsSync(p)).map((p) => path.relative(home, fs.realpathSync(p)))
    .filter((r) => r && !r.startsWith('..') && !path.isAbsolute(r));
  for (const r of rel) {
    if (PROTECTED.some((p) => r === p || r.startsWith(p + path.sep) || p.startsWith(r + path.sep))) throw new Error(`refusing to expose ~/${r} inside the e2e namespace`);
  }
  return { home, rel: [...new Set(rel)] };
}

export function isForbiddenRoot(dir) {
  const real = fs.realpathSync(dir);
  return ['.mozilla', '.config/firedragon', '.claude'].some((p) => {
    const bad = path.join(realHome, p);
    return real === bad || real.startsWith(bad + path.sep);
  });
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function readMcpServers(home) {
  const file = path.join(home, '.claude.json');
  for (let i = 0; ; i++) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    try { return JSON.stringify(JSON.parse(text).mcpServers ?? null); } catch (e) {
      // Claude Code rewrites this file constantly; a torn read is retried, not reported.
      if (i === 9) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

export function snapshot(home = realHome) {
  const nm = path.join(home, '.mozilla/native-messaging-hosts');
  const listing = fs.existsSync(nm)
    ? fs.readdirSync(nm).sort().map((name) => {
        const p = path.join(nm, name);
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) return `${name} -> ${fs.readlinkSync(p)}`;
        return `${name} ${st.isFile() ? sha256(fs.readFileSync(p)) : 'dir'}`;
      })
    : null;
  return { nativeMessagingHosts: JSON.stringify(listing), mcpServers: readMcpServers(home) };
}

export function postCheck(before, home = realHome) {
  const after = snapshot(home);
  const diffs = Object.keys(before).filter((k) => before[k] !== after[k]);
  return diffs.length ? `Gillie e2e post-check FAILED: real ${diffs.join(', ')} changed during the run\n` : null;
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// rmdir, never a recursive rm: the stage dir is where the real home was bind-mounted.
const rmdirQuiet = (dir) => { try { if (dir) fs.rmdirSync(dir); } catch {} };

function userNsWorks() {
  return spawnSync('unshare', ['--user', '--map-root-user', '--mount', 'true'], { stdio: 'ignore' }).status === 0;
}

export function isolate() {
  if (namespaced) {
    // fd 3 is a pipe whose other end only the outer process holds: EOF means it died, and exiting PID 1 tears down the pid namespace with every browser in it
    const watchdog = new net.Socket({ fd: 3, readable: true, writable: false });
    watchdog.on('end', () => process.exit(1)).on('error', () => process.exit(1)).resume().unref();
    process.on('exit', () => rmdirQuiet(process.env.GILLIE_E2E_STAGE));
    return;
  }
  const before = snapshot();
  if (process.env.GILLIE_E2E_NO_NS === '1') {
    if (process.env.GILLIE_E2E_OFFLINE === '1') throw new Error('GILLIE_E2E_OFFLINE=1 needs the namespace; it cannot be combined with GILLIE_E2E_NO_NS=1');
    process.on('exit', () => {
      const err = postCheck(before);
      if (err) { process.stderr.write(err); process.exitCode = 1; }
    });
    return;
  }
  if (!userNsWorks()) {
    throw new Error('user+mount namespaces are unavailable (spike S18); set GILLIE_E2E_NO_NS=1 to run with the narrow post-check only');
  }
  const offline = process.env.GILLIE_E2E_OFFLINE === '1';
  const { home, rel } = keptHomePaths();
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gillie-e2e-ns-'));
  const uid = process.getuid(), gid = process.getgid();
  const script = [
    `mount --rbind ${q(home)} ${q(stage)}`,
    `mount -t tmpfs -o mode=0755 gillie-e2e ${q(home)}`,
    ...rel.map((r) => `mkdir -p ${q(path.join(home, r))} && mount --rbind ${q(path.join(stage, r))} ${q(path.join(home, r))}`),
    `umount -l ${q(stage)}`,
    ...systemNmDirs().map((d) => `mount -t tmpfs -o mode=0755 gillie-e2e ${q(d)}`),
    ...(offline ? ['ip link set lo up'] : []),
    `exec unshare --user --map-user=${uid} --map-group=${gid} -- "$@"`,
  ].join(' && ');
  let r;
  try {
    r = spawnSync('unshare', [
      '--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child', '--mount-proc',
      ...(offline ? ['--net'] : []),
      '--', '/bin/sh', '-c', script, 'sh', process.execPath, ...process.execArgv, ...process.argv.slice(1),
    ], { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: { ...process.env, GILLIE_E2E_NS: '1', GILLIE_E2E_STAGE: stage } });
  } finally {
    rmdirQuiet(stage);
  }
  const err = postCheck(before);
  if (err) { process.stderr.write(err); process.exit(1); }
  process.exit(r.status ?? 1);
}
