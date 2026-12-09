// Shared by the M4 suites (security, redteam, pick_tab, browsers, shortcuts, files, gif, batch_m4, reliability_m4).
// It lives under site/ only because the M4 e2e work owns no other helper path; nothing in a fixture page imports it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startM1, poll, sleep } from '../../m1_helpers.mjs';
import { extensionDir } from '../../harness.mjs';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// pinned so BiDi can open approve.html, pick-tab.html and the popup of the real extension (S17)
export const EXT_UUID = '7c3e9a52-1d4b-4e8f-9a06-2b5d8c1f4e73';
const INSPECTOR = { 'm1-inspector@gillie': '2d7c9a41-0b6e-4f3a-8c15-9e4b7d2a6f10' };
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));

export const extUrl = (p) => `moz-extension://${EXT_UUID}/${p}`;
export const popupUrl = () => extUrl(manifest.action?.default_popup ?? 'pages/popup.html');
export const APPROVE_RE = /^moz-extension:\/\/[^/]+\/(?:[^?#]*\/)?approve\.html/;
export const PICK_RE = /^moz-extension:\/\/[^/]+\/(?:[^?#]*\/)?pick-tab\.html/;
export const DENIED = 'Permission denied by user. Do not attempt to work around this.';
export const NOT_IN_GROUP = 'Must be a tab in the current group. Use tabs_context_mcp first';
export const WITHHELD = 'this result was withheld, because the tab left the site that this call was checked on';
export const APPROVAL_PROGRESS = 'waiting for approval in the Firefox window "Gillie approval"';
// harness test_config (harness.mjs); approvals and tab picks time out after this
export const APPROVAL_TIMEOUT_MS = 3000;

// headless has no notification daemon; the XUL alert window makes notifications.create observable in chrome scope
export const m4Prefs = (prefs = {}) => ({
  'extensions.webextensions.uuids': JSON.stringify({ ...INSPECTOR, 'gillie@gillie': EXT_UUID }),
  'alerts.useSystemBackend': false,
  ...prefs,
});

export const startM4 = ({ prefs } = {}) => startM1({ prefs: m4Prefs(prefs) });

// 127.0.0.N is on lo but is not in the harness auto_approve list (127.0.0.1, localhost), so its actions need real approvals
export async function origin(n) {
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
    hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);
    const file = path.join(SITE, path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(SITE + path.sep)) { res.writeHead(403).end(); return; }
    let data;
    try { data = await readFile(file); } catch { res.writeHead(404).end(); return; }
    const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript' }[path.extname(file)];
    res.writeHead(200, { 'content-type': type ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(data);
  });
  const host = `127.0.0.${n}`;
  await new Promise((r) => srv.listen(0, host, r));
  return {
    host,
    base: `http://${host}:${srv.address().port}`,
    log,
    hits: (p) => hits.get(p) ?? 0,
    close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }),
  };
}

export async function allContexts(h, bidi = h.bidi) {
  const out = [];
  const walk = (cs) => { for (const c of cs ?? []) { out.push(c); walk(c.children); } };
  walk(await bidi.contexts());
  return out;
}

export const contextMatching = (h, re, ms = 10000, bidi = h.bidi) =>
  poll(async () => (await allContexts(h, bidi)).find((c) => re.test(c.url))?.context, `a context matching ${re}`, ms);

export async function gone(h, ctx, ms = 8000, bidi = h.bidi) {
  await poll(async () => !(await allContexts(h, bidi)).some((c) => c.context === ctx), `context ${ctx} to close`, ms);
}

// true if no context matching re appeared within ms
export async function never(h, re, ms, bidi = h.bidi) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await allContexts(h, bidi)).some((c) => re.test(c.url))) return false;
    await sleep(100);
  }
  return true;
}

export async function ready(h, ctx, bidi = h.bidi) {
  const ev = (e) => bidi.evaluate(ctx, e);
  await poll(() => ev('document.readyState === "complete" && document.body?.children.length > 0').catch(() => false), `${ctx} ready`);
}

// A trusted BiDi click on the innermost visible control whose text matches re; `scope` narrows to a row containing that text.
export async function clickText(h, ctx, re, { scope = null, bidi = h.bidi } = {}) {
  const box = await bidi.evaluate(ctx, `(() => {
    const re = new RegExp(${JSON.stringify(re.source)}, ${JSON.stringify(re.flags)});
    const scope = ${JSON.stringify(scope)};
    const sel = 'button, [role=button], a, input[type=button], input[type=submit], [role=option], li, label';
    const label = (e) => (e.value && e.matches('input') ? e.value : e.textContent).trim();
    const inScope = (e) => !scope || [...document.querySelectorAll('li, tr, section, fieldset, [role=row], div')]
      .some((row) => row.contains(e) && row.textContent.includes(scope) && row.querySelectorAll('button, [role=button]').length <= 4);
    let els = [...document.querySelectorAll(sel)].filter((e) => re.test(label(e)) && e.getClientRects().length && !e.disabled && inScope(e));
    els = els.filter((e) => !els.some((o) => o !== e && e.contains(o)));
    const el = els.find((e) => e.matches('button, [role=button], input')) ?? els[0];
    if (!el) return { missing: [...document.querySelectorAll(sel)].map(label).filter(Boolean).slice(0, 40), body: document.body?.innerText.slice(0, 2000) };
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), text: label(el) };
  })()`);
  assert.ok(!box.missing, `no control matching ${re}${scope ? ` in a row with ${scope}` : ''}; controls: ${JSON.stringify(box.missing)}\n${box.body}`);
  await bidi.send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
    { type: 'pointerMove', x: box.x, y: box.y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  return box.text;
}

export async function approvalWindow(h, ms = 10000) {
  const ctx = await contextMatching(h, APPROVE_RE, ms);
  // the page renders its buttons only after the background answered with the request
  await poll(() => h.page(ctx, '[...document.querySelectorAll("button")].filter((b) => b.getClientRects().length).length >= 2').catch(() => false), 'approval window buttons');
  return ctx;
}

export const DECISIONS = { once: /^Allow once\b/i, always: /^Always allow\b/i, deny: /^Deny\b/i };

// Answers the next approval window and waits for it to close, so the following window is never mistaken for this one.
export async function answer(h, decision, { inspect } = {}) {
  const ctx = await approvalWindow(h);
  const seen = inspect ? await inspect(ctx) : undefined;
  await clickText(h, ctx, DECISIONS[decision]);
  await gone(h, ctx);
  return seen;
}

export const windowText = (h, ctx) => h.page(ctx, `({ title: document.title, text: document.body.innerText,
  thumb: [...document.querySelectorAll('img, canvas')].some((e) => (e.naturalWidth ?? e.width) > 0) })`);

// tools/call with a progress token, as Claude Code sends it; `progress` fills with notifications/progress params
export function callWithProgress(c, name, args, timeoutMs = 180000) {
  const token = `m4-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const progress = [];
  const off = c.onNotification((m) => { if (m.method === 'notifications/progress' && m.params?.progressToken === token) progress.push(m.params); });
  const p = c.request('tools/call', { name, arguments: args, _meta: { progressToken: token } }, { timeoutMs })
    .then((r) => ({ ...r, text: (r.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n') }))
    .finally(off);
  return { p, progress };
}

// Text of every open XUL alert (notifications.create) through BiDi chrome scope (MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1).
export async function alertTexts(h) {
  const tree = (await h.bidi.send('browsingContext.getTree', { 'moz:scope': 'chrome' })).contexts;
  const alerts = tree.filter((c) => c.url.includes('/alerts/alert.xhtml'));
  return Promise.all(alerts.map(async (a) => {
    const r = await h.bidi.send('script.evaluate', { expression: 'document.documentElement.textContent', target: { context: a.context }, awaitPromise: false, resultOwnership: 'none' });
    return r.result?.value ?? '';
  }));
}

// An extension page (default: the popup) in a tab; FireDragon's BiDi cannot open windows.
export async function openExtPage(h, url = popupUrl(), bidi = h.bidi, { background = true } = {}) {
  const ctx = await bidi.createTab({ background });
  await bidi.navigate(ctx, url);
  await ready(h, ctx, bidi);
  return ctx;
}

export const tabIdOf = (text) => Number(text.match(/^Created new tab\. Tab ID: (\d+)/)[1]);

// A group tab of session c on a site that is not auto-approved: navigate is answered "always" for that origin.
export async function grantedTab(h, c, url) {
  await c.ok('tabs_context_mcp', { createIfEmpty: true });
  const tabId = tabIdOf((await c.ok('tabs_create_mcp')).text);
  const p = c.call('navigate', { tabId, url });
  await answer(h, 'always');
  const r = await p;
  assert.ok(!r.isError, `navigate ${url}: ${r.text}`);
  const ctx = await contextMatching(h, new RegExp(`^${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  await ready(h, ctx);
  return { tabId, url, ctx };
}

// raw harness-control tag: '<' (or a look-alike) not followed by the neutralising backslash
export const RAW_TAG = /[<\uFF1C\uFE64](?!\\)\s*\/?\s*(?:system-reminder|function_calls|function_results|antml:[\w-]+|tool_result|untrusted-[\w-]+)(?![\w-])/i;

export const sid4Of = async (h, groupId) => {
  const g = (await h.groups()).find((x) => x.id === groupId);
  assert.ok(g, `group ${groupId} not found`);
  return g.title.split('·')[1];
};

export { sleep, poll };
