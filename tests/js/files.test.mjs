import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("../../extension/background/dispatch.js");
const upload = require("../../extension/background/upload.js");
require("../../extension/content/files.js");
const ffa = globalThis.__ffa;

const b64 = (s) => new TextEncoder().encode(s).toBase64();
const MB10 = 10 * 1024 * 1024;

test("checkFiles: 10 MB passes, 10 MB + 1 B is refused, types come from the name", () => {
  const big = (n) => [{ name: "a.bin", b64: new Uint8Array(n).toBase64() }];
  assert.equal(upload.checkFiles(big(MB10))[0].size, MB10);
  assert.throws(() => upload.checkFiles(big(MB10 + 1)), (e) => e.code === "bad_args" && /10 MB upload limit/.test(e.message));
  const [a, b, c] = upload.checkFiles([{ name: "x.PNG", b64: "" }, { name: "y.pdf", type: "application/x-custom", b64: "" }, { name: "z", b64: "" }]);
  assert.deepEqual([a.type, b.type, c.type], ["image/png", "application/x-custom", ""]);
  assert.equal(upload.checkFiles([{ name: "t", b64: b64("ab") }])[0].size, 2);
  for (const bad of [undefined, [], [{ name: "x" }], [{ b64: "" }]]) assert.throws(() => upload.checkFiles(bad), { code: "bad_args" });
});

test("fileUpload sends base64 strings only and reports names and sizes", async () => {
  const ops = [];
  const deps = { forwarded: async (ctx, tabId, op) => (ops.push(op), { ok: true }) };
  const ctx = { args: { ref: "ref_3", files: [{ name: "a.txt", b64: b64("hello") }, { name: "b.bin", b64: new Uint8Array(3000).toBase64() }] } };
  const text = await upload.fileUpload(ctx, { id: 1 }, deps);
  assert.equal(text, "Uploaded 2 file(s) to ref_3: a.txt (5 B), b.bin (3 KB)");
  assert.deepEqual(ops[0], { op: "files", ref: "ref_3", files: [{ name: "a.txt", type: "text/plain", b64: b64("hello") }, { name: "b.bin", type: "", b64: new Uint8Array(3000).toBase64() }] });
  ffa.dispatch.assertJsonOnly(ops[0]);
  await assert.rejects(upload.fileUpload({ args: { files: ctx.args.files } }, { id: 1 }, deps), { code: "bad_args" });
});

test("uploadImage: unknown id and path-like filenames are refused", async () => {
  ffa.capture = { shot: () => null };
  const deps = { point: () => ({ x: 1, y: 2, label: "1, 2" }), forwarded: async () => ({}) };
  await assert.rejects(upload.uploadImage({ args: { imageId: "ss_dead", ref: "ref_1" } }, { id: 1 }, deps), {
    code: "bad_args",
    message: "Image ss_dead not found or expired; take a new screenshot",
  });
  for (const filename of ["../x.png", "a/b.png", ".hidden", "a\nb"])
    await assert.rejects(upload.uploadImage({ args: { imageId: "ss_1", ref: "ref_1", filename } }, { id: 1 }, deps), { code: "bad_args" });
});

// ---------- content side, against a minimal fake DOM ----------

class FakeDT {
  list = [];
  items = { add: (f) => this.list.push(f) };
  get files() {
    return this.list;
  }
}
const doc = { defaultView: { DataTransfer: FakeDT } };
globalThis.document = doc;
const node = (props) => ({ ownerDocument: doc, getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 40 }), querySelectorAll: () => [], ...props });

function page(refs, atPoint) {
  const events = [];
  ffa.agent = {
    fail: (code, message) => ({ ok: false, error: { code, message } }),
    resolveRef: (ref) => (refs[ref] ? { ok: true, el: refs[ref] } : { ok: false, error: { code: "no_such_element" } }),
    deepFromPoint: () => atPoint ?? null,
    fire: (el, Ctor, type, props) => {
      events.push({ el, type, dt: props.dataTransfer, x: props.clientX });
      return { defaultPrevented: type === "dragover" && !!el.acceptsDrop };
    },
  };
  ffa.actions = { forwardTo: (el, x, y) => ({ ok: true, forward: { frameId: 7, x, y } }) };
  return events;
}
const files = [{ name: "a.txt", type: "text/plain", b64: b64("hi there") }];

test("files.set: a file input gets a FileList with the decoded bytes, then input and change", async () => {
  const input = node({ localName: "input", type: "file" });
  const ev = page({ ref_1: input });
  assert.deepEqual(ffa.files.set({ ref: "ref_1", files }), { ok: true, mode: "input" });
  assert.equal(input.files.length, 1);
  assert.equal(input.files[0].name, "a.txt");
  assert.equal(input.files[0].type, "text/plain");
  assert.equal(await input.files[0].text(), "hi there");
  assert.deepEqual(ev.map((e) => e.type), ["input", "change"]);
});

test("files.set: single-file inputs, other inputs and disabled inputs are refused", () => {
  const two = [...files, { name: "b.txt", b64: b64("x") }];
  page({ ref_1: node({ localName: "input", type: "file" }), ref_2: node({ localName: "input", type: "text" }), ref_3: node({ localName: "input", type: "file", disabled: true }) });
  assert.match(ffa.files.set({ ref: "ref_1", files: two }).error.message, /takes one file; 2 were given/);
  assert.match(ffa.files.set({ ref: "ref_2", files }).error.message, /<input type=text>, not a file input/);
  assert.match(ffa.files.set({ ref: "ref_3", files }).error.message, /disabled/);
  assert.equal(ffa.files.set({ ref: "ref_1", files: [] }).error.code, "bad_args");
});

test("files.set: a label or a wrapper stands for its one file input", () => {
  const input = node({ localName: "input", type: "file", multiple: true });
  page({ ref_1: node({ localName: "label", control: input }), ref_2: node({ localName: "div", querySelectorAll: () => [input] }) });
  assert.equal(ffa.files.set({ ref: "ref_1", files }).mode, "input");
  assert.equal(ffa.files.set({ ref: "ref_2", files: [...files, ...files] }).mode, "input");
  assert.equal(input.files.length, 2);
});

test("files.set: a drop zone gets dragenter, dragover x3 and drop with one shared DataTransfer", () => {
  const zone = node({ localName: "div", acceptsDrop: true });
  const ev = page({}, zone);
  assert.deepEqual(ffa.files.set({ x: 50, y: 60, label: "500, 600", files }), { ok: true, mode: "drop" });
  assert.deepEqual(ev.map((e) => e.type), ["dragenter", "dragover", "dragover", "dragover", "drop"]);
  assert.ok(ev.every((e) => e.dt === ev[0].dt && e.el === zone && e.x === 50));
  assert.equal(ev[0].dt.files[0].name, "a.txt");
});

test("files.set: no drop where dragover is not cancelled; frames are forwarded", () => {
  const ev = page({ ref_1: node({ localName: "div" }), ref_2: node({ localName: "iframe" }) });
  const r = ffa.files.set({ ref: "ref_1", files });
  assert.equal(r.error.code, "bad_args");
  assert.match(r.error.message, /^ref_1 is neither a file input nor a drop target/);
  assert.deepEqual(ev.map((e) => e.type), ["dragenter", "dragover", "dragover", "dragover", "dragleave"]);
  assert.deepEqual(ffa.files.set({ ref: "ref_2", files }), { ok: true, forward: { frameId: 7, x: 60, y: 40 } });
});
