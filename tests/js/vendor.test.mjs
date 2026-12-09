// Offline re-vendoring drift check (AX-TREE.md §9): the vendored files must still be the pinned upstream bytes.
// `make vendor-check` re-downloads and rebuilds everything; this test only needs the files on disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PINS, GIFENC_WRAP, SHADOW_PATCHES, SLOT_PATCHES, SENSITIVE_GUARD } from "../../tools/vendor.mjs";

const dir = new URL("../../extension/vendor/", import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), "utf8");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const require = createRequire(import.meta.url);

test("Readability and its readerable check are byte-identical to the pins", () => {
  assert.equal(sha(read("Readability.js")), PINS.readability.sha256);
  assert.equal(sha(read("Readability-readerable.js")), PINS.readerable.sha256);
});

test("gifenc is the pinned upstream build between the fixed wrapper", () => {
  const g = read("gifenc.js");
  assert.ok(g.startsWith(GIFENC_WRAP[0]) && g.endsWith(GIFENC_WRAP[1]));
  assert.equal(sha(g.slice(GIFENC_WRAP[0].length, -GIFENC_WRAP[1].length)), PINS.gifenc.sha256);
});

test("pw-roleutils is a classic script with every shadowRoot and assignedSlot read patched", () => {
  const s = read("pw-roleutils.js");
  // NOTICE records the sha256 vendor.mjs built, so a hand edit of the generated file fails offline
  assert.ok(read("NOTICE").includes(`Generated pw-roleutils.js sha256 ${sha(s)}`), "pw-roleutils.js differs from the build NOTICE records");
  assert.equal(s.split("openOrClosedShadowRoot ??").length - 1, SHADOW_PATCHES);
  assert.equal(s.split("__assignedSlot(").length - 1, SLOT_PATCHES);
  assert.equal(s.split(SENSITIVE_GUARD).length - 1, 1, "AccName 2C keeps sensitive fields out of names");
  assert.doesNotMatch(s, /^\s*(import|export)\s/m);
  const ru = require(new URL("pw-roleutils.js", dir).pathname);
  for (const f of ["getAriaRole", "getElementAccessibleNameText", "getAriaChecked", "beginAriaCaches", "endAriaCaches"])
    assert.equal(typeof ru[f], "function", f);
});

test("NOTICE names every pinned code file with its sha256", () => {
  const n = read("NOTICE");
  for (const k of ["cssTokenizer", "domUtils", "roleUtils", "readability", "readerable", "gifenc", "pwLicense"]) {
    const p = PINS[k];
    assert.ok(n.includes(p.url), `${k} url`);
    assert.ok(n.includes(p.sha256), `${k} sha256`);
  }
  assert.match(n, /Apache License/);
  assert.match(n, /MIT License/);
});
