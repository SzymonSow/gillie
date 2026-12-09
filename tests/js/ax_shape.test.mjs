import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
require("../../extension/shared/sanitize.js");
require("../../extension/shared/refs.js");
const S = require("../../extension/shared/shape.js");
const F = require("../../extension/shared/format.js");

const dir = (p) => fileURLToPath(new URL(p, import.meta.url));
const UPDATE = process.env.UPDATE_GOLDEN === "1";
function golden(name, text) {
  const file = dir(`golden/${name}.txt`);
  if (UPDATE) writeFileSync(file, text + "\n");
  assert.ok(existsSync(file), `golden ${name} missing (UPDATE_GOLDEN=1 to create)`);
  assert.equal(text + "\n", readFileSync(file, "utf8"), `golden ${name} (UPDATE_GOLDEN=1 to refresh)`);
}
const load = (name) => JSON.parse(readFileSync(dir(`fixtures/raw/${name}.json`), "utf8"));
const ax = load("ax");
const modal = load("modal");
const frameMap = (fx, override = {}) => new Map(fx.frames.map((f) => [f.frameId, override[f.k] ?? { nodes: f.nodes, k: f.k }]));
const composed = (fx, override) => ({ ...fx, nodes: S.compose(fx.nodes, frameMap(fx, override)) });

const page = { url: "https://x.example/", title: "t", vw: 800, vh: 600, sx: 0, sy: 0, sh: 600, focused: null, modal: false };
const el = (role, extra = {}) => ({ k: "el", role, vp: 1, ...extra });
const txt = (text, extra = {}) => ({ k: "text", text, vp: 1, ...extra });
const lines = (nodes, o = {}) => F.format(S.shape(nodes, o), { page, scope: "page", ...o }).text.split("\n").slice(1);

const cases = {
  "ax.viewport": [ax, {}],
  "ax.interactive": [ax, { filter: "interactive" }],
  "ax.interactive.page": [ax, { filter: "interactive", scope: "page" }],
  "ax.all": [ax, { filter: "all" }],
  "ax.all.frames": [composed(ax), { filter: "all" }],
  "ax.all.depth3.max2500": [composed(ax), { filter: "all", depth: 3, max_chars: 2500 }],
  "modal.viewport": [modal, {}],
};
for (const [name, [raw, o]] of Object.entries(cases)) test(`golden ${name}`, () => golden(name, F.render(raw, o).text));

test("golden ax.frames.unavailable: a failed frame renders [unavailable], its subframes vanish", () => {
  const raw = composed(ax, { 3: { unavailable: true } });
  const t = F.render(raw, { filter: "interactive", scope: "page" }).text;
  golden("ax.frames.unavailable", t);
  assert.match(t, /^ iframe "Cross" \[ref_\d+\] \[unavailable\]$/m);
  assert.doesNotMatch(t, /ref_f3_|ref_f4_/);
});

test("golden ax.subtree: ref_id lifts sibling compression and adds the breadcrumb", () => {
  const main = ax.nodes.find((n) => n.role === "main");
  const long = main.kids.find((n) => n.role === "list" && !n.name);
  const t = F.render({ ...ax, nodes: [long], crumbs: [{ role: "main" }] }, { ref_id: `ref_${long.n}` }).text;
  golden("ax.subtree", t);
  assert.match(t.split("\n")[1], /^# in: main$/);
  assert.equal(t.split("\n").filter((l) => /listitem/.test(l)).length, 80);
});

// Pruning (hidden, inert, unslotted, 0×0 frames) and modal scoping happen in collect.js before these recordings were made, so
// they are checked against live pages in tests/e2e/read_page.test.mjs, not here.
test("real-run structure: closed shadow, frames, hints, redaction, rows, owned listbox, modal header", () => {
  const all = F.render(composed(ax), { filter: "all" }).text;
  for (const re of [
    /^ button "Closed shadow button" \[ref_\d+\]$/m,
    /^ text "Slotted light"$/m,
    /^ button \[ref_\d+\] \[hint=icon\]$/m,
    /^ textbox "Password" \[ref_\d+\] type="password" \[value redacted\]$/m,
    /^ textbox "Card" \[ref_\d+\] \[value redacted\]$/m,
    /^ table "Orders" \[ref_\d+\]$/m,
    /^  row "1 \| Shoe \| Edit" \[ref_\d+\]$/m,
    /^   button "Edit" \[ref_\d+\]$/m,
    /^ grid "Big" \[ref_\d+\] \[rows=5000\]$/m,
    /^ list "Feed" \[ref_\d+\] \[rows=300\] \[scroll\]$/m,
    /^  … 50 more listitem \(use ref_id=ref_\d+ to expand\)$/m,
    /^ combobox "Pick" \[ref_\d+\] \[expanded\]\n  listbox "Options" \[ref_\d+\]\n   option "Opt A"/m,
    /^ iframe "Same" \[ref_\d+\]\n  heading "Child heading" \[ref_f1_1\] \[level=2\]/m,
    /^   button "Grand button" \[ref_f2_1\]$/m,
    /^  button "More info" \[ref_\d+\] \[collapsed\]$/m,
    /^ heading "Level four" \[ref_\d+\] \[level=4\]$/m,
    /^  text "Para with bold and"$/m,
  ])
    assert.match(all, re);
  for (const re of [/^ *text "Password"$/m, /^ *text "Shipping"$/m]) assert.doesNotMatch(all, re, "label text next to its control goes");
  const listbox = all.match(/listbox "Options"/g);
  assert.equal(listbox.length, 1, "aria-owns moves the listbox under its owner, once");
  const nums = [...all.matchAll(/\[ref_(\d+)\]/g)].map((m) => Number(m[1]));
  assert.deepEqual(nums.slice(0, 5), [1, 2, 3, 4, 5], "refs are issued in document order");
  const m = F.render(modal, {}).text;
  assert.match(m.split("\n")[0], /\| focused ref_\d+ \| modal: page behind dialog is inert$/);
});

test("sibling compression keeps 30 of a run over 50 and points at the nearest emitted ancestor", () => {
  const items = (n) => Array.from({ length: n }, (_, i) => el("listitem", { n: 100 + i, kids: [txt(`i${i}`)] }));
  const out = lines([el("list", { n: 9, kids: [el("generic", { kids: items(60) })] })]);
  assert.equal(out.filter((l) => l.startsWith(" listitem")).length, 30);
  assert.equal(out.at(-1), " … 30 more listitem (use ref_id=ref_9 to expand)");
  assert.equal(lines([el("list", { n: 9, kids: items(50) })]).length, 51, "exactly 50 is not compressed");
  assert.equal(lines([el("list", { n: 9, kids: items(60) })], { compress: false }).length, 61);
  const top = lines(items(55));
  assert.equal(top.at(-1), "… 25 more listitem", "no ancestor, no ref hint");
  const mixed = lines([el("list", { n: 9, kids: [...items(51), el("button", { n: 7, ia: 1, name: "x" }), ...items(10)] })]);
  assert.equal(mixed.length, 1 + 30 + 1 + 1 + 10);
  const f = F.format(S.shape([el("list", { n: 9, fk: 2, kids: items(60) })]), { page, scope: "page", depth: 1 }).text;
  assert.match(f, /… \(90 nodes deeper; use ref_id=ref_f2_9\)/, "depth marker counts hidden siblings and keeps frame refs");
});

test("rows: plain rows join cells, interactive rows keep only their controls, interactive filter drops plain rows", () => {
  const cell = (t, extra) => el("cell", { kids: [txt(t)], ...extra });
  const plain = el("row", { n: 1, name: "a b", kids: [cell("a"), cell("x".repeat(60))] });
  const act = el("row", { n: 2, kids: [cell("c"), el("cell", { kids: [el("button", { n: 3, ia: 1, name: "Edit" })] })] });
  const table = [el("table", { n: 4, name: "T", kids: [el("rowgroup", { kids: [plain, act] })] })];
  assert.deepEqual(lines(table), [
    'table "T" [ref_4]',
    ` row "a | ${"x".repeat(39)}…" [ref_1]`,
    ' row "c | Edit" [ref_2]',
    '  button "Edit" [ref_3]',
  ]);
  assert.deepEqual(lines(table, { filter: "interactive" }), ['table "T" [ref_4]', ' row "c | Edit" [ref_2]', '  button "Edit" [ref_3]']);
});

test("text tidy: inline text merges, block boundaries hold, label text next to its control and name repeats go", () => {
  const p = el("paragraph", { n: 1, kids: [txt("Hello"), el("generic", { kids: [txt("bold")] }), txt("world")] });
  assert.deepEqual(lines([p]), ['paragraph [ref_1] "Hello bold world"']);
  const blocks = [el("generic", { blk: 1, kids: [txt("one")] }), el("generic", { blk: 1, kids: [txt("two")] })];
  assert.deepEqual(lines(blocks), ['text "one"', 'text "two"']);
  const label = el("generic", { kids: [txt("Email"), el("textbox", { n: 5, ia: 1, name: "Email" })] });
  assert.deepEqual(lines([label]), ['textbox "Email" [ref_5]']);
  const btn = el("button", { n: 6, ia: 1, name: "Cart", kids: [el("img", { n: 7, name: "Cart" }), txt("Cart")] });
  assert.deepEqual(lines([btn]), ['button "Cart" [ref_6]']);
  assert.deepEqual(lines([el("group", { n: 8, name: "Ship", kids: [txt("Ship"), el("textbox", { n: 9, ia: 1, name: "Street" })] })]), [
    'group "Ship" [ref_8]',
    ' textbox "Street" [ref_9]',
  ]);
  const icon = el("button", { n: 10, ia: 1, name: "Close", kids: [txt("×")] });
  assert.deepEqual(lines([icon]), ['button "Close" [ref_10]'], "icon glyph under a named control goes");
  assert.deepEqual(lines([el("generic", { kids: [txt("×")] })]), ['text "×"'], "a glyph with no named parent stays");
  const caption = el("table", { n: 11, name: "Orders", kids: [el("caption", { n: 12, kids: [txt("Orders")] }), el("row", { n: 13, name: "x", kids: [] })] });
  assert.deepEqual(lines([caption]), ['table "Orders" [ref_11]', ' row "x" [ref_13]'], "caption repeating the table name goes");
  const agree = el("generic", { kids: [el("checkbox", { n: 14, ia: 1, name: "I agree to the terms" }), txt("I agree to the"), el("link", { n: 15, ia: 1, name: "terms" })] });
  assert.deepEqual(lines([agree]), ['checkbox "I agree to the terms" [ref_14]', 'link "terms" [ref_15]'], "partial label text the control's name contains goes");
  const short = el("generic", { kids: [txt("to"), el("button", { n: 16, ia: 1, name: "Go to cart" })] });
  assert.deepEqual(lines([short]), ['text "to"', 'button "Go to cart" [ref_16]'], "very short text is not treated as a label fragment");
});

test("interactive filter gives unnamed clickables their text", () => {
  const div = el("generic", { n: 3, ia: 2, kids: [el("generic", { kids: [txt("Open")] })] });
  assert.deepEqual(lines([div], { filter: "interactive" }), ['generic [ref_3] "Open"']);
});

test("compose stamps frame K on every child node and marks failed frames", () => {
  const top = [el("main", { n: 1, kids: [{ k: "frame", role: "iframe", n: 2, ia: 1, vp: 1, frameId: 77 }, { k: "frame", role: "iframe", n: 3, ia: 1, vp: 1, frameId: 88 }] })];
  const child = [el("button", { n: 1, ia: 1, name: "In", kids: [txt("In")] }), { k: "frame", role: "iframe", n: 2, ia: 1, vp: 1, frameId: 99 }];
  const out = S.compose(top, new Map([[77, { nodes: child, k: 1 }], [99, { nodes: [el("link", { n: 1, ia: 1, name: "Deep" })], k: 4 }], [88, { unavailable: true }]]));
  assert.equal(out[0].fk, undefined);
  assert.equal(out[0].kids[0].kids[0].fk, 1);
  assert.equal(out[0].kids[0].kids[1].kids[0].fk, 4);
  assert.equal(out[0].kids[1].unavailable, 1);
  assert.equal(top[0].kids[0].kids, undefined, "inputs are not mutated");
  assert.deepEqual(S.frameNodes(out).map((f) => f.frameId), [77, 99, 88]);
  assert.deepEqual(lines(out), ["main [ref_1]", " iframe [ref_2]", '  button "In" [ref_f1_1]', "  iframe [ref_f1_2]", '   link "Deep" [ref_f4_1]', " iframe [ref_3] [unavailable]"]);
  const vp = S.compose([{ k: "frame", role: "iframe", n: 2, ia: 1, vp: 0, frameId: 77 }], new Map([[77, { nodes: child, k: 1 }]]));
  assert.deepEqual(F.render({ page, nodes: vp, meta: {} }, {}).text.split("\n").slice(1), [""].slice(1), "an off-screen frame and its content leave the viewport scope");
});

test("render: scope defaults, meta and the time-truncation note", () => {
  const raw = { page, nodes: [el("button", { n: 1, ia: 1, name: "A", vp: 0 })], crumbs: [], meta: { ms: 3, nodes: 10, truncated: "time" } };
  const v = F.render(raw, {});
  assert.match(v.text.split("\n")[0], /scope: viewport; filter:"all" or scope:"page" for whole page$/);
  assert.doesNotMatch(v.text, /button/);
  assert.match(v.text, /\[note: snapshot stopped early because the page is very large; use ref_id or filter to focus\]$/);
  assert.deepEqual(v.meta, { ms: 3, nodes: 10, truncated: "time", emitted: 0 });
  assert.match(F.render(raw, { filter: "interactive", scope: "page" }).text, /^button "A" \[ref_1\]$/m);
  assert.match(F.render(raw, { filter: "all" }).text.split("\n")[0], /scope: page$/);
  assert.match(F.render(raw, { ref_id: "ref_1" }).text.split("\n")[0], /scope: subtree of ref_1$/);
  assert.match(F.render(raw, { ref_id: "ref_f2_1", frame: 2 }).text, /^button "A" \[ref_f2_1\]$/m);
});

test("interactive filter: feed items stay grouped and compress; a bare list item around one control collapses", () => {
  const post = (i) =>
    el("article", { n: 1000 + i, kids: [el("link", { n: 2000 + i, ia: 1, name: `User ${i}` }), el("group", { n: 3000 + i, name: "Actions", kids: [el("button", { n: 4000 + i, ia: 1, name: "Like" })] }), txt(`Post ${i}`)] });
  const feed = [el("main", { n: 1, kids: [el("feed", { n: 2, kids: Array.from({ length: 80 }, (_, i) => post(i)) })] })];
  const out = lines(feed, { filter: "interactive" });
  assert.equal(out[1], " feed [ref_2]");
  assert.equal(out.filter((l) => /^  article \[ref_\d+\]$/.test(l)).length, 30);
  assert.equal(out.at(-1), "  … 50 more article (use ref_id=ref_2 to expand)");
  const list = [el("list", { n: 5, kids: [el("listitem", { n: 6, kids: [el("link", { n: 7, ia: 1, name: "One" })] }), el("listitem", { n: 8, kids: [el("link", { n: 9, ia: 1, name: "A" }), el("button", { n: 10, ia: 1, name: "B" })] })] })];
  assert.deepEqual(lines(list, { filter: "interactive" }), ["list [ref_5]", ' link "One" [ref_7]', " listitem [ref_8]", '  link "A" [ref_9]', '  button "B" [ref_10]']);
  const many = [el("list", { n: 5, kids: Array.from({ length: 200 }, (_, i) => el("listitem", { n: 10 + i, kids: [txt(`i${i}`)] })) })];
  assert.equal(lines(many).at(-1), " … 170 more listitem (use ref_id=ref_5 to expand, or find to locate one)");
});

test("an agent-shaped snapshot (raw.shaped) renders as is", () => {
  const nodes = [el("list", { n: 5, kids: [el("listitem", { n: 6, kids: [el("link", { n: 7, ia: 1, name: "One" })] })] })];
  const pre = S.shape(nodes, F.shapeOpts({ filter: "interactive" }));
  assert.equal(F.render({ page, nodes: pre, shaped: true, meta: {} }, { filter: "interactive" }).text, F.render({ page, nodes, meta: {} }, { filter: "interactive" }).text);
});
