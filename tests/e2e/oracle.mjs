// make test-oracle (TEST-PLAN.md §4.4): Gecko's accessibility engine (Marionette GetComputedRole/GetComputedLabel, S9)
// against our role and name from the development-only _ax_probe tool, on its own browser launch (one WebDriver session per
// browser, so no BiDi here). Known divergences live in oracle_allowlist.mjs, one reason each.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, extensionDir, gillieBin } from './harness.mjs';
import { connectMarionette } from './marionette.mjs';
import { spawnMcp } from './mcp_client.mjs';
import { ALLOW } from './oracle_allowlist.mjs';

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const PAGES = [
  'm2/roles.html', 'm2/find.html', 'm2/shadow.html', 'm2/modal.html', 'm2/refs.html', 'm2/app.html', 'm2/article.html',
  'm2/leak.html', 'm2/prune.html',
  'spikes/trusted-and-oracle/ax.html',
];
// S9: Gecko reports the ARIA 1.3 token "image"; read_page keeps "img" (AX-TREE.md §3.4)
const ROLE_ALIAS = { img: 'image' };
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const v = (r) => (r && typeof r === 'object' && 'value' in r ? r.value : r);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every rendered, AT-exposed light-DOM element with a structural selector that both engines resolve to the same node.
// Shadow content is out of reach of a document selector; read_page.test.mjs covers it.
const COLLECT = `
  const SKIP = new Set(['script', 'style', 'template', 'noscript', 'br', 'wbr', 'option', 'optgroup', 'datalist', 'source', 'track', 'area', 'map', 'param']);
  const sel = (el) => {
    const parts = [];
    for (let e = el; e !== document.documentElement; e = e.parentElement) {
      let i = 1;
      for (let s = e.previousElementSibling; s; s = s.previousElementSibling) i++;
      parts.unshift(e.localName + ':nth-child(' + i + ')');
    }
    return ':root > ' + parts.join(' > ');
  };
  const out = [];
  for (const el of document.body.querySelectorAll('*')) {
    if (SKIP.has(el.localName) || el.closest('[aria-hidden="true"], [inert], details:not([open]) > :not(summary)')) continue;
    if (el.closest('svg') && el.localName !== 'svg') continue;
    if (!el.checkVisibility({ checkVisibilityCSS: true })) continue;
    out.push({ el, sel: sel(el), tag: el.localName });
  }
  return out;
`;

let h, m, mcp, tabId, caps;
const used = new Set();

async function waitInstance() {
  const dir = path.join(h.dirs.run, 'gillie');
  for (let end = Date.now() + 15000; Date.now() < end; await sleep(100)) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).some((n) => /^\d+\.json$/.test(n))) return;
  }
  throw new Error('Gillie host hello did not arrive');
}

async function call(name, args) {
  const r = await mcp.callTool(name, args);
  const text = (r.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
  assert.ok(!r.isError, `${name} ${JSON.stringify(args)} failed: ${text}`);
  return text;
}

async function switchTo(url) {
  for (const handle of v(await m.send('WebDriver:GetWindowHandles'))) {
    await m.send('WebDriver:SwitchToWindow', { handle, focus: false });
    if (v(await m.send('WebDriver:GetCurrentURL')) === url) return;
  }
  throw new Error(`no window handle shows ${url}`);
}

before(async () => {
  h = await startHarness({ bidiSession: false });
  m = await connectMarionette(h.marionettePort);
  caps = v(await m.newSession()).capabilities;
  await m.send('Addon:Install', { path: extensionDir, temporary: true });
  await waitInstance();
  mcp = spawnMcp(gillieBin, ['mcp'], { env: h.env });
  await mcp.initialize();
  await call('tabs_context_mcp', { createIfEmpty: true });
  tabId = Number((await call('tabs_create_mcp', {})).match(/Tab ID: (\d+)/)[1]);
});

after(async () => {
  const unused = ALLOW.filter((a) => !used.has(a));
  if (unused.length) process.stderr.write(`oracle: allowlist entries not hit in this run:\n${unused.map((a) => `  ${JSON.stringify(a)}`).join('\n')}\n`);
  await mcp?.close().catch(() => {});
  await m?.deleteSession().catch(() => {});
  m?.close();
  await h?.close();
});

const allowed = (d) => ALLOW.find((a) => ['field', 'page', 'tag', 'sel', 'gecko', 'ours'].every((k) => a[k] === undefined || a[k] === d[k]));

test('the oracle runs headless with the development-only probe enabled', () => {
  assert.equal(caps['moz:headless'], true);
  for (const a of ALLOW) assert.ok(a.field && a.reason, `allowlist entry needs field and reason: ${JSON.stringify(a)}`);
});

for (const page of PAGES) {
  test(`role and name agree with Gecko on ${page}`, async (t) => {
    const url = `${h.server.a}/${page}${page.includes('find') ? `?xo=${encodeURIComponent(h.server.b)}` : ''}`;
    await call('navigate', { tabId, url });
    await switchTo(url);
    const els = v(await m.send('WebDriver:ExecuteScript', { script: COLLECT, args: [] }));
    assert.ok(els.length >= 3, `${page}: only ${els.length} elements collected`);
    const probe = JSON.parse(await call('_ax_probe', { tabId, selectors: els.map((e) => e.sel) }));
    assert.equal(probe.length, els.length, '_ax_probe answers one entry per selector, in order');

    const diffs = [];
    let compared = 0;
    for (const [i, e] of els.entries()) {
      const id = e.el[ELEMENT];
      const gecko = { role: v(await m.send('WebDriver:GetComputedRole', { id })), name: v(await m.send('WebDriver:GetComputedLabel', { id })) };
      const ours = probe[i];
      assert.equal(ours.selector, e.sel, `_ax_probe entry ${i} is for another selector`);
      assert.ok(!ours.error, `${page} ${e.sel}: probe error ${ours.error}`);
      compared++;
      const pairs = { role: [norm(gecko.role), norm(ROLE_ALIAS[ours.role] ?? ours.role)], name: [norm(gecko.name), norm(ours.name)] };
      for (const [field, [g, o]] of Object.entries(pairs)) {
        if (g === o) continue;
        const d = { page, sel: e.sel, tag: e.tag, field, gecko: g, ours: o };
        const a = allowed(d);
        if (a) used.add(a);
        else diffs.push(d);
      }
    }
    t.diagnostic(`${page}: ${compared} elements compared`);
    assert.deepEqual(diffs, [], `${page}: ${diffs.length} unexplained role/name divergences (fix the engine or add a reasoned entry to oracle_allowlist.mjs)`);
  });
}
