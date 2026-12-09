import './offline.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startHarness, gillieBin, extensionDir } from './harness.mjs';
import { spawnMcp } from './mcp_client.mjs';

const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'site');
const INSPECTOR_ID = 'm1-inspector@gillie';
// pinned so BiDi can open the inspector page; the add-on id alone does not give the moz-extension host
const INSPECTOR_UUID = '2d7c9a41-0b6e-4f3a-8c15-9e4b7d2a6f10';
// timing asserts allow this multiple of the ARCHITECTURE.md §8 targets; shared CI runners set GILLIE_PERF_FACTOR higher
export const CI = Number(process.env.GILLIE_PERF_FACTOR) || 2;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function poll(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

let nonce = 0;
export const uniq = (url) => `${url}${url.includes('?') ? '&' : '?'}u=${process.pid}-${++nonce}`;

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// Serves the fixture site with `?delay=ms`, `/redirect?to=` and a hit counter; the harness server has none of these.
export async function startAux() {
  const hits = new Map();
  const log = [];
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/log') {
      let body = '';
      for await (const chunk of req) body += chunk;
      try { log.push(JSON.parse(body)); } catch { log.push(body); }
      res.writeHead(204).end();
      return;
    }
    const key = url.pathname + url.search;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    const delay = Number(url.searchParams.get('delay') ?? 0);
    if (delay) await sleep(delay);
    if (res.destroyed) return;
    if (url.pathname === '/redirect') { res.writeHead(302, { location: url.searchParams.get('to'), 'cache-control': 'no-store' }).end(); return; }
    const file = path.join(SITE, path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(SITE + path.sep)) { res.writeHead(403).end(); return; }
    let data;
    try { data = await readFile(file); } catch { res.writeHead(404).end(); return; }
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' }[path.extname(file)];
    res.writeHead(200, { 'content-type': type ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(data);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    log,
    hits: (pathAndSearch) => hits.get(pathAndSearch) ?? 0,
    close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }),
  };
}

export const pathOf = (url) => { const u = new URL(url); return u.pathname + u.search; };

// The harness writes the NM manifest (temp HOME -> target/debug/gillie); this adds the real extension, an inspector
// add-on for privileged reads (tabs, tabGroups) that BiDi cannot do, a user tab, the aux server and MCP clients.
// extension: an unpacked dir or an .xpi (installed as an archive), extension/ by default
export async function startM1({ prefs = {}, extension = extensionDir } = {}) {
  assert.ok(fs.existsSync(gillieBin), `${gillieBin} missing: run make test-e2e (it builds first)`);
  const h = await startHarness({ prefs: { 'extensions.webextensions.uuids': JSON.stringify({ [INSPECTOR_ID]: INSPECTOR_UUID }), ...prefs } });
  h.mcps = [];
  const closeHarness = h.close;
  h.close = async () => {
    for (const c of h.mcps) await c.close().catch(() => {});
    await h.aux?.close();
    await closeHarness();
  };
  try {
    const instDir = path.join(h.dirs.run, 'gillie');
    h.instances = () => (fs.existsSync(instDir) ? fs.readdirSync(instDir) : [])
      .filter((n) => /^\d+\.json$/.test(n)).map((n) => readJson(path.join(instDir, n))).filter(Boolean);
    h.hostLog = () => { try { return fs.readFileSync(path.join(h.dirs.state, 'gillie/logs/gillie.log'), 'utf8'); } catch { return ''; } };
    h.aux = await startAux();

    h.userUrl = `${h.server.a}/user.html`;
    await h.bidi.navigate(h.context, h.userUrl);

    await (extension.endsWith('.xpi') ? h.bidi.installArchive(extension) : h.bidi.installExtension(extension));
    await poll(() => h.instances().length, 'Gillie host hello');

    const dir = path.join(h.root, 'inspector');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'm1 inspector', version: '1.0',
      browser_specific_settings: { gecko: { id: INSPECTOR_ID } }, permissions: ['tabs', 'tabGroups'],
    }));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><title>inspector</title>');
    assert.equal(await h.bidi.installExtension(dir), INSPECTOR_ID);
    h.inspectorCtx = await h.bidi.createTab({ background: true });
    await h.bidi.navigate(h.inspectorCtx, `moz-extension://${INSPECTOR_UUID}/index.html`);
    h.ext = (expr) => h.bidi.evaluate(h.inspectorCtx, expr);
    h.page = (ctx, expr) => h.bidi.evaluate(ctx, expr);
    h.tabs = () => h.ext(`browser.tabs.query({}).then((ts) => ts.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, groupId: t.groupId, windowId: t.windowId, discarded: t.discarded })))`);
    h.groups = () => h.ext(`browser.tabGroups.query({}).then((gs) => gs.map((g) => ({ id: g.id, title: g.title, color: g.color, windowId: g.windowId })))`);
    h.activeTabId = async () => (await h.tabs()).find((t) => t.active).id;
    h.userTabId = (await h.tabs()).find((t) => t.url === h.userUrl).id;
    h.userState = () => h.page(h.context, '__state()');
    // the user tab may log one focus at startup; agent work must add nothing after this point
    h.userBaseline = await h.userState();
  } catch (e) {
    await h.close();
    throw e;
  }
  return h;
}

export async function openMcp(h) {
  const c = spawnMcp(gillieBin, ['mcp'], { env: h.env });
  h.mcps.push(c);
  await c.initialize();
  c.call = async (name, args = {}, opts) => {
    const t0 = performance.now();
    const r = await c.callTool(name, args, opts);
    const content = r.content ?? [];
    return {
      ...r,
      ms: performance.now() - t0,
      text: content.filter((x) => x.type === 'text').map((x) => x.text).join('\n'),
      images: content.filter((x) => x.type === 'image'),
    };
  };
  c.ok = async (name, args = {}, opts) => {
    const r = await c.call(name, args, opts);
    assert.ok(!r.isError, `${name} ${JSON.stringify(args)} failed: ${r.text}`);
    return r;
  };
  return c;
}

export const contextJson = (r) => JSON.parse(r.text.split('\n\nTab Context:')[0]);

export function tabContext(text) {
  const m = text.match(/\n\nTab Context:\n- Executed on tabId: (\d+)\n- Available tabs:\n([\s\S]*)$/);
  if (!m) return null;
  return {
    executed: Number(m[1]),
    tabs: [...m[2].matchAll(/^ {2}• tabId (\d+): "(.*)" \("(.*)"\)$/gm)].map((x) => ({ tabId: Number(x[1]), title: x[2], url: x[3] })),
  };
}

export async function ctxOf(h, url) {
  return poll(async () => (await h.bidi.contexts()).find((c) => c.url === url)?.context, `BiDi context for ${url}`);
}

export async function loaded(h, url) {
  const ctx = await ctxOf(h, url);
  await poll(() => h.page(ctx, 'document.readyState === "complete"').catch(() => false), `${url} load`);
  return ctx;
}

// A fresh group tab of session `c`, navigated to `url` (made unique so its BiDi context is found by URL).
export async function agentTab(h, c, url) {
  await c.ok('tabs_context_mcp', { createIfEmpty: true });
  const created = await c.ok('tabs_create_mcp');
  const tabId = Number(created.text.match(/^Created new tab\. Tab ID: (\d+)/)[1]);
  const u = uniq(url);
  await c.ok('navigate', { tabId, url: u });
  return { tabId, url: u, ctx: await loaded(h, u) };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function refOf(text, name, role = '\\S+') {
  const m = text.match(new RegExp(`^ *${role} "${escapeRe(name)}" \\[(ref_\\d+)\\]`, 'm'));
  assert.ok(m, `no ${role} "${name}" with a ref in:\n${text}`);
  return m[1];
}

export async function refs(c, tabId, names, filter = 'all') {
  const { text } = await c.ok('read_page', { tabId, filter });
  return Object.fromEntries(names.map((n) => [n, refOf(text, n)]));
}

export function hostPid(h) {
  const [inst] = h.instances();
  assert.ok(inst, 'no Gillie host instance');
  // never signal a pid we did not verify to be our binary inside the harness namespace
  assert.equal(fs.readlinkSync(`/proc/${inst.pid}/exe`).replace(/ \(deleted\)$/, ''), gillieBin);
  return inst.pid;
}

export async function nextHost(h, oldPid) {
  return poll(() => h.instances().find((i) => i.pid !== oldPid && fs.existsSync(`/proc/${i.pid}`)), 'a new host after reconnect');
}

export function jpegSize(b64) {
  const b = Buffer.from(b64, 'base64');
  assert.ok(b[0] === 0xff && b[1] === 0xd8, 'image is not a JPEG');
  for (let i = 2; i + 9 < b.length;) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error('JPEG without a SOF marker');
}

// counter.html and lazy.html paint the body this colour (counter.html: visible at CSS y 200-220 between #big and main); the user tab is white, so a capture of the wrong tab fails
export const MARK = [0, 160, 80];
export const near = (rgb, want = MARK, tol = 30) => rgb.length === 3 && rgb.every((v, i) => Math.abs(v - want[i]) <= tol);

export function pixelAt(h, b64, x, y) {
  return h.ext(`new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => {
      const c = Object.assign(document.createElement('canvas'), { width: i.width, height: i.height });
      const g = c.getContext('2d');
      g.drawImage(i, 0, 0);
      res([...g.getImageData(${Math.round(x)}, ${Math.round(y)}, 1, 1).data].slice(0, 3));
    };
    i.onerror = () => rej(new Error('JPEG did not decode'));
    i.src = 'data:image/jpeg;base64,${b64}';
  })`);
}

export const inBudget = ({ w, h }) => w <= 1568 && h <= 1568 && Math.ceil(w / 28) * Math.ceil(h / 28) <= 1568;

export const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
