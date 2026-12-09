import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("../../extension/background/dispatch.js");
require("../../extension/vendor/gifenc.js");
require("../../extension/background/upload.js");
const gif = require("../../extension/background/gif.js");
const ffa = globalThis.__ffa;

// ---------- fakes: canvas, bitmaps, capture ----------

const SHOT = { width: 400, height: 300 };
let calls = [];
globalThis.createImageBitmap = async () => ({ ...SHOT, close() {} });
globalThis.OffscreenCanvas = class {
  constructor(w, h) {
    Object.assign(this, { w, h });
  }
  getContext() {
    const rec = (name) => (...a) => calls.push([name, ...a]);
    return new Proxy(
      { measureText: (t) => ({ width: t.length * 7 }), getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(128) }) },
      { get: (t, k) => t[k] ?? rec(k), set: () => true },
    );
  }
};
const JPEG = "data:image/jpeg;base64,/9j/AA==";
globalThis.browser = { tabs: { getZoom: async () => 1, captureTab: async () => JPEG } };
const { needCapture } = require("../../extension/background/capture.js");
ffa.capture = { viewport: async () => ({ w: 1280, h: 720 }), frameOf: () => ({ width: 800, height: 450 }), needCapture };
const tab = { id: 5 };
const ctx = (args, tool = "gif_creator", session = "s1") => ({ session, tool, args, race: (p) => p, check() {} });

// walks the GIF block structure; returns the image count or throws on a malformed stream
function frames(b) {
  assert.equal(String.fromCharCode(...b.slice(0, 6)), "GIF89a");
  let i = 13 + (b[10] & 0x80 ? 3 << ((b[10] & 7) + 1) : 0);
  const skipSub = () => {
    while (b[i]) i += b[i] + 1;
    i++;
  };
  let n = 0;
  for (;;) {
    const t = b[i++];
    if (t === 0x3b) return n;
    if (t === 0x21) (i++, skipSub());
    else if (t === 0x2c) {
      const flags = b[i + 8];
      i += 9 + (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0) + 1;
      skipSub();
      n++;
    } else throw new Error(`bad block 0x${t?.toString(16)} at ${i - 1}`);
  }
}

test("labels never show typed text or URL queries", () => {
  assert.equal(gif.label(ctx({ action: "type", text: "hunter2!" }, "computer")), "type (8 chars)");
  assert.equal(gif.label(ctx({ url: "https://a.test/p?token=s3cret#x" }, "navigate")), "navigate https://a.test/p");
  assert.equal(gif.label(ctx({ action: "left_click", coordinate: [10, 20] }, "computer")), "left_click (10, 20)");
  assert.equal(gif.label(ctx({ action: "left_click", ref: "ref_4" }, "computer")), "left_click ref_4");
  assert.equal(gif.label(ctx({ action: "key", text: "ctrl+a" }, "computer")), "key ctrl+a");
});

test("options are checked; quality maps 1..30 to a 256..16 colour palette", () => {
  assert.deepEqual(gif.checkOptions(undefined), {});
  assert.deepEqual(gif.checkOptions({ quality: 30, showWatermark: false }), { quality: 30, showWatermark: false });
  for (const bad of [{ quality: 0 }, { quality: 31 }, { quality: 2.5 }, { showDragPaths: "yes" }, { nope: true }, [], null])
    assert.throws(() => gif.checkOptions(bad), { code: "bad_args" });
  assert.deepEqual([gif.colors(1), gif.colors(30)], [256, 16]);
});

test("recording: a start frame, then a marked copy of the previous frame plus a fresh one per click; nothing when stopped", async () => {
  gif.end("s1");
  assert.equal(await gif.tool(ctx({ action: "start_recording" }), tab, {}), "Started recording");
  await gif.record(ctx({ action: "left_click", coordinate: [400, 225] }, "computer"), tab);
  await gif.record(ctx({ action: "left_click_drag", start_coordinate: [0, 0], coordinate: [800, 450] }, "computer"), tab);
  await gif.record(ctx({ url: "https://a.test/" }, "navigate"), tab);
  await gif.record(ctx({ action: "left_click", coordinate: [1, 1] }, "computer", "other"), tab);
  assert.equal(await gif.tool(ctx({ action: "stop_recording" }), tab, {}), "Stopped recording (6 frames)");
  await gif.record(ctx({ action: "left_click", coordinate: [1, 1] }, "computer"), tab);
  assert.equal(await gif.tool(ctx({ action: "stop_recording" }), tab, {}), "Stopped recording (6 frames)");
});

test("at most 50 frames are kept", async () => {
  gif.end("s2");
  await gif.tool(ctx({ action: "start_recording" }, "gif_creator", "s2"), tab, {});
  for (let i = 0; i < 60; i++) await gif.record(ctx({ action: "scroll", scroll_direction: "down" }, "computer", "s2"), tab);
  assert.equal(await gif.tool(ctx({ action: "stop_recording" }, "gif_creator", "s2"), tab, {}), `Stopped recording (${gif.MAX_FRAMES} frames)`);
  assert.equal(await gif.tool(ctx({ action: "clear" }, "gif_creator", "s2"), tab, {}), `Cleared ${gif.MAX_FRAMES} frames`);
});

test("export without download: a well-formed GIF goes to the host hook; overlays follow the options", async () => {
  calls = [];
  const r = await gif.tool(ctx({ action: "export", filename: "run" }), tab, {});
  assert.equal(r.content[0].text, `Exported GIF (6 frames, 400x300, ${Math.round(Uint8Array.fromBase64(r.host_hook.save_gif.data).length / 1024)} KB)`);
  assert.equal(r.host_hook.save_gif.filename, "run.gif");
  assert.equal(frames(Uint8Array.fromBase64(r.host_hook.save_gif.data)), 6);
  const arcs = calls.filter((c) => c[0] === "arc").length;
  assert.equal(arcs, 2 + 2, "one click ring and dot, plus the drag path's two end dots");
  assert.ok(calls.some((c) => c[0] === "fillText" && c[1] === "Gillie"));
  calls = [];
  await gif.tool(ctx({ action: "export", options: { showClickIndicators: false, showDragPaths: false, showWatermark: false } }), tab, {});
  assert.equal(calls.filter((c) => c[0] === "arc").length, 0);
  assert.ok(!calls.some((c) => c[0] === "fillText" && c[1] === "Gillie"));
});

test("export: bad filenames and empty recordings are refused", async () => {
  await assert.rejects(gif.tool(ctx({ action: "export", filename: "../x.gif" }), tab, {}), { code: "bad_args" });
  gif.end("s3");
  await assert.rejects(gif.tool(ctx({ action: "export" }, "gif_creator", "s3"), tab, {}), { code: "bad_args", message: /No frames recorded/ });
  await assert.rejects(gif.tool(ctx({ action: "fly" }), tab, {}), { code: "bad_args" });
});

test("export with download: waits for the download to complete and reports its path", async () => {
  const listeners = new Set();
  globalThis.URL.createObjectURL = () => "blob:x";
  globalThis.URL.revokeObjectURL = () => {};
  let state = "in_progress";
  browser.downloads = {
    onChanged: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) },
    download: async (o) => {
      assert.equal(o.filename, "gillie/a.gif");
      setTimeout(() => ((state = "complete"), listeners.forEach((f) => f({ id: 9, state: { current: "complete" } }))), 10);
      return 9;
    },
    search: async () => [{ id: 9, state, filename: "/home/u/Downloads/gillie/a.gif" }],
  };
  const text = await gif.tool(ctx({ action: "export", download: true, filename: "a.gif" }), tab, {});
  assert.match(text, /^Exported GIF \(6 frames, 400x300, \d+ KB\) to \/home\/u\/Downloads\/gillie\/a\.gif$/);
  assert.equal(listeners.size, 0);
});

test("export with coordinate drops the GIF through the upload path", async () => {
  const ops = [];
  const deps = { point: () => ({ x: 3, y: 4, label: "30, 40" }), forwarded: async (c, id, op) => (ops.push(op), {}) };
  const text = await gif.tool(ctx({ action: "export", coordinate: [30, 40], filename: "d.gif" }), tab, deps);
  assert.match(text, /^Exported GIF \(6 frames, 400x300, \d+ KB\)\. Uploaded 1 file\(s\) to \(30, 40\): d\.gif \(/);
  assert.equal(ops[0].op, "files");
  assert.equal(ops[0].files[0].type, "image/gif");
  assert.equal(frames(Uint8Array.fromBase64(ops[0].files[0].b64)), 6);
});

test("start_recording on a Firefox without tabs.captureTab (ESR 140-151) is unsupported, not a TypeError", async () => {
  const { captureTab } = browser.tabs;
  delete browser.tabs.captureTab;
  try {
    await assert.rejects(gif.tool(ctx({ action: "start_recording" }, "gif_creator", "s9"), tab, {}), { code: "unsupported", message: /Firefox 152/ });
  } finally {
    browser.tabs.captureTab = captureTab;
  }
});
