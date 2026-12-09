import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, refs, jpegSize, inBudget, pixelAt, near } from './m1_helpers.mjs';

const UNKNOWN_REF = 'No element found with reference: "ref_99999". The element may have been removed from the page.';

let h, c, counter, keys;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  counter = await agentTab(h, c, `${h.server.a}/counter.html`);
  keys = await agentTab(h, c, `${h.server.a}/keys.html`);
});
after(async () => { await h?.close(); });

const page = (t, expr) => h.page(t.ctx, expr);
const clicks = (t) => page(t, 'window.__log.filter((e) => e.type === "click")');
const act = (t, args) => c.call('computer', { tabId: t.tabId, ...args });

test('left_click by coordinate before any screenshot uses CSS px; one click event, untrusted (L0)', async () => {
  const r = await act(counter, { action: 'left_click', coordinate: [100, 120] });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /^Clicked at \(100, 120\)/);
  const got = await clicks(counter);
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.deepEqual([got[0].id, got[0].x, got[0].y, got[0].isTrusted, got[0].detail], ['big', 100, 120, false, 1]);
  assert.equal(got[0].hidden, true, 'the agent tab stayed hidden');
});

let shot;
test('screenshot of a hidden tab: CiC text, ss_ id, JPEG within the budget, viewport-sized at scale 1', async () => {
  const r = await act(counter, { action: 'screenshot' });
  assert.ok(!r.isError, r.text);
  const m = r.text.match(/^Successfully captured screenshot \((\d+)x(\d+), jpeg\) - ID: (ss_[0-9a-z]{8})\b/);
  assert.ok(m, r.text);
  assert.equal(r.images.length, 1);
  assert.equal(r.images[0].mimeType, 'image/jpeg');
  const size = jpegSize(r.images[0].data);
  assert.deepEqual([size.w, size.h], [Number(m[1]), Number(m[2])], 'reported size equals the JPEG frame');
  assert.ok(inBudget(size), JSON.stringify(size));
  const vp = await page(counter, '({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, hidden: document.hidden })');
  assert.equal(vp.hidden, true);
  if (inBudget({ w: vp.w * vp.dpr, h: vp.h * vp.dpr })) assert.deepEqual([size.w, size.h], [vp.w * vp.dpr, vp.h * vp.dpr]);
  shot = { ...size, id: m[3], vp };
  const px = await pixelAt(h, r.images[0].data, size.w / 2, (size.h * 210) / vp.h);
  assert.ok(near(px), `the pixels are the agent page's, not another tab's: ${px}`);

  const again = await act(counter, { action: 'screenshot' });
  assert.notEqual(again.text.match(/ss_[0-9a-z]{8}/)?.[0], shot.id, 'each screenshot gets its own id');
  assert.equal(await h.activeTabId(), h.userTabId, 'capture never activates the agent tab');
});

test('left_click by coordinate after a screenshot maps frame px to CSS px', async () => {
  const before = (await clicks(counter)).length;
  const [fx, fy] = [Math.round(shot.w * 50 / shot.vp.w), Math.round(shot.h * 60 / shot.vp.h)];
  const r = await act(counter, { action: 'left_click', coordinate: [fx, fy] });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, new RegExp(`^Clicked at \\(${fx}, ${fy}\\)`));
  const got = (await clicks(counter)).slice(before);
  assert.equal(got.length, 1);
  assert.ok(Math.abs(got[0].x - 50) <= 1 && Math.abs(got[0].y - 60) <= 1, JSON.stringify(got[0]));

  const out = await act(counter, { action: 'left_click', coordinate: [shot.w + 10, 5] });
  assert.equal(out.isError, true);
  assert.match(out.text, new RegExp(`^Coordinate \\(${shot.w + 10}, 5\\) is outside the coordinate frame \\(${shot.w}x${shot.h}\\)`));
  assert.equal((await clicks(counter)).length, before + 1, 'nothing was clicked for an out-of-frame coordinate');
});

test('left_click by ref: one click on the element, below the fold after an instant scroll', async () => {
  const r0 = await refs(c, counter.tabId, ['Count', 'Far button']);
  const before = (await clicks(counter)).length;
  const r = await act(counter, { action: 'left_click', ref: r0.Count });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, new RegExp(`^Clicked on element ${r0.Count}\\b`));
  const far = await act(counter, { action: 'left_click', ref: r0['Far button'] });
  assert.ok(!far.isError, far.text);
  const got = (await clicks(counter)).slice(before);
  assert.deepEqual(got.map((e) => e.id), ['count', 'far']);
  assert.ok(got[1].scrollY > 0, 'the far button was scrolled into view');
  assert.deepEqual(await page(counter, 'window.__clicks'), { big: 2, count: 1, far: 1 });

  const unknown = await act(counter, { action: 'left_click', ref: 'ref_99999' });
  assert.equal(unknown.isError, true);
  assert.ok(unknown.text.includes(UNKNOWN_REF), unknown.text);
});

test('type into the focused field: CiC text, trusted insertText input events, exact value', async () => {
  const { Name } = await refs(c, counter.tabId, ['Name']);
  assert.ok(!(await act(counter, { action: 'left_click', ref: Name })).isError);
  const text = 'héllo wörld';
  const r = await act(counter, { action: 'type', text });
  assert.ok(!r.isError, r.text);
  assert.ok(r.text.startsWith(`Typed "${text}"`), r.text);
  assert.equal(await page(counter, 'document.getElementById("name").value'), text);
  const inputs = await page(counter, 'window.__log.filter((e) => e.type === "input")');
  assert.equal(inputs.length, [...text].length);
  assert.ok(inputs.every((e) => e.isTrusted && e.inputType === 'insertText'), JSON.stringify(inputs));
  const downs = await page(counter, 'window.__log.filter((e) => e.type === "keydown").map((e) => e.key).join("")');
  assert.equal(downs, text, 'one keydown per character');
});

test('key: BackSpace with repeat, Tab moves focus, Enter submits, ctrl+a then BackSpace clears', async () => {
  const { First } = await refs(c, keys.tabId, ['First']);
  assert.ok(!(await act(keys, { action: 'left_click', ref: First })).isError);
  assert.ok(!(await act(keys, { action: 'type', text: 'abcd' })).isError);

  const bs = await act(keys, { action: 'key', text: 'BackSpace', repeat: 2 });
  assert.ok(!bs.isError, bs.text);
  assert.match(bs.text, /^Pressed \d+ keys?: BackSpace\b.*\(repeated 2 times\)/);
  assert.equal(await page(keys, 'document.getElementById("a").value'), 'ab');

  const tab = await act(keys, { action: 'key', text: 'Tab' });
  assert.ok(!tab.isError, tab.text);
  assert.equal(await page(keys, 'document.activeElement.id'), 'b');
  assert.ok(!(await act(keys, { action: 'type', text: 'xyz' })).isError);

  const enter = await act(keys, { action: 'key', text: 'Return' });
  assert.ok(!enter.isError, enter.text);
  assert.match(enter.text, /^Pressed \d+ keys?: Return\b/);
  const submits = await page(keys, 'window.__log.filter((e) => e.type === "submit")');
  assert.deepEqual(submits.map((e) => [e.a, e.b]), [['ab', 'xyz']]);

  assert.ok(!(await act(keys, { action: 'key', text: 'ctrl+a' })).isError);
  assert.deepEqual(await page(keys, '(({ selectionStart: s, selectionEnd: e, value: v }) => [s, e, v.length])(document.getElementById("b"))'), [0, 3, 3], 'ctrl+a selected the whole value');
  assert.ok(!(await act(keys, { action: 'key', text: 'BackSpace' })).isError);
  assert.equal(await page(keys, 'document.getElementById("b").value'), '');

  const downs = await page(keys, 'window.__log.filter((e) => e.type === "keydown" && (e.key.length > 1 || e.ctrl) && !["Control", "Shift", "Alt", "Meta"].includes(e.key)).map((e) => [e.key, e.isTrusted, e.ctrl])');
  assert.deepEqual(downs, [['Backspace', false, false], ['Backspace', false, false], ['Tab', false, false], ['Enter', false, false], ['a', false, true], ['Backspace', false, false]]);
});

// save_to_disk landed in M3 (computer_m3.test.mjs); trusted input (L1a) is M5
test('trusted:true is refused as unsupported instead of silently ignored', async () => {
  for (const args of [{ action: 'left_click', coordinate: [100, 120], trusted: true }]) {
    const before = (await clicks(counter)).length;
    const r = await act(counter, args);
    assert.equal(r.isError, true, r.text);
    assert.equal(r._meta?.['gillie/code'], 'unsupported', r.text);
    assert.equal(r.images.length, 0);
    assert.equal((await clicks(counter)).length, before, 'nothing ran');
  }
});
