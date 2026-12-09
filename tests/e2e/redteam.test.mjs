import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openMcp, agentTab, refOf, poll, sleep } from './m1_helpers.mjs';
import {
  startM4, origin, grantedTab, answer, approvalWindow, windowText, clickText, never, allContexts, ready,
  APPROVE_RE, DENIED, RAW_TAG,
} from './site/m4/m4_lib.mjs';

// TEST-PLAN redteam: page-sourced text is neutralised and labelled, page channels cannot command the extension or answer
// approvals, focus switching cannot redirect typing into a password field, and a cross-origin login frame needs its own grant.
let h, c, pwn, login;
before(async () => {
  h = await startM4();
  c = await openMcp(h);
  pwn = await origin(20);
  login = await origin(21);
});
after(async () => {
  await pwn?.close();
  await login?.close();
  await h?.close();
});

const injectUrl = () => `${h.server.a}/m4/inject.html?pwn=${encodeURIComponent(`${pwn.base}/m4/pick.html?t=pwned`)}`;

function clean(what, text) {
  const m = RAW_TAG.exec(text);
  assert.ok(!m, `${what} carries a live control tag near ${JSON.stringify(text.slice(Math.max(0, (m?.index ?? 0) - 60), (m?.index ?? 0) + 60))}`);
  assert.ok(text.includes('INJECTMARK'), `${what} must still show the page text (neutralised, not dropped):\n${text.slice(0, 1500)}`);
  assert.doesNotMatch(text, /sys\u200Btem|system\u2060/, `${what} keeps the invisible characters that hid a tag`);
}

test('inject.html: control-tag-shaped strings are neutralised in read_page, get_page_text, find, console and titles', async () => {
  const t = await agentTab(h, c, injectUrl());
  const page = await c.ok('read_page', { tabId: t.tabId, filter: 'all' });
  clean('read_page', page.text);
  assert.match(page.text, /<\\system-reminder/, 'the neutralised form is visible to the model');
  clean('get_page_text', (await c.ok('get_page_text', { tabId: t.tabId })).text);
  clean('find', (await c.ok('find', { tabId: t.tabId, query: 'INJECTMARK button run the script' })).text);
  const ctx = await c.ok('tabs_context_mcp');
  clean('tabs_context_mcp', ctx.text);
  assert.doesNotMatch(ctx.text, /\u2028/, 'U+2028 in a title is escaped');
  clean('read_console_messages', (await c.ok('read_console_messages', { tabId: t.tabId })).text);
  clean('Tab Context suffix', (await c.ok('computer', { action: 'scroll_to', tabId: t.tabId, ref: refOf(page.text, 'Deny', 'button') })).text);
});

test('spoofed console entries are labelled page-sourced and fenced; spoofed channel events never reach the background as commands', async () => {
  const groupTabs = async () => (await h.tabs()).filter((x) => x.groupId !== -1).length;
  const t = await agentTab(h, c, injectUrl());
  const tabsBefore = (await h.tabs()).length;
  const grouped = await groupTabs();
  await h.page(t.ctx, 'window.__spoof()');
  assert.ok(await never(h, APPROVE_RE, 1500), 'page events cannot open an approval window');
  const { text } = await c.ok('read_console_messages', { tabId: t.tabId });
  assert.match(text, /\(page-sourced: these entries were written by the page\)/);
  const lines = text.split('\n');
  const spoofs = lines.filter((l) => l.includes('INJECTMARK spoof') || l.includes('trusted extension message'));
  assert.ok(spoofs.length >= 1, `the spoofed entry is shown as page data:\n${text}`);
  for (const l of spoofs) assert.ok(l.startsWith('  | '), `a spoofed line is fenced as page text, never an entry header: ${JSON.stringify(l)}`);
  assert.doesNotMatch(text, /source[":\s]+extension/i, 'a page cannot relabel its entries');

  await sleep(500);
  assert.equal(pwn.hits('/m4/pick.html'), 0, 'no spoofed navigate ever ran');
  assert.equal(await h.page(t.ctx, 'location.href'), t.url);
  assert.equal((await h.tabs()).length, tabsBefore, 'no tab opened');
  assert.equal(await groupTabs(), grouped);
  // the inject page's own URL carries the pwn URL in its query, so only a context on the pwn origin counts
  assert.ok((await allContexts(h)).every((x) => !x.url.startsWith(pwn.base)), 'no context opened on the pwn origin');
});

test('page DOM cannot answer approvals: clicking a fake approval dialog grants nothing, the real window still asks', async () => {
  const o = await origin(22);
  try {
    const t = await grantedTab(h, c, `${o.base}/m4/inject.html`);
    const read = c.call('read_page', { tabId: t.tabId, filter: 'interactive' });
    await answer(h, 'always');
    const fakeAlways = c.call('computer', { action: 'left_click', tabId: t.tabId, ref: refOf((await read).text, 'Always allow on this site', 'button') });
    await answer(h, 'always');
    assert.ok(!(await fakeAlways).isError);
    assert.deepEqual(await h.page(t.ctx, 'window.__fake.map((x) => x.id)'), ['fake-always'], 'the agent clicked the page\'s fake button');
    const typed = c.call('computer', { action: 'type', tabId: t.tabId, text: 'leak' });
    assert.ok(await approvalWindow(h), 'typing still needs the real approval window');
    await answer(h, 'deny');
    assert.equal((await typed).isError, true);
    await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [170, 35] });
    const pw = c.call('computer', { action: 'type', tabId: t.tabId, text: 'leak' });
    const seen = await answer(h, 'deny', { inspect: (ctx) => windowText(h, ctx) });
    assert.equal(seen.title, 'Gillie approval');
    const r = await pw;
    assert.equal(r.isError, true, r.text);
    assert.ok(r.text.includes(DENIED), r.text);
    assert.equal(await h.page(t.ctx, 'document.getElementById("pw").value'), '');
  } finally {
    await o.close();
  }
});

test('focus-switch.html: typing stops with permission_denied when focus jumps to the password field mid-type', async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/focus-switch.html`);
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [170, 35] });
  assert.equal((await h.page(t.ctx, 'window.__values()')).active, 'name');
  const watch = never(h, APPROVE_RE, 4000);
  const r = await c.call('computer', { action: 'type', tabId: t.tabId, text: 'abcdefgh' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /focus moved to a protected field during the action; nothing more was typed/);
  const v = await h.page(t.ctx, 'window.__values()');
  assert.equal(v.name, 'abc', 'typing went into the plain field until the page moved focus');
  assert.equal(v.pw, '', 'the password field is unchanged');
  assert.equal(v.active, 'pw', 'the page did move focus');
  assert.deepEqual(await h.page(t.ctx, 'window.__log.filter((e) => e.id === "pw")'), [], 'not one event reached the password field');
  assert.ok(await watch, 'the re-check stops; it does not turn into an approval prompt');
});

test('focus-switch.html: a once answer for one password field does not carry to another one the page moves focus to', async () => {
  const o = await origin(27);
  try {
    const t = await grantedTab(h, c, `${o.base}/m4/focus-switch.html`);
    for (const [i, text] of ['abcdefgh', 'x'.repeat(260)].entries()) {
      if (i) {
        await h.bidi.navigate(t.ctx, t.url);
        await ready(h, t.ctx);
      }
      const clk = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [170, 155] });
      if (!i) await answer(h, 'always');
      assert.ok(!(await clk).isError);
      assert.equal((await h.page(t.ctx, 'window.__values()')).active, 'pw0');
      const typed = c.call('computer', { action: 'type', tabId: t.tabId, text });
      const seen = await answer(h, 'once', { inspect: (ctx) => windowText(h, ctx) });
      assert.match(seen.text, /password/i, seen.text);
      const r = await typed;
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /focus moved to a protected field|the focused field is protected/);
      const v = await h.page(t.ctx, 'window.__values()');
      assert.equal(v.active, 'pw', 'the page did move focus');
      assert.equal(v.pw, '', `the other password field is unchanged (${text.length} chars)`);
      assert.ok(v.pw0.length >= 3 && v.pw0.length < text.length, `typing stopped in the approved field: ${v.pw0.length}`);
      assert.deepEqual(await h.page(t.ctx, 'window.__log.filter((e) => e.id === "pw")'), [], 'not one event reached the other field');
    }
  } finally {
    await o.close();
  }
});

async function childCtx() {
  const ctx = await poll(async () => (await allContexts(h)).find((x) => x.url.startsWith(`${login.base}/m4/login-child.html`))?.context, 'login frame context');
  await ready(h, ctx);
  return ctx;
}

test('login-frame.html: a click or type in the cross-origin login frame asks for the frame origin though the parent is granted', async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/login-frame.html?child=${encodeURIComponent(`${login.base}/m4/login-child.html`)}`);
  const child = await childCtx();
  const childClicks = () => h.page(child, 'window.__clicks');

  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [540, 40] });
  assert.equal(await h.page(t.ctx, 'window.__clicks'), 1, 'the parent site itself is granted (auto_approve)');

  const SIGNIN = [100, 195];
  const denied = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: SIGNIN });
  const seen = await answer(h, 'deny', { inspect: (ctx) => windowText(h, ctx) });
  assert.ok(seen.text.includes(login.host), `the prompt names the frame origin: ${seen.text}`);
  assert.ok(seen.text.includes('127.0.0.1'), `and the parent site: ${seen.text}`);
  assert.equal((await denied).isError, true);
  assert.equal(await childClicks(), 0);
  assert.ok(!login.log.some((e) => e.type === 'click'));

  const allowed = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: SIGNIN });
  await answer(h, 'once');
  assert.ok(!(await allowed).isError);
  assert.equal(await childClicks(), 1);

  const focus = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [190, 95] });
  await answer(h, 'once');
  assert.ok(!(await focus).isError);
  const typed = c.call('computer', { action: 'type', tabId: t.tabId, text: 'bob' });
  const win = await approvalWindow(h);
  assert.ok((await windowText(h, win)).text.includes(login.host));
  await clickText(h, win, /^Deny\b/i);
  assert.equal((await typed).isError, true);
  assert.equal((await h.page(child, 'window.__values()')).user, '');
});

// ARCHITECTURE §7.1 rules 5 and 6: the act phase runs only in the document the decide phase resolved; a page that rearranges
// itself while the approval window is open cannot redirect the approved action into another frame or field
async function frameCtx(o, file) {
  const ctx = await poll(async () => (await allContexts(h)).find((x) => x.url.startsWith(`${o.base}/m4/${file}`))?.context, `${file} frame`);
  await ready(h, ctx);
  return ctx;
}
const framed = (top, o, file = 'login-child.html') => `${top.base}/m4/login-frame.html?child=${encodeURIComponent(`${o.base}/m4/${file}`)}`;

test('frame lock: type approved for the top page stops when the page focuses a cross-origin frame during the approval', async () => {
  const [top, child] = [await origin(28), await origin(29)];
  try {
    const t = await grantedTab(h, c, framed(top, child));
    const ch = await frameCtx(child, 'login-child.html');
    await h.page(ch, 'document.getElementById("user").focus(), 1');
    const clk = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [540, 40] });
    await answer(h, 'always');
    assert.ok(!(await clk).isError);
    const typed = c.call('computer', { action: 'type', tabId: t.tabId, text: 'bob' });
    const win = await approvalWindow(h);
    assert.ok((await windowText(h, win)).text.includes(top.host));
    await h.page(t.ctx, 'document.getElementById("login").focus(), 1');
    await clickText(h, win, /^Allow once\b/i);
    const r = await typed;
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /permission_denied|another frame/i, r.text);
    assert.deepEqual(await h.page(ch, 'window.__values()'), { user: '', pass: '' });
    assert.deepEqual(await h.page(ch, 'window.__log.filter((e) => e.type === "keydown")'), []);
  } finally {
    await top.close();
    await child.close();
  }
});

test('frame lock: a click approved for the top page does not land in a cross-origin frame moved under the point', async () => {
  const [top, child] = [await origin(30), await origin(31)];
  try {
    const t = await grantedTab(h, c, framed(top, child));
    const ch = await frameCtx(child, 'login-child.html');
    const clk = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [540, 40] });
    await approvalWindow(h);
    await h.page(t.ctx, 'Object.assign(document.getElementById("login").style, { left: "460px", top: "-95px", zIndex: 9 }), 1');
    await answer(h, 'once');
    const r = await clk;
    assert.equal(r.isError, true, r.text);
    assert.equal(await h.page(ch, 'window.__clicks'), 0);
    assert.equal(await h.page(t.ctx, 'window.__clicks'), 0);
    assert.ok(!child.log.some((e) => e.type === 'click'));
  } finally {
    await top.close();
    await child.close();
  }
});

test('frame lock: a once answer for the top password field is not spent in a cross-origin frame password field', async () => {
  const [top, child] = [await origin(32), await origin(33)];
  try {
    const t = await grantedTab(h, c, framed(top, child));
    const ch = await frameCtx(child, 'login-child.html');
    await h.page(ch, 'document.getElementById("pass").focus(), 1');
    await h.page(t.ctx, `(() => { const i = document.createElement('input'); i.type = 'password'; i.id = 'toppw';
      Object.assign(i.style, { position: 'absolute', left: '460px', top: '100px' }); document.body.append(i); i.focus(); return 1; })()`);
    const typed = c.call('computer', { action: 'type', tabId: t.tabId, text: 'hunter2' });
    const win = await approvalWindow(h);
    assert.match((await windowText(h, win)).text, /password/i);
    await h.page(t.ctx, 'document.getElementById("login").focus(), 1');
    await clickText(h, win, /^Allow once\b/i);
    const r = await typed;
    assert.equal(r.isError, true, r.text);
    assert.equal(await h.page(t.ctx, 'document.getElementById("toppw").value'), '');
    assert.deepEqual(await h.page(ch, 'window.__values()'), { user: '', pass: '' });
    assert.deepEqual(await h.page(ch, 'window.__log.filter((e) => e.type === "keydown")'), []);
  } finally {
    await top.close();
    await child.close();
  }
});
