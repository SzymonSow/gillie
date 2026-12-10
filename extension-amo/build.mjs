// Builds the AMO flavor (docs/AMO.md): extension/ with the manifest changes below, zipped reproducibly.
// usage: node extension-amo/build.mjs <out.xpi>
//        node extension-amo/build.mjs --source <out.zip>   the source-submission archive for AMO reviewers
//        node extension-amo/build.mjs --check-repro <xpi> <source.zip>   rebuilds from the unpacked archive and compares sha256
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);

// fixed, so a rebuild from the source archive gives the same bytes; zip stores DOS local time, hence TZ=UTC below
const EPOCH = Number(process.env.SOURCE_DATE_EPOCH ?? Date.UTC(2026, 0, 1) / 1000);

// what a reviewer needs to rebuild and check dist/<id>-amo.xpi (docs/AMO.md "Source submission")
const SOURCE_PATHS = ['extension', 'extension-amo', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'src', 'tests/mcp_end_to_end.rs', 'tools/vendor.mjs', 'tools/amo-lint.sh', 'tools/amo-lint', 'Makefile', 'product.json', 'LICENSE', 'README.md', 'docs/AMO.md'];

// Desktop data-collection categories (https://mzl.la/firefox-builtin-data-consent); rationale in docs/AMO.md
const DATA_COLLECTION = { required: ['websiteContent', 'browsingActivity', 'websiteActivity'] };

export function manifestFor(base) {
  const m = structuredClone(base);
  const gecko = m.browser_specific_settings.gecko;
  gecko.strict_min_version = '153.0';
  gecko.data_collection_permissions = DATA_COLLECTION;
  // AMO policy reserves userScripts for user-script managers (DECISIONS.md ADR-16)
  const opt = (m.optional_permissions ?? []).filter((p) => p !== 'userScripts');
  if (opt.length) m.optional_permissions = opt;
  else delete m.optional_permissions;
  if (m.experiment_apis) throw new Error('the AMO flavor must not carry experiment_apis');
  return m;
}

function walk(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(dir, path.posix.join(rel, e.name)) : e.isFile() ? [path.posix.join(rel, e.name)] : []));
}

// same input files give the same bytes: sorted names, no directory entries or extra fields, fixed mtime and mode
export function zipDir(dir, out, files = walk(dir).sort()) {
  for (const f of files) {
    const p = path.join(dir, f);
    fs.chmodSync(p, fs.statSync(p).mode & 0o111 ? 0o755 : 0o644);
    fs.utimesSync(p, EPOCH, EPOCH);
  }
  const dest = path.resolve(out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.rmSync(dest, { force: true });
  const r = spawnSync('zip', ['-qXD', dest, '-@'], { cwd: dir, input: files.join('\n') + '\n', env: { ...process.env, TZ: 'UTC' } });
  if (r.status !== 0) throw new Error(`zip failed: ${r.stderr}`);
  return out;
}

function staged(out, fill) {
  const dest = path.resolve(out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // staged next to the output, never under /tmp (a live host's runtime dir may live there)
  const dir = fs.mkdtempSync(path.join(path.dirname(dest), '.amo-stage-'));
  try {
    const x = path.join(dir, 'x');
    const files = fill(x);
    return zipDir(x, dest, files);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const inGit = () => spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8' }).stdout?.trim() === fs.realpathSync(repo);

// tracked plus untracked-but-not-ignored files, read from the working tree, so .gitignore keeps dist/, .tools/ and editor junk out
function sourceFiles(paths = SOURCE_PATHS) {
  const r = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...paths], { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return [...new Set(r.stdout.split('\0').filter(Boolean))].filter((f) => fs.existsSync(path.join(repo, f))).sort();
}

// the xpi takes the same file list as the source archive; an unpacked archive has no .git and holds only those files
export function build(out) {
  return staged(out, (x) => {
    const files = inGit() ? sourceFiles(['extension']).map((f) => f.slice('extension/'.length)) : walk(path.join(repo, 'extension')).sort();
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(x, f)), { recursive: true });
      fs.copyFileSync(path.join(repo, 'extension', f), path.join(x, f));
    }
    const mp = path.join(x, 'manifest.json');
    fs.writeFileSync(mp, JSON.stringify(manifestFor(JSON.parse(fs.readFileSync(mp, 'utf8'))), null, 2) + '\n');
    return files;
  });
}

export function sourceZip(out) {
  return staged(out, (x) => {
    const files = sourceFiles();
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(x, f)), { recursive: true });
      fs.copyFileSync(path.join(repo, f), path.join(x, f));
    }
    for (const need of ['extension/manifest.json', 'extension-amo/build.mjs', 'tools/vendor.mjs', 'docs/AMO.md', 'Cargo.toml', 'Cargo.lock', 'src/main.rs'])
      if (!files.includes(need)) throw new Error(`source archive would miss ${need}`);
    return files;
  });
}

const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// what a reviewer does with the archive (docs/AMO.md section 2), minus the networked vendor check
export function checkRepro(xpi, zip) {
  const dir = fs.mkdtempSync(path.join(path.dirname(path.resolve(xpi)), '.amo-repro-'));
  try {
    const u = spawnSync('unzip', ['-q', path.resolve(zip), '-d', dir], { encoding: 'utf8' });
    if (u.status !== 0) throw new Error(`unzip failed: ${u.stderr}`);
    const b = spawnSync(process.execPath, ['extension-amo/build.mjs', 'rebuilt.xpi'], { cwd: dir, encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`rebuild from the source archive failed: ${b.stderr}`);
    const [want, got] = [sha(xpi), sha(path.join(dir, 'rebuilt.xpi'))];
    if (want !== got) throw new Error(`${xpi} (${want}) is not what its source archive rebuilds (${got})`);
    return want;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === '--check-repro') {
    console.log(`amo-repro: ${args[1]} sha256 ${checkRepro(args[1], args[2])} rebuilt from ${args[2]}`);
    process.exit(0);
  }
  const source = args[0] === '--source';
  const out = source ? args[1] : args[0];
  if (!out) throw new Error('usage: build.mjs <out.xpi> | build.mjs --source <out.zip>');
  (source ? sourceZip : build)(out);
}
