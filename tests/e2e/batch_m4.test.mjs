import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startM1, openMcp, agentTab, refs, sleep } from './m1_helpers.mjs';

// browser_batch with the M4 host-hook tools present: items needing host work are rejected before anything runs, and the page
// proves it (no click, no file delivered, no GIF written); gif_creator export with download:true stays allowed.
let h, c, t, r, file;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/m4/upload.html`);
  r = await refs(c, t.tabId, ['Upload files', 'Upload page button'], 'interactive');
  file = path.join(h.root, 'batch.txt');
  fs.writeFileSync(file, 'batch payload', { mode: 0o600 });
});
after(async () => { await h?.close(); });

const page = () => h.page(t.ctx, '({ clicks: window.__clicks, files: window.__files.length, events: window.__events.length })');
const button = () => ({ name: 'computer', input: { action: 'left_click', tabId: t.tabId, ref: r['Upload page button'] } });
const gifs = () => { const d = path.join(h.dirs.run, 'gillie/gifs'); return fs.existsSync(d) ? fs.readdirSync(d) : []; };

test('file_upload, save_to_disk and a non-download gif export are rejected in any position and nothing runs', async () => {
  const btn = button();
  await c.ok('gif_creator', { tabId: t.tabId, action: 'start_recording' });
  const banned = [
    { name: 'file_upload', input: { tabId: t.tabId, ref: r['Upload files'], paths: [file] } },
    { name: 'computer', input: { action: 'screenshot', tabId: t.tabId, save_to_disk: true } },
    { name: 'gif_creator', input: { action: 'export', tabId: t.tabId } },
    { name: 'gif_creator', input: { action: 'export', tabId: t.tabId, download: false } },
  ];
  const before = await page();
  for (const item of banned) {
    for (const [actions, at] of [[[item, btn], 0], [[btn, item], 1], [[btn, btn, item], 2]]) {
      const res = await c.call('browser_batch', { actions });
      assert.equal(res.isError, true, `${item.name}@${at}: ${res.text}`);
      assert.ok(res.text.includes(`actions[${at}]: ${item.name} is not allowed in browser_batch; call it on its own`), `${item.name}@${at}: ${res.text}`);
    }
  }
  await sleep(500);
  assert.deepEqual(await page(), before, 'no click, no file and no input event reached the page');
  assert.deepEqual(gifs(), [], 'no GIF was written');
  assert.ok(!fs.existsSync(path.join(h.dirs.run, 'gillie/shots')) || fs.readdirSync(path.join(h.dirs.run, 'gillie/shots')).length === 0, 'no screenshot was saved');
});

test('gif_creator export with download:true is allowed in a batch and runs after the earlier items', async () => {
  const btn = button();
  await c.ok('gif_creator', { tabId: t.tabId, action: 'start_recording' });
  const before = await page();
  const res = await c.call('browser_batch', { actions: [
    btn,
    { name: 'gif_creator', input: { action: 'stop_recording', tabId: t.tabId } },
    { name: 'gif_creator', input: { action: 'export', tabId: t.tabId, download: true, filename: 'batch.gif' } },
  ] });
  assert.ok(!res.isError, res.text);
  assert.equal((await page()).clicks, before.clicks + 1);
  const out = res.text.match(/Exported GIF \(\d+ frames, \d+x\d+, \d+ KB\) to (\/\S+?\.gif)/)?.[1];
  assert.ok(out && out.startsWith(h.dirs.dl + path.sep), res.text);
});
