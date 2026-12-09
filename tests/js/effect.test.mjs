import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const fx = require("../../extension/shared/effect.js");
const noisy = JSON.parse(readFileSync(new URL("./fixtures/m3/noisy.json", import.meta.url), "utf8"));

const P = { url: "https://a.test/p", focus: { id: 1, desc: 'button "Go"' }, state: {}, overlays: 0, connected: true };
const quiet = { count: 0, rate: 0, windowMs: 250 };
const classify = (o) => fx.classify({ before: P, after: P, target: 0, fresh: 0, body: quiet, ...o });
const texts = (o) => classify(o).map((e) => e.text);

test("no change gives no effects and the none string, with the L1a hint only when available", () => {
  assert.deepEqual(classify({}), []);
  const s = fx.summarize({ effects: [] });
  assert.equal(s.counted, false);
  assert.equal(s.text, '[effect: none — the page may ignore synthetic input; try form_input, key "Enter", or javascript_tool]');
  assert.match(fx.summarize({ effects: [], l1a: true }).text, /javascript_tool, or trusted:true\]$/);
});

test("probe diffs: ARIA state, native checked, open, value, URL, focus", () => {
  assert.deepEqual(texts({ before: { ...P, state: { "aria-expanded": "false" } }, after: { ...P, state: { "aria-expanded": "true" } } }), [
    "aria-expanded false→true",
  ]);
  assert.deepEqual(texts({ before: { ...P, state: { checked: "false" } }, after: { ...P, state: { checked: "true" } } }), ["checked false→true"]);
  assert.deepEqual(texts({ before: { ...P, state: { "aria-pressed": null } }, after: { ...P, state: { "aria-pressed": "true" } } }), [
    "aria-pressed unset→true",
  ]);
  assert.deepEqual(texts({ before: { ...P, state: { open: "false" } }, after: { ...P, state: { open: "true" } } }), ["open false→true"]);
  assert.deepEqual(texts({ before: { ...P, value: "a" }, after: { ...P, value: "ab" } }), ["value changed"]);
  assert.deepEqual(texts({ after: { ...P, url: "https://a.test/p#x" } }), ["URL changed → https://a.test/p#x"]);
  assert.deepEqual(texts({ after: { ...P, focus: { id: 2, desc: 'textbox "Email"' } } }), ['focus moved to textbox "Email"']);
});

test("key and type probes: selection and scroll changes count, after value", () => {
  const b = { ...P, value: "ab", state: { selection: "2,2", scroll: "0,0" } };
  assert.deepEqual(texts({ before: b, after: { ...b, state: { selection: "0,2", scroll: "0,0" } } }), ["selection changed"]);
  assert.deepEqual(texts({ before: b, after: { ...b, state: { selection: "2,2", scroll: "0,900" } } }), ["scrolled to 0,900"]);
  assert.deepEqual(texts({ before: b, after: { ...b, value: "a", state: { selection: "1,1", scroll: "0,0" } } }), ["value changed", "selection changed"]);
});

test("focus the L0 sequence itself moved is not an effect; focus the page moved elsewhere is", () => {
  const before = { ...P, focus: { id: 0, desc: "" } };
  assert.deepEqual(texts({ before, after: { ...P, focus: { id: 5, desc: 'button "Gate"' } }, selfFocus: 5 }), []);
  assert.deepEqual(texts({ before, after: { ...P, focus: { id: 6, desc: 'dialog "Hi"' } }, selfFocus: 5 }), ['focus moved to dialog "Hi"']);
});

test("new dialog, menu, live-region text and target-subtree mutations each count", () => {
  assert.deepEqual(texts({ added: [{ role: "dialog", name: "Cookies" }] }), ['dialog opened "Cookies"']);
  assert.deepEqual(texts({ added: [{ role: "menu", name: "" }] }), ["menu opened"]);
  assert.deepEqual(texts({ added: [{ role: "alert", name: "  Saved \n" }] }), ['alert "Saved"']);
  assert.deepEqual(texts({ after: { ...P, overlays: 1 } }), ["dialog or menu opened"]);
  assert.deepEqual(texts({ live: ["3 items in cart"] }), ['live region "3 items in cart"']);
  assert.deepEqual(texts({ target: 14 }), ["target changed (14 mutations)"]);
  assert.deepEqual(texts({ target: 1 }), ["target changed (1 mutation)"]);
  assert.deepEqual(texts({ target: 3, after: { ...P, connected: false } }), ["target removed"]);
});

test("body-wide mutations: a steady rate is not an effect, a burst above the baseline is (weak)", () => {
  const rate = 12 / 1000;
  assert.equal(fx.burstThreshold(rate, 250), 23);
  assert.deepEqual(texts({ body: { count: 23, rate, windowMs: 250 } }), []);
  const burst = classify({ body: { count: 60, rate, windowMs: 250 } });
  assert.deepEqual(burst.map((e) => [e.text, e.weak]), [["dom changed elsewhere (60 mutations)", true]]);
  assert.equal(fx.burstThreshold(1, 250), 750, "3 × expected once the baseline is busy");
});

test("fresh mutations on nodes quiet during the baseline count as dom changed elsewhere", () => {
  assert.deepEqual(texts({ fresh: 1, body: { count: 3, rate: 0.012, windowMs: 250 } }), ["dom changed elsewhere (1 mutation)"]);
  assert.deepEqual(texts({ fresh: 1, target: 2 }), ["target changed (2 mutations)"], "strong effects suppress the weak one");
});

test("baselineRate averages the 100 ms buckets of the last 2 s, and a young document over its age", () => {
  const b = Array.from({ length: 20 }, (_, i) => ({ t: 8000 + i * 100, n: 2 }));
  assert.equal(fx.baselineRate(b, 10000), 40 / 2000);
  assert.equal(fx.baselineRate([{ t: 9500, n: 10 }], 10000, 9500), 10 / 500);
  assert.equal(fx.baselineRate([{ t: 5000, n: 99 }], 10000), 0, "buckets older than 2 s are ignored");
});

test("requests: only new fetch/xhr/frame requests count, cache busters aside; beacons, images and fonts never do", () => {
  const base = ["https://a.test/api/poll?t=1733700000001", "https://a.test/poll.json?1733700000001", "https://a.test/data.json?page=1",
    "https://a.test/s?q=shoes&_=99"];
  const r = (type, url, method = "GET") => fx.requestEffects([{ type, url, method }], base);
  assert.deepEqual(r("xmlhttprequest", "https://a.test/api/poll?t=1733700000502"), [], "a poll with a timestamp cache buster: baseline");
  assert.deepEqual(r("fetch", "https://a.test/poll.json?1733700000999"), [], "a bare timestamp query: baseline");
  assert.deepEqual(r("fetch", "https://a.test/api/poll?t=1733700000502&id=0f9e8d7c6b5a49382716051423324150"), [], "a hex request id: baseline");
  assert.deepEqual(r("fetch", "https://a.test/data.json?page=1"), [], "the same request again: baseline");
  assert.deepEqual(r("fetch", "https://a.test/data.json?delay=600&page=2").map((e) => e.text), ["request GET /data.json"], "Next page: same path, new query");
  assert.deepEqual(r("fetch", "https://a.test/s?_=100&q=boots").map((e) => e.text), ["request GET /s"], "a new search");
  assert.deepEqual(fx.requestEffects([{ type: "fetch", url: "https://a.test/p?n=7" }], ["https://a.test/p?n=5", "https://a.test/p?n=6"]), [],
    "a path already requested with two different queries is polled");
  assert.deepEqual(r("xmlhttprequest", "https://a.test/api/cart", "POST").map((e) => e.text), ["request POST /api/cart"]);
  assert.deepEqual(r("sub_frame", "https://b.test/frame").map((e) => e.text), ["request GET /frame"]);
  for (const t of ["beacon", "ping", "image", "media", "font", "stylesheet", "csp_report", "script"]) assert.deepEqual(r(t, "https://a.test/new"), [], t);
  assert.deepEqual(r("main_frame", "https://a.test/next").map((e) => e.text), ["navigation started → https://a.test/next"]);
  assert.equal(fx.pathKey("https://a.test/x?y#z"), "https://a.test/x");
});

test("summary: navigation and new tab lead, at most three effects, notes for preventDefault and hidden none", () => {
  const s = fx.summarize({
    navigation: "https://a.test/next",
    requests: [{ type: "main_frame", url: "https://a.test/next" }],
    effects: [{ text: "aria-expanded false→true" }, { text: "value changed" }, { text: "focus moved to the page" }],
  });
  assert.equal(s.text, "[effect: navigation started → https://a.test/next] [effect: aria-expanded false→true] [effect: value changed]");
  assert.equal(fx.summarize({ newTab: 57, effects: [] }).text, "[effect: new tab 57]");
  const dlg = fx.summarize({ dialog: true, effects: [], hidden: true });
  assert.deepEqual([dlg.counted, dlg.text], [true, "[effect: page dialog opened]"], "an answered dialog is the page reacting, not ignored input");
  const weak = fx.summarize({ effects: [{ text: "dom changed elsewhere (2 mutations)", weak: true }], requests: [{ type: "fetch", url: "https://a.test/api/x" }] });
  assert.equal(weak.text, "[effect: request GET /api/x]", "a strong effect hides the weak one");
  assert.equal(
    fx.summarize({ effects: [], prevented: true, hidden: true }).text,
    '[effect: none — the page may ignore synthetic input; try form_input, key "Enter", or javascript_tool] [note: page called preventDefault] ' +
      fx.NOTE_HIDDEN,
  );
  assert.equal(fx.summarize({ effects: [{ text: "value changed" }], hidden: true }).text, "[effect: value changed]");
});

test("noisy page: ticking clock, carousel and a polling fetch give none; a working button still reports its change", () => {
  const rate = fx.baselineRate(noisy.buckets, noisy.now);
  const base = { before: noisy.before, after: noisy.after, selfFocus: noisy.selfFocus, target: 0, fresh: 0, body: { ...noisy.body, rate } };
  const ignored = fx.summarize({ effects: fx.classify(base), requests: noisy.requests, baseline: noisy.baseline, hidden: true });
  assert.equal(ignored.counted, false, ignored.text);
  assert.match(ignored.text, /^\[effect: none — /);
  const worked = fx.summarize({ effects: fx.classify({ ...base, fresh: 1, body: { ...base.body, count: 4 } }), requests: noisy.requests, baseline: noisy.baseline });
  assert.equal(worked.text, "[effect: dom changed elsewhere (1 mutation)]");
  const xhr = fx.summarize({
    effects: fx.classify(base),
    requests: [...noisy.requests, { method: "POST", url: "http://127.0.0.1:8000/api/cart", type: "xmlhttprequest" }],
    baseline: noisy.baseline,
  });
  assert.equal(xhr.text, "[effect: request POST /api/cart]");
});
