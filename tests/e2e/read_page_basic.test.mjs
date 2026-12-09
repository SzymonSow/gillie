import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refOf } from './m1_helpers.mjs';

let h, c, tab, all;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  tab = await agentTab(h, c, `${h.server.a}/readpage.html`);
});
after(async () => { await h?.close(); });

const read = (args = {}) => c.ok('read_page', { tabId: tab.tabId, ...args });
const line = (text, re) => text.split('\n').find((l) => re.test(l));
const indent = (l) => l.match(/^ */)[0].length;

test('header line: URL, title, viewport size, scroll position and scope', async () => {
  all = (await read({ filter: 'all' })).text;
  const vp = await h.page(tab.ctx, '({ w: innerWidth, h: innerHeight })');
  const esc = tab.url.replace(/[.?]/g, '\\$&');
  assert.match(all.split('\n')[0], new RegExp(`^# ${esc} \\| "Gillie fixture read_page" \\| viewport ${vp.w}x${vp.h} @ 0,0 of \\d+ \\| scope: `));
});

test('CiC lines: role, name, ref and attributes', () => {
  assert.match(all, /^ *heading "Read page fixture" \[ref_\d+\] \[level=1\]$/m);
  assert.match(all, /^ *button "Save" \[ref_\d+\]$/m);
  assert.match(all, /^ *link "Counter page" \[ref_\d+\] href="\/counter\.html"$/m);
  assert.match(all, /^ *textbox "Query" \[ref_\d+\] placeholder="Search here"$/m);
  assert.match(all, /^ *checkbox "Remember me" \[ref_\d+\] \[checked\]$/m);
  assert.match(all, /^ *(text|paragraph)\b.*"Some paragraph text\."$/m);
  assert.match(all, /^ *navigation "Primary" \[ref_\d+\]/m);
  assert.ok(indent(line(all, /link "Counter page"/)) > indent(line(all, /navigation "Primary"/)), 'the link is nested under its navigation');
  const nums = [...all.matchAll(/\[ref_(\d+)\]/g)].map((m) => m[1]);
  assert.equal(new Set(nums).size, nums.length, 'every ref is unique');
});

test('filter interactive keeps controls and headings, drops text lines', async () => {
  const { text } = await read({ filter: 'interactive' });
  for (const re of [/button "Save" \[ref_\d+\]/, /link "Counter page" \[ref_\d+\]/, /textbox "Query" \[ref_\d+\]/, /heading "Read page fixture" \[ref_\d+\]/]) assert.match(text, re);
  assert.doesNotMatch(text, /Some paragraph text/);
});

test('refs are stable across snapshots and drive actions', async () => {
  const again = (await read({ filter: 'all' })).text;
  const save = refOf(all, 'Save', 'button');
  assert.equal(refOf(again, 'Save', 'button'), save);
  const def = (await read()).text;
  assert.equal(refOf(def, 'Save', 'button'), save, 'the default filter reuses the same ref');
  const r = await c.ok('computer', { action: 'left_click', tabId: tab.tabId, ref: save });
  assert.match(r.text, new RegExp(`^Clicked on element ${save}\\b`));
  assert.equal(await h.page(tab.ctx, 'window.__clicks'), 1);
});

test('read_page leaves the page untouched and the tab hidden', async () => {
  const before = await h.page(tab.ctx, '({ html: document.documentElement.outerHTML.length, y: scrollY, active: document.activeElement.tagName, hidden: document.hidden })');
  await read({ filter: 'all' });
  const after = await h.page(tab.ctx, '({ html: document.documentElement.outerHTML.length, y: scrollY, active: document.activeElement.tagName, hidden: document.hidden })');
  assert.deepEqual(after, before);
  assert.equal(after.hidden, true);
});

test('max_chars above the 200000 hard cap and a non-positive depth are refused, not passed through', async () => {
  for (const args of [{ max_chars: 1000000 }, { max_chars: 0 }, { depth: 0 }, { depth: 1.5 }]) {
    const r = await c.call('read_page', { tabId: tab.tabId, filter: 'all', ...args });
    assert.equal(r.isError, true, `${JSON.stringify(args)}: ${r.text}`);
    assert.equal(r._meta?.['gillie/code'], 'bad_args', r.text);
  }
});
