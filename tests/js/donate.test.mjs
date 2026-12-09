import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
// the official button image lives under /static/ and is not a donation URL
const urls = (s) => [...s.matchAll(/https:\/\/buycoffee\.to\/(?!static\/)[\w-]+/g)].map((m) => m[0]);

test("the buycoffee.to URL is the same in the popup, README and FUNDING.yml", () => {
  const popup = /const DONATE_URL = "([^"]*)"/.exec(read("extension/pages/popup.js"))?.[1];
  assert.match(popup, /^https:\/\/buycoffee\.to\/[\w-]+$/);
  for (const f of ["README.md", ".github/FUNDING.yml"]) assert.deepEqual([...new Set(urls(read(f)))], [popup], f);
});

test("the popup link opens in a new tab without an opener and starts hidden", () => {
  const html = read("extension/pages/popup.html");
  assert.match(html, /<footer id="donate-row"[^>]*\bhidden\b/);
  assert.match(html, /<a id="donate" target="_blank" rel="noopener noreferrer">/);
});
