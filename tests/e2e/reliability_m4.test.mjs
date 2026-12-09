import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startM1, openMcp, agentTab, contextJson, tabContext, hostPid, nextHost, loaded, uniq, pathOf, poll, sleep } from './m1_helpers.mjs';
import { extensionDir } from './harness.mjs';

// TEST-PLAN reliability, the parts M4 completes: wedged port caught by ping, readonly retry as <id>.r1, createIfEmpty never
// retried, two concurrent sessions, per-tab queue, extension reload. The browser is frozen with SIGSTOP on its own main
// process (our child, inside the harness pid namespace), which wedges the native port without closing it.
const PING_MS = 1000;
// read by the host the browser spawns, which inherits the harness env built from process.env
process.env.GILLIE_PING_MS = String(PING_MS);
const MAY_HAVE_RUN = /may or may not have run|browser.disconnected/i;

let h, c;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
});
after(async () => {
  if (h?.proc?.pid) try { process.kill(h.proc.pid, 'SIGCONT'); } catch {}
  await h?.close();
});

const settle = (p) => p.then((r) => r, (e) => ({ rejected: e.message }));
// fn returns {p}: a call promise is not awaited while frozen, since a retry needs the resumed browser's new host
async function frozen(fn) {
  process.kill(h.proc.pid, 'SIGSTOP');
  let out;
  try { out = await fn(); } finally { process.kill(h.proc.pid, 'SIGCONT'); }
  return out.p;
}

test('two concurrent MCP sessions: interleaved calls are each answered on their own session\'s tab', async () => {
  const c2 = await openMcp(h);
  const a = await agentTab(h, c, `${h.server.a}/m4/queue.html?a`);
  const b = await agentTab(h, c2, `${h.server.a}/m4/queue.html?b`);
  const calls = [];
  for (let i = 0; i < 6; i++) {
    calls.push(c.call('computer', { action: 'left_click', tabId: a.tabId, coordinate: [120, 100] }).then((r) => ['a', r]));
    calls.push(c2.call('computer', { action: 'left_click', tabId: b.tabId, coordinate: [120, 100] }).then((r) => ['b', r]));
    calls.push(c2.call('tabs_context_mcp').then((r) => ['bctx', r]));
  }
  for (const [who, r] of await Promise.all(calls)) {
    assert.ok(!r.isError, `${who}: ${r.text}`);
    if (who === 'a') assert.equal(tabContext(r.text).executed, a.tabId);
    if (who === 'b') assert.equal(tabContext(r.text).executed, b.tabId);
    if (who === 'bctx') assert.ok(!contextJson(r).availableTabs.some((x) => x.tabId === a.tabId), 'session b never sees a\'s tab');
  }
  assert.equal(await h.page(a.ctx, 'window.__clicks'), 6);
  assert.equal(await h.page(b.ctx, 'window.__clicks'), 6);
});

test('per-tab queue: two concurrent type calls into one tab never interleave (page log)', async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/queue.html?type`);
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [300, 35] });
  const A = 'a'.repeat(30);
  const B = 'b'.repeat(30);
  const rs = await Promise.all([A, B].map((text) => c.call('computer', { action: 'type', tabId: t.tabId, text })));
  for (const r of rs) assert.ok(!r.isError, r.text);
  const value = await h.page(t.ctx, 'document.getElementById("field").value');
  assert.ok(value === A + B || value === B + A, `interleaved: ${value}`);
  const seq = (await h.page(t.ctx, 'window.__log.filter((e) => e.type === "input").map((e) => e.data).join("")'));
  assert.ok(seq === A + B || seq === B + A, `input events interleaved: ${seq}`);
});

test('per-tab queue: a call queued behind a slow call on the same tab waits for it; another session\'s tab does not', { timeout: 60000 }, async () => {
  const c2 = await openMcp(h);
  const t = await agentTab(h, c, `${h.aux.base}/m4/queue.html?slow`);
  const other = await agentTab(h, c2, `${h.server.a}/m4/queue.html?other`);
  const url = uniq(`${h.aux.base}/m4/queue.html?delay=3000`);
  const t0 = performance.now();
  const nav = c.call('navigate', { tabId: t.tabId, url });
  await poll(() => h.aux.hits(pathOf(url)) >= 1, 'slow navigation reached the server');
  const queued = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [120, 100] }).then((r) => ({ ...r, at: performance.now() }));
  const free = await c2.call('computer', { action: 'left_click', tabId: other.tabId, coordinate: [120, 100] });
  assert.ok(!free.isError, free.text);
  assert.ok(free.ms < 1500, `another session's tab is not held by this queue: ${Math.round(free.ms)} ms`);
  const n = await nav;
  assert.ok(!n.isError, n.text);
  const q = await queued;
  assert.ok(!q.isError, q.text);
  assert.ok(q.at - t0 >= 2500, `the queued click waited for the navigation: ${Math.round(q.at - t0)} ms`);
  await loaded(h, url);
  await poll(() => h.aux.log.some((e) => e.type === 'click' && e.page === url), 'the queued click landed on the new page');
});

test('a wedged port is caught by the host\'s ping: it exits, the extension reconnects to a fresh host, calls work again', { timeout: 60000 }, async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/queue.html?wedge`);
  const pid = hostPid(h);
  const r = await frozen(async () => {
    const p = settle(c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [120, 100] }));
    await poll(() => !fs.existsSync(`/proc/${pid}`) || fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] === 'Z', 'the host to give up on the frozen browser', 8 * PING_MS);
    return { p };
  });
  assert.ok(!r.rejected, r.rejected);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, MAY_HAVE_RUN);
  assert.match(h.hostLog(), /2 pings unanswered; exiting/);
  await nextHost(h, pid);
  assert.ok(!(await c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [120, 100] })).isError);
  assert.ok((await h.page(t.ctx, 'window.__clicks')) <= 2, 'the click sent into the wedged port ran at most once');
});

test('a readonly call whose link breaks is retried once on the next host as <id>.r1', { timeout: 60000 }, async () => {
  await c.ok('tabs_context_mcp', { createIfEmpty: true });
  const pid = hostPid(h);
  const r = await frozen(async () => {
    const p = settle(c.call('tabs_context_mcp'));
    await sleep(300);
    process.kill(pid, 'SIGKILL');
    return { p };
  });
  assert.ok(!r.rejected, r.rejected);
  assert.ok(!r.isError, `the readonly call was retried transparently: ${r.text}`);
  assert.match(h.hostLog(), /retrying readonly call as \S+\.r1/);
  await nextHost(h, pid);
});

test('tabs_context_mcp{createIfEmpty} is not retried across a broken link and never creates a second group', { timeout: 60000 }, async () => {
  const c3 = await openMcp(h);
  const groups0 = (await h.groups()).length;
  const pid = hostPid(h);
  const r = await frozen(async () => {
    const p = settle(c3.call('tabs_context_mcp', { createIfEmpty: true }));
    await sleep(300);
    process.kill(pid, 'SIGKILL');
    return { p };
  });
  assert.ok(!r.rejected, r.rejected);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, MAY_HAVE_RUN);
  await nextHost(h, pid);
  const ctx = contextJson(await c3.ok('tabs_context_mcp', { createIfEmpty: true }));
  await sleep(500);
  assert.equal((await h.groups()).length, groups0 + 1, 'exactly one new group for the session');
  assert.ok((await h.groups()).some((g) => g.id === ctx.tabGroupId));
});

test('an extension reload gives a new host and the next call re-scans to it', { timeout: 60000 }, async () => {
  const pid = hostPid(h);
  await h.bidi.installExtension(extensionDir);
  await nextHost(h, pid);
  await poll(() => !fs.existsSync(`/proc/${pid}`), 'the old host to exit');
  const r = await c.call('tabs_context_mcp', { createIfEmpty: true });
  assert.ok(!r.isError, r.text);
  assert.ok(contextJson(r).availableTabs.length >= 1);
});
