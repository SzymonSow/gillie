import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs } from './m1_helpers.mjs';

const LABELS = ['Text', 'Search', 'Email', 'Website', 'Phone', 'Number', 'Range', 'Date', 'Time', 'Local time', 'Month', 'Week',
  'Colour', 'Notes', 'Agree', 'Small', 'Large', 'Fruit', 'Many', 'Fixed', 'Off number', 'Off select', 'Off box', 'Short'];

let h, c, forms, r;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  forms = await agentTab(h, c, `${h.server.a}/forms.html`);
  r = await refs(c, forms.tabId, LABELS);
});
after(async () => { await h?.close(); });

const fill = (label, value) => c.call('form_input', { tabId: forms.tabId, ref: r[label], value });
const values = () => h.page(forms.ctx, '__values()');
const events = (id) => h.page(forms.ctx, `(window.__events[${JSON.stringify(id)}] ?? []).map((e) => e.type)`);

test('text and textarea: CiC text with the previous value, input and change fired', async () => {
  for (const [label, id, prev] of [['Text', 'text', 'old'], ['Notes', 'ta', 'old notes']]) {
    const res = await fill(label, 'new value');
    assert.ok(!res.isError, res.text);
    assert.ok(res.text.startsWith(`Set text value to "new value" (previous: "${prev}")`), res.text);
    assert.equal((await values())[id], 'new value');
    const ev = await events(id);
    assert.ok(ev.includes('input') && ev.includes('change'), `${id}: ${ev}`);
  }
});

test('every typed input kind takes a valid value', async () => {
  const cases = [
    ['Search', 'search', 'shoes'], ['Email', 'email', 'a@b.example'], ['Website', 'url', 'https://example.com/'],
    ['Phone', 'tel', '+48 600 000 000'], ['Number', 'number', '42'], ['Range', 'range', '7'], ['Date', 'date', '2026-12-09'],
    ['Time', 'time', '13:45'], ['Local time', 'dtl', '2026-12-09T13:45'], ['Month', 'month', '2026-12'], ['Week', 'week', '2026-W50'],
    ['Colour', 'color', '#ff0000'],
  ];
  for (const [label, id, value] of cases) {
    const res = await fill(label, value);
    assert.ok(!res.isError, `${label}: ${res.text}`);
    assert.equal((await values())[id], value, label);
    assert.ok((await events(id)).includes('change'), `${label}: change fired`);
  }
});

test('a number field rejects a non-number and keeps its value', async () => {
  const before = (await values()).number;
  const res = await fill('Number', 'abc');
  assert.equal(res.isError, true, res.text);
  assert.equal((await values()).number, before);
});

test('checkbox: boolean values with CiC text; a string is refused', async () => {
  const on = await fill('Agree', true);
  assert.ok(!on.isError, on.text);
  assert.ok(on.text.startsWith('Checkbox checked (previous: false)'), on.text);
  assert.equal((await values()).cb, true);
  const off = await fill('Agree', false);
  assert.ok(off.text.startsWith('Checkbox unchecked (previous: true)'), off.text);
  assert.equal((await values()).cb, false);
  assert.ok((await events('cb')).includes('change'));
  const bad = await fill('Agree', 'yes');
  assert.equal(bad.isError, true, bad.text);
  assert.equal((await values()).cb, false);
});

test('radio: setting one checks it and unchecks the group', async () => {
  const res = await fill('Large', true);
  assert.ok(!res.isError, res.text);
  const v = await values();
  assert.deepEqual([v.r1, v.r2], [false, true]);
  assert.ok((await events('r2')).includes('change'));
});

test('select by option text and by value; 250-option select; missing option lists the options', async () => {
  const byText = await fill('Fruit', 'Banana');
  assert.ok(byText.text.startsWith('Selected option "Banana" in dropdown (previous: "Apple")'), byText.text);
  assert.equal((await values()).sel, 'b');
  const byValue = await fill('Fruit', 'c');
  assert.ok(byValue.text.startsWith('Selected option "Cherry" in dropdown (previous: "Banana")'), byValue.text);
  assert.equal((await values()).sel, 'c');
  assert.ok((await events('sel')).includes('change'));

  const many = await fill('Many', 'Option 200');
  assert.ok(!many.isError, many.text);
  assert.equal((await values()).many, 'o200');

  const missing = await fill('Fruit', 'Durian');
  assert.ok(missing.text.startsWith('Option "Durian" not found. Available options: "Apple" (value: "a"), "Banana" (value: "b"), "Cherry" (value: "c")'), missing.text);
  assert.equal((await values()).sel, 'c');
});

test('a React-like controlled input keeps the value form_input set', async () => {
  const react = await agentTab(h, c, `${h.server.a}/spikes/page-hooks-and-dialogs/react-like.html`);
  const rr = await refs(c, react.tabId, ['Name', 'Upper']);
  for (const [label, id, value, state] of [['Name', 'name', 'Ada', 'Ada'], ['Upper', 'upper', 'abc', 'ABC']]) {
    const res = await c.call('form_input', { tabId: react.tabId, ref: rr[label], value });
    assert.ok(!res.isError, res.text);
    const s = await h.page(react.ctx, `window.__state[${JSON.stringify(id)}]`);
    assert.equal(s.state, state, `${label}: the component saw the change`);
    assert.equal(s.dom, state, `${label}: the DOM shows the component state`);
    assert.ok(s.changes >= 1, JSON.stringify(s));
  }
});

test('disabled and read-only fields are refused whatever their type; maxlength is kept and reported', async () => {
  const before = await values();
  for (const [label, value, why] of [['Fixed', 'changed', 'read-only'], ['Off number', '5', 'disabled'], ['Off select', 'B', 'disabled'], ['Off box', true, 'disabled']]) {
    const res = await fill(label, value);
    assert.equal(res.isError, true, `${label}: ${res.text}`);
    assert.equal(res._meta?.['gillie/code'], 'bad_args', res.text);
    assert.match(res.text, new RegExp(`^ref_\\d+ is ${why}`), res.text);
  }
  const after = await values();
  assert.deepEqual([after.ro, after.offnum, after.offsel, after.offcb], [before.ro, before.offnum, before.offsel, before.offcb]);

  const short = await fill('Short', 'abcdef');
  assert.ok(!short.isError, short.text);
  assert.equal((await values()).short, 'abc');
  assert.ok(short.text.includes('[note: the field holds "abc"; it takes at most 3 characters]'), short.text);
});

test('an unknown ref gives the CiC no-element text', async () => {
  const res = await c.call('form_input', { tabId: forms.tabId, ref: 'ref_99999', value: 'x' });
  assert.equal(res.isError, true);
  assert.ok(res.text.includes('No element found with reference: "ref_99999"'), res.text);
});
