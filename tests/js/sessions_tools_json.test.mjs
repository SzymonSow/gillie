import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// M4 entries of tools.json against TOOLS.md §1, §3 and the §0.1 metadata table.
const { tools } = JSON.parse(readFileSync(new URL("../../extension/tools.json", import.meta.url), "utf8"));
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
const p = (t, k) => byName[t].inputSchema.properties[k];
const m = (t) => byName[t]._meta;

const M4 = {
  request_user_tab: [["hint"], [], { default_ms: 120000, max_ms: 120000 }, false, "none", undefined],
  list_connected_browsers: [[], [], { default_ms: 5000, max_ms: 5000 }, true, "none", "local"],
  select_browser: [["deviceId"], ["deviceId"], { default_ms: 5000, max_ms: 5000 }, true, "none", "local"],
  switch_browser: [["deviceId"], [], { default_ms: 60000, max_ms: 60000 }, false, "none", "local"],
  file_upload: [["paths", "ref", "tabId"], ["paths", "ref", "tabId"], { default_ms: 30000, max_ms: 60000 }, false, "upload_image", "file_upload"],
  upload_image: [["imageId", "ref", "coordinate", "tabId", "filename"], ["imageId", "tabId"], { default_ms: 30000, max_ms: 30000 }, false, "upload_image", undefined],
  gif_creator: [
    ["action", "tabId", "download", "coordinate", "filename", "options"], ["action", "tabId"],
    { default_ms: 10000, max_ms: 10000, by_action: { export: { default_ms: 60000, max_ms: 120000 } } }, false, "read", "gif_export",
  ],
  shortcuts_list: [[], [], { default_ms: 5000, max_ms: 5000 }, true, "none", undefined],
  shortcuts_execute: [["shortcutId", "command"], [], { default_ms: 5000, max_ms: 5000 }, true, "none", undefined],
};

test("M4 tools: params, required and _meta per TOOLS.md", () => {
  for (const [name, [params, required, timeout, readonly, permission, hook]] of Object.entries(M4)) {
    const t = byName[name];
    assert.ok(t, `${name} is in tools.json`);
    assert.equal(t.inputSchema.type, "object", name);
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), [...params].sort(), name);
    assert.deepEqual((t.inputSchema.required ?? []).sort(), [...required].sort(), name);
    assert.ok(t.description.length > 20, name);
    assert.deepEqual(m(name)["gillie/timeout"], timeout, name);
    assert.deepEqual(m(name)["gillie/readonly"], readonly, name);
    assert.equal(m(name)["gillie/permission"], permission, name);
    assert.equal(m(name)["gillie/host_hook"], hook, name);
    assert.ok(m(name)["anthropic/maxResultSizeChars"] > 0, name);
  }
});

test("M4 tools: CiC defaults, enums and shapes", () => {
  assert.equal(p("file_upload", "paths").items.type, "string");
  assert.equal(p("file_upload", "paths").minItems, 1);
  assert.equal(p("upload_image", "filename").default, "image.png");
  for (const t of ["upload_image", "gif_creator"]) {
    assert.equal(p(t, "coordinate").minItems, 2, t);
    assert.equal(p(t, "coordinate").maxItems, 2, t);
  }
  assert.deepEqual(p("gif_creator", "action").enum, ["start_recording", "stop_recording", "export", "clear"]);
  assert.equal(p("gif_creator", "download").default, false);
  const o = p("gif_creator", "options").properties;
  for (const k of ["showClickIndicators", "showDragPaths", "showActionLabels", "showProgressBar", "showWatermark"]) {
    assert.equal(o[k].type, "boolean", k);
    assert.equal(o[k].default, true, k);
  }
  assert.deepEqual([o.quality.minimum, o.quality.maximum, o.quality.default], [1, 30, 10]);
});
