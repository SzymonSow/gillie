import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startM1, openMcp, agentTab, refOf, poll, sleep } from './m1_helpers.mjs';

// file_upload (Rust hook reads and chunks, the page receives File objects) and upload_image; the page hashes what it got.
const MiB = 1024 * 1024;
const LIMIT = 10 * MiB;
let h, c, t, dir, refs;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  dir = path.join(h.root, 'uploads');
  fs.mkdirSync(dir);
  t = await agentTab(h, c, `${h.server.a}/m4/upload.html`);
  const { text } = await c.ok('read_page', { tabId: t.tabId, filter: 'interactive' });
  refs = { file: refOf(text, 'Upload files'), drop: refOf(text, 'Drop zone'), text: refOf(text, 'Plain text') };
});
after(async () => { await h?.close(); });

function make(name, size) {
  const p = path.join(dir, name);
  const fd = fs.openSync(p, 'w', 0o600);
  for (let left = size; left > 0;) {
    const n = Math.min(left, MiB);
    fs.writeSync(fd, randomBytes(n));
    left -= n;
  }
  fs.closeSync(fd);
  return { path: p, name, size, sha256: createHash('sha256').update(fs.readFileSync(p)).digest('hex') };
}

const files = () => h.page(t.ctx, 'window.__files');
const events = () => h.page(t.ctx, 'window.__events');
async function delivered(n) {
  return poll(async () => { const f = await files(); return f.length >= n && f; }, `${n} file(s) hashed by the page`, 30000);
}
async function reset() {
  await h.bidi.navigate(t.ctx, t.url);
  await poll(() => h.page(t.ctx, 'Array.isArray(window.__files)').catch(() => false), 'fresh upload page');
  const { text } = await c.ok('read_page', { tabId: t.tabId, filter: 'interactive' });
  refs = { file: refOf(text, 'Upload files'), drop: refOf(text, 'Drop zone'), text: refOf(text, 'Plain text') };
}

const sameBytes = (got, want) => {
  assert.equal(got.name, want.name);
  assert.equal(got.size, want.size);
  assert.equal(got.bytes, want.size);
  assert.equal(got.sha256, want.sha256, `${want.name}: the page hashed different bytes`);
};

test('1 KB file: CiC output, one change event, the page hashes the exact bytes', async () => {
  await reset();
  const f = make('small.bin', 1024);
  const r = await c.ok('file_upload', { tabId: t.tabId, ref: refs.file, paths: [f.path] });
  assert.match(r.text, new RegExp(`^Uploaded 1 file\\(s\\) to ${refs.file}: small\\.bin \\(1 KB\\)`));
  sameBytes((await delivered(1))[0], f);
  assert.deepEqual((await events()).filter((e) => e === 'change'), ['change']);
  assert.ok(!r.text.includes(dir), 'the local path never appears in the result');
  assert.equal(await h.page(t.ctx, 'document.getElementById("file").files.length'), 1);
});

test('3 MB file crosses the 1 MiB native-messaging cap in chunks and arrives intact', async () => {
  await reset();
  const f = make('three.bin', 3 * MiB);
  const r = await c.ok('file_upload', { tabId: t.tabId, ref: refs.file, paths: [f.path] });
  assert.match(r.text, /^Uploaded 1 file\(s\) to ref_\d+: three\.bin \(/);
  sameBytes((await delivered(1))[0], f);
});

test('exactly 10 MiB (the limit) is accepted and arrives intact', { timeout: 120000 }, async () => {
  await reset();
  const f = make('limit.bin', LIMIT);
  const r = await c.ok('file_upload', { tabId: t.tabId, ref: refs.file, paths: [f.path] });
  assert.match(r.text, /^Uploaded 1 file\(s\) to ref_\d+: limit\.bin/);
  sameBytes((await delivered(1))[0], f);
});

test('10 MiB + 1 B is rejected with the limit message and nothing reaches the page', async () => {
  await reset();
  const f = make('over.bin', LIMIT + 1);
  const r = await c.call('file_upload', { tabId: t.tabId, ref: refs.file, paths: [f.path] });
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes('upload limit') && r.text.includes(String(LIMIT)), r.text);
  await sleep(1000);
  assert.deepEqual(await files(), []);
  assert.deepEqual(await events(), []);
  const two = await c.call('file_upload', { tabId: t.tabId, ref: refs.file, paths: [make('half1.bin', LIMIT / 2).path, make('half2.bin', LIMIT / 2 + 1).path] });
  assert.equal(two.isError, true, 'the limit is on the total, not per file');
  await sleep(500);
  assert.deepEqual(await files(), []);
});

test('several files in one call, and a drop-zone ref gets a drop event carrying the files', async () => {
  await reset();
  const a = make('a.txt', 2048);
  const b = make('b.bin', 512 * 1024);
  const r = await c.ok('file_upload', { tabId: t.tabId, ref: refs.file, paths: [a.path, b.path] });
  assert.match(r.text, /^Uploaded 2 file\(s\) to ref_\d+: a\.txt \([^)]*\), b\.bin \(/);
  const got = await delivered(2);
  sameBytes(got[0], a);
  sameBytes(got[1], b);

  await c.ok('file_upload', { tabId: t.tabId, ref: refs.drop, paths: [a.path] });
  const all = await delivered(3);
  assert.equal(all[2].src, 'drop');
  sameBytes(all[2], a);
  assert.ok((await events()).includes('drop'));
});

test('credential-like files, relative paths and non-file targets are refused and nothing is delivered', async () => {
  await reset();
  const env = make('.env', 10);
  const pem = make('server.pem', 10);
  const ok = make('fine.txt', 10);
  for (const paths of [[env.path], [pem.path], [ok.path, env.path], ['relative/fine.txt']]) {
    const r = await c.call('file_upload', { tabId: t.tabId, ref: refs.file, paths });
    assert.equal(r.isError, true, `${paths}: ${r.text}`);
  }
  const r = await c.call('file_upload', { tabId: t.tabId, ref: refs.text, paths: [ok.path] });
  assert.equal(r.isError, true, `a text input is not a file target: ${r.text}`);
  await sleep(500);
  assert.deepEqual(await files(), []);
  assert.equal(await h.page(t.ctx, 'document.getElementById("text").value'), '');
});

test('upload_image by ref puts the screenshot into the file input as a decodable image', async () => {
  await reset();
  const shot = await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  const [, id] = shot.text.match(/ID: (ss_\w+)/);
  const [w, hh] = shot.text.match(/\((\d+)x(\d+), jpeg\)/).slice(1).map(Number);
  const r = await c.ok('upload_image', { tabId: t.tabId, imageId: id, ref: refs.file, filename: 'shot.jpg' });
  assert.ok(!r.isError, r.text);
  const [f] = await delivered(1);
  assert.equal(f.src, 'input');
  assert.equal(f.name, 'shot.jpg');
  assert.match(f.type, /^image\//);
  assert.deepEqual(f.img, { w, h: hh }, 'the page decoded the screenshot it received');
  const bad = await c.call('upload_image', { tabId: t.tabId, imageId: 'ss_00000000', ref: refs.file });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /not found or expired/);
});

test('upload_image by coordinate drops the image on the element at that screenshot point', async () => {
  await reset();
  const shot = await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  const [, id] = shot.text.match(/ID: (ss_\w+)/);
  const [w] = shot.text.match(/\((\d+)x(\d+), jpeg\)/).slice(1).map(Number);
  const k = w / (await h.page(t.ctx, 'innerWidth'));
  await c.ok('upload_image', { tabId: t.tabId, imageId: id, coordinate: [Math.round(170 * k), Math.round(175 * k)] });
  const [f] = await delivered(1);
  assert.equal(f.src, 'drop');
  assert.equal(f.name, 'image.png');
  assert.ok(f.img && f.img !== 'undecodable', JSON.stringify(f));
  const ev = await events();
  assert.ok(ev.indexOf('dragenter') >= 0 && ev.indexOf('dragover') > ev.indexOf('dragenter') && ev.indexOf('drop') > ev.indexOf('dragover'), JSON.stringify(ev));
});
