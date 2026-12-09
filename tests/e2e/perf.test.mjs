import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startM1, openMcp, agentTab, refs, jpegSize, hostPid, poll, uniq, CI } from './m1_helpers.mjs';
import { startHarness, extensionDir, gillieBin } from './harness.mjs';
import { spawnMcp } from './mcp_client.mjs';

// ARCHITECTURE.md §8, every row: [p50, p95] (p95 null where §8 has one bound), asserted at the CI factor on MCP wall time
// with every agent tab hidden, offline. "interactive" is the default call (viewport scope), whose output does not grow with
// the page; the scope:"page" rows walk and print the whole page and are held to the filter:"all" target of their size, as is a
// page with one child frame (frame composition path).
const TARGET = {
  'ipc __noop': [3, 15],
  'screenshot': [120, 250],
  '1k interactive': [15, 30], '1k all': [25, 50], '1k interactive page': [25, 50],
  '5k interactive': [80, 150], '5k all': [120, 200], '5k interactive page': [120, 200], '5k all +frame': [120, 200],
  '20k interactive': [300, 500], '20k all': [450, 800], '20k interactive page': [450, 800],
  '50k all (hard deadline)': [1500, null],
  'get_page_text 20k': [2500, null], 'get_page_text 50k': [2500, null],
  'click effect': [60, 150],
  'click no effect': [280, 320],
  'type 50 chars': [100, 200],
  'navigate overhead': [30, 60],
  'first call after start': [1000, null], 'first page call after start': [1000, null],
  'host RSS MB': [10, null],
};
const ROWS = [
  [1000, 'interactive', { filter: 'interactive' }], [1000, 'all', { filter: 'all' }], [1000, 'interactive page', { filter: 'interactive', scope: 'page' }],
  [5000, 'interactive', { filter: 'interactive' }], [5000, 'all', { filter: 'all' }], [5000, 'interactive page', { filter: 'interactive', scope: 'page' }],
  ['5000f', 'all +frame', { filter: 'all' }],
  [20000, 'interactive', { filter: 'interactive' }], [20000, 'all', { filter: 'all' }], [20000, 'interactive page', { filter: 'interactive', scope: 'page' }],
];
const WARMUP = 3;
const N = 20;
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out', 'perf.json');

let h, c, act, nav;
const tabs = {};
const results = {};
let worlds = null;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  for (const n of [1000, 5000, 20000, 50000]) tabs[n] = await agentTab(h, c, `${h.server.a}/m2/perf.html?n=${n}`);
  tabs['5000f'] = await agentTab(h, c, `${h.server.a}/m2/perf.html?n=5000&frame=1`);
  act = await agentTab(h, c, `${h.server.a}/m5/perf/act.html`);
  nav = await agentTab(h, c, `${h.server.a}/m5/perf/act.html?nav`);
});
after(async () => {
  if (Object.keys(results).length) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    const misses = Object.entries(results).filter(([, r]) => !r.ok).map(([k]) => k);
    fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), ci: CI, misses, results, collector_worlds: worlds }, null, 2) + '\n');
    const unmeasured = Object.keys(TARGET).filter((k) => !results[k]);
    console.log(`# perf: ${Object.keys(results).length}/${Object.keys(TARGET).length} §8 rows measured at ${CI}×; misses: ${misses.join(', ') || 'none'}${unmeasured.length ? `; NOT measured: ${unmeasured.join(', ')}` : ''}`);
  }
  await h?.close();
});

const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.ceil(p * xs.length) - 1];

// records the row first so out/perf.json lists misses even though the assert then fails the test
const withinAt = (label, ms, f) => {
  const [t50, t95] = TARGET[label];
  return pct(ms, 0.5) <= f * t50 && (t95 == null || pct(ms, 0.95) <= f * t95);
};

function record(t, label, ms, extra = {}) {
  const [t50, t95] = TARGET[label];
  const p50 = pct(ms, 0.5);
  const p95 = t95 == null ? null : pct(ms, 0.95);
  const within = (f) => withinAt(label, ms, f);
  const ok = within(CI);
  results[label] = { p50: +p50.toFixed(1), ...(p95 == null ? {} : { p95: +p95.toFixed(1) }), target: TARGET[label], n: ms.length, ok, within_1x: within(1), ...extra };
  t.diagnostic(`${label}: p50 ${p50.toFixed(1)}${p95 == null ? '' : `, p95 ${p95.toFixed(1)}`} (target ${t50}${t95 == null ? '' : `/${t95}`} at ${CI}×) ${ok ? 'ok' : 'MISS'} ${JSON.stringify(extra)}`);
  assert.ok(p50 <= CI * t50, `${label} p50 ${p50.toFixed(1)} > ${CI}×${t50}: ${ms.map(Math.round)}`);
  if (p95 != null) assert.ok(p95 <= CI * t95, `${label} p95 ${p95.toFixed(1)} > ${CI}×${t95}: ${ms.map(Math.round)}`);
}

async function sample(name, args, n = N, warmup = WARMUP, each) {
  for (let i = 0; i < warmup; i++) await c.ok(name, args);
  const ms = [];
  let r;
  for (let i = 0; i < n; i++) {
    await each?.(i);
    r = await c.ok(name, args);
    ms.push(r.ms);
  }
  return { ms, last: r };
}

// a miss is measured once more: a load spike from other processes passes the second time, a regression misses twice
async function sampleRow(t, label, ...args) {
  const s = await sample(...args);
  if (withinAt(label, s.ms, CI)) return s;
  t.diagnostic(`${label}: p50 ${pct(s.ms, 0.5).toFixed(1)} missed at ${CI}× (loadavg ${fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]}), measuring again`);
  return sample(...args);
}

test('perf pages: element counts as named, every agent tab hidden, the user tab active', async () => {
  for (const [n, tab] of Object.entries(tabs)) {
    const s = await h.page(tab.ctx, '({ count: document.querySelectorAll("*").length, hidden: document.hidden })');
    assert.equal(s.hidden, true);
    assert.ok(Math.abs(s.count - parseInt(n)) <= parseInt(n) * 0.05, `perf.html?n=${n} has ${s.count} elements`);
  }
  for (const tab of [act, nav]) assert.equal(await h.page(tab.ctx, 'document.hidden'), true);
  assert.equal(await h.activeTabId(), h.userTabId);
});

test('IPC round trip (__noop through mcp → host → background → back)', async (t) => {
  const { ms } = await sampleRow(t, 'ipc __noop', '__noop', {}, 200, 20);
  record(t, 'ipc __noop', ms);
});

for (const [n, kind, args0] of ROWS) {
  const label = `${parseInt(n) / 1000}k ${kind}`;
  test(`read_page ${label}`, async (t) => {
    let { ms, last } = await sampleRow(t, label, 'read_page', { tabId: tabs[n].tabId, ...args0 });
    // like a timing miss, a snapshot cut at the 1.5 s deadline by a load spike is read once more; a regression is cut twice
    if (/snapshot stopped early/.test(last.text)) {
      t.diagnostic(`${label}: the last snapshot stopped early, reading once more`);
      last = await c.ok('read_page', { tabId: tabs[n].tabId, ...args0 });
    }
    const text = last.text.split('\n\nTab Context:')[0];
    if (kind !== 'interactive') {
      // a fast but partial snapshot proves nothing: the whole page is walked, then cut only by max_chars
      const lastName = await h.page(tabs[n].ctx, `[...document.querySelectorAll("${args0.filter === 'all' ? 'h2' : 'button'}")].at(-1).textContent`);
      assert.ok(text.includes(`"${lastName}"`) || /\n\[output truncated at \d+ of \d+ characters\./.test(text), `${label}: output neither reaches "${lastName}" nor ends at max_chars:\n…${text.slice(-400)}`);
      assert.doesNotMatch(text, /snapshot stopped early/);
    } else assert.match(text.split('\n')[0], /\| scope: viewport; /);
    if (kind.includes('frame')) assert.match(text, /^ *button "Embedded" \[ref_f\d+_\d+\]$/m, 'the child frame is composed in');
    record(t, label, ms, { chars: text.length });
  });
}

test('read_page filter all on 50k elements answers within the hard deadline, truncated with a notice', async (t) => {
  const { ms, last } = await sample('read_page', { tabId: tabs[50000].tabId, filter: 'all' }, 5, 1);
  const notice = /snapshot stopped early/.test(last.text) ? 'time' : /\n\[output truncated at \d+ of \d+ characters\./.test(last.text) ? 'max_chars' : null;
  assert.ok(notice, `50k filter all carries no truncation notice:\n…${last.text.slice(-400)}`);
  record(t, '50k all (hard deadline)', [Math.max(...ms)], { stat: 'max', all: ms.map(Math.round), notice });
});

test('get_page_text on 20k and 50k elements; offset pages reuse the extraction', async (t) => {
  for (const n of [20000, 50000]) {
    const { tabId } = tabs[n];
    const first = await c.ok('get_page_text', { tabId });
    const next = await c.ok('get_page_text', { tabId, offset: 50000 });
    assert.match(first.text, /\n\[output truncated at \d+ of \d+ characters\. Pass offset=/);
    assert.match(next.text, /^Title: /);
    assert.ok(next.ms <= Math.max(200, first.ms / 2), `${n / 1000}k offset page took ${next.ms} ms after ${first.ms} ms: not served from the cached extraction`);
    record(t, `get_page_text ${n / 1000}k`, [first.ms], { offset: Math.round(next.ms) });
  }
});

test('computer screenshot of a hidden tab', async (t) => {
  const { ms, last } = await sampleRow(t, 'screenshot', 'computer', { action: 'screenshot', tabId: act.tabId });
  const size = jpegSize(last.images[0].data);
  assert.equal(await h.page(act.ctx, 'document.hidden'), true);
  record(t, 'screenshot', ms, { size: `${size.w}x${size.h}` });
});

test('click by ref with an observed effect (first-change resolution)', async (t) => {
  const { 'Add item': add } = await refs(c, act.tabId, ['Add item']);
  const before0 = await h.page(act.ctx, 'window.__adds');
  const { ms, last } = await sample('computer', { action: 'left_click', tabId: act.tabId, ref: add });
  assert.equal(await h.page(act.ctx, 'window.__adds'), before0 + WARMUP + N);
  assert.match(last.text, /\[effect: (?!none)/);
  record(t, 'click effect', ms);
});

test('click by ref with no effect (250 ms cap)', async (t) => {
  const { Inert } = await refs(c, act.tabId, ['Inert']);
  const { ms, last } = await sampleRow(t, 'click no effect', 'computer', { action: 'left_click', tabId: act.tabId, ref: Inert });
  assert.match(last.text, /\[effect: none/);
  record(t, 'click no effect', ms);
});

test('type 50 chars (L0) into a focused field', async (t) => {
  const { Field } = await refs(c, act.tabId, ['Field']);
  const text = 'abcdefghij'.repeat(5);
  const { ms } = await sample('computer', { action: 'type', tabId: act.tabId, text }, N, 1, async () => {
    await c.ok('form_input', { tabId: act.tabId, ref: Field, value: '' });
    await c.ok('computer', { action: 'left_click', tabId: act.tabId, ref: Field });
  });
  assert.equal(await h.page(act.ctx, 'document.getElementById("field").value'), text);
  record(t, 'type 50 chars', ms);
});

test("navigate overhead beyond the page's own load", async (t) => {
  const ms = [];
  const load = [];
  for (let i = 0; i < WARMUP + N; i++) {
    const u = uniq(`${h.server.a}/m5/perf/act.html?nav`);
    const r = await c.ok('navigate', { tabId: nav.tabId, url: u });
    // the BiDi context is the tab, so it survives the navigation; the URL check proves which document answered
    const p = await h.page(nav.ctx, '({ url: location.href, end: performance.getEntriesByType("navigation")[0].loadEventEnd, hidden: document.hidden })');
    assert.deepEqual([p.url, p.hidden], [u, true]);
    assert.ok(p.end > 0, 'navigate answered before the load event ended');
    if (i < WARMUP) continue;
    ms.push(r.ms - p.end);
    load.push(p.end);
  }
  record(t, 'navigate overhead', ms, { load_p50: +pct(load, 0.5).toFixed(1) });
});

test('host RSS after the whole workload (50k snapshots included)', async (t) => {
  const status = fs.readFileSync(`/proc/${hostPid(h)}/status`, 'utf8');
  const kb = (k) => Number(status.match(new RegExp(`^${k}:\\s+(\\d+) kB`, 'm'))[1]);
  record(t, 'host RSS MB', [kb('VmRSS') / 1024], { hwm_mb: +(kb('VmHWM') / 1024).toFixed(1) });
});

// Not a §8 row (TEST-PLAN perf.test.mjs): the collector timed in the page's MAIN world and in a BiDi sandbox, whose Xray
// wrappers are what the ISOLATED content-script world pays; read_page wall time tracks the sandbox figure.
test('collector cost: MAIN world vs Xray (ISOLATED-like) realm, 5k filter all', async (t) => {
  const files = ['shared/sanitize.js', 'shared/refs.js', 'shared/shape.js', 'shared/format.js', 'shared/keys.js', 'vendor/pw-roleutils.js', 'ax/collect.js'];
  const src = files.map((f) => fs.readFileSync(path.join(extensionDir, f), 'utf8')).join('\n;\n');
  const ctx = await h.bidi.createTab({ background: true });
  try {
    await h.bidi.navigate(ctx, `${h.server.a}/m2/perf.html?n=5000&worlds`);
    const ev = async (sandbox, expression) => {
      const r = await h.bidi.send('script.evaluate', { expression, target: { context: ctx, ...(sandbox && { sandbox }) }, awaitPromise: false, resultOwnership: 'none' });
      if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
      return r.result.value;
    };
    worlds = {};
    for (const sb of [null, 'isolated']) {
      await ev(sb, `(0, eval)(${JSON.stringify(src)}), 1`);
      worlds[sb ?? 'main'] = await ev(sb, `(() => { const F = globalThis.__ffa, t = [];
        for (let i = 0; i < 6; i++) { const a = performance.now(); F.ax.collect(F.refs.createRegistry(1), { desc: true }); t.push(performance.now() - a); }
        return t.slice(1).sort((p, q) => p - q)[2]; })()`);
    }
    t.diagnostic(`collector 5k filter all, median ms: MAIN ${worlds.main}, Xray ${worlds.isolated} (read_page 5k all p50 ${results['5k all']?.p50 ?? '?'})`);
  } finally {
    await h.bidi.closeContext(ctx);
  }
});

// A browser of its own, so "first" really is first: the extension starts (as at browser start), its host comes up, then a
// fresh MCP server's first call, and the first page call in a fresh agent tab (agent injected at commit).
test('first call after browser start', async (t) => {
  const h2 = await startHarness();
  const mcp = spawnMcp(gillieBin, ['mcp'], { env: h2.env });
  try {
    const instDir = path.join(h2.dirs.run, 'gillie');
    const t0 = performance.now();
    await h2.bidi.installExtension(extensionDir);
    await poll(() => fs.existsSync(instDir) && fs.readdirSync(instDir).some((f) => /^\d+\.json$/.test(f)), 'host hello', 10000);
    const portUp = performance.now() - t0;
    await mcp.initialize();
    const r = await mcp.callTool('__noop');
    assert.equal(r.content[0].text, 'noop');
    const first = performance.now() - t0;
    await mcp.callTool('tabs_context_mcp', { createIfEmpty: true });
    const tabId = Number((await mcp.callTool('tabs_create_mcp')).content[0].text.match(/Tab ID: (\d+)/)[1]);
    await mcp.callTool('navigate', { tabId, url: `${h2.server.a}/m5/perf/act.html` });
    const p0 = performance.now();
    const page = await mcp.callTool('read_page', { tabId, filter: 'interactive' });
    const firstPage = performance.now() - p0;
    assert.ok(!page.isError && /button "Add item"/.test(page.content[0].text), JSON.stringify(page));
    let failed;
    try { record(t, 'first call after start', [first], { port_up: Math.round(portUp) }); } catch (e) { failed = e; }
    record(t, 'first page call after start', [firstPage]);
    if (failed) throw failed;
  } finally {
    await mcp.close().catch(() => {});
    await h2.close();
  }
});
