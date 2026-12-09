import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { openMcp, agentTab, contextJson, refOf, poll, sleep } from './m1_helpers.mjs';
import { startHarness, gillieBin, repoRoot, requiresSigning } from './harness.mjs';
import { connectMarionette } from './marionette.mjs';
import { spawnMcp } from './mcp_client.mjs';
import {
  startM4, m4Prefs, origin, grantedTab, approvalWindow, answer, clickText, windowText, callWithProgress, alertTexts,
  openExtPage, gone, never, contextMatching, sid4Of, allContexts, ready, APPROVE_RE, DENIED, NOT_IN_GROUP, WITHHELD, APPROVAL_PROGRESS,
  APPROVAL_TIMEOUT_MS, EXT_UUID, extUrl,
} from './site/m4/m4_lib.mjs';

// ARCHITECTURE §7: grants, approval window (driven through BiDi, S17), origin pin, blocklist, restricted pages, Pause and Stop,
// protected inputs, and the test_config gate. 127.0.0.N origins are not auto-approved, so every class there needs a real answer.
let h, c, origins = [];
before(async () => {
  h = await startM4();
  c = await openMcp(h);
});
after(async () => {
  for (const o of origins) await o.close();
  await h?.close();
});

const site = async (n) => { const o = await origin(n); origins.push(o); return o; };
const clicks = (t) => h.page(t.ctx, 'window.__clicks');
const values = (t) => h.page(t.ctx, 'window.__values()');
const BTN = [120, 40];
const PW = [170, 145];
const CC = [170, 245];

test('allow once: the approval window names tool and site with a click thumbnail, progress text and a notification; once is not remembered; deny', async () => {
  const o = await site(10);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const { p, progress } = callWithProgress(c, 'computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN });
  const seen = await answer(h, 'once', {
    // everything is read in parallel: the harness approval timeout is only 3 s
    inspect: async (ctx) => {
      const [win, alerts] = await Promise.all([
        windowText(h, ctx),
        poll(async () => { const a = await alertTexts(h); return a.some((x) => /approval/i.test(x)) && a; }, 'an approval notification', 1500).catch(() => []),
        poll(() => progress.some((m) => m.message?.includes(APPROVAL_PROGRESS)), 'approval progress text', 1500).catch(() => {}),
      ]);
      return { win, alerts, clicks: await clicks(t), progress: progress.map((m) => m.message) };
    },
  });
  const r = await p;
  assert.ok(!r.isError, r.text);
  assert.equal(seen.win.title, 'Gillie approval');
  assert.ok(seen.win.text.includes(o.host), `the window names the site: ${seen.win.text}`);
  assert.match(seen.win.text, /click/i, 'the window names the action');
  assert.ok(seen.win.thumb, 'a click approval shows a screenshot thumbnail');
  assert.equal(seen.clicks, 0, 'nothing ran while the approval was pending');
  assert.ok(seen.progress.some((m) => m?.includes(APPROVAL_PROGRESS)), `progress reached the MCP client: ${JSON.stringify(seen.progress)}`);
  assert.ok(seen.alerts.some((a) => /approval/i.test(a) && a.includes(o.host)), `notification shown: ${JSON.stringify(seen.alerts)}`);
  assert.equal(await clicks(t), 1);

  const again = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN });
  await answer(h, 'deny');
  const d = await again;
  assert.equal(d.isError, true, d.text);
  assert.ok(d.text.includes(DENIED), d.text);
  assert.equal(await clicks(t), 1, 'a denied click never reaches the page');
});

test('always allow: later actions of that class on that site skip the window; another class still asks', async () => {
  const o = await site(11);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const first = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN });
  await answer(h, 'always');
  assert.ok(!(await first).isError);
  const watch = never(h, APPROVE_RE, 1500);
  const second = await c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN });
  assert.ok(!second.isError, second.text);
  assert.ok(await watch, 'no approval window for a granted class');
  assert.equal(await clicks(t), 2);

  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [170, 95] });
  const typed = c.call('computer', { action: 'type', tabId: t.tabId, text: 'hi' });
  await answer(h, 'deny');
  const r = await typed;
  assert.equal(r.isError, true, r.text);
  assert.equal((await values(t)).name, '', 'the type class was not covered by the click grant');
});

test('no answer within approval_timeout_ms counts as deny and closes the window', async () => {
  const o = await site(12);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const t0 = performance.now();
  const p = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN });
  const win = await approvalWindow(h);
  const r = await p;
  const ms = performance.now() - t0;
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /permission|denied/i);
  assert.ok(ms >= APPROVAL_TIMEOUT_MS - 500 && ms < APPROVAL_TIMEOUT_MS + 10000, `answered after ${Math.round(ms)} ms`);
  await gone(h, win);
  assert.equal(await clicks(t), 0);
});

test('origin pin: a read result is withheld when the tab leaves the site during the call', async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/secure.html`);
  const p = c.call('computer', { action: 'wait', duration: 3, tabId: t.tabId });
  await sleep(500);
  await h.bidi.navigate(t.ctx, `${h.server.b}/title.html`);
  const r = await p;
  assert.ok(r.text.includes(WITHHELD), r.text);
  assert.doesNotMatch(r.text, /Waited for 3/, 'the payload is replaced, not annotated');
});

test('origin pin: a click approved for one site is never dispatched after the tab moved to another (even an auto-approved one)', async () => {
  const o = await site(13);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const p = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN });
  const win = await approvalWindow(h);
  const moved = `${h.server.a}/m4/secure.html?moved`;
  await h.bidi.navigate(t.ctx, moved);
  if ((await contextMatching(h, APPROVE_RE, 500).catch(() => null)) === win) await clickText(h, win, /^Allow once\b/i).catch(() => {});
  const r = await p;
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /origin|left the site|changed/i);
  assert.equal(await h.page(t.ctx, 'window.__clicks'), 0, 'the page the tab moved to got no click');
  assert.ok(!o.log.some((e) => e.type === 'click'), 'nor did the page it left');
});

test('not_in_group: a page tool on the user tab is refused and the user page sees nothing', async () => {
  const before = await h.userState();
  const r = await c.call('computer', { action: 'left_click', tabId: h.userTabId, coordinate: [50, 50] });
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes(NOT_IN_GROUP), r.text);
  assert.deepEqual(await h.userState(), before);
});

test('restricted pages are refused before navigation and the tab stays where it was', async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/secure.html`);
  for (const url of ['about:config', 'about:addons', 'about:debugging', `view-source:${h.server.a}/m4/secure.html`,
    extUrl('pages/popup.html'), `moz-extension://${EXT_UUID}/manifest.json`, 'https://addons.mozilla.org/', 'https://accounts.firefox.com/']) {
    const r = await c.call('navigate', { tabId: t.tabId, url });
    assert.equal(r.isError, true, `${url}: ${r.text}`);
    assert.match(r.text, /restricted/i, `${url}: ${r.text}`);
  }
  assert.equal((await h.tabs()).find((x) => x.id === t.tabId).url, t.url);
  assert.equal(await h.page(t.ctx, 'location.href'), t.url);
});

// assumed contract: the popup's blocklist is storage.local.blocklist, an array of host names
test('blocklist: navigate and a batch navigate item to a blocked site fail with blocked_site and never reach the server', async () => {
  const o = await site(14);
  const t = await agentTab(h, c, `${h.server.a}/m4/secure.html`);
  const pop = await openExtPage(h);
  try {
    await h.page(pop, `browser.storage.local.set({ blocklist: [${JSON.stringify(o.host)}] })`);
    const r = await c.call('navigate', { tabId: t.tabId, url: `${o.base}/m4/secure.html` });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /block/i);
    const b = await c.call('browser_batch', { actions: [{ name: 'navigate', input: { tabId: t.tabId, url: `${o.base}/m4/secure.html?b` } }] });
    assert.equal(b.isError, true, b.text);
    assert.match(b.text, /block/i);
    assert.ok(await never(h, APPROVE_RE, 300), 'a blocked site is refused before any approval');
    assert.equal(o.hits('/m4/secure.html'), 0, 'the browser never requested the blocked page');
  } finally {
    await h.page(pop, 'browser.storage.local.remove("blocklist")');
    await h.bidi.closeContext(pop);
  }
});

test('blocklist: a trailing dot on the host name does not get past it', async () => {
  const o = await site(1);
  const t = await agentTab(h, c, `${h.server.a}/m4/secure.html`);
  const pop = await openExtPage(h);
  try {
    await h.page(pop, 'browser.storage.local.set({ blocklist: ["localhost"] })');
    const url = `http://localhost.:${new URL(o.base).port}/m4/secure.html?dot`;
    const r = await c.call('navigate', { tabId: t.tabId, url });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /block/i);
    assert.ok(await never(h, APPROVE_RE, 300), 'refused before any approval');
    assert.equal(o.hits('/m4/secure.html'), 0, 'the browser never requested the blocked page');
  } finally {
    await h.page(pop, 'browser.storage.local.remove("blocklist")');
    await h.bidi.closeContext(pop);
  }
});

test('blocklist: an entry typed in Unicode blocks the punycode host; a redirect onto a blocked site never shows its address', async () => {
  const o = await site(1);
  const blocked = await site(26);
  const redir = createServer((req, res) => res.writeHead(302, { location: `${blocked.base}/m4/secure.html?code=SECRET-OAUTH-CODE` }).end());
  await new Promise((r) => redir.listen(0, '127.0.0.25', r));
  const t = await agentTab(h, c, `${h.server.a}/m4/secure.html`);
  const pop = await openExtPage(h);
  try {
    await h.page(pop, `browser.storage.local.set({ blocklist: ["bänk.localhost", ${JSON.stringify(blocked.host)}] })`);
    const idn = await c.call('navigate', { tabId: t.tabId, url: `http://bänk.localhost:${new URL(o.base).port}/m4/secure.html?idn` });
    assert.equal(idn.isError, true, idn.text);
    assert.match(idn.text, /blocked in Gillie settings \(xn--bnk-qla\.localhost\)/);
    assert.equal(o.hits('/m4/secure.html'), 0);

    const p = c.call('navigate', { tabId: t.tabId, url: `http://127.0.0.25:${redir.address().port}/go` });
    await answer(h, 'once');
    const r = await p;
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /ended on a site blocked in Gillie settings \(127\.0\.0\.26\)/);
    assert.ok(!r.text.includes('SECRET-OAUTH-CODE') && !r.text.includes(blocked.base), r.text);
  } finally {
    redir.close();
    await h.page(pop, 'browser.storage.local.remove("blocklist")');
    await h.bidi.closeContext(pop);
  }
});

test('blocklist: a tab already on a blocked site cannot be screenshotted or zoomed, and Tab Context hides its title and address', async () => {
  const o = await site(15);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const pop = await openExtPage(h);
  try {
    await h.page(pop, `browser.storage.local.set({ blocklist: [${JSON.stringify(o.host)}] })`);
    const watch = never(h, APPROVE_RE, 1500);
    for (const args of [{ action: 'screenshot' }, { action: 'zoom', region: [0, 0, 200, 100] }]) {
      const r = await c.call('computer', { ...args, tabId: t.tabId });
      assert.equal(r.isError, true, `${args.action}: ${r.text}`);
      assert.match(r.text, /blocked in Gillie settings/, args.action);
      assert.ok(!r.content?.some((x) => x.type === 'image'), `${args.action} returned no image`);
    }
    assert.ok(await watch, 'refused before any approval');
    const ctx = (await c.ok('tabs_context_mcp')).text;
    assert.deepEqual(JSON.parse(ctx).availableTabs.find((x) => x.tabId === t.tabId),
      { tabId: t.tabId, title: `(a site blocked in Gillie settings: ${o.host})`, url: '' });
    const other = await agentTab(h, c, `${h.server.a}/m4/secure.html?ctx`);
    const tail = (await c.ok('get_page_text', { tabId: other.tabId })).text;
    assert.ok(tail.includes(`tabId ${t.tabId}: (a site blocked in Gillie settings: ${o.host})`), tail);
    for (const s of [ctx, tail]) assert.ok(!s.includes(`${o.base}/m4/secure.html`), s);
  } finally {
    await h.page(pop, 'browser.storage.local.remove("blocklist")');
    await h.bidi.closeContext(pop);
  }
});

test('Pause aborts the in-flight call, refuses every session until Resume, and a later batch item never runs', async () => {
  const t = await agentTab(h, c, `${h.server.a}/m4/secure.html`);
  const c2 = await openMcp(h);
  const t2 = await agentTab(h, c2, `${h.server.a}/m4/secure.html?other`);
  const pop = await openExtPage(h);
  try {
    const p = c.call('browser_batch', { actions: [
      { name: 'computer', input: { action: 'wait', tabId: t.tabId, duration: 3 } },
      { name: 'computer', input: { action: 'left_click', tabId: t.tabId, coordinate: BTN } },
    ] });
    await sleep(500);
    const t0 = performance.now();
    await clickText(h, pop, /^Pause\b/i);
    const r = await p;
    assert.equal(r.isError, true, r.text);
    assert.ok(performance.now() - t0 < 2500, `in-flight call aborted after ${Math.round(performance.now() - t0)} ms`);
    for (const [cl, tab] of [[c, t], [c2, t2]]) {
      const x = await cl.call('computer', { action: 'left_click', tabId: tab.tabId, coordinate: BTN });
      assert.equal(x.isError, true, x.text);
      assert.match(x.text, /paused/i);
    }
    await sleep(3000);
    assert.equal(await clicks(t), 0, 'the batch item after the pause never ran');
    assert.equal(await clicks(t2), 0);
    await clickText(h, pop, /^Resume\b/i);
    await poll(async () => !(await c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: BTN })).isError, 'calls work after Resume', 5000);
    assert.equal(await clicks(t), 1);
  } finally {
    await clickText(h, pop, /^Resume\b/i).catch(() => {});
    await h.bidi.closeContext(pop);
  }
});

test('Stop aborts only that session\'s calls and refuses them until its next tabs_context_mcp', async () => {
  const c1 = await openMcp(h);
  const c2 = await openMcp(h);
  const t1 = await agentTab(h, c1, `${h.server.a}/m4/secure.html?s1`);
  const t2 = await agentTab(h, c2, `${h.server.a}/m4/secure.html?s2`);
  const sid = await sid4Of(h, contextJson(await c1.ok('tabs_context_mcp')).tabGroupId);
  const pop = await openExtPage(h);
  try {
    const p = c1.call('computer', { action: 'wait', duration: 8, tabId: t1.tabId });
    const p2 = c2.call('computer', { action: 'wait', duration: 2, tabId: t2.tabId });
    await sleep(500);
    const t0 = performance.now();
    await clickText(h, pop, /^Stop\b/i, { scope: sid });
    const r = await p;
    assert.equal(r.isError, true, r.text);
    assert.ok(performance.now() - t0 < 3000, `stopped after ${Math.round(performance.now() - t0)} ms`);
    const other = await p2;
    assert.ok(!other.isError, `the other session is untouched: ${other.text}`);
    const refused = await c1.call('computer', { action: 'left_click', tabId: t1.tabId, coordinate: BTN });
    assert.equal(refused.isError, true, refused.text);
    await c2.ok('computer', { action: 'left_click', tabId: t2.tabId, coordinate: BTN });
    assert.equal(await clicks(t1), 0);
    assert.equal(await clicks(t2), 1);
    await c1.ok('tabs_context_mcp');
    await c1.ok('computer', { action: 'left_click', tabId: t1.tabId, coordinate: BTN });
    assert.equal(await clicks(t1), 1);
  } finally {
    await h.bidi.closeContext(pop);
  }
});

test('protected inputs need a fresh once approval on a site granted for typing; deny leaves the field and its key log untouched', async () => {
  const o = await site(15);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const pwKeys = () => h.page(t.ctx, 'window.__log.filter((e) => e.id === "pw").length');
  const first = c.call('computer', { action: 'left_click', tabId: t.tabId, coordinate: [170, 95] });
  await answer(h, 'always');
  assert.ok(!(await first).isError);
  const plain = c.call('computer', { action: 'type', tabId: t.tabId, text: 'ok' });
  await answer(h, 'always');
  assert.ok(!(await plain).isError);
  assert.equal((await values(t)).name, 'ok', 'the site now has an always grant for type');
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: PW });

  const denied = c.call('computer', { action: 'type', tabId: t.tabId, text: 'hunter2' });
  const seen = await answer(h, 'deny', {
    inspect: async (ctx) => ({ ...(await windowText(h, ctx)), always: await h.page(ctx, '[...document.querySelectorAll("button")].some((b) => /^Always/.test(b.textContent) && b.getClientRects().length)') }),
  });
  assert.match(seen.text, /password/i, seen.text);
  assert.ok(!seen.text.includes('hunter2'), 'the approval window never shows protected text');
  assert.equal(seen.always, false, 'a protected input can only be allowed once');
  const d = await denied;
  assert.equal(d.isError, true, d.text);
  assert.ok(d.text.includes(DENIED), d.text);
  assert.equal((await values(t)).pw, '');
  assert.equal(await pwKeys(), 0, 'not one key event reached the password field');

  const allowed = c.call('computer', { action: 'type', tabId: t.tabId, text: 'hunter2' });
  await answer(h, 'once');
  assert.ok(!(await allowed).isError);
  assert.equal((await values(t)).pw, 'hunter2');

  const again = c.call('computer', { action: 'type', tabId: t.tabId, text: 'x' });
  await answer(h, 'deny');
  assert.equal((await again).isError, true, 'once is consumed by one action');
  assert.equal((await values(t)).pw, 'hunter2');

  const read = c.call('read_page', { tabId: t.tabId, filter: 'interactive' });
  await answer(h, 'always');
  const otpRef = refOf((await read).text, 'Code');
  const fill = c.call('form_input', { tabId: t.tabId, ref: otpRef, value: '123456' });
  await answer(h, 'deny');
  assert.equal((await fill).isError, true);
  assert.equal((await values(t)).otp, '');

  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: CC });
  const key = c.call('computer', { action: 'key', tabId: t.tabId, text: '4' });
  await answer(h, 'deny');
  assert.equal((await key).isError, true);
  assert.equal((await values(t)).cc, '');
});

test('form_input: a field that turns protected while the approval is open is refused; an OTP fill allowed once goes through', async () => {
  const o = await site(18);
  const t = await grantedTab(h, c, `${o.base}/m4/secure.html`);
  const read = c.call('read_page', { tabId: t.tabId, filter: 'interactive' });
  await answer(h, 'always');
  const text = (await read).text;
  const plain = c.call('form_input', { tabId: t.tabId, ref: refOf(text, 'Name'), value: 'bob' });
  await approvalWindow(h);
  await h.page(t.ctx, 'document.getElementById("name").type = "password", 1');
  await answer(h, 'once');
  const r = await plain;
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /is a protected field \(password\); approval is required/);
  assert.equal((await values(t)).name, '');
  assert.deepEqual(await h.page(t.ctx, 'window.__log.filter((e) => e.id === "name")'), []);

  const otp = c.call('form_input', { tabId: t.tabId, ref: refOf(text, 'Code'), value: '123456' });
  await answer(h, 'once');
  assert.ok(!(await otp).isError);
  assert.equal((await values(t)).otp, '123456');
});

test('uploads on a site that is not auto-approved: upload_image and a GIF drop ask; file_upload asks every time, names the full path; Deny delivers nothing', async () => {
  const o = await site(16);
  const t = await grantedTab(h, c, `${o.base}/m4/upload.html`);
  const inspect = (ctx) => windowText(h, ctx);
  const got = () => h.page(t.ctx, '({ files: window.__files.length, events: window.__events })');
  const shotP = c.call('computer', { action: 'screenshot', tabId: t.tabId });
  await answer(h, 'always');
  const shot = await shotP;
  const [, id] = shot.text.match(/ID: (ss_\w+)/);
  const k = Number(shot.text.match(/\((\d+)x\d+, jpeg\)/)[1]) / (await h.page(t.ctx, 'innerWidth'));
  const DROP = [Math.round(170 * k), Math.round(175 * k)];

  const img = c.call('upload_image', { tabId: t.tabId, imageId: id, coordinate: DROP });
  const seenImg = await answer(h, 'deny', { inspect });
  assert.ok(seenImg.text.includes(o.host) && /upload/i.test(seenImg.text), seenImg.text);
  assert.ok((await img).text.includes(DENIED));
  assert.deepEqual(await got(), { files: 0, events: [] });

  await c.ok('gif_creator', { tabId: t.tabId, action: 'start_recording' });
  await c.ok('gif_creator', { tabId: t.tabId, action: 'stop_recording' });
  const gif = c.call('gif_creator', { tabId: t.tabId, action: 'export', coordinate: DROP });
  const seenGif = await answer(h, 'deny', { inspect });
  assert.ok(seenGif.text.includes(o.host) && /upload/i.test(seenGif.text), seenGif.text);
  assert.ok((await gif).text.includes(DENIED));
  assert.deepEqual(await got(), { files: 0, events: [] });

  const img2 = c.call('upload_image', { tabId: t.tabId, imageId: id, coordinate: DROP });
  await answer(h, 'always');
  assert.ok(!(await img2).isError);
  await poll(async () => (await got()).files === 1, 'the allowed drop');

  const dir = fs.mkdtempSync(path.join(h.root, 'up-'));
  const file = path.join(dir, 'invoice.txt');
  fs.writeFileSync(file, 'invoice');
  const ref = refOf((await c.ok('read_page', { tabId: t.tabId, filter: 'interactive' })).text, 'Upload files');
  const up = c.call('file_upload', { tabId: t.tabId, ref, paths: [file] });
  const seenUp = await answer(h, 'deny', {
    inspect: async (ctx) => ({ ...(await windowText(h, ctx)), always: await h.page(ctx, '[...document.querySelectorAll("button")].some((b) => /^Always/.test(b.textContent) && b.getClientRects().length)') }),
  });
  assert.ok(seenUp.text.includes(fs.realpathSync(file)), `the window names the full path: ${seenUp.text}`);
  assert.equal(seenUp.always, false, 'the upload_image grant does not cover file_upload, and it cannot be allowed always');
  assert.ok((await up).text.includes(DENIED));
  const after = await got();
  assert.equal(after.files, 1);
  assert.ok(!after.events.includes('change'), JSON.stringify(after.events));

  const up2 = c.call('file_upload', { tabId: t.tabId, ref, paths: [file] });
  await answer(h, 'once');
  assert.ok(!(await up2).isError);
  await poll(async () => (await got()).files === 2, 'the allowed upload');
});

test('file_upload into a file input inside a cross-origin frame is decided on the frame origin', async () => {
  const o = await site(17);
  const t = await agentTab(h, c, `${h.server.a}/m4/login-frame.html?child=${encodeURIComponent(`${o.base}/m4/upload.html`)}`);
  const child = await poll(async () => (await allContexts(h)).find((x) => x.url.startsWith(`${o.base}/m4/upload.html`))?.context, 'upload frame');
  await ready(h, child);
  const { text } = await c.ok('read_page', { tabId: t.tabId, filter: 'interactive' });
  const ref = text.match(/"Upload files" \[(ref_f\d+_\d+)\]/)?.[1];
  assert.ok(ref, text);
  const file = path.join(fs.mkdtempSync(path.join(h.root, 'up-')), 'a.txt');
  fs.writeFileSync(file, 'a');
  const up = c.call('file_upload', { tabId: t.tabId, ref, paths: [file] });
  const seen = await answer(h, 'deny', { inspect: (ctx) => windowText(h, ctx) });
  assert.ok(seen.text.includes(o.host) && seen.text.includes('127.0.0.1'), `the prompt names the frame origin inside the parent: ${seen.text}`);
  assert.ok((await up).text.includes(DENIED));
  assert.deepEqual(await h.page(child, 'window.__files'), []);
});

// The extension gate of §7.8: a normal (non-temporary) install ignores the host's test_config, so auto_approve does nothing.
test('test_config is ignored by a non-temporary install', { timeout: 120000, skip: requiresSigning && 'release builds refuse an unsigned non-temporary install' }, async () => {
  const xpi = path.join(repoRoot, 'dist/gillie.xpi');
  assert.ok(fs.existsSync(xpi), `${xpi} missing: run make test-e2e (it builds the xpi)`);
  const g = await startHarness({ prefs: m4Prefs(), bidiSession: false });
  let mcp;
  try {
    const m = await connectMarionette(g.marionettePort);
    await m.newSession();
    await m.send('Addon:Install', { path: xpi, temporary: false });
    await m.deleteSession();
    m.close();
    await g.openBidi();
    const inst = path.join(g.dirs.run, 'gillie');
    await poll(() => fs.existsSync(inst) && fs.readdirSync(inst).some((n) => /^\d+\.json$/.test(n)), 'host hello from the normal install', 30000);
    const caps = JSON.parse(fs.readFileSync(path.join(inst, fs.readdirSync(inst).find((n) => /^\d+\.json$/.test(n))), 'utf8')).caps;
    assert.equal(caps.installType, 'normal');
    mcp = spawnMcp(gillieBin, ['mcp'], { env: g.env });
    await mcp.initialize();
    const call = async (name, args) => {
      const r = await mcp.callTool(name, args);
      return { ...r, text: (r.content ?? []).map((x) => x.text ?? '').join('\n') };
    };
    await call('tabs_context_mcp', { createIfEmpty: true });
    const tabId = Number((await call('tabs_create_mcp', {})).text.match(/Tab ID: (\d+)/)[1]);
    const gh = { bidi: g.bidi, page: (ctx, e) => g.bidi.evaluate(ctx, e) };
    const nav = call('navigate', { tabId, url: `${g.server.a}/m4/secure.html` });
    const win = await contextMatching(gh, APPROVE_RE, 10000);
    assert.ok(win, 'auto_approve for 127.0.0.1 was ignored: the navigation asks');
    await poll(() => gh.page(win, 'document.querySelectorAll("button").length >= 2').catch(() => false), 'approval buttons');
    await clickText(gh, win, /^Deny\b/i);
    const r = await nav;
    assert.equal(r.isError, true, r.text);
    const probe = await call('_ax_probe', { tabId, selectors: ['body'] });
    assert.equal(probe.isError, true, `ax_probe stays off: ${probe.text}`);
  } finally {
    await mcp?.close().catch(() => {});
    await g.close();
  }
});
