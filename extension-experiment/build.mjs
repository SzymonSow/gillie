// Builds the L1a "trusted" flavor (INPUT.md §5): extension/ plus experiment_apis.ffTrusted. Never uploaded to AMO.
// usage: node extension-experiment/build.mjs <out.xpi> [--gecko-tested MIN-MAX]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const FILES = ['schema.json', 'parent.js', 'child.sys.mjs'];
const TRUSTED_JS = 'background/trusted.js';

export function manifestFor(base) {
  const m = structuredClone(base);
  const patch = JSON.parse(fs.readFileSync(path.join(here, 'manifest.patch.json'), 'utf8'));
  Object.assign(m, patch);
  const s = m.background.scripts;
  if (!s.includes(TRUSTED_JS)) s.splice(s.indexOf('background/tools.js'), 0, TRUSTED_JS);
  return m;
}

// geckoTested: [min, max] to replace the tested range, for the suite's simulated unknown-Gecko run
function stage(dir, { geckoTested } = {}) {
  fs.cpSync(path.join(repo, 'extension'), dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'experiment'));
  for (const f of FILES) fs.copyFileSync(path.join(here, f), path.join(dir, 'experiment', f));
  if (geckoTested) {
    const p = path.join(dir, 'experiment/parent.js');
    const src = fs.readFileSync(p, 'utf8');
    const out = src.replace(/^const GECKO_TESTED = \[\d+, \d+\];$/m, `const GECKO_TESTED = [${geckoTested[0]}, ${geckoTested[1]}];`);
    if (out === src) throw new Error('GECKO_TESTED not found in parent.js');
    fs.writeFileSync(p, out);
  }
  const base = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifestFor(base), null, 2));
  return dir;
}

export function build(out, opts) {
  const dest = path.resolve(out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // staged next to the output, never under /tmp/gillie-* (a live host's runtime dir may live there)
  const dir = fs.mkdtempSync(path.join(path.dirname(dest), '.trusted-stage-'));
  try {
    stage(path.join(dir, 'x'), opts);
    fs.rmSync(dest, { force: true });
    const r = spawnSync('zip', ['-qrX', dest, '.'], { cwd: path.join(dir, 'x') });
    if (r.status !== 0) throw new Error(`zip failed: ${r.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [out, flag, range] = process.argv.slice(2);
  if (!out) throw new Error('usage: build.mjs <out.xpi> [--gecko-tested MIN-MAX]');
  build(out, flag === '--gecko-tested' ? { geckoTested: range.split('-').map(Number) } : {});
}
