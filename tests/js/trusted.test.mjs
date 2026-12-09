import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

// L1a layer selection (background/trusted.js) and the experiment parent's own argument and chord checks (INPUT.md §5).
const require = createRequire(import.meta.url);
require("../../extension/background/dispatch.js");
const keys = require("../../extension/shared/keys.js");
const trusted = require("../../extension/background/trusted.js");
const { manifestFor } = await import("../../extension-experiment/build.mjs");

const parent = vm.createContext({ ExtensionAPI: class {} });
vm.runInContext(fs.readFileSync(new URL("../../extension-experiment/parent.js", import.meta.url), "utf8"), parent);

const OK = { have: true, why: "" };
const mode = (a, av = OK, approved) => trusted.choose(a, { ...av, approved });

test("auto uses L1a for pointer, type and key actions when the experiment is available", () => {
  for (const action of ["left_click", "double_click", "triple_click", "hover", "left_click_drag", "type"]) assert.deepEqual(mode({ action }), { mode: "L1a" });
  assert.deepEqual(mode({ action: "key", text: "ctrl+a BackSpace shift+Tab" }), { mode: "L1a" });
});

test("scroll and scroll_to stay L0 in every mode; right_click stays L0 with a note when forced", () => {
  for (const trustedArg of [undefined, true, false]) {
    assert.equal(mode({ action: "scroll", trusted: trustedArg }).mode, "L0");
    assert.equal(mode({ action: "scroll_to", trusted: trustedArg }).mode, "L0");
  }
  assert.deepEqual(mode({ action: "right_click", trusted: true }), { mode: "L0", note: trusted.NOTE.right });
  assert.deepEqual(mode({ action: "right_click" }), { mode: "L0", note: null });
});

test("trusted:false forces L0; trusted:true fails with unsupported where L1a is missing or unavailable", () => {
  assert.deepEqual(mode({ action: "left_click", trusted: false }), { mode: "L0", note: null });
  assert.throws(() => mode({ action: "left_click", trusted: true }, { have: false, why: "" }), (e) => e.code === "unsupported" && /not available in this build/.test(e.message));
  assert.throws(() => mode({ action: "type", trusted: true }, { have: true, why: "Gecko 162.0 is outside the tested range 161-161" }), (e) => e.code === "unsupported" && /Gecko 162/.test(e.message));
});

test("auto falls back to L0: silently without the experiment, with a note when the experiment refuses (version pin)", () => {
  assert.deepEqual(mode({ action: "left_click" }, { have: false, why: "" }), { mode: "L0", note: null });
  assert.deepEqual(mode({ action: "left_click" }, { have: true, why: "Gecko 162.0 is outside the tested range 161-161" }),
    { mode: "L0", note: "[input: L0 (trusted unavailable: Gecko 162.0 is outside the tested range 161-161)]" });
});

test("chords off the allowlist go L0 with a note; reload and zoom chords keep their L0 mapping without one", () => {
  for (const text of ["ctrl+w", "ctrl+t", "ctrl+l", "ctrl+q", "ctrl+shift+Delete", "F12", "alt+Home", "ctrl+v", "ctrl+shift+a", "a ctrl+n", "alt", "meta"])
    assert.deepEqual(mode({ action: "key", text }), { mode: "L0", note: trusted.NOTE.chord }, text);
  for (const text of ["ctrl+r", "F5", "ctrl+plus", "ctrl+0"]) assert.deepEqual(mode({ action: "key", text }), { mode: "L0", note: null }, text);
  assert.deepEqual(mode({ action: "key", text: "" }), { mode: "L0", note: null });
});

test("protected fields and alt+click go through L0", () => {
  assert.deepEqual(mode({ action: "type", text: "x" }, OK, "password"), { mode: "L0", note: null });
  assert.deepEqual(mode({ action: "key", text: "Enter", trusted: true }, OK, "otp"), { mode: "L0", note: trusted.NOTE.protectedField });
  assert.deepEqual(mode({ action: "left_click", modifiers: "alt" }), { mode: "L0", note: trusted.NOTE.alt });
  assert.deepEqual(mode({ action: "left_click", modifiers: "ctrl+shift" }), { mode: "L1a" });
  assert.deepEqual(mode({ action: "left_click", modifiers: "hyper" }), { mode: "L0", note: null }, "L0 reports the bad modifier");
});

test("background and experiment parent agree on the chord allowlist", () => {
  const chords = ["a", "A", "shift+a", "1", "space", "Return", "shift+Return", "Tab", "shift+Tab", "BackSpace", "Delete", "Escape", "Up", "Page_Down",
    "Home", "shift+End", "ctrl+a", "ctrl+c", "ctrl+x", "ctrl+z", "ctrl+shift+z", "ctrl+y", "cmd+a", "ctrl+w", "ctrl+t", "ctrl+n", "ctrl+l", "ctrl+q",
    "ctrl+shift+Delete", "ctrl+shift+a", "ctrl+shift+y", "ctrl+v", "alt+Home", "alt+a", "F1", "F12", "Insert", "ctrl+Tab", "ctrl+Page_Down", "meta+a", "ctrl+meta+a", "minus", "ctrl+minus"];
  for (const s of chords) {
    const c = keys.parseChord(s);
    const bg = !c.modifierOnly && keys.l1aAllowed(c);
    assert.equal(parent.chordAllowed(c.key, c.mods), bg, s);
  }
  assert.equal(parent.chordAllowed("\u0017", { shift: false, ctrl: false, alt: false, meta: false }), false, "control characters are no printable key");
});

test("the parent validates every argument and refuses unknown methods", () => {
  const m = { shift: false, ctrl: false, alt: false, meta: false };
  // the parent runs in its own realm
  const check = (name, a) => JSON.parse(JSON.stringify(parent.check(name, a)));
  assert.deepEqual(check("mouse", { type: "click", x: 1.5, y: 2 }), { type: "click", x: 1.5, y: 2, clickCount: 1, modifiers: m });
  assert.deepEqual(check("text", { text: "hi" }), { text: "hi" });
  assert.deepEqual(check("key", { key: "Enter", modifiers: { shift: true } }), { key: "Enter", modifiers: { ...m, shift: true } });
  const bad = [
    ["mouse", { type: "down", x: 1, y: 1 }],
    ["mouse", { type: "click", x: NaN, y: 1 }],
    ["mouse", { type: "click", x: Infinity, y: 1 }],
    ["mouse", { type: "click", x: -1, y: 1 }],
    ["mouse", { type: "click", x: 1, y: 1, clickCount: 4 }],
    ["mouse", { type: "click", x: 1, y: 1, clickCount: 1.5 }],
    ["mouse", { type: "click", x: 1, y: 1, modifiers: { alt: true } }],
    ["mouse", { type: "click", x: 1, y: 1, modifiers: { hyper: true } }],
    ["mouse", { type: "click", x: 1, y: 1, modifiers: { ctrl: "yes" } }],
    ["drag", { path: [{ x: 1, y: 1 }] }],
    ["drag", { path: Array.from({ length: 22 }, () => ({ x: 1, y: 1 })) }],
    ["drag", { path: [{ x: 1, y: 1 }, { x: "2", y: 1 }] }],
    ["key", { key: "w", modifiers: { ctrl: true } }],
    ["key", { key: "F12" }],
    ["key", { key: "" }],
    ["text", { text: "" }],
    ["text", { text: "x".repeat(10001) }],
    ["eval", { code: "1" }],
    ["mouse", null],
  ];
  for (const [name, a] of bad) assert.throws(() => parent.check(name, a), /^Error: bad args/, `${name} ${JSON.stringify(a)}`);
});

test("version pin: only the tested Gecko majors are accepted", () => {
  assert.equal(parent.geckoUnavailable("161.0"), "");
  assert.equal(parent.geckoUnavailable("161.0.2"), "");
  assert.match(parent.geckoUnavailable("162.0"), /Gecko 162.0 is outside the tested range 161-161/);
  assert.match(parent.geckoUnavailable("160.0"), /outside the tested range/);
});

test("drag path and type chunks", () => {
  assert.deepEqual(trusted.path(0, 0, 10, 20, 2), [{ x: 0, y: 0 }, { x: 5, y: 10 }, { x: 10, y: 20 }]);
  assert.equal(trusted.path(1, 1, 2, 2).length, 6);
  assert.deepEqual(trusted.chunks("ab😀cd", 2), ["ab", "😀c", "d"]);
});

test("the flavor manifest adds the experiment and trusted.js, keeps the id, and only once", () => {
  const base = JSON.parse(fs.readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
  const m = manifestFor(base);
  assert.equal(m.browser_specific_settings.gecko.id, base.browser_specific_settings.gecko.id);
  assert.deepEqual(m.experiment_apis.ffTrusted.parent, { scopes: ["addon_parent"], script: "experiment/parent.js", paths: [["ffTrusted"]] });
  assert.equal(m.experiment_apis.ffTrusted.child, undefined, "nothing runs in content or extension child scopes");
  const s = m.background.scripts;
  assert.equal(s.filter((x) => x === "background/trusted.js").length, 1);
  assert.ok(s.indexOf("background/trusted.js") < s.indexOf("background/main.js"));
  assert.deepEqual(manifestFor(m).background.scripts, s);
  assert.equal(base.experiment_apis, undefined, "the base manifest is not changed");
});
