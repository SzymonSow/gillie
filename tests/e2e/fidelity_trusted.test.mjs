import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, sleep } from './m1_helpers.mjs';

// L0 against a trusted (BiDi) reference on the same injected fixture, in hidden tabs: the M3 review cases (P1–P17, R1–R12).
const NONE = '[effect: none — the page may ignore synthetic input';
const effects = (text) => [...text.matchAll(/\[effect: ([^\]]*)\]/g)].map((m) => m[1]);

let h, c;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
});
after(async () => { await h?.close(); });

const inj = (ctx, html, js = '') => h.page(ctx, `(() => { document.body.innerHTML = ${JSON.stringify(html)}; window.__L = []; ${js}; return 1; })()`);
const centre = (ctx, sel) => h.page(ctx, `(({ left, top, width, height }) => [Math.round(left + width / 2), Math.round(top + height / 2)])(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect())`);
const fresh = async (html, js) => {
  const t = await agentTab(h, c, `${h.server.a}/title.html`);
  await inj(t.ctx, html, js);
  return t;
};
const act = async (t, args) => {
  const r = await c.call('computer', { tabId: t.tabId, ...args });
  assert.ok(!r.isError, `computer ${JSON.stringify(args)}: ${r.text}`);
  return r.text.split('\n\nTab Context:')[0];
};

async function trusted(html, js, fn) {
  const ctx = await h.bidi.createTab({ background: true });
  try {
    await h.bidi.navigate(ctx, `${h.server.a}/title.html?trusted=${Math.random()}`);
    await inj(ctx, html, js);
    await fn(ctx);
    return await h.page(ctx, 'window.__L');
  } finally {
    await h.bidi.closeContext(ctx).catch(() => {});
  }
}
const pointer = (ctx, actions) =>
  h.bidi.send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions }] });
const tClick = async (ctx, [x, y], button = 0, n = 1) => {
  const acts = [{ type: 'pointerMove', x, y }];
  for (let i = 0; i < n; i++) acts.push({ type: 'pointerDown', button }, { type: 'pointerUp', button });
  await pointer(ctx, acts);
  await h.bidi.send('input.releaseActions', { context: ctx });
};
const tKeys = async (ctx, keys) => {
  const actions = keys.flatMap((k) => [{ type: 'keyDown', value: k }, { type: 'keyUp', value: k }]);
  await h.bidi.send('input.performActions', { context: ctx, actions: [{ type: 'key', id: 'kb', actions }] });
  await h.bidi.send('input.releaseActions', { context: ctx });
};

test('click then type in a prefilled input and textarea inserts at the click point, like a trusted click', async () => {
  const H = '<input id="i" value="hello" style="width:300px;font-size:16px"><br><textarea id="ta" style="width:300px;height:30px;font-size:16px">line one</textarea>';
  const t = await fresh(H);
  const pi = await centre(t.ctx, '#i');
  await act(t, { action: 'left_click', coordinate: pi });
  assert.match(await act(t, { action: 'type', text: 'X' }), /\[effect: value changed\]/);
  await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#ta') });
  await act(t, { action: 'type', text: '!' });
  const ref = await trusted(H, '', async (ctx) => {
    await tClick(ctx, pi);
    await tKeys(ctx, ['X']);
    await h.page(ctx, '(__L.push(document.getElementById("i").value), 1)');
  });
  assert.deepEqual([await h.page(t.ctx, 'i.value')], ref);
  assert.equal(await h.page(t.ctx, 'ta.value'), 'line one!');
});

test('hidden tab: focus, blur and change reach the page around clicks and Tab (open-on-focus, validate-on-blur)', async () => {
  const t = await fresh('<input id="q"><ul id="sugg" role="listbox" hidden><li role="option">Apple</li></ul><input id="other">',
    `for (const ty of ['focus','focusin','blur','focusout','change']) q.addEventListener(ty, (e) => __L.push(ty + (e.relatedTarget ? '>' + e.relatedTarget.id : '')));
     q.addEventListener('focus', () => { sugg.hidden = false; });`);
  assert.equal(await h.page(t.ctx, 'document.hasFocus()'), false, 'the case S16 measured: no system focus');
  const r = await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#q') });
  assert.ok(effects(r).some((e) => e.startsWith('listbox opened')), r);
  await act(t, { action: 'type', text: 'ap' });
  await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#other') });
  assert.deepEqual(await h.page(t.ctx, '__L'), ['focus', 'focusin', 'change', 'blur>other', 'focusout>other']);
  // Tab moves focus the same way
  await h.page(t.ctx, '(__L.length = 0, 1)');
  await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#q') });
  await act(t, { action: 'type', text: 'x' });
  await act(t, { action: 'key', text: 'Tab' });
  assert.deepEqual(await h.page(t.ctx, '[__L, document.activeElement.id]'), [['focus>other', 'focusin>other', 'change', 'blur>other', 'focusout>other'], 'other']);
});

test('hover: enter and leave reach every ancestor, over and out carry relatedTarget, as for a trusted pointer', async () => {
  const H = '<nav id="wrap" style="padding:30px;width:400px"><a id="a1" href="#x" style="display:inline-block;padding:10px">Products</a> <a id="a2" href="#y" style="display:inline-block;padding:10px">Pricing</a></nav>';
  const J = `for (const id of ['wrap','a1','a2']) for (const ty of ['mouseenter','pointerenter','mouseleave','pointerleave']) document.getElementById(id).addEventListener(ty, () => __L.push(ty + '@' + id));
    for (const ty of ['mouseover','mouseout']) document.addEventListener(ty, (e) => e.target.id && __L.push(ty + '@' + e.target.id + ' rel=' + (e.relatedTarget?.id || '-')));`;
  const t = await fresh(H, J);
  const [p1, p2] = [await centre(t.ctx, '#a1'), await centre(t.ctx, '#a2')];
  await act(t, { action: 'hover', coordinate: p1 });
  await h.page(t.ctx, '(__L.length = 0, 1)');
  await act(t, { action: 'hover', coordinate: p2 });
  // one action sequence: a hidden tab keeps no hover state between two performActions calls
  const all = await trusted(H, J, (ctx) => pointer(ctx, [[2, 2], p1, p2].map(([x, y]) => ({ type: 'pointerMove', x, y }))));
  const ref = all.slice(all.lastIndexOf('mouseenter@a1') + 1);
  assert.deepEqual(await h.page(t.ctx, '__L'), ref);
  await act(t, { action: 'hover', coordinate: [700, 400] });
  assert.ok((await h.page(t.ctx, '__L')).includes('mouseleave@wrap'), 'leaving the nav fires mouseleave on it');
});

test('effect detection: a tabindex=-1 page wrapper with a clock, a countdown button and a re-rendered status give effect: none', async () => {
  const worker = `new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 30)'])))`;
  const t = await fresh(`<main tabindex="-1"><p>Time: <span id="clock">0</span></p><p id="dead">A plain paragraph.</p>
      <button id="resend" aria-disabled="true">Resend code in <span id="s">300</span>s</button>
      <div id="w"></div><button id="nothing">Does nothing</button><div id="lw"></div></main>`,
    `let n = 300; ${worker}.onmessage = () => { clock.textContent = String(performance.now()); s.textContent = String(--n);
       w.innerHTML = '<span role="status">Online: ' + (n % 7) + '</span>'; lw.innerHTML = '<ul role="listbox" aria-label="Feed"><li role="option">x</li></ul>'; };
     resend.addEventListener('click', () => __L.push('ignored'));`);
  await sleep(2500);
  for (const sel of ['#dead', '#resend', '#nothing', '#dead', '#resend', '#nothing']) {
    const r = await act(t, { action: 'left_click', coordinate: await centre(t.ctx, sel) });
    assert.ok(r.includes(NONE), `${sel}: ${r}`);
  }
  assert.deepEqual(await h.page(t.ctx, '__L'), ['ignored', 'ignored']);
  // a dialog that really opens next to that noise still counts
  await h.page(t.ctx, `(nothing.onclick = () => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Real'); d.textContent = 'x'; document.getElementById('w').after(d); }, 1)`);
  const r = await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#nothing') });
  assert.ok(effects(r).includes('dialog opened "Real"'), r);
});

test('effect detection: "Next page" fetching a path already requested with another query counts as a request', async () => {
  const aux = h.aux.base;
  const t = await fresh('<button id="next">Next page</button><ol id="rows"><li>row 1</li></ol>',
    `fetch('${aux}/m3/data.json?page=1', { mode: 'no-cors' }); next.addEventListener('click', () => { fetch('${aux}/m3/data.json?page=2&delay=600', { mode: 'no-cors' }).then(() => { rows.innerHTML = '<li>row 2</li>'; __L.push('rendered'); }); });`);
  await sleep(1000);
  const r = await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#next') });
  assert.ok(effects(r).includes('request GET /m3/data.json'), r);
});

test('scroll: a wheel over a frame that cannot scroll scrolls the page; a locked root (overflow:hidden) does not move', async () => {
  const t = await fresh('<div style="height:100px"></div><iframe src="/title.html?embed=1" style="width:600px;height:500px;border:0;display:block"></iframe><div style="height:4000px"></div>');
  await sleep(1000);
  const r = await c.call('computer', { tabId: t.tabId, action: 'scroll', coordinate: [300, 350], scroll_direction: 'down', scroll_amount: 3 });
  assert.match(r.text, /^Scrolled down by 3 ticks at \(300, 350\) \[note: the frame at that point could not scroll, so the page scrolled\]/);
  assert.equal(await h.page(t.ctx, 'scrollY'), 300);
  await inj(t.ctx, '<div style="height:4000px">tall</div>', `document.documentElement.style.overflow = 'hidden'; scrollTo(0, 0)`);
  const locked = await c.call('computer', { tabId: t.tabId, action: 'scroll', coordinate: [300, 300], scroll_direction: 'down', scroll_amount: 3 });
  assert.match(locked.text, /\[note: reached end\]/);
  assert.equal(await h.page(t.ctx, 'scrollY'), 0);
});

test('keys: PageDown, End and ArrowDown scroll the page with focus on a button or checkbox; focus stays', async () => {
  const t = await fresh('<button id="btn">Show more</button><input type="checkbox" id="cb"><div style="height:5000px"></div>');
  for (const id of ['btn', 'cb']) {
    await h.page(t.ctx, `(scrollTo(0, 0), document.getElementById('${id}').focus(), 1)`);
    const r = await act(t, { action: 'key', text: 'Page_Down' });
    assert.ok(effects(r).some((e) => e.startsWith('scrolled to')), r);
    assert.ok((await h.page(t.ctx, 'scrollY')) > 300);
    await act(t, { action: 'key', text: 'End' });
    assert.deepEqual(await h.page(t.ctx, '[scrollY > 4000, document.activeElement.id]'), [true, id]);
  }
});

test('drag: a list that sets draggable in its pointerdown handler (SortableJS on Firefox) gets dragstart and drop', async () => {
  const t = await fresh('<ul id="list" style="list-style:none;padding:0;width:200px"><li id="a" style="height:40px">A</li><li id="b" style="height:40px">B</li><li id="cc" style="height:40px">C</li></ul>',
    `list.addEventListener('pointerdown', (e) => { e.target.closest('li').draggable = true; });
     list.addEventListener('dragstart', (e) => { __L.push('dragstart'); e.dataTransfer.setData('text/plain', e.target.id); });
     list.addEventListener('dragover', (e) => e.preventDefault());
     list.addEventListener('drop', (e) => { e.preventDefault(); __L.push('drop:' + e.dataTransfer.getData('text/plain') + '->' + e.target.closest('li').id); });`);
  await act(t, { action: 'left_click_drag', start_coordinate: await centre(t.ctx, '#a'), coordinate: await centre(t.ctx, '#cc') });
  assert.deepEqual(await h.page(t.ctx, '__L'), ['dragstart', 'drop:a->cc']);
});

test('pointer sequences match a trusted click: disabled control, a press that replaces its target, right click, view', async () => {
  const cases = [
    ['disabled button in a clickable wrapper', '<div id="dw" style="padding:20px"><button id="dis" disabled style="width:200px;height:40px">Disabled</button></div>',
      `for (const ty of ['pointerdown','mousedown','mouseup','click']) dw.addEventListener(ty, (e) => __L.push(ty + '@' + e.target.id));`, '#dis', 0],
    ['mousedown replaces the target', '<div id="list" style="padding:10px"><div id="item" style="height:40px">Item</div></div>',
      `list.addEventListener('mousedown', (e) => { __L.push('down@' + e.target.id); list.innerHTML = '<div id="item2" style="height:40px">Item</div>'; });
       document.addEventListener('mouseup', (e) => __L.push('up@' + e.target.id)); document.addEventListener('click', (e) => __L.push('click@' + e.target.id));`, '#item', 0],
    ['right click', '<div id="rc" style="width:200px;height:100px"></div>',
      `for (const ty of ['pointerdown','mousedown','contextmenu','pointerup','mouseup','auxclick','click']) rc.addEventListener(ty, (e) => { __L.push(ty + ':' + e.button + '/' + e.buttons + ':' + (e.view === window)); if (ty === 'contextmenu') e.preventDefault(); });`, '#rc', 2],
  ];
  for (const [what, H, J, sel, button] of cases) {
    const t = await fresh(H, J);
    const p = await centre(t.ctx, sel);
    const r = await act(t, { action: button === 2 ? 'right_click' : 'left_click', coordinate: p });
    const ref = await trusted(H, J, (ctx) => tClick(ctx, p, button));
    assert.deepEqual(await h.page(t.ctx, '__L'), ref, what);
    if (sel === '#dis') assert.ok(r.includes('[note: the element is disabled]'), r);
  }
});

test('double click selects the word; a listbox option click selects it; Escape closes a modal dialog', async () => {
  const t = await fresh('<p id="para" style="font-size:20px">alpha beta gamma</p><select id="lb" size="4"><option>One</option><option>Two</option><option>Three</option><option>Four</option></select><dialog id="dlg"><p>Modal</p></dialog>');
  const wp = await h.page(t.ctx, `(() => { const n = para.firstChild; const r = document.createRange(); r.setStart(n, 6); r.setEnd(n, 10); const b = r.getBoundingClientRect(); return [Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)]; })()`);
  await act(t, { action: 'double_click', coordinate: wp });
  assert.equal(await h.page(t.ctx, 'String(getSelection())'), 'beta');
  const r = await act(t, { action: 'left_click', coordinate: await centre(t.ctx, '#lb option:nth-child(3)') });
  assert.equal(await h.page(t.ctx, 'lb.value'), 'Three');
  assert.ok(effects(r).includes('value changed'), r);
  await h.page(t.ctx, '(dlg.showModal(), 1)');
  const esc = await act(t, { action: 'key', text: 'Escape' });
  assert.equal(await h.page(t.ctx, 'dlg.open'), false, esc);
});

test('a click inside a padded, bordered iframe lands at the frame-local point', async () => {
  const t = await fresh('<iframe id="f" src="/title.html?inner=1" style="position:absolute;left:50px;top:200px;width:400px;height:200px;padding:40px;border:5px solid black"></iframe>');
  await sleep(1000);
  await h.page(t.ctx, `(() => { const d = f.contentDocument; d.body.style.margin = '0'; d.body.innerHTML = '<div style="width:400px;height:200px"></div>'; d.addEventListener('click', (e) => parent.__L.push([e.clientX, e.clientY])); return 1; })()`);
  await act(t, { action: 'left_click', coordinate: [50 + 5 + 40 + 100, 200 + 5 + 40 + 100] });
  assert.deepEqual(await h.page(t.ctx, '__L'), [[100, 100]]);
});
