import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const keys = createRequire(import.meta.url)("../../extension/shared/keys.js");
const c = (s, o) => keys.parseChord(s, o);

test("xdotool names map to DOM key, code and Gecko keyCode", () => {
  assert.deepEqual([c("Return").key, c("Return").code, c("Return").keyCode], ["Enter", "Enter", 13]);
  assert.equal(c("KP_Enter").key, "Enter");
  assert.equal(c("BackSpace").key, "Backspace");
  assert.equal(c("Page_Down").key, "PageDown");
  assert.equal(c("Prior").key, "PageUp");
  assert.equal(c("Escape").keyCode, 27);
  assert.equal(c("F12").keyCode, 123);
  assert.equal(c("space").key, " ");
  assert.equal(c("space").char, " ");
  assert.deepEqual([c("minus").key, c("minus").keyCode], ["-", 173]);
  assert.deepEqual([c("a").code, c("a").keyCode, c("a").char], ["KeyA", 65, "a"]);
  assert.equal(c("7").code, "Digit7");
  assert.equal(c("A").char, "A");
});

test("chords carry a modifier mask; cmd is the platform accelerator", () => {
  const x = c("ctrl+shift+a");
  assert.deepEqual(x.mods, { ctrl: true, shift: true, alt: false, meta: false });
  assert.equal(x.key, "A");
  assert.equal(x.char, null);
  assert.equal(c("cmd+a").mods.ctrl, true);
  assert.equal(c("cmd+a", { mac: true }).mods.meta, true);
  assert.equal(c("win+e").mods.meta, true);
  assert.equal(c("shift+Tab").key, "Tab");
  assert.equal(c("ctrl++").key, "+");
  assert.equal(c("+").key, "+");
  assert.equal(c("shift").modifierOnly, "shift");
  assert.throws(() => c("hyper+a"), /Unknown modifier/);
  assert.throws(() => c("Foo"), /Unknown key/);
});

test("sequences split on whitespace", () => {
  assert.deepEqual(keys.parseSequence(" ctrl+a  Delete ").map((k) => k.key), ["a", "Delete"]);
  assert.throws(() => keys.parseSequence("  "), /No keys/);
});

test("zoom chords are flagged, reload chords map to tabs.reload", () => {
  for (const s of ["ctrl+=", "ctrl+plus", "ctrl+minus", "ctrl+0", "cmd+-"]) assert.deepEqual(keys.special(c(s)), { zoom: true }, s);
  assert.deepEqual(keys.special(c("ctrl+r")), { reload: true, bypassCache: false });
  assert.deepEqual(keys.special(c("ctrl+shift+r")), { reload: true, bypassCache: true });
  assert.deepEqual(keys.special(c("F5")), { reload: true, bypassCache: false });
  assert.deepEqual(keys.special(c("shift+F5")), { reload: true, bypassCache: true });
  assert.equal(keys.special(c("r")), null);
  assert.equal(keys.special(c("0")), null);
});

test("default actions by key and focused element kind", () => {
  const d = (s, kind) => keys.defaultAction(c(s), { kind });
  assert.equal(d("Enter", "text"), "submit");
  assert.equal(d("Enter", "textarea"), "insertLineBreak");
  assert.equal(d("Enter", "editable"), "insertParagraph");
  assert.equal(d("shift+Enter", "editable"), "insertLineBreak");
  assert.equal(d("Enter", "button"), "click");
  assert.equal(d("Enter", "other"), null);
  assert.equal(d("Tab", "other"), "focusNext");
  assert.equal(d("shift+Tab", "text"), "focusPrev");
  assert.equal(d("BackSpace", "text"), "delete");
  assert.equal(d("Delete", "editable"), "forwardDelete");
  assert.equal(d("BackSpace", "other"), null);
  assert.equal(d("ctrl+a", "other"), "selectAll");
  assert.equal(d("space", "checkbox"), "click");
  assert.equal(d("space", "text"), "insert");
  assert.equal(d("Left", "text"), "caret");
  assert.equal(d("Down", "listwidget"), null);
  assert.equal(d("Escape", "text"), "cancelDialog");
  assert.equal(d("x", "text"), "insert");
  assert.equal(d("x", "other"), null);
  assert.equal(d("ctrl+x", "text"), null);
  assert.equal(d("alt+Tab", "text"), null);
});

test("L1a allowlist", () => {
  const no = ["ctrl+w", "ctrl+t", "ctrl+n", "ctrl+l", "ctrl+q", "ctrl+shift+a", "ctrl+shift+Delete", "F12", "alt+Home", "ctrl+v", "cmd+v", "alt+a", "F5"];
  const yes = ["a", "shift+A", "Return", "Tab", "shift+Tab", "BackSpace", "Escape", "space", "Left", "shift+End", "Page_Down", "ctrl+a", "ctrl+c", "ctrl+x", "ctrl+z", "ctrl+shift+z", "ctrl+y"];
  for (const s of no) assert.equal(keys.l1aAllowed(c(s)), false, s);
  for (const s of yes) assert.equal(keys.l1aAllowed(c(s)), true, s);
});

test("describe gives the result string", () => {
  assert.equal(keys.describe("Return"), "Pressed 1 key: Return");
  assert.equal(keys.describe("ctrl+a Delete", 3), "Pressed 2 keys: ctrl+a Delete (repeated 3 times)");
});
