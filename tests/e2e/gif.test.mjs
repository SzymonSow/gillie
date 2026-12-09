import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startM1, openMcp, agentTab, uniq, poll, MARK } from './m1_helpers.mjs';

// gif_creator (TOOLS.md §3): frames from computer/navigate while recording, overlays, at most 50 frames, gifenc export to the
// host's runtime dir or through downloads; the GIF is decoded by Firefox itself (ImageDecoder) in an extension page.
let h, c, t;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/counter.html`);
});
after(async () => { await h?.close(); });

const gif = (args) => c.call('gif_creator', { tabId: t.tabId, ...args });
const EXPORTED = /Exported GIF \((\d+) frames, (\d+)x(\d+), \d+ KB\) to (\/\S+?\.gif)/;

// frame count, size, and per frame the number of pixels in a box around (cx, cy) that are far from the page colour
function decode(file, cx = 0, cy = 0, r = 0) {
  const b64 = fs.readFileSync(file).toString('base64');
  return h.ext(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(b64)}), (ch) => ch.charCodeAt(0));
    const d = new ImageDecoder({ data: bytes, type: 'image/gif' });
    await d.tracks.ready;
    await d.completed;
    const n = d.tracks.selectedTrack.frameCount;
    const marks = [];
    let w = 0, hh = 0;
    for (let i = 0; i < n; i++) {
      const { image } = await d.decode({ frameIndex: i });
      w = image.displayWidth; hh = image.displayHeight;
      const cv = new OffscreenCanvas(w, hh);
      const g = cv.getContext('2d');
      g.drawImage(image, 0, 0);
      image.close();
      const x0 = Math.max(0, ${cx} - ${r}), y0 = Math.max(0, ${cy} - ${r});
      const px = g.getImageData(x0, y0, Math.min(2 * ${r} + 1, w - x0), Math.min(2 * ${r} + 1, hh - y0)).data;
      let off = 0;
      for (let j = 0; j < px.length; j += 4) {
        if (Math.abs(px[j] - ${MARK[0]}) + Math.abs(px[j + 1] - ${MARK[1]}) + Math.abs(px[j + 2] - ${MARK[2]}) > 90) off++;
      }
      marks.push(off);
    }
    return { n, w, h: hh, marks };
  })()`);
}

test('record, stop, export: a valid GIF with the reported frames and size, and a click overlay at the click point', { timeout: 120000 }, async () => {
  await gif({ action: 'clear' });
  const started = await gif({ action: 'start_recording' });
  assert.ok(!started.isError, started.text);
  assert.match(started.text, /^Started recording/);
  const shot = await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  const [fw] = shot.text.match(/\((\d+)x(\d+), jpeg\)/).slice(1).map(Number);
  const vw = await h.page(t.ctx, 'innerWidth');
  // CSS (600, 210) is plain page colour between #big and main on counter.html
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [Math.round(600 * fw / vw), Math.round(210 * fw / vw)] });
  await c.ok('navigate', { tabId: t.tabId, url: uniq(`${h.server.a}/counter.html`) });
  await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  const stopped = await gif({ action: 'stop_recording' });
  const [, n] = stopped.text.match(/^Stopped recording \((\d+) frames\)/) ?? [];
  assert.ok(Number(n) >= 3 && Number(n) <= 50, stopped.text);

  const r = await gif({ action: 'export', filename: 'm4-record' });
  assert.ok(!r.isError, r.text);
  const m = r.text.match(EXPORTED);
  assert.ok(m, r.text);
  const [, frames, w, hh, file] = m;
  assert.equal(Number(frames), Number(n));
  assert.ok(Number(w) <= 800, `frames are at most 800 px wide: ${w}`);
  assert.equal(path.basename(file), 'm4-record.gif');
  assert.ok(file.startsWith(h.root + path.sep), `written inside the temp root: ${file}`);
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
  assert.equal(fs.readFileSync(file).subarray(0, 6).toString('latin1'), 'GIF89a');
  assert.equal(r.images.length, 0, 'the GIF bytes are written to disk, not returned inline');

  const k = Number(w) / vw;
  const d = await decode(file, Math.round(600 * k), Math.round(210 * k), 20);
  assert.equal(d.n, Number(frames), 'Firefox decodes the reported number of frames');
  assert.deepEqual([d.w, d.h], [Number(w), Number(hh)]);
  assert.ok(d.marks.some((x) => x === 0), `some frame shows the plain page at the click point: ${d.marks}`);
  assert.ok(d.marks.some((x) => x >= 10), `some frame draws a click indicator there: ${d.marks}`);
});

test('at most 50 frames per group, whatever the number of actions recorded', { timeout: 120000 }, async () => {
  await gif({ action: 'clear' });
  await c.ok('gif_creator', { tabId: t.tabId, action: 'start_recording' });
  for (let i = 0; i < 56; i++) await c.ok('computer', { action: 'screenshot', tabId: t.tabId, scale: 0.25 });
  const stopped = await c.ok('gif_creator', { tabId: t.tabId, action: 'stop_recording' });
  const n = Number(stopped.text.match(/\((\d+) frames\)/)?.[1]);
  assert.ok(n >= 1 && n <= 50, stopped.text);
  const r = await c.ok('gif_creator', { tabId: t.tabId, action: 'export' });
  const [, frames, , , file] = r.text.match(EXPORTED);
  assert.equal(Number(frames), n);
  assert.match(path.basename(file), /^recording-\d+\.gif$/);
  assert.equal((await decode(file)).n, n);
});

test('export with download lands in the downloads dir and is a decodable GIF', { timeout: 120000 }, async () => {
  await gif({ action: 'clear' });
  await c.ok('gif_creator', { tabId: t.tabId, action: 'start_recording' });
  await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [100, 100] });
  await c.ok('gif_creator', { tabId: t.tabId, action: 'stop_recording' });
  const r = await c.ok('gif_creator', { tabId: t.tabId, action: 'export', download: true, filename: 'm4-dl.gif' });
  const file = r.text.match(EXPORTED)?.[4];
  assert.ok(file, r.text);
  assert.ok(file.startsWith(h.dirs.dl + path.sep), `in the profile's download dir: ${file}`);
  await poll(() => fs.existsSync(file) && fs.statSync(file).size > 0, 'the download on disk');
  assert.equal(path.basename(file), 'm4-dl.gif');
  assert.ok((await decode(file)).n >= 2);
});

test('gif_creator is scoped to the session group and clear drops the frames', async () => {
  const r = await c.call('gif_creator', { tabId: h.userTabId, action: 'start_recording' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /Must be a tab in the current group/);
  await c.ok('gif_creator', { tabId: t.tabId, action: 'start_recording' });
  await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  await c.ok('gif_creator', { tabId: t.tabId, action: 'clear' });
  const ex = await c.call('gif_creator', { tabId: t.tabId, action: 'export' });
  assert.ok(ex.isError || /\(0 frames/.test(ex.text), `nothing left to export after clear: ${ex.text}`);
});
