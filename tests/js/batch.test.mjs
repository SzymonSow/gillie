import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const batch = createRequire(import.meta.url)("../../extension/shared/batch.js");
const { tools: list } = JSON.parse(readFileSync(new URL("../../extension/tools.json", import.meta.url), "utf8"));
const tools = new Map(list.map((t) => [t.name, t]));
tools.set("gif_creator", { name: "gif_creator", inputSchema: { type: "object", properties: { action: {}, tabId: {}, download: {} } }, _meta: {} });

const shot = { type: "image", data: "AA==", mimeType: "image/jpeg" };
const item = (name, input) => ({ name, input: { tabId: 7, ...input } });

test("runs items in order, tags each output and interleaves images", async () => {
  const seen = [];
  const r = await batch.run(
    [item("computer", { action: "left_click", ref: "ref_1" }), item("computer", { action: "screenshot" }), item("read_page", {})],
    {
      exec: async (it, i, last) => {
        seen.push([i, last]);
        return { content: [{ type: "text", text: `out${i}` }, ...(it.input.action === "screenshot" ? [shot] : [])] };
      },
    },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(seen, [[0, false], [1, false], [2, true]]);
  assert.deepEqual(r.content, [
    { type: "text", text: "[computer:left_click] out0" },
    { type: "text", text: "[computer:screenshot] out1" },
    shot,
    { type: "text", text: "[read_page] out2" },
  ]);
});

test("stops at the first error with counts and the partial outputs", async () => {
  let ran = 0;
  const r = await batch.run([item("navigate", { url: "a" }), item("computer", { action: "left_click", ref: "ref_9" }), item("read_page", {})], {
    exec: async (it, i) => {
      ran++;
      if (i === 1) throw Object.assign(new Error('No element found with reference: "ref_9".'), { code: "no_such_element" });
      return { content: [{ type: "text", text: "Navigated to a" }] };
    },
  });
  assert.equal(ran, 2);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "no_such_element");
  assert.equal(
    r.error.message,
    'actions[1] (computer:left_click) failed: No element found with reference: "ref_9". (1 completed, 1 remaining)\n\n[navigate] Navigated to a',
  );
});

test("an abort between items stops the batch; not_started after a run item is not reported as not executed", async () => {
  let n = 0;
  const stop = Object.assign(new Error("cancelled before the call started; not executed"), { code: "not_started" });
  const r = await batch.run([item("read_page", {}), item("read_page", {})], {
    check: () => {
      if (n === 1) throw stop;
    },
    exec: async () => (n++, { content: [{ type: "text", text: "x" }] }),
  });
  assert.equal(n, 1);
  assert.equal(r.error.code, "cancelled");
  const first = await batch.run([item("read_page", {})], { check: () => { throw stop; }, exec: async () => assert.fail("ran") });
  assert.equal(first.error.code, "not_started");
});

test("host-hook and browser-selection items are rejected before anything runs", () => {
  const no = (actions, re) => {
    const v = batch.validate(actions, tools);
    assert.equal(v.ok, false, JSON.stringify(actions));
    assert.equal(v.error.code, "bad_args");
    assert.match(v.error.message, re);
  };
  for (const name of ["file_upload", "list_connected_browsers", "select_browser", "switch_browser", "request_user_tab", "browser_batch"])
    no([item("read_page", {}), { name, input: {} }], new RegExp(`^actions\\[1\\]: ${name} is not allowed in browser_batch; call it on its own`));
  no([item("computer", { action: "screenshot", save_to_disk: true })], /^actions\[0\]: computer is not allowed in browser_batch/);
  no([item("gif_creator", { action: "export" })], /^actions\[0\]: gif_creator is not allowed/);
  assert.equal(batch.validate([item("gif_creator", { action: "export", download: true })], tools).ok, true);
  assert.equal(batch.validate([item("computer", { action: "screenshot", save_to_disk: false })], tools).ok, true);
});

test("items are checked against their tool schema and share one tabId", () => {
  const msg = (actions) => batch.validate(actions, tools).error?.message;
  assert.match(msg([]), /non-empty array/);
  assert.match(msg("x"), /non-empty array/);
  assert.match(msg([{ input: {} }]), /actions\[0\]: name/);
  assert.match(msg([{ name: "nope", input: {} }]), /unknown tool nope/);
  assert.match(msg([item("computer", { action: "fly" })]), /actions\[0\] \(computer:fly\): action must be one of/);
  assert.match(msg([{ name: "computer", input: { action: "left_click" } }]), /missing required argument "tabId"/);
  assert.match(msg([{ name: "navigate", input: { url: "x" } }]), /tabId is required inside browser_batch/);
  assert.match(msg([item("read_page", {}), { name: "read_page", input: { tabId: 8 } }]), /actions\[1\].*same tabId \(7\)/);
  assert.match(msg([{ name: "read_page", input: [] }]), /input must be an object/);
  const ok = batch.validate([{ name: "tabs_create_mcp", input: {} }, item("navigate", { url: "x" }), item("computer", { action: "key", text: "Enter" })], tools);
  assert.deepEqual(ok, { ok: true, tabId: 7 });
  assert.deepEqual(batch.validate([{ name: "tabs_create_mcp" }], tools), { ok: true, tabId: null });
});

test("readonly only if every item is, with the mcp.rs rule shapes", () => {
  const ro = (...actions) => batch.readonly(actions, tools);
  assert.equal(ro(item("read_page", {}), item("computer", { action: "screenshot" }), item("find", { query: "q" })), true);
  assert.equal(ro(item("read_page", {}), item("computer", { action: "left_click" })), false);
  assert.equal(ro(item("computer", { action: "zoom", save_to_disk: true })), false);
  assert.equal(ro(item("read_console_messages", {})), true);
  assert.equal(ro(item("read_console_messages", { clear: true })), false);
  assert.equal(ro({ name: "tabs_context_mcp", input: { createIfEmpty: true } }), false);
  assert.equal(ro(item("unknown", {})), false);

  // the cases of mcp.rs readonly_rules
  const r = batch.ruleReadonly;
  const ctx = { unless: ["createIfEmpty"] };
  assert.equal(r(ctx, {}), true);
  assert.equal(r(ctx, { createIfEmpty: false }), true);
  assert.equal(r(ctx, { createIfEmpty: true }), false);
  const shotRule = { action_in: ["screenshot", "zoom", "scroll_to", "wait"], unless: ["save_to_disk"] };
  assert.equal(r(shotRule, { action: "screenshot" }), true);
  assert.equal(r(shotRule, { action: "screenshot", save_to_disk: true }), false);
  assert.equal(r(shotRule, { action: "left_click" }), false);
  assert.equal(r(shotRule, {}), false);
  assert.equal(r(true, {}), true);
  assert.equal(r(false, {}), false);
  assert.equal(r(null, {}), false);
  assert.equal(r("true", {}), false);
  assert.equal(r([], {}), false);
  assert.equal(r({}, {}), true);
  for (const v of [0, "", null, false]) assert.equal(r(ctx, { createIfEmpty: v }), true, JSON.stringify(v));
  for (const v of [1, "x", [], {}, true]) assert.equal(r(ctx, { createIfEmpty: v }), false, JSON.stringify(v));
  assert.equal(r(shotRule, { action: ["screenshot"] }), false);
});
