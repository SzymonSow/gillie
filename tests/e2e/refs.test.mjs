import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refOf, poll, loaded, uniq } from './m1_helpers.mjs';

let h, c, tab;
const seen = new Set();
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  tab = await agentTab(h, c, `${h.server.a}/m2/refs.html`);
});
after(async () => { await h?.close(); });

async function all() {
  const t = (await c.ok('read_page', { tabId: tab.tabId, filter: 'all' })).text.split('\n\nTab Context:')[0];
  for (const m of t.matchAll(/\[ref_(\d+)\]/g)) seen.add(Number(m[1]));
  return t;
}
const click = (ref) => c.call('computer', { action: 'left_click', tabId: tab.tabId, ref });
const hits = () => h.page(tab.ctx, 'window.__hits');
const code = (r) => r._meta?.['gillie/code'];
const frameRef = (text, name) => {
  const m = text.match(new RegExp(`^ *button "${name}" \\[(ref_f(\\d+)_\\d+)\\]`, 'm'));
  assert.ok(m, `no frame button "${name}" in:\n${text}`);
  return { ref: m[1], k: m[2] };
};
const innerCtx = async () => {
  const find = (ts) => ts.flatMap((t) => [t, ...find(t.children ?? [])]);
  return poll(async () => find(await h.bidi.contexts()).find((x) => x.url.includes('label=Inner'))?.context, 'inner frame context');
};

test('refs survive re-renders of unrelated nodes; new nodes get fresh numbers', async () => {
  const t1 = await all();
  const before = {
    keep: refOf(t1, 'Keep me', 'button'),
    field: refOf(t1, 'Keep field', 'textbox'),
    play: refOf(t1, 'Play', 'button'),
    row: refOf(t1, 'Message B', 'button'),
    inner: frameRef(t1, 'Inner button').ref,
  };
  const old = new Set(seen);
  for (let i = 0; i < 3; i++) await h.page(tab.ctx, 'window.__churn()');
  const t2 = await all();
  assert.deepEqual({
    keep: refOf(t2, 'Keep me', 'button'),
    field: refOf(t2, 'Keep field', 'textbox'),
    play: refOf(t2, 'Play', 'button'),
    row: refOf(t2, 'Message B', 'button'),
    inner: frameRef(t2, 'Inner button').ref,
  }, before);
  const churn = Number(refOf(t2, 'Churn 3', 'button').slice(4));
  assert.ok(!old.has(churn), `a new element never takes a number used before (ref_${churn})`);
  const r = await click(before.keep);
  assert.ok(!r.isError, r.text);
  assert.equal((await hits()).at(-1), 'keep');
});

test('a re-rendered element is re-resolved by role and name, with a note', async () => {
  const old = refOf(await all(), 'Re-rendered', 'button');
  await h.page(tab.ctx, 'window.__rerender()');
  const r = await click(old);
  assert.ok(!r.isError, r.text);
  const m = r.text.match(new RegExp(`\\[note: ${old} re-resolved to (ref_\\d+)\\]`));
  assert.ok(m, r.text);
  assert.notEqual(m[1], old);
  assert.equal((await hits()).at(-1), 'rerender-2', 'page truth: the new element was clicked');
  assert.equal(refOf(await all(), 'Re-rendered', 'button'), m[1], 'read_page shows the re-resolved ref');
});

test('an ambiguous re-render gives stale_ref and clicks nothing', async () => {
  const old = refOf(await all(), 'Twin', 'button');
  await h.page(tab.ctx, 'window.__dupe()');
  const n = (await hits()).length;
  const r = await click(old);
  assert.equal(r.isError, true, r.text);
  assert.equal(code(r), 'stale_ref', r.text);
  assert.match(r.text, /call read_page/);
  assert.equal((await hits()).length, n);
});

test('a removed element gives stale_ref', async () => {
  const old = refOf(await all(), 'Vanishing', 'button');
  await h.page(tab.ctx, 'window.__remove()');
  const r = await click(old);
  assert.equal(code(r), 'stale_ref', r.text);
  assert.ok(r.text.includes(old), r.text);
});

test('a recycled list row (same element, new name) gives stale_ref naming both', async () => {
  const old = refOf(await all(), 'Message A', 'button');
  await h.page(tab.ctx, 'window.__recycle()');
  const n = (await hits()).length;
  const r = await click(old);
  assert.equal(code(r), 'stale_ref', r.text);
  assert.ok(r.text.includes(`${old} was "Message A", now "Message Z"`), r.text);
  assert.equal((await hits()).length, n, 'nothing clicked');
});

test('a toggled label outside lists proceeds with a name-change note', async () => {
  const old = refOf(await all(), 'Play', 'button');
  await h.page(tab.ctx, 'window.__toggle()');
  const r = await click(old);
  assert.ok(!r.isError, r.text);
  assert.ok(r.text.includes('[note: name changed: Play → Pause]'), r.text);
  assert.equal((await hits()).at(-1), 'play');
});

test('a frame named only by its name attribute keeps its ref inside a list', async () => {
  const t = await all();
  const ref = refOf(t, 'adframe', 'iframe');
  for (let i = 0; i < 2; i++) {
    const r = await click(ref);
    assert.ok(!r.isError, `click on ${ref}: ${r.text}`);
  }
  assert.equal(refOf(await all(), 'adframe', 'iframe'), ref);
});

test('unknown and malformed refs', async () => {
  const r = await click('ref_987654');
  assert.equal(code(r), 'no_such_element', r.text);
  assert.ok(r.text.includes('No element found with reference: "ref_987654". The element may have been removed from the page.'), r.text);
  const bad = await click('button-7');
  assert.equal(code(bad), 'bad_args', bad.text);
  const sub = await c.call('read_page', { tabId: tab.tabId, ref_id: 'ref_987654' });
  assert.equal(code(sub), 'no_such_element', sub.text);
});

test('an element under an overlay gives obscured and is not clicked', async () => {
  const t = await all();
  const covered = refOf(t, 'Covered action', 'button');
  await h.page(tab.ctx, 'window.__cover(true)');
  try {
    const n = (await hits()).length;
    const r = await click(covered);
    assert.equal(code(r), 'obscured', r.text);
    assert.match(r.text, new RegExp(`${covered} is covered by dialog "Cookies" \\[ref_\\d+\\]`));
    assert.equal((await hits()).length, n, 'nothing clicked');
  } finally {
    await h.page(tab.ctx, 'window.__cover(false)');
  }
  const r = await click(covered);
  assert.ok(!r.isError, r.text);
  assert.equal((await hits()).at(-1), 'covered');
});

test('a new document in a frame invalidates its frame refs', async () => {
  const { ref: old, k } = frameRef(await all(), 'Inner button');
  const ctx = await innerCtx();
  await h.page(ctx, '(window.__mark = 1)');
  await h.page(tab.ctx, 'document.querySelector("iframe[title=\'Inner frame\']").contentWindow.location.reload()');
  await poll(() => h.page(ctx, 'window.__mark === undefined && document.readyState === "complete"').catch(() => false), 'inner frame reload');
  const r = await click(old);
  assert.equal(code(r), 'stale_ref', r.text);
  const now = frameRef(await all(), 'Inner button');
  assert.notEqual(now.k, k, `the new document gets a new frame ordinal (${old} -> ${now.ref})`);
  const ok = await click(now.ref);
  assert.ok(!ok.isError, ok.text);
  assert.equal(await h.page(ctx, 'window.__clicks'), 1);
});

test('navigation makes old refs stale; ref numbers are never reused in the tab', async () => {
  const t = await all();
  const keep = refOf(t, 'Keep me', 'button');
  const url = uniq(`${h.server.a}/m2/refs.html?second=1`);
  await c.ok('navigate', { tabId: tab.tabId, url });
  tab.ctx = await loaded(h, url);
  const r = await click(keep);
  assert.equal(code(r), 'stale_ref', r.text);
  assert.ok(r.text.includes(`page changed since snapshot (${keep} is from a previous page); call read_page`), r.text);
  const sub = await c.call('read_page', { tabId: tab.tabId, ref_id: keep });
  assert.equal(code(sub), 'stale_ref', sub.text);
  assert.equal((await hits()).length, 0, 'nothing clicked on the new page');

  const max = Math.max(...seen);
  const fresh = [...(await all()).matchAll(/\[ref_(\d+)\]/g)].map((m) => Number(m[1]));
  assert.ok(fresh.length > 5 && Math.min(...fresh) > max, `new page refs ${Math.min(...fresh)}.. must all exceed ${max}`);
  const again = await click(refOf(await all(), 'Keep me', 'button'));
  assert.ok(!again.isError, again.text);
  assert.deepEqual(await hits(), ['keep']);
});
