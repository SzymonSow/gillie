import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// background/trusted.js act(): prep through the content agent, dispatch through a stubbed experiment, and when L0 runs instead.
const require = createRequire(import.meta.url);
const calls = [];
let status = "";
let reply = () => ({});
globalThis.browser = {
  ffTrusted: {
    status: async () => status,
    mouse: async (...a) => (calls.push(["mouse", ...a]), reply("mouse", a)),
    drag: async (...a) => (calls.push(["drag", ...a]), reply("drag", a)),
    key: async (...a) => (calls.push(["key", ...a]), reply("key", a)),
    text: async (...a) => (calls.push(["text", ...a]), reply("text", a)),
  },
};
require("../../extension/background/dispatch.js");
require("../../extension/shared/keys.js");
const trusted = require("../../extension/background/trusted.js");
await trusted.ready;

const tab = { id: 7, auth: { approved: "none", lock: "doc1" } };
function run(args, op, prep = { x: 10, y: 20, frameId: 3, text: "Clicked at (10, 20)" }) {
  calls.length = 0;
  const ctx = { args, check() {} };
  const seen = { l0: 0, forwarded: [] };
  const p = trusted.act(ctx, tab, op, {
    l0: async () => (seen.l0++, { text: "L0 result", frameId: 0 }),
    forwarded: async (c, tabId, o, lock) => (seen.forwarded.push({ tabId, o, lock }), { ok: true, ...prep }),
  });
  return { p, ctx, seen };
}

test("a click is located by the agent under the frame lock, then sent as one trusted click in that frame", async () => {
  reply = () => ({ prevented: true });
  const { p, ctx, seen } = run({ action: "double_click" }, { op: "click", count: 2, modifiers: "ctrl", effect: true });
  const r = await p;
  assert.deepEqual(r, { text: "Clicked at (10, 20)", frameId: 3, defaultPrevented: true });
  assert.equal(ctx.inputMode, "L1a");
  assert.deepEqual(seen.forwarded, [{ tabId: 7, o: { op: "trusted_prep", act: "click", count: 2, modifiers: "ctrl", effect: true }, lock: "doc1" }]);
  assert.deepEqual(calls, [["mouse", 7, 3, { type: "click", x: 10, y: 20, clickCount: 2, modifiers: { ctrl: true, shift: false, alt: false, meta: false } }]]);
  assert.equal(seen.l0, 0);
});

test("type and key: one text call per 200 characters, one key call per chord and repeat", async () => {
  reply = () => ({ sent: 1 });
  const t = run({ action: "type", text: "x".repeat(450) }, { op: "type", text: "x".repeat(450) }, { frameId: 0 });
  assert.equal((await t.p).text, `Typed "${"x".repeat(450)}"`);
  assert.deepEqual(calls.map((c) => c[3].length), [200, 200, 50]);
  const k = run({ action: "key", text: "ctrl+a BackSpace" }, { op: "key", text: "ctrl+a BackSpace", repeat: 2 }, { frameId: 0 });
  assert.equal((await k.p).text, "Pressed 2 keys: ctrl+a BackSpace (repeated 2 times)");
  assert.deepEqual(calls.map((c) => c[3].key), ["a", "Backspace", "a", "Backspace"]);
});

test("the experiment's focus guard stops typing with permission_denied, as L0 does", async () => {
  reply = (n) => (n === "text" ? { sent: 1, stopped: "focus moved to a protected field during the action; nothing more was typed" } : {});
  const { p, seen } = run({ action: "type", text: "ab" }, { op: "type", text: "ab" }, { frameId: 0 });
  await assert.rejects(p, (e) => e.code === "permission_denied" && /protected field/.test(e.message));
  assert.equal(seen.l0, 0);
});

test("unavailable before anything was sent falls back to L0 with a note, or fails when trusted:true", async () => {
  reply = () => Promise.reject(new Error("unavailable: frame 3 is not in tab 7"));
  const auto = run({ action: "left_click" }, { op: "click" });
  const r = await auto.p;
  assert.equal(r.text, "L0 result [input: L0 (trusted unavailable: frame 3 is not in tab 7)]");
  assert.equal(auto.ctx.inputMode, "L0");
  assert.equal(auto.seen.l0, 1);
  const forced = run({ action: "left_click", trusted: true }, { op: "click" });
  await assert.rejects(forced.p, (e) => e.code === "unsupported" && /frame 3 is not in tab 7/.test(e.message));
  assert.equal(forced.seen.l0, 0);
});

test("never falls back to L0 once a trusted event went out (the action could run twice)", async () => {
  let n = 0;
  reply = () => (n++ === 0 ? { sent: 1 } : Promise.reject(new Error("unavailable: frame 0 is not in tab 7")));
  const { p, seen } = run({ action: "key", text: "a b" }, { op: "key", text: "a b" }, { frameId: 0 });
  await assert.rejects(p, (e) => e.code === "internal" && /stopped part way/.test(e.message));
  assert.equal(seen.l0, 0);
});

test("other experiment errors are reported, not retried; a draggable source and L0 choices skip the experiment", async () => {
  reply = () => Promise.reject(new Error("refused: (9999, 1) is outside the frame's viewport"));
  const bad = run({ action: "left_click" }, { op: "click" });
  await assert.rejects(bad.p, (e) => e.code === "internal" && /outside the frame's viewport/.test(e.message));
  assert.equal(bad.seen.l0, 0);
  const drag = run({ action: "left_click_drag", trusted: true }, { op: "drag" }, { draggable: true, frameId: 0 });
  assert.equal((await drag.p).text, `L0 result ${trusted.NOTE.draggable}`);
  const chord = run({ action: "key", text: "ctrl+w" }, { op: "key", text: "ctrl+w" });
  assert.equal((await chord.p).text, `L0 result ${trusted.NOTE.chord}`);
  assert.deepEqual(chord.seen.forwarded, [], "no prep op for an L0 call");
  assert.deepEqual(calls, []);
});

test("status from the experiment gates availability", async () => {
  assert.deepEqual(trusted.availability(), { have: true, why: "" });
  assert.equal(trusted.available(), true);
});
