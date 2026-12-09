import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startM1, openMcp, agentTab, poll, uniq, loaded } from './m1_helpers.mjs';

// read_network_requests (TOOLS.md §2): webRequest per agent tab only, CiC format, redaction, filters, origin reset.
let h, c, t, dead;
before(async () => {
  // a port that was just free: connection refused, unlike a banned port which never reaches webRequest
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  dead = `http://127.0.0.1:${s.address().port}`;
  await new Promise((r) => s.close(r));
  h = await startM1();
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/m3/network.html`);
});
after(async () => { await h?.close(); });

const read = (args = {}) => c.ok('read_network_requests', { tabId: t.tabId, ...args });
const body = (r) => r.text.split('\n\nTab Context:')[0];
const requests = (r) => [...body(r).matchAll(/^(\d+)\. url: (\S+)\n {3}method: (\S+)\n {3}statusCode: (\S+)/gm)].map((m) => ({ n: Number(m[1]), url: m[2], method: m[3], status: m[4] }));
const go = (tag) => h.page(t.ctx, `__go(${JSON.stringify(h.server.b)}, ${JSON.stringify(tag)}, ${JSON.stringify(dead)})`);
const tagged = async (tag, want) => poll(async () => { const r = await read({ urlPattern: `tag=${tag}` }); return requests(r).length >= want && r; }, `${want} requests tagged ${tag}`);

test('fetch, XHR, image, cross-origin and failing requests of the agent tab are listed in the CiC format', async () => {
  await go('one');
  // the refused request is listed as pending until its error arrives, which a loaded machine can delay past the 6th entry
  const r = await poll(async () => { const x = await read({ urlPattern: 'tag=one' }); const rs = requests(x); return rs.length >= 6 && rs.every((q) => q.status !== 'pending') && x; }, '6 settled requests tagged one');
  assert.match(body(r), /^Found (\d+) network requests \(filtered by URL pattern: "tag=one"\):\n\n1\. url: /);
  const rs = requests(r);
  assert.deepEqual(rs.map((x) => x.n), rs.map((_, i) => i + 1));
  const find = (re) => rs.find((x) => re.test(x.url));
  const get = find(/\/m3\/data\.json\?tag=one&token=/);
  assert.deepEqual([get?.method, get?.status], ['GET', '200'], JSON.stringify(rs));
  const post = find(/\/m3\/data\.json\?tag=one&api_key=/);
  assert.deepEqual([post?.method, post?.status], ['POST', '200'], JSON.stringify(rs));
  assert.equal(find(/dot\.svg\?tag=one/)?.status, '200', 'image request');
  assert.ok(find(new RegExp(`^${h.server.b.replace(/[.]/g, '\\.')}/m3/data\\.json\\?tag=one&cross=1`)), 'cross-origin request');
  assert.equal(find(/missing\.json\?tag=one/)?.status, '404');
  const refused = find(new RegExp(`^${dead.replace(/[.]/g, '\\.')}/m3/refused\\?tag=one`));
  assert.ok(refused, JSON.stringify(rs));
  assert.ok(!['200', 'pending'].includes(refused.status), `a failed request is not shown as OK or pending: ${refused.status}`);
});

test('auth-like query values are REDACTED; other values stay', async () => {
  const b = body(await read({ urlPattern: 'tag=one' }));
  assert.ok(!b.includes('SECRET123') && !b.includes('KEY456'), b);
  assert.match(b, /token=REDACTED/);
  assert.match(b, /api_key=REDACTED/);
  assert.match(b, /[?&]q=ok\b/);
});

test('requests of a non-agent tab are never recorded, even on the same origin', async () => {
  const marker = `user-only-${process.pid}`;
  await h.page(h.context, `fetch('/m3/data.json?${marker}').then((r) => r.status)`);
  await go('two');
  await tagged('two', 6);
  assert.ok(!body(await read()).includes(marker), 'the user tab\'s request leaked into the agent tab\'s log');
  const refused = await c.call('read_network_requests', { tabId: h.userTabId });
  assert.equal(refused.isError, true, refused.text);
  assert.ok(refused.text.includes('Must be a tab in the current group. Use tabs_context_mcp first'), refused.text);
});

test('limit caps the list; clear empties it', async () => {
  const lim = await read({ limit: 2 });
  assert.equal(requests(lim).length, 2, body(lim));
  const cleared = await read({ clear: true });
  assert.ok(requests(cleared).length > 0, 'clear still returns what it clears');
  const after = await read({ urlPattern: 'tag=' });
  assert.equal(requests(after).length, 0, body(after));
});

test('a cross-origin top-level navigation clears the buffer; a same-origin one keeps it', async () => {
  await go('three');
  await tagged('three', 6);
  const same = uniq(`${h.server.a}/m3/network.html?same`);
  await c.ok('navigate', { tabId: t.tabId, url: same });
  t.ctx = await loaded(h, same);
  assert.equal(requests(await read({ urlPattern: 'tag=three' })).length >= 6, true, 'same-origin navigation keeps the buffer');
  assert.ok(requests(await read({ urlPattern: 'network.html?same' })).some((x) => x.method === 'GET'), 'the navigation itself is recorded');

  const cross = uniq(`${h.server.b}/m3/network.html?cross`);
  await c.ok('navigate', { tabId: t.tabId, url: cross });
  t.ctx = await loaded(h, cross);
  const r = await read();
  assert.equal(requests(await read({ urlPattern: 'tag=three' })).length, 0, body(r));
  assert.ok(requests(r).some((x) => x.url.startsWith(`${h.server.b}/m3/network.html?cross`)), `the new document's own request is kept:\n${body(r)}`);
});
