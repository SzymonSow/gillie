import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const amo = readFileSync(new URL("../../docs/AMO.md", import.meta.url), "utf8");

// the quoted block of a section as pasted into the form, without the "> " markers
const quoted = (from, to) => {
  const s = amo.slice(amo.indexOf(from), amo.indexOf(to));
  return s.split("\n").filter((l) => l.startsWith(">")).map((l) => l.replace(/^> ?/, "")).join("\n");
};
const line = (label) => new RegExp(`^\\*\\*${label}[^*]*:\\*\\* (.+)$`, "m").exec(amo)?.[1];

test("the reviewer notes fit AMO's 3000-character approval_notes field", () => {
  const notes = quoted("## 3. Notes to reviewer", "### 3.1");
  assert.ok(notes.length > 1000, "section 3 quoted block not found");
  // a browser submits a textarea's line breaks as CRLF
  assert.ok(notes.replace(/\n/g, "\r\n").length <= 3000, `${notes.length} characters`);
});

test("the EN and PL listing summaries fit AMO's 250 characters", () => {
  for (const label of ["Summary", "Podsumowanie"]) {
    const s = line(label);
    assert.ok(s, `${label} not found`);
    assert.ok(s.length <= 250, `${label}: ${s.length} characters`);
  }
});
