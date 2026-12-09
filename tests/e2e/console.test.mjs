import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, poll, uniq, loaded } from './m1_helpers.mjs';

// read_console_messages (TOOLS.md §2): the document_start buffer (S6) plus the MAIN hook, filters, clear, per-origin history.
const HEAD = ['m3:head-1', 'm3:head-2', 'm3:head-3', 'm3:head-4', 'm3:head-5', 'm3:head-6', 'm3:body-7', 'm3:dcl-8', 'm3:load-9'];
const ERRORISH = ['ERROR', 'EXCEPTION'];

let h, c, t;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  // a reused tab (S6): the second load is where commit-time injection lands after the head scripts
  t = await agentTab(h, c, `${h.server.a}/m3/wait.html`);
  t.url = uniq(`${h.server.a}/m3/console.html?b=${encodeURIComponent(h.server.b)}`);
  await c.ok('navigate', { tabId: t.tabId, url: t.url });
  t.ctx = await loaded(h, t.url);
});
after(async () => { await h?.close(); });

const read = (args = {}) => c.ok('read_console_messages', { tabId: t.tabId, ...args });
const body = (r) => r.text.split('\n\nTab Context:')[0];
const entries = (r) => [...body(r).matchAll(/^\[(\d+)\] \[([^\]]+)\] \[([A-Z]+)\][^\n]*\n([\s\S]*?)(?=\n\[\d+\] \[|(?![\s\S]))/gm)].map((m) => ({ n: Number(m[1]), time: m[2], level: m[3], text: m[4] }));
const marks = (r) => entries(r).map((e) => e.text.match(/m3:[a-z]+-\d+/)?.[0]).filter(Boolean);

test('head-time output is captured in order through the document_start buffer, with CiC framing and levels', async () => {
  const r = await poll(async () => { const x = await read({ pattern: '^m3:' }); return marks(x).length >= HEAD.length && x; }, 'all nine page marks');
  assert.match(body(r), /^Found (\d+) console messages/);
  assert.deepEqual(marks(r).slice(0, HEAD.length), HEAD, 'no head-time mark is missed (S6)');
  const es = entries(r);
  assert.deepEqual(es.map((e) => e.n), es.map((_, i) => i + 1), 'entries are numbered [1]..[N]');
  assert.ok(es.every((e) => /^\d{2}:\d{2}:\d{2}/.test(e.time)), JSON.stringify(es.map((e) => e.time)));
  const level = (m) => es.find((e) => e.text.includes(m)).level;
  assert.deepEqual(['m3:head-3', 'm3:head-4'].map(level), ['WARN', 'ERROR']);
  assert.ok(es.find((e) => e.text.includes('m3:head-6')).text.includes('{"n":6}'), 'objects are serialised');
});

test('entries are labelled page-sourced', async () => {
  const r = await read({ pattern: 'm3:head-1' });
  assert.match(body(r), /page[- ]sourced|source: page|\(page\)|\[page\]/i);
});

test('errors: a thrown listener exception and an unhandled rejection arrive as errors; onlyErrors filters', async () => {
  const { Emit } = await refs(c, t.tabId, ['Emit']);
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, ref: Emit });
  const all = await poll(async () => { const x = await read(); const b = body(x); return b.includes('m3:thrown') && b.includes('m3:rejected') && b.includes('m3:click-log') && x; }, 'click output');
  const es = entries(all);
  for (const m of ['m3:thrown', 'm3:rejected']) assert.ok(ERRORISH.includes(es.find((e) => e.text.includes(m)).level), m);
  const errs = await read({ onlyErrors: true });
  const eb = body(errs);
  for (const m of ['m3:thrown', 'm3:rejected', 'm3:head-4']) assert.ok(eb.includes(m), `${m} missing from onlyErrors:\n${eb}`);
  for (const m of ['m3:click-log', 'm3:head-1', 'm3:head-3']) assert.ok(!eb.includes(m), `${m} is not an error:\n${eb}`);
  assert.ok(entries(errs).every((e) => ERRORISH.includes(e.level)), eb);
});

test('a CSP violation is captured', async () => {
  const { 'Violate CSP': v } = await refs(c, t.tabId, ['Violate CSP']);
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, ref: v });
  // a cross-origin blockedURI is reduced to its origin (CSP3 report stripping)
  const host = h.server.b.replace(/^http:\/\//, '').replace(/[.]/g, '\\.');
  const r = await poll(async () => { const x = await read({ pattern: host }); return entries(x).length && x; }, 'CSP violation entry');
  assert.ok(entries(r).some((e) => e.text.includes(h.server.b)), body(r));
});

test('pattern is a regex; limit shows the first L of N', async () => {
  const r = await read({ pattern: 'm3:head-[12] ' });
  assert.deepEqual(marks(r), ['m3:head-1', 'm3:head-2']);
  const lim = await read({ pattern: '^m3:', limit: 2 });
  const m = body(lim).match(/^Found (\d+) console messages \(showing first 2 of (\d+)\)/);
  assert.ok(m, body(lim));
  assert.equal(m[1], m[2]);
  assert.ok(Number(m[2]) >= HEAD.length);
  assert.deepEqual(marks(lim), HEAD.slice(0, 2));
});

test('same-origin navigation keeps the history; clear empties it and reports what it returned', async () => {
  const n0 = entries(await read({ pattern: '^m3:' })).length;
  const u = uniq(`${h.server.a}/m3/console.html?again`);
  await c.ok('navigate', { tabId: t.tabId, url: u });
  t.ctx = await loaded(h, u);
  const r = await poll(async () => { const x = await read({ pattern: '^m3:load-9' }); return entries(x).length >= 2 && x; }, 'second load marks');
  assert.equal(entries(r).length, 2, 'both loads of the origin are kept');
  assert.ok(entries(await read({ pattern: '^m3:' })).length >= n0 + HEAD.length);

  const cleared = await read({ clear: true });
  assert.ok(entries(cleared).length > 0, 'clear still returns the messages it clears');
  const after = await read({ pattern: '^m3:' });
  assert.equal(entries(after).length, 0, body(after));
});

test('a cross-origin navigation resets the history; the empty case says when tracking started', async () => {
  const u = uniq(`${h.server.b}/m3/console.html`);
  await c.ok('navigate', { tabId: t.tabId, url: uniq(`${h.server.a}/m3/console.html`) });
  await poll(async () => entries(await read({ pattern: '^m3:load-9' })).length >= 1, 'a-origin output');
  await c.ok('navigate', { tabId: t.tabId, url: u });
  t.ctx = await loaded(h, u);
  const r = await poll(async () => { const x = await read({ pattern: '^m3:' }); return marks(x).length >= HEAD.length && x; }, 'b-origin output');
  assert.deepEqual(marks(r), HEAD, `only the new origin's entries remain:\n${body(r)}`);

  const blank = await agentTab(h, c, `${h.server.a}/m3/loop.html`);
  const empty = await c.ok('read_console_messages', { tabId: blank.tabId });
  assert.ok(!/^Found [1-9]/.test(body(empty)), body(empty));
  assert.match(body(empty), /tracking starts when the tab joins the (agent )?group/i);
});

test('user tabs are never read: a non-agent tab is refused', async () => {
  const r = await c.call('read_console_messages', { tabId: h.userTabId });
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes('Must be a tab in the current group. Use tabs_context_mcp first'), r.text);
});

test('a user tab that joins the agent group keeps what it logged before private', async () => {
  const u = uniq(`${h.server.a}/m3/wait.html?user=1`);
  const ctx = await h.bidi.createTab({ background: true });
  try {
    await h.bidi.navigate(ctx, u);
    await h.page(ctx, 'console.log("USER-PRIVATE bearer=abc123")');
    const tabs = await h.tabs();
    const ut = tabs.find((x) => x.url === u);
    const group = tabs.find((x) => x.id === t.tabId).groupId;
    assert.equal(ut.groupId, -1);
    await h.ext(`browser.tabs.group({ tabIds: [${ut.id}], groupId: ${group} }).then(() => true)`);
    await poll(async () => (await h.tabs()).find((x) => x.id === ut.id).groupId === group, 'the user tab joined the group');
    await h.page(ctx, 'console.log("after-join")');
    const r = await c.ok('read_console_messages', { tabId: ut.id });
    assert.ok(!body(r).includes('USER-PRIVATE'), body(r));
    assert.ok(body(r).includes('after-join'), body(r));
    await h.ext(`browser.tabs.ungroup(${ut.id}).then(() => true)`);
  } finally {
    await h.bidi.closeContext(ctx).catch(() => {});
  }
});
