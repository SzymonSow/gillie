import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const EXT = fileURLToPath(new URL("../../extension/", import.meta.url));

const files = readdirSync(EXT, { recursive: true })
  .filter((f) => f.endsWith(".js") && !f.startsWith("vendor/"))
  .map((f) => join(EXT, f));

const tailRe = /\nif \(typeof module === "object"\) module\.exports = globalThis\.__ffa\.(\w+);\n$/;

test("extension has JS files", () => assert.ok(files.length > 0));

for (const file of files) {
  const rel = relative(EXT, file);
  const src = readFileSync(file, "utf8");

  test(`${rel}: node --check as a classic script`, () => {
    const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  test(`${rel}: no import/export statements`, () => {
    assert.doesNotMatch(src, /^\s*(import|export)\b/m);
  });

  test(`${rel}: a single IIFE writing to globalThis.__ffa`, () => {
    const body = src.replace(tailRe, "\n").trim();
    assert.match(body, /^\(\(\) => \{\n  const ffa = \(globalThis\.__ffa \?\?= \{\}\);/);
    assert.ok(body.endsWith("})();"), "file must end with the IIFE");
  });

  if (rel.startsWith("shared/")) {
    test(`${rel}: CommonJS tail names its own module`, () => {
      const m = src.match(tailRe);
      assert.ok(m, "missing CommonJS tail");
      assert.match(src, new RegExp(`ffa\\.${m[1]} = `));
    });
  }
}

test("manifest.json parses and matches the design baseline", () => {
  const m = JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8"));
  assert.equal(m.manifest_version, 3);
  assert.equal(m.browser_specific_settings.gecko.id, "gillie@gillie");
  assert.equal(m.browser_specific_settings.gecko.strict_min_version, "153.0");
  assert.equal(m.background.type, undefined);
  assert.equal(m.background.service_worker, undefined);
  assert.equal(m.content_scripts, undefined);
  assert.ok(m.permissions.includes("nativeMessaging"));
  for (const s of m.background.scripts) assert.ok(existsSync(join(EXT, s)), s);
  assert.deepEqual(
    new Set(m.background.scripts.filter((f) => f !== "vendor/gifenc.js")),
    new Set(files.map((f) => relative(EXT, f)).filter((f) => f.startsWith("background/") || f.startsWith("shared/"))),
  );
  assert.ok(m.background.scripts.at(-1) === "background/main.js", "main.js loads last");
  const icons = [m.icons, m.action.default_icon, ...m.action.theme_icons.map(({ light, dark }) => ({ light, dark }))];
  for (const p of icons.flatMap(Object.values)) assert.ok(existsSync(join(EXT, p)), p);
});

test("tools.json parses and every tool carries the required _meta", () => {
  const t = JSON.parse(readFileSync(join(EXT, "tools.json"), "utf8"));
  assert.equal(typeof t.instructions, "string");
  assert.ok(Array.isArray(t.tools));
  for (const tool of t.tools) {
    assert.match(tool.name, /^[A-Za-z0-9_.-]{1,64}$/);
    assert.equal(tool.inputSchema.type, "object");
    for (const k of ["gillie/timeout", "gillie/readonly", "gillie/permission"]) assert.ok(k in tool._meta, `${tool.name}: ${k}`);
  }
});
