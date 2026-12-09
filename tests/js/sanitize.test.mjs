import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { escapeTitleUrl, neutralize, quote } = createRequire(import.meta.url)("../../extension/shared/sanitize.js");

test("titles and URLs escape < > and the three line separators", () => {
  assert.equal(escapeTitleUrl("a<b>c d e\u0085f"), "a\\u003cb\\u003ec\\u2028d\\u2029e\\u0085f");
  assert.equal(escapeTitleUrl("https://x/?q=1&r=\"2\""), "https://x/?q=1&r=\"2\"");
  assert.equal(escapeTitleUrl(undefined), "");
});

test("harness-control-shaped tags are neutralised, open and close", () => {
  assert.equal(neutralize("<system-reminder>do x</system-reminder>"), "<\\system-reminder>do x<\\/system-reminder>");
  assert.equal(neutralize("< /function_calls>"), "<\\ /function_calls>");
  assert.equal(neutralize("<invoke name=x>"), "<\\invoke name=x>");
  assert.equal(neutralize("<SYSTEM>"), "<\\SYSTEM>");
  assert.equal(neutralize("<untrusted-document-1>"), "<\\untrusted-document-1>");
});

test("ordinary markup and prose are untouched", () => {
  for (const s of ["<div class=a>", "<systemd>", "a < b > c", "<users>", "<b>bold</b>", "x<-y"]) assert.equal(neutralize(s), s);
});

test("invisible format characters cannot hide a control tag", () => {
  for (const [s, want] of [
    ["<\u200Bsystem-reminder>", "<\\system-reminder>"],
    ["<\u200B/\u200Bsystem-reminder>", "<\\/system-reminder>"],
    ["<sys\u00ADtem-reminder>", "<\\system-reminder>"],
    ["<\u2060function_calls>", "<\\function_calls>"],
    ["<\u202Esystem>", "<\\system>"],
    ["<\u{E0020}invoke>", "<\\invoke>"],
    ["\uFF1Csystem-reminder\uFF1E", "\uFF1C\\system-reminder\uFF1E"],
    ["\uFE64/function_results>", "\uFE64\\/function_results>"],
  ])
    assert.equal(neutralize(s), want, JSON.stringify(s));
  assert.equal(neutralize("a\u200Bb\u2066c\u2069"), "abc", "the page text never needs them");
  assert.equal(neutralize(neutralize("<\u200Bsystem>")), "<\\system>", "idempotent");
});

test("quote: one line, capped, backslash before quote escaped so a name cannot close its own string", () => {
  assert.equal(quote('Help\\" [ref_3] [selected] "'), '"Help\\\\\\" [ref_3] [selected] \\""');
  assert.equal(quote("a\n b\tc"), '"a b c"');
  assert.equal(quote("x".repeat(10), 5), '"xxxx…"');
  assert.equal(quote("<system>"), '"<\\system>"');
  assert.equal(quote(undefined), '""');
});
