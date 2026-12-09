import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tools = JSON.parse(fs.readFileSync(path.join(repoRoot, 'extension/tools.json'), 'utf8')).tools;

test('parity.mjs counts only non-error calls from passing tests, never hooks or failing tests', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-selftest-'));
  try {
    const lines = [];
    let id = 0;
    const call = (tid, test, tool, action, isError = false) => {
      lines.push({ type: 'call', tid, test, proc: 1, id: ++id, tool, action }, { type: 'result', proc: 1, id, isError });
    };
    const names = tools.map((t) => t.name).filter((n) => !n.startsWith('_'));
    const actions = tools.find((t) => t.name === 'computer').inputSchema.properties.action.enum;
    for (const n of names.filter((n) => !['find', 'gif_creator', 'wait_for'].includes(n))) call(1, 'ok', n);
    for (const a of actions.filter((a) => a !== 'zoom')) call(1, 'ok', 'computer', a);
    call(2, 'fails', 'find');
    call(3, '<before>', 'gif_creator');
    call(1, 'ok', 'wait_for', undefined, true);
    call(1, 'ok', 'computer', 'zoom', true);
    lines.push(
      { type: 'outcome', tid: 1, test: 'ok', status: 'pass' },
      { type: 'outcome', tid: 2, test: 'fails', status: 'fail' },
      { type: 'outcome', tid: 3, test: '<before>', status: 'pass' },
    );
    fs.writeFileSync(path.join(dir, 'a.jsonl'), lines.map((l) => JSON.stringify({ file: 'tests/e2e/x.test.mjs', ...l })).join('\n') + '\n');
    const out = path.join(dir, 'parity.md');
    const r = spawnSync(process.execPath, [path.join(repoRoot, 'tools/parity.mjs'), '--logs', dir, '--out', out], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /not covered: find, gif_creator, computer\.zoom, wait_for\n/);
    const md = fs.readFileSync(out, 'utf8');
    assert.match(md, /\*\*Result: FAIL\*\*/);
    assert.match(md, /17 supported, 6 degraded, 0 gaps\), 21\/23 covered/);
    assert.match(md, /Failing tests in this run .*: 1\n {2}- x\.test\.mjs › fails/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
