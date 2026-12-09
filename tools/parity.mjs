#!/usr/bin/env node
// Parity report (TEST-PLAN.md §5, MILESTONES.md M5).
// As a preload (NODE_OPTIONS=--import=tools/parity.mjs with GILLIE_PARITY_LOG=<dir>) it records every MCP tools/call an e2e test sends to `gillie mcp`, with the test's outcome.
// As a script it runs the e2e suite under that preload (or reads --logs <dir>) and writes tests/e2e/out/parity.md; it exits 1 if any CiC tool, computer action or extra lacks a passing e2e test.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(self), '..');
const isCli = process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(self);

function record(dir) {
  const file = path.relative(repoRoot, path.resolve(process.argv[1] ?? '.'));
  if (!file.startsWith('tests/e2e/') || !file.endsWith('.test.mjs')) return;
  const require = createRequire(import.meta.url);
  const cp = require('node:child_process');
  const nt = require('node:test');
  const als = new AsyncLocalStorage();
  const out = path.join(dir, `${randomUUID()}.jsonl`);
  const log = (o) => fs.appendFileSync(out, JSON.stringify({ file, ...o }) + '\n');
  let seq = 0;

  const wrap = (kind, orig) => Object.assign(function (...a) {
    const i = a.findLastIndex((x) => typeof x === 'function');
    // shortcut: callback-style (done) tests stay unrecorded; none exist in tests/e2e, wrap them if one appears
    if (i < 0 || a[i].length > 1) return orig.apply(this, a);
    const fn = a[i];
    const name = kind !== 'test' ? `<${kind}>` : typeof a[0] === 'string' ? a[0] : a[0]?.name ?? fn.name;
    a[i] = function (t) {
      const ctx = { id: ++seq, name, skipped: false };
      for (const m of ['skip', 'todo']) {
        if (typeof t?.[m] !== 'function') continue;
        const orig = t[m];
        t[m] = function (...x) { ctx.skipped = true; return orig.apply(this, x); };
      }
      return als.run(ctx, async () => {
        try {
          const r = await fn.call(this, t);
          log({ type: 'outcome', tid: ctx.id, test: name, status: ctx.skipped ? 'skip' : 'pass' });
          return r;
        } catch (e) {
          log({ type: 'outcome', tid: ctx.id, test: name, status: 'fail' });
          throw e;
        }
      });
    };
    return orig.apply(this, a);
  }, orig);
  nt.test = wrap('test', nt.test);
  nt.it = wrap('test', nt.it);
  for (const k of ['before', 'after', 'beforeEach', 'afterEach']) nt[k] = wrap(k, nt[k]);

  const spawn = cp.spawn;
  let procs = 0;
  cp.spawn = function (cmd, args, ...rest) {
    const proc = spawn.call(this, cmd, args, ...rest);
    if (path.basename(String(cmd)) !== 'gillie' || !Array.isArray(args) || args[0] !== 'mcp') return proc;
    const p = ++procs;
    const open = new Set();
    const write = proc.stdin.write;
    proc.stdin.write = function (chunk, ...x) {
      let m;
      try { m = JSON.parse(String(chunk)); } catch {}
      if (m?.method === 'tools/call') {
        const ctx = als.getStore();
        const a = m.params?.arguments ?? {};
        open.add(m.id);
        log({ type: 'call', tid: ctx?.id ?? null, test: ctx?.name ?? null, proc: p, id: m.id, tool: m.params?.name, action: a.action, trusted: a.trusted });
      }
      return write.call(this, chunk, ...x);
    };
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.method || !open.delete(m.id)) continue;
        log({ type: 'result', proc: p, id: m.id, isError: Boolean(m.error || m.result?.isError) });
      }
    });
    return proc;
  };
  syncBuiltinESMExports();
}

function inventory() {
  const tools = JSON.parse(fs.readFileSync(path.join(repoRoot, 'extension/tools.json'), 'utf8')).tools;
  const names = new Set(tools.map((t) => t.name));
  const md = fs.readFileSync(path.join(repoRoot, 'docs/TOOLS.md'), 'utf8');
  const table = md.slice(md.indexOf('## 5. Parity summary'), md.indexOf('**Totals:**'));
  const cic = [...table.matchAll(/^\| (\d+) \| ([a-z_]+) \| (.*?) \| (.*?) \|(.*?)\|$/gm)].map(([, n, name, impl, parity, notes]) => ({
    n: Number(n), name, impl, notes: notes.trim(),
    status: !names.has(name) ? 'gap' : /degraded/.test(parity) ? 'degraded' : /gap/.test(parity) ? 'gap' : 'supported',
    parity: parity.replace(/\*\*/g, ''),
  }));
  if (cic.length !== 23) throw new Error(`docs/TOOLS.md §5 lists ${cic.length} CiC tools, expected 23`);
  const actions = tools.find((t) => t.name === 'computer').inputSchema.properties.action.enum;
  const cicNames = new Set(cic.map((t) => t.name));
  const extras = tools.map((t) => t.name).filter((n) => !cicNames.has(n) && !n.startsWith('_'));
  return { cic, actions, extras };
}

function aggregate(lines) {
  const outcomes = new Map();
  const results = new Map();
  const calls = [];
  for (const o of lines) {
    if (o.type === 'outcome') outcomes.set(`${o.pid}:${o.tid}`, o);
    else if (o.type === 'result') results.set(`${o.pid}:${o.proc}:${o.id}`, o);
    else if (o.type === 'call') calls.push(o);
  }
  const cover = new Map();
  const add = (key, test, ok) => {
    const c = cover.get(key) ?? { ok: new Set(), errorOnly: new Set() };
    (ok ? c.ok : c.errorOnly).add(test);
    cover.set(key, c);
  };
  let counted = 0;
  for (const c of calls) {
    const out = outcomes.get(`${c.pid}:${c.tid}`);
    if (out?.status !== 'pass' || out.test.startsWith('<')) continue;
    counted++;
    const ok = results.get(`${c.pid}:${c.proc}:${c.id}`)?.isError === false;
    const test = `${path.basename(c.file)} › ${c.test ?? '<module>'}`;
    add(c.tool, test, ok);
    if (c.tool === 'computer' && c.action) add(`computer.${c.action}`, test, ok);
    if (c.tool === 'computer' && c.trusted === true) add('computer[trusted]', test, ok);
  }
  for (const c of cover.values()) for (const t of c.ok) c.errorOnly.delete(t);
  const tests = [...outcomes.values()].filter((o) => !o.test.startsWith('<'));
  return {
    cover, counted,
    passed: tests.filter((o) => o.status === 'pass').length,
    failed: tests.filter((o) => o.status === 'fail').map((o) => `${path.basename(o.file)} › ${o.test}`),
    files: new Set(lines.map((o) => o.file)).size,
  };
}

const MAX_IDS = 6;
const list = (set) => {
  const ids = [...set].sort();
  return ids.length ? ids.slice(0, MAX_IDS).map((t) => `\`${t.replace(/`/g, "'").replace(/\|/g, '\\|')}\``).join('<br>') + (ids.length > MAX_IDS ? `<br>(+${ids.length - MAX_IDS} more)` : '') : '**none**';
};

function render(inv, agg) {
  const covered = (key) => (agg.cover.get(key)?.ok.size ?? 0) > 0;
  const n = (key) => agg.cover.get(key)?.ok.size ?? 0;
  const missing = [
    ...inv.cic.filter((t) => !covered(t.name)).map((t) => t.name),
    ...inv.actions.filter((a) => !covered(`computer.${a}`)).map((a) => `computer.${a}`),
    ...inv.extras.filter((e) => !covered(e)),
  ];
  const errorOnly = (key) => agg.cover.get(key)?.errorOnly.size ? ` (+${agg.cover.get(key).errorOnly.size} passing tests reach it only on error paths)` : '';
  const count = (s) => inv.cic.filter((t) => t.status === s).length;
  const trusted = n('computer[trusted]');
  const rows = [
    '# Gillie parity report',
    '',
    `Generated by \`tools/parity.mjs\` on ${new Date().toISOString()} from ${agg.files} e2e test files: ${agg.passed} passing tests sent ${agg.counted} \`tools/call\` requests to \`gillie mcp\` over stdio. A tool or action counts as covered only when a passing e2e test (not a before/after hook) called it and got a non-error result; Rust and JS unit tests do not count. Status labels come from docs/TOOLS.md §5.`,
    '',
    `**Result: ${missing.length ? 'FAIL' : 'PASS'}**`,
    '',
    `- CiC tools: ${inv.cic.length} (${count('supported')} supported, ${count('degraded')} degraded, ${count('gap')} gaps), ${inv.cic.filter((t) => covered(t.name)).length}/${inv.cic.length} covered`,
    `- \`computer\` actions: ${inv.actions.filter((a) => covered(`computer.${a}`)).length}/${inv.actions.length} covered`,
    `- Extras (${inv.extras.join(', ')}): ${inv.extras.filter(covered).length}/${inv.extras.length} covered`,
    `- \`computer\` with \`trusted:true\` (L1a) succeeded in ${trusted} passing test${trusted === 1 ? '' : 's'}`,
    ...(missing.length ? [`- **Not covered:** ${missing.join(', ')}`] : []),
    ...(agg.failed.length ? [`- Failing tests in this run (not counted for coverage; they fail the e2e gate): ${agg.failed.length}`, ...agg.failed.map((f) => `  - ${f}`)] : []),
    '',
    '## CiC tools',
    '',
    '| # | Tool | Parity | Reason / notes | Passing e2e tests |',
    '|---|---|---|---|---|',
    ...inv.cic.map((t) => `| ${t.n} | \`${t.name}\` | ${t.parity} | ${t.notes || ''} | ${n(t.name)}: ${list(agg.cover.get(t.name)?.ok ?? [])}${errorOnly(t.name)} |`),
    '',
    '## `computer` actions',
    '',
    '| Action | Passing e2e tests |',
    '|---|---|',
    ...inv.actions.map((a) => `| \`${a}\` | ${n(`computer.${a}`)}: ${list(agg.cover.get(`computer.${a}`)?.ok ?? [])}${errorOnly(`computer.${a}`)} |`),
    '',
    '## Extras',
    '',
    '| Tool | Passing e2e tests |',
    '|---|---|',
    ...inv.extras.map((e) => `| \`${e}\` | ${n(e)}: ${list(agg.cover.get(e)?.ok ?? [])}${errorOnly(e)} |`),
    '',
  ];
  return { md: rows.join('\n'), missing };
}

function readLogs(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).flatMap((f) => {
    // pids repeat across the e2e pid namespaces, so the log file is the process key
    const pid = f;
    return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => ({ pid, ...JSON.parse(l) }));
  });
}

function runSuite(dir, files) {
  const env = { ...process.env, GILLIE_PARITY_LOG: dir, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${self}`.trim() };
  const e2e = path.join(repoRoot, 'tests/e2e');
  const all = files.length ? files : fs.readdirSync(e2e).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(e2e, f));
  // same phases as make test-e2e: the harness self-test alone first, perf alone last
  const phases = files.length ? [all] : [
    all.filter((f) => f.endsWith('/harness.test.mjs')),
    all.filter((f) => !/\/(harness|perf)\.test\.mjs$/.test(f)),
    all.filter((f) => f.endsWith('/perf.test.mjs')),
  ];
  let ok = true;
  for (const p of phases.filter((x) => x.length)) {
    const r = spawnSync(process.execPath, ['--test', ...p], { stdio: 'inherit', env, cwd: repoRoot });
    if (r.status !== 0) ok = false;
  }
  return ok;
}

function main(argv) {
  const opt = { logs: null, out: path.join(repoRoot, 'tests/e2e/out/parity.md'), files: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--logs') opt.logs = argv[++i];
    else if (argv[i] === '--out') opt.out = argv[++i];
    else if (argv[i] === '-h' || argv[i] === '--help') {
      process.stdout.write('usage: node tools/parity.mjs [--logs DIR] [--out FILE] [e2e test files...]\n  without --logs: runs the e2e suite (build first: make build xpi) under the recording preload\n');
      return 0;
    } else opt.files.push(path.resolve(argv[i]));
  }
  let suiteOk = true;
  const dir = opt.logs ?? fs.mkdtempSync(path.join(os.tmpdir(), 'parity-log-'));
  if (!opt.logs) suiteOk = runSuite(dir, opt.files);
  const { md, missing } = render(inventory(), aggregate(readLogs(dir)));
  fs.mkdirSync(path.dirname(opt.out), { recursive: true });
  fs.writeFileSync(opt.out, md);
  process.stdout.write(`parity: wrote ${path.relative(repoRoot, opt.out)}${missing.length ? `; not covered: ${missing.join(', ')}` : ''}\nparity: logs in ${dir}\n`);
  return missing.length || !suiteOk ? 1 : 0;
}

if (isCli) process.exit(main(process.argv.slice(2)));
else if (process.env.GILLIE_PARITY_LOG) record(process.env.GILLIE_PARITY_LOG);
