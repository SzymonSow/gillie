import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const chunks = createRequire(import.meta.url)("../../extension/shared/chunks.js");

const SLICE = 600_000;

function split(cid, obj, slice = SLICE) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  const total = Math.max(1, Math.ceil(bytes.length / slice));
  return Array.from({ length: total }, (_, seq) => ({
    type: "chunk",
    cid,
    seq,
    total,
    b64: bytes.subarray(seq * slice, (seq + 1) * slice).toBase64(),
  }));
}

function feed(asm, frames) {
  let out = null;
  for (const [i, f] of frames.entries()) {
    out = asm.push(f);
    if (i < frames.length - 1) assert.equal(out, null);
  }
  return out;
}

test("reassembles a 3 MB frame byte-exactly", () => {
  const call = { type: "call", id: "a:1", args: { text: "x".repeat(3_000_000) } };
  const frames = split(1, call);
  assert.equal(frames.length, 6);
  const asm = chunks.createAssembler();
  assert.deepEqual(chunks.decode(feed(asm, frames)), call);
  assert.equal(asm.pendingCount, 0);
});

test("multibyte UTF-8 split across slice boundaries", () => {
  const call = { type: "call", id: "a:2", args: { text: "żółć😀".repeat(5000) } };
  for (const slice of [1, 2, 3, 7, 1000]) {
    const frames = split(2, call, slice);
    assert.deepEqual(chunks.decode(feed(chunks.createAssembler(), frames)), call);
  }
});

test("single chunk frame completes immediately", () => {
  const asm = chunks.createAssembler();
  assert.deepEqual(chunks.decode(asm.push(split(3, { a: 1 })[0])), { a: 1 });
});

test("interleaved cids reassemble independently", () => {
  const a = split(10, { v: "a".repeat(50) }, 16);
  const b = split(11, { v: "b".repeat(50) }, 16);
  const asm = chunks.createAssembler();
  let ra, rb;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i]) ra = asm.push(a[i]) ?? ra;
    if (b[i]) rb = asm.push(b[i]) ?? rb;
  }
  assert.deepEqual(chunks.decode(ra), { v: "a".repeat(50) });
  assert.deepEqual(chunks.decode(rb), { v: "b".repeat(50) });
});

test("duplicate seq is rejected and the partial frame dropped", () => {
  const frames = split(4, { v: "q".repeat(100) }, 10);
  const asm = chunks.createAssembler();
  asm.push(frames[0]);
  asm.push(frames[1]);
  assert.throws(() => asm.push(frames[1]), /duplicate/);
  assert.equal(asm.pendingCount, 0);
  assert.throws(() => asm.push(frames[2]), /out of order/);
});

test("out-of-order seq is rejected", () => {
  const frames = split(5, { v: "q".repeat(100) }, 10);
  const asm = chunks.createAssembler();
  assert.throws(() => asm.push(frames[1]), /out of order/);
  asm.push(frames[0]);
  assert.throws(() => asm.push(frames[2]), /out of order/);
  assert.equal(asm.pendingCount, 0);
});

test("malformed chunk frames are rejected", () => {
  const asm = chunks.createAssembler();
  assert.throws(() => asm.push({ cid: 1, seq: 0, total: 0, b64: "" }), /bad total/);
  assert.throws(() => asm.push({ cid: 1, seq: 2, total: 2, b64: "" }), /bad seq/);
  assert.throws(() => asm.push({ cid: 1, seq: 0, total: 2 }), /missing b64/);
  assert.throws(() => asm.push({ cid: 1, seq: 0, total: 2, b64: "!!!" }), /bad base64/);
  asm.push({ cid: 2, seq: 0, total: 3, b64: "" });
  assert.throws(() => asm.push({ cid: 2, seq: 1, total: 4, b64: "" }), /total changed/);
  assert.equal(asm.pendingCount, 0);
});

test("invalid UTF-8 is an error, not replacement characters", () => {
  const asm = chunks.createAssembler();
  const bytes = asm.push({ cid: 1, seq: 0, total: 1, b64: Uint8Array.of(0x22, 0xc3, 0x22).toBase64() });
  assert.throws(() => chunks.decode(bytes));
});

test("clear drops partial frames", () => {
  const asm = chunks.createAssembler();
  asm.push(split(6, { v: "q".repeat(100) }, 10)[0]);
  asm.clear();
  assert.equal(asm.pendingCount, 0);
});
