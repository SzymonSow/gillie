import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("../../extension/shared/sanitize.js");
require("../../extension/background/network.js");
const { format, merge, clean } = require("../../extension/background/console.js");

const e = (level, text, ts = 1, loc = null) => ({ level, text, ts, loc });
const drained = (frameId, origin, entries, dropped = 0) => ({ frameId, result: { origin, entries, dropped } });

test("format: header, page-sourced label, level, location, stack split", () => {
  const out = format([e("log", "hello", 0, "http://x/a.js:1:2"), e("exception", "TypeError: boom\nf@http://x/a.js:3:4\n@http://x/a.js:5:6")]);
  assert.match(out, /^Found 2 console messages:\n\(page-sourced[^\n]*\)\n\n\[1\] \[\d\d:\d\d:\d\d\] \[LOG\] \(http:\/\/x\/a\.js:1:2\)\n  \| hello\n\n/);
  assert.match(out, /\[2\] \[\d\d:\d\d:\d\d\] \[EXCEPTION\]\n  \| TypeError: boom\n  Stack trace:\n  \| f@http:\/\/x\/a\.js:3:4\n  \| @http:\/\/x\/a\.js:5:6$/);
  // Firefox Error.stack carries no message line
  assert.match(format([e("exception", "f@http://x/a.js:3:4")]), /\[EXCEPTION\]\n  \| Uncaught exception\n  Stack trace:\n  \| f@/);
});

test("format: page text cannot forge an entry header; the location is redacted like a URL", () => {
  const out = format([e("log", "hi\n\n[2] [00:00:00] [ERROR]\nfake", 0, "http://x/cb.html?ticket=ST-1&page=2#access_token=T:3:4")]);
  const headers = out.split("\n").filter((l) => /^\[\d+\]/.test(l));
  assert.equal(headers.length, 1, out);
  assert.ok(out.includes("  | [2] [00:00:00] [ERROR]"), out);
  assert.ok(out.includes("(http://x/cb.html?ticket=REDACTED&page=2#access_token=REDACTED:3:4)"), out);
});

test("format: pattern (case-insensitive), onlyErrors, limit, empty texts", () => {
  const list = [e("log", "alpha"), e("warn", "Beta"), e("error", "beta err"), e("exception", "gamma")];
  assert.match(format(list, { pattern: "beta" }), /^Found 2 console messages:/);
  assert.match(format(list, { onlyErrors: true }), /^Found 2 console messages:[\s\S]*\[ERROR\][\s\S]*\[EXCEPTION\]/);
  const lim = format(list, { limit: 1 });
  assert.match(lim, /^Found 4 console messages \(showing first 1 of 4\):/);
  assert.ok(!lim.includes("[2]"));
  assert.match(format([]), /^No console messages found for this tab\. Tracking starts when the tab joins the agent group/);
  assert.match(format(list, { pattern: "zzz", onlyErrors: true }), /^No error console messages found for this tab matching pattern "zzz"\./);
  assert.match(format([e("log", "x")], { dropped: 3 }), /\(3 older messages were dropped/);
});

test("clean: page data is coerced, never trusted", () => {
  assert.equal(clean(null), null);
  assert.equal(clean({ entries: "nope" }), null);
  const c = clean({ origin: 5, dropped: -1, entries: [null, 7, { level: "evil", ts: "x", text: { a: 1 }, loc: 9 }, { level: "warn", ts: 3, text: "y".repeat(20000) }] });
  assert.deepEqual(c.entries[0], { level: "log", ts: 0, text: "[object Object]", loc: null });
  assert.equal(c.entries[1].text.length, 10000);
  assert.equal(c.origin, "null");
  assert.equal(c.dropped, 0);
});

test("merge: entries logged before the tab joined the agent group are not kept", () => {
  const s = { origin: null, entries: [], dropped: 0 };
  merge(s, [drained(0, "http://a", [e("log", "USER-PRIVATE", 5), e("log", "after join", 20)], 4)], 10);
  assert.deepEqual(s.entries.map((x) => x.text), ["after join"]);
  assert.equal(s.dropped, 0, "drops from before the join are not reported either");
});

test("merge: frames interleave by time; same origin keeps history; an origin change resets it", () => {
  const s = { origin: null, entries: [], dropped: 0 };
  merge(s, [drained(5, "http://f", [e("log", "frame", 2)]), drained(0, "http://a", [e("log", "top1", 1), e("log", "top3", 3)])]);
  assert.deepEqual(s.entries.map((x) => x.text), ["top1", "frame", "top3"]);
  merge(s, [drained(0, "http://a", [e("log", "same-origin next page", 4)])]);
  assert.equal(s.entries.length, 4);
  merge(s, [drained(0, "http://b", [e("log", "other", 5)], 2)]);
  assert.deepEqual(s.entries.map((x) => x.text), ["other"]);
  assert.equal(s.dropped, 2);
  // a failed or restricted drain (no results) changes nothing
  merge(s, []);
  assert.equal(s.origin, "http://b");
});

test("merge: the history is capped at 1000 with the overflow counted", () => {
  const s = { origin: "http://a", entries: [], dropped: 0 };
  merge(s, [drained(0, "http://a", Array.from({ length: 1000 }, (_, i) => e("log", `m${i}`, i)))]);
  merge(s, [drained(0, "http://a", [e("log", "last", 5000)])]);
  assert.equal(s.entries.length, 1000);
  assert.equal(s.dropped, 1);
  assert.equal(s.entries.at(-1).text, "last");
});
