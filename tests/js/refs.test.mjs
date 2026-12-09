import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const refs = createRequire(import.meta.url)("../../extension/shared/refs.js");

const el = (role, name, extra = {}) => ({ isConnected: true, role, name, container: null, ...extra });
const hooks = (all = []) => ({
  describe: (e) => ({ role: e.role, name: e.name }),
  rescan: (role, name) => all.filter((e) => e.isConnected && e.role === role && e.name === name),
  container: (e) => e.container,
});

test("parse and format ref_N / ref_fK_N", () => {
  assert.deepEqual(refs.parse("ref_12"), { frame: null, n: 12 });
  assert.deepEqual(refs.parse("ref_f3_7"), { frame: 3, n: 7 });
  for (const s of ["ref_0", "ref_", "ref_x", "ref_f0_1", "ref_f1_", "ref_1 ", "REF_1", 12, null, "ref_99999999999999999999"])
    assert.equal(refs.parse(s), null, String(s));
  assert.equal(refs.format(5), "ref_5");
  assert.equal(refs.format(5, 2), "ref_f2_5");
});

test("same element keeps its ref while role and name hold; a change issues a new one", () => {
  const r = refs.createRegistry(1);
  const a = el("button", "Go");
  const n1 = r.assign(a, "button", "Go");
  assert.equal(r.assign(a, "button", "Go"), n1);
  const n2 = r.assign(a, "button", "Stop");
  assert.notEqual(n2, n1);
  assert.equal(r.refOf(a), n2);
  assert.equal(r.next, n2 + 1);
});

test("refFloor lifts numbering; refs below the document floor are stale-navigated", () => {
  const r = refs.createRegistry(1);
  r.setFloor(40);
  assert.equal(r.assign(el("link", "x"), "link", "x"), 40);
  assert.equal(r.docFloor, 40);
  const res = r.resolve("ref_12", hooks());
  assert.equal(res.error.code, "stale_ref");
  assert.match(res.error.message, /from a previous page/);
  r.setFloor(10);
  assert.equal(r.next, 41, "floor never lowers next");
});

test("unknown ref gives the CiC message", () => {
  const r = refs.createRegistry(1);
  r.assign(el("button", "a"), "button", "a");
  const res = r.resolve("ref_9", hooks());
  assert.equal(res.error.code, "no_such_element");
  assert.equal(res.error.message, 'No element found with reference: "ref_9". The element may have been removed from the page.');
  assert.equal(r.resolve("nope", hooks()).error.code, "bad_args");
});

test("live element resolves directly", () => {
  const r = refs.createRegistry(1);
  const a = el("button", "Go");
  const n = r.assign(a, "button", "Go");
  const res = r.resolve(`ref_${n}`, hooks());
  assert.equal(res.ok, true);
  assert.equal(res.el, a);
  assert.equal(res.note, undefined);
});

test("detached element re-resolves to a unique match, ambiguous or none is stale", () => {
  const r = refs.createRegistry(1);
  const a = el("button", "Save");
  const n = r.assign(a, "button", "Save");
  a.isConnected = false;
  const b = el("button", "Save");
  const res = r.resolve(`ref_${n}`, hooks([a, b]));
  assert.equal(res.ok, true);
  assert.equal(res.el, b);
  assert.match(res.note, new RegExp(`ref_${n} re-resolved to ref_${res.n}`));
  assert.notEqual(res.n, n);

  const r2 = refs.createRegistry(1);
  const c = el("button", "Save");
  const m = r2.assign(c, "button", "Save");
  c.isConnected = false;
  assert.equal(r2.resolve(`ref_${m}`, hooks([el("button", "Save"), el("button", "Save")])).error.code, "stale_ref");
  assert.equal(r2.resolve(`ref_${m}`, hooks([])).error.code, "stale_ref");
});

test("name change inside a recycling container is stale, elsewhere a note", () => {
  const r = refs.createRegistry(1);
  const row = el("option", "Alice", { container: "listbox" });
  const n = r.assign(row, "option", "Alice");
  row.name = "Bob";
  const res = r.resolve(`ref_${n}`, hooks());
  assert.equal(res.error.code, "stale_ref");
  assert.match(res.error.message, /was "Alice", now "Bob"/);

  const t = el("button", "Play");
  const m = r.assign(t, "button", "Play");
  t.name = "Pause";
  const ok = r.resolve(`ref_${m}`, hooks());
  assert.equal(ok.ok, true);
  assert.equal(ok.note, "[note: name changed: Play → Pause]");
});

test("refs are never reused within a registry", () => {
  const r = refs.createRegistry(1);
  const seen = new Set();
  for (let i = 0; i < 100; i++) {
    const n = r.assign(el("button", String(i)), "button", String(i % 7));
    assert.ok(!seen.has(n));
    seen.add(n);
  }
});

test("frame table: K per (frameId, documentId), a new document gets a new K, lookup maps back", () => {
  const t = refs.createFrameTable();
  const big = 10737418241;
  assert.equal(t.k(big, "doc-a"), 1);
  assert.equal(t.k(big, "doc-a"), 1);
  assert.equal(t.k(42, "doc-b"), 2);
  assert.equal(t.k(big, "doc-c"), 3, "same frame, new document");
  assert.deepEqual(t.lookup(1), { frameId: big, documentId: "doc-a" });
  assert.equal(t.lookup(9), null);
  const p = refs.parse(refs.format(7, t.k(big, "doc-c")));
  assert.deepEqual(p, { frame: 3, n: 7 });
  const e = refs.staleFrame("ref_f1_7");
  assert.equal(e.error.code, "stale_ref");
  assert.match(e.error.message, /ref_f1_7 is from a frame that has navigated or closed/);
});

test("a frame ref resolves inside its frame's registry and its note keeps the frame form", () => {
  const r = refs.createRegistry(1);
  const a = el("button", "Save");
  const n = r.assign(a, "button", "Save");
  a.isConnected = false;
  const b = el("button", "Save");
  const res = r.resolve(`ref_f2_${n}`, hooks([b]));
  assert.equal(res.el, b);
  assert.match(res.note, new RegExp(`ref_f2_${n} re-resolved to ref_f2_${res.n}`));
});
