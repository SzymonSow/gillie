import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refOf, poll } from './m1_helpers.mjs';

let h, c, tab, payCtx;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  tab = await agentTab(h, c, `${h.server.a}/m2/find.html?xo=${encodeURIComponent(h.server.b)}`);
  const flat = (ts) => ts.flatMap((t) => [t, ...flat(t.children ?? [])]);
  payCtx = await poll(async () => flat(await h.bidi.contexts()).find((x) => x.url.includes('label=Payment'))?.context, 'payment frame');
  await poll(() => h.page(payCtx, 'document.readyState === "complete"').catch(() => false), 'payment frame load');
});
after(async () => { await h?.close(); });

const LINE = /^- (ref_(?:f\d+_)?\d+): (\S+)(?: "((?:[^"\\]|\\.)*)")?/;

async function find(query, extra = {}) {
  const r = await c.call('find', { tabId: tab.tabId, query, ...extra });
  const body = r.text.split('\n\nTab Context:')[0];
  const results = body.split('\n').map((l) => l.match(LINE)).filter(Boolean).map((m) => ({ ref: m[1], role: m[2], name: m[3] ?? '' }));
  return { r, body, results };
}

// page truth: click the ref and see which element the page itself recorded (frame elements count in their own document)
async function clicked(ref) {
  const before = { top: (await h.page(tab.ctx, 'window.__hits')).length, pay: await h.page(payCtx, 'window.__clicks') };
  const r = await c.call('computer', { action: 'left_click', tabId: tab.tabId, ref });
  assert.ok(!r.isError, `click ${ref}: ${r.text}`);
  if ((await h.page(payCtx, 'window.__clicks')) > before.pay) return 'payment-frame';
  const after = await h.page(tab.ctx, 'window.__hits');
  assert.equal(after.length, before.top + 1, `exactly one recorded click for ${ref}: ${JSON.stringify(after.slice(before.top))}`);
  return after.at(-1);
}

const TOP1 = [
  ['search box', 'searchbox'],
  ['search products', 'searchbox'],
  ['zaloguj', 'login'],
  ['przycisk wyslij zamowienie', 'order'],
  ['cart button', 'cart'],
  ['newsletter email field', 'news-email'],
  ['haslo', 'login-pass'],
  ['zaznacz akceptuje regulamin', 'terms'],
  ['regulamin sklepu link', 'terms-link'],
  ['apply coupon', 'coupon'],
  ['coupon code field', 'coupon-field'],
  ['payment button', 'payment-frame'],
];

test('output follows the CiC shape', async () => {
  const { r, body, results } = await find('subscribe');
  assert.ok(!r.isError, r.text);
  assert.match(body, /^Found \d+ matching elements?(?: \(showing first \d+, use a more specific query to narrow results\))?\n\n- ref_/);
  assert.ok(results.length >= 1 && results.length <= 20);
  assert.deepEqual(results[0], { ref: results[0].ref, role: 'button', name: 'Subscribe' });
});

for (const [query, want] of TOP1) {
  test(`top hit for "${query}" is ${want}`, async () => {
    const { r, results } = await find(query);
    assert.ok(!r.isError && results.length, r.text);
    assert.equal(await clicked(results[0].ref), want, r.text);
  });
}

test('closed shadow and cross-origin frame hits carry the refs read_page uses', async () => {
  const all = (await c.ok('read_page', { tabId: tab.tabId, filter: 'all' })).text;
  assert.equal((await find('apply coupon')).results[0].ref, refOf(all, 'Apply coupon', 'button'));
  assert.equal((await find('zaloguj')).results[0].ref, refOf(all, 'Zaloguj się', 'button'));
  const pay = (await find('payment button')).results[0];
  assert.match(pay.ref, /^ref_f\d+_\d+$/);
  assert.ok(all.includes(`button "Payment button" [${pay.ref}]`), `same frame ref in read_page: ${pay.ref}`);
});

test('ambiguous duplicates are both in the top 2', async () => {
  const { r, results } = await find('remove');
  assert.ok(results.length >= 2, r.text);
  const got = [await clicked(results[0].ref), await clicked(results[1].ref)].sort();
  assert.deepEqual(got, ['remove-1', 'remove-2']);
});

test('role restricts candidates', async () => {
  const { r, results } = await find('search', { role: 'button' });
  assert.ok(results.length >= 1, r.text);
  assert.ok(results.every((x) => x.role === 'button'), r.text);
  assert.equal(await clicked(results[0].ref), 'search-btn');
});

test('limit caps the list', async () => {
  const { r, results } = await find('button', { limit: 2 });
  assert.ok(results.length >= 1 && results.length <= 2, r.text);
});

test('no confident match lists the closest candidates instead of guessing', async () => {
  const { r } = await find('xyzzy plugh');
  assert.match(r.text, /No confident match for "xyzzy plugh"; closest:/);
  const closest = r.text.split('\n').filter((l) => LINE.test(l));
  assert.ok(closest.length <= 5, r.text);
});

test('find leaves the page untouched and the tab hidden', async () => {
  const snap = '({ html: document.documentElement.outerHTML, hidden: document.hidden, active: document.activeElement?.localName })';
  const pre = await h.page(tab.ctx, snap);
  await find('subscribe');
  assert.deepEqual(await h.page(tab.ctx, snap), pre);
  assert.equal(pre.hidden, true);
});
