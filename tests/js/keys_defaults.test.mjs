import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const keys = createRequire(import.meta.url)("../../extension/shared/keys.js");
const c = (s, o) => keys.parseChord(s, o);
const d = (s, kind) => keys.defaultAction(c(s), { kind });

test("full default-action table by element kind", () => {
  assert.equal(d("Return", "link"), "click");
  assert.equal(d("space", "link"), "scroll", "Space on a link scrolls, it does not follow it");
  assert.equal(d("space", "radio"), "click");
  assert.equal(d("space", "other"), "scroll");
  assert.equal(d("shift+space", "other"), "scroll");
  assert.equal(d("space", "listwidget"), null);
  assert.equal(d("Page_Down", "other"), "scroll");
  assert.equal(d("Page_Down", "text"), null);
  assert.equal(d("End", "other"), "scroll");
  assert.equal(d("Down", "select"), "selectMove");
  assert.equal(d("Home", "select"), "selectMove");
  assert.equal(d("Right", "radio"), "radioMove");
  assert.equal(d("Home", "radio"), null);
  assert.equal(d("Left", "editable"), "caret");
  assert.equal(d("shift+End", "textarea"), "caret");
  assert.equal(d("ctrl+Left", "text"), "caret");
  assert.equal(d("ctrl+Home", "textarea"), "caret");
  assert.equal(d("ctrl+Left", "other"), null);
  assert.equal(d("Escape", "listwidget"), "cancelDialog", "Escape closes a modal <dialog> unless keydown was cancelled");
  assert.equal(d("Escape", "text"), "cancelDialog");
  for (const kind of ["button", "checkbox"]) {
    assert.equal(d("Page_Down", kind), "scroll", `PageDown on a focused ${kind} scrolls the page`);
    assert.equal(d("End", kind), "scroll");
    assert.equal(d("Down", kind), "scroll");
    assert.equal(d("space", kind), "click", `Space on a ${kind} still activates it`);
  }
  assert.equal(d("Page_Down", "select"), null);
  assert.equal(d("Page_Down", "listwidget"), null);
  assert.equal(d("Up", "listwidget"), null, "ARIA widgets handle their own arrows");
  assert.equal(d("ctrl+z", "text"), "undo");
  assert.equal(d("ctrl+shift+z", "editable"), "redo");
  assert.equal(d("ctrl+y", "textarea"), "redo");
  assert.equal(d("ctrl+z", "other"), null);
  assert.equal(d("cmd+a", "text"), "selectAll");
  assert.equal(keys.defaultAction(c("cmd+z", { mac: true }), { kind: "text" }), "undo", "cmd maps to its meaning on macOS");
  assert.equal(d("ctrl+v", "text"), null, "no clipboard without user activation");
  assert.equal(d("Enter", "checkbox"), "submit");
  assert.equal(d("Enter", "radio"), "submit");
  assert.equal(d("Enter", "select"), null);
});

const mv = (value, start, end, key, { dir = "none", multi = false } = {}) => keys.caretMove(value, start, end, dir, c(key), multi);

test("caret moves in a single-line field", () => {
  assert.deepEqual(mv("hello", 5, 5, "Left"), { start: 4, end: 4, direction: "none" });
  assert.deepEqual(mv("hello", 0, 0, "Left"), { start: 0, end: 0, direction: "none" });
  assert.deepEqual(mv("hello", 5, 5, "Right"), { start: 5, end: 5, direction: "none" });
  assert.deepEqual(mv("hello", 1, 4, "Left"), { start: 1, end: 1, direction: "none" }, "Left collapses a selection to its start");
  assert.deepEqual(mv("hello", 1, 4, "Right"), { start: 4, end: 4, direction: "none" });
  assert.deepEqual(mv("hello", 2, 2, "Home"), { start: 0, end: 0, direction: "none" });
  assert.deepEqual(mv("hello", 2, 2, "End"), { start: 5, end: 5, direction: "none" });
  assert.deepEqual(mv("hello", 2, 2, "Up"), { start: 0, end: 0, direction: "none" });
  assert.deepEqual(mv("hello", 2, 2, "Down"), { start: 5, end: 5, direction: "none" });
  assert.equal(mv("hello", 2, 2, "Tab"), null);
});

test("shift extends from the anchor and flips direction", () => {
  assert.deepEqual(mv("hello", 2, 2, "shift+Right"), { start: 2, end: 3, direction: "forward" });
  assert.deepEqual(mv("hello", 2, 2, "shift+Left"), { start: 1, end: 2, direction: "backward" });
  assert.deepEqual(mv("hello", 2, 3, "shift+Left", { dir: "forward" }), { start: 2, end: 2, direction: "none" });
  assert.deepEqual(mv("hello", 1, 2, "shift+Left", { dir: "backward" }), { start: 0, end: 2, direction: "backward" });
  assert.deepEqual(mv("hello", 2, 2, "shift+End"), { start: 2, end: 5, direction: "forward" });
  assert.deepEqual(mv("hello", 3, 3, "shift+Home"), { start: 0, end: 3, direction: "backward" });
});

test("ctrl moves by word, ctrl+Home/End to the ends", () => {
  assert.equal(mv("foo bar, baz", 12, 12, "ctrl+Left").start, 9);
  assert.equal(mv("foo bar, baz", 9, 9, "ctrl+Left").start, 4);
  assert.equal(mv("foo bar, baz", 0, 0, "ctrl+Right").start, 3);
  assert.equal(mv("foo bar, baz", 3, 3, "ctrl+Right").start, 7);
  assert.equal(mv("zażółć gęślą", 0, 0, "ctrl+Right").start, 6, "Unicode letters are word characters");
  assert.equal(mv("a\nb", 3, 3, "ctrl+Home", { multi: true }).start, 0);
  assert.equal(mv("a\nb", 0, 0, "ctrl+End", { multi: true }).start, 3);
});

test("textarea lines: Up/Down keep the column, Home/End stay on the line", () => {
  const v = "ab\ncdef\ng";
  assert.equal(mv(v, 4, 4, "Up", { multi: true }).start, 1);
  assert.equal(mv(v, 7, 7, "Up", { multi: true }).start, 2, "clamped to the shorter line");
  assert.equal(mv(v, 1, 1, "Up", { multi: true }).start, 0, "first line goes to the start");
  assert.equal(mv(v, 1, 1, "Down", { multi: true }).start, 4);
  assert.equal(mv(v, 6, 6, "Down", { multi: true }).start, 9, "clamped to the last line's end");
  assert.equal(mv(v, 9, 9, "Down", { multi: true }).start, 9);
  assert.equal(mv(v, 5, 5, "Home", { multi: true }).start, 3);
  assert.equal(mv(v, 4, 4, "End", { multi: true }).start, 7);
  assert.equal(mv("a\n\nb", 4, 4, "Up", { multi: true }).start, 2, "an empty line in between");
});

test("page scroll deltas for keys with no focused widget", () => {
  assert.deepEqual(keys.scrollFor(c("Page_Down"), 1000, 800), { top: 900 });
  assert.deepEqual(keys.scrollFor(c("shift+space"), 1000, 800), { top: -900 });
  assert.deepEqual(keys.scrollFor(c("Down"), 1000, 800), { top: 48 });
  assert.deepEqual(keys.scrollFor(c("Left"), 1000, 800), { left: -48 });
  assert.deepEqual(keys.scrollFor(c("Home"), 1000, 800), { to: "start" });
  assert.equal(keys.scrollFor(c("a"), 1000, 800), null);
});
