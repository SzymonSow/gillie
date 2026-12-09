import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { tools } = JSON.parse(readFileSync(new URL("../../extension/tools.json", import.meta.url), "utf8"));
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

const TOOLS = {
  tabs_context_mcp: { params: ["createIfEmpty"], required: [] },
  tabs_create_mcp: { params: [], required: [] },
  tabs_close_mcp: { params: ["tabId"], required: ["tabId"] },
  navigate: { params: ["url", "tabId", "force", "wait_until", "timeout_ms"], required: ["url"] },
  read_page: { params: ["tabId", "filter", "depth", "ref_id", "max_chars", "scope", "frames"], required: ["tabId"] },
  computer: {
    params: ["action", "tabId", "coordinate", "ref", "start_coordinate", "text", "modifiers", "repeat", "scroll_direction", "scroll_amount", "duration", "region", "scale", "save_to_disk", "trusted"],
    required: ["action", "tabId"],
  },
  form_input: { params: ["ref", "value", "tabId"], required: ["ref", "value", "tabId"] },
  find: { params: ["query", "tabId", "role", "limit"], required: ["query", "tabId"] },
  get_page_text: { params: ["tabId", "max_chars", "offset"], required: ["tabId"] },
  __noop: { params: [], required: [] },
  _ax_probe: { params: ["tabId", "selectors", "waits"], required: ["tabId", "selectors"] },
  javascript_tool: { params: ["action", "text", "tabId"], required: ["action", "text", "tabId"] },
  read_console_messages: { params: ["tabId", "pattern", "onlyErrors", "clear", "limit"], required: ["tabId"] },
  read_network_requests: { params: ["tabId", "urlPattern", "clear", "limit"], required: ["tabId"] },
  browser_batch: { params: ["actions"], required: ["actions"] },
  resize_window: { params: ["width", "height", "tabId"], required: ["width", "height", "tabId"] },
  wait_for: { params: ["tabId", "text", "selector", "ref", "ref_gone", "url", "network_idle_ms", "state", "timeout_ms"], required: ["tabId"] },
  handle_dialog: { params: ["tabId", "accept", "text", "scope"], required: ["tabId", "accept"] },
  request_user_tab: { params: ["hint"], required: [] },
  list_connected_browsers: { params: [], required: [] },
  select_browser: { params: ["deviceId"], required: ["deviceId"] },
  switch_browser: { params: ["deviceId"], required: [] },
  file_upload: { params: ["paths", "ref", "tabId"], required: ["paths", "ref", "tabId"] },
  upload_image: { params: ["imageId", "ref", "coordinate", "tabId", "filename"], required: ["imageId", "tabId"] },
  gif_creator: { params: ["action", "tabId", "download", "coordinate", "filename", "options"], required: ["action", "tabId"] },
  shortcuts_list: { params: [], required: [] },
  shortcuts_execute: { params: ["shortcutId", "command"], required: [] },
};

test("tools.json lists exactly the M4 tools", () => assert.deepEqual(Object.keys(byName).sort(), Object.keys(TOOLS).sort()));

test("params and required lists match TOOLS.md", () => {
  for (const [name, spec] of Object.entries(TOOLS)) {
    const s = byName[name].inputSchema;
    assert.equal(s.type, "object", name);
    for (const k of ["anyOf", "oneOf", "allOf"]) assert.equal(s[k], undefined, `${name}: root ${k}`);
    assert.deepEqual(Object.keys(s.properties).sort(), [...spec.params].sort(), name);
    assert.deepEqual((s.required ?? []).sort(), [...spec.required].sort(), name);
    for (const p of Object.keys(s.properties)) assert.match(p, /^[A-Za-z0-9_.-]{1,64}$/);
    assert.ok(byName[name].description.length > 20, `${name} has a description`);
  }
});

test("CiC defaults and enums", () => {
  const p = (t, k) => byName[t].inputSchema.properties[k];
  assert.equal(p("read_page", "depth").default, 15);
  assert.equal(p("read_page", "max_chars").default, 50000);
  assert.equal(p("read_page", "max_chars").maximum, 200000);
  assert.deepEqual(p("read_page", "filter").enum, ["interactive", "all"]);
  assert.deepEqual(p("navigate", "wait_until").enum, ["load", "domcontentloaded", "commit"]);
  assert.equal(p("navigate", "timeout_ms").default, 30000);
  assert.equal(p("navigate", "timeout_ms").maximum, 120000);
  assert.deepEqual(p("computer", "action").enum.sort(), "left_click right_click double_click triple_click type key screenshot wait scroll scroll_to left_click_drag zoom hover".split(" ").sort());
  assert.equal(p("computer", "repeat").maximum, 100);
  assert.equal(p("computer", "scroll_amount").default, 3);
  assert.equal(p("computer", "duration").maximum, 10);
  assert.deepEqual(p("form_input", "value").type, ["string", "boolean", "number"]);
  assert.equal(p("find", "limit").default, 20);
  assert.equal(p("find", "limit").maximum, 20);
  assert.equal(p("get_page_text", "max_chars").default, 50000);
  assert.equal(p("get_page_text", "offset").default, 0);
});

test("_meta follows the TOOLS.md §0.1 table", () => {
  const m = (t) => byName[t]._meta;
  assert.deepEqual(m("tabs_context_mcp")["gillie/readonly"], { unless: ["createIfEmpty"] });
  assert.deepEqual(m("navigate")["gillie/timeout"], { default_ms: 35000, max_ms: 120000, arg: "timeout_ms", grace_ms: 5000 });
  assert.equal(m("navigate")["gillie/permission"], "navigate");
  assert.equal(m("read_page")["anthropic/maxResultSizeChars"], 200000);
  assert.equal(m("read_page")["gillie/readonly"], true);
  assert.equal(m("form_input")["gillie/permission"], "type");
  for (const t of ["find", "get_page_text"]) {
    assert.deepEqual(m(t)["gillie/timeout"], { default_ms: 15000, max_ms: 15000 }, t);
    assert.equal(m(t)["gillie/readonly"], true, t);
    assert.equal(m(t)["gillie/permission"], "read", t);
  }
  const c = m("computer");
  assert.deepEqual(c["gillie/readonly"], { action_in: ["screenshot", "zoom", "scroll_to", "wait"], unless: ["save_to_disk"] });
  assert.equal(c["gillie/host_hook"], "save_to_disk");
  const actions = byName.computer.inputSchema.properties.action.enum;
  for (const a of actions) assert.ok(c["gillie/permission"].by_action[a], `permission for ${a}`);
  assert.deepEqual(c["gillie/timeout"].by_action.type, { default_ms: 10000, max_ms: 120000, arg: "text", per_char_ms: 20 });
  assert.deepEqual(c["gillie/timeout"].by_action.key, { default_ms: 10000, max_ms: 30000, arg: "repeat", per_char_ms: 50 });
  assert.equal(c["gillie/timeout"].default_ms, 15000);
  for (const t of tools) {
    const to = t._meta["gillie/timeout"];
    assert.ok(to.default_ms > 0 && to.max_ms >= to.default_ms, t.name);
    assert.ok(t._meta["anthropic/maxResultSizeChars"] > 0, t.name);
  }
});

test("M3 tools: CiC params and the TOOLS.md §0.1 metadata", () => {
  const p = (t, k) => byName[t].inputSchema.properties[k];
  const m = (t) => byName[t]._meta;
  assert.deepEqual(p("javascript_tool", "action").enum, ["javascript_exec"]);
  assert.equal(p("read_console_messages", "limit").default, 100);
  assert.equal(p("read_console_messages", "onlyErrors").default, false);
  assert.equal(p("read_network_requests", "limit").default, 100);
  assert.equal(p("browser_batch", "actions").minItems, 1);
  assert.deepEqual(p("browser_batch", "actions").items.required, ["name", "input"]);
  assert.equal(p("resize_window", "width").maximum, 7680);
  assert.equal(p("resize_window", "height").maximum, 4320);
  assert.deepEqual(p("wait_for", "state").enum, ["visible", "hidden", "attached"]);
  assert.equal(p("wait_for", "state").default, "visible");
  assert.equal(p("wait_for", "timeout_ms").default, 10000);
  assert.equal(p("wait_for", "timeout_ms").maximum, 60000);
  assert.deepEqual(p("handle_dialog", "scope").enum, ["next", "session"]);
  assert.equal(p("handle_dialog", "scope").default, "next");

  const rules = {
    javascript_tool: [{ default_ms: 40000, max_ms: 40000 }, false, "execute_javascript"],
    read_console_messages: [{ default_ms: 10000, max_ms: 10000 }, { unless: ["clear"] }, "read_console_messages"],
    read_network_requests: [{ default_ms: 10000, max_ms: 10000 }, { unless: ["clear"] }, "read_network_requests"],
    resize_window: [{ default_ms: 10000, max_ms: 10000 }, false, "none"],
    wait_for: [{ default_ms: 12000, max_ms: 60000, arg: "timeout_ms", grace_ms: 2000 }, true, "read"],
    handle_dialog: [{ default_ms: 5000, max_ms: 5000 }, false, "click"],
  };
  for (const [t, [timeout, readonly, permission]] of Object.entries(rules)) {
    assert.deepEqual(m(t)["gillie/timeout"], timeout, t);
    assert.deepEqual(m(t)["gillie/readonly"], readonly, t);
    assert.equal(m(t)["gillie/permission"], permission, t);
  }
  assert.equal(m("browser_batch")["gillie/timeout"].max_ms, 300000);
  assert.equal(m("browser_batch")["gillie/host_hook"], "batch");
});
