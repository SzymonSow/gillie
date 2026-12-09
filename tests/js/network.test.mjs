import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const listeners = {};
const ev = (name) => ({
  addListener: (fn, filter) => (listeners[name] ??= []).push({ fn, filter }),
  removeListener: (fn) => (listeners[name] = listeners[name].filter((l) => l.fn !== fn)),
});
globalThis.browser = {
  webRequest: Object.fromEntries(["onBeforeRequest", "onBeforeRedirect", "onCompleted", "onErrorOccurred"].map((n) => [n, ev(n)])),
  tabs: { get: async () => ({ url: "http://a.test/" }) },
};
require("../../extension/shared/sanitize.js");
const { watch, unwatch, ring, tabs, format, redact } = require("../../extension/background/network.js");
const fire = (name, d) => listeners[name].forEach((l) => l.fn(d));

test("redact: auth-like query values and URL credentials, other params untouched", () => {
  assert.equal(redact("https://u:p@x.test/a?q=a%20b&access_token=s3&X-Amz-Signature=abc&page=2&api_key=k"),
    "https://REDACTED@x.test/a?q=a%20b&access_token=REDACTED&X-Amz-Signature=REDACTED&page=2&api_key=REDACTED");
  assert.equal(redact("https://x.test/?v=eyJhbGciOi.eyJzdWIiOi.c2ln&flag"), "https://x.test/?v=REDACTED&flag");
  assert.equal(redact("https://x.test/cb?code=xyz&state=1"), "https://x.test/cb?code=REDACTED&state=1");
  assert.equal(redact("not a url"), "not a url");
  assert.equal(redact("http://h/d.html?ticket=ST-1-SSO&pwd=hunter2&pass=x&z=1#access_token=FRAG&id_token=eyJa.b.c&state=s"),
    "http://h/d.html?ticket=REDACTED&pwd=REDACTED&pass=REDACTED&z=1#access_token=REDACTED&id_token=REDACTED&state=s");
  assert.equal(redact("https://h/app#/callback?code=abc&tab=2"), "https://h/app#/callback?code=REDACTED&tab=2");
  assert.equal(redact("https://h/a?passenger=1&compass=2#section-2"), "https://h/a?passenger=1&compass=2#section-2");
});

test("format: statuses, duration, urlPattern on the redacted URL, limit, empty", () => {
  const list = [
    { url: "http://a.test/api?token=SECRET", method: "GET", type: "xmlhttprequest", ts: 10, status: 200, end: 25 },
    { url: "http://a.test/slow", method: "POST", type: "xmlhttprequest", ts: 11 },
    { url: "http://b.test/x", method: "GET", type: "script", ts: 12, error: "NS_ERROR_CONNECTION_REFUSED", end: 13 },
  ];
  const out = format(list);
  assert.match(out, /^Found 3 network requests:\n\n1\. url: http:\/\/a\.test\/api\?token=REDACTED\n   method: GET\n   statusCode: 200\n   type: xmlhttprequest\n   duration: 15 ms\n\n2\./);
  assert.match(out, /2\. url: http:\/\/a\.test\/slow\n   method: POST\n   statusCode: pending\n   type: xmlhttprequest\n\n3\./);
  assert.match(out, /statusCode: failed \(NS_ERROR_CONNECTION_REFUSED\)/);
  assert.match(format(list, { urlPattern: "a.test" }), /^Found 2 network requests \(filtered by URL pattern: "a\.test"\):/);
  assert.match(format(list, { urlPattern: "SECRET" }), /^No network requests found for this tab \(filtered by URL pattern: "SECRET"\)\./);
  assert.match(format(list, { limit: 2 }), /^Found 3 network requests \(showing first 2 of 3\):/);
  assert.match(format([]), /^No network requests found for this tab\. Recording starts when the tab joins the agent group/);
});

test("watch: per-tab filter, redirect and completion, cross-origin reset, cap, unwatch", async () => {
  watch(7);
  watch(7);
  assert.equal(listeners.onBeforeRequest.length, 1);
  assert.deepEqual(listeners.onBeforeRequest[0].filter, { urls: ["<all_urls>"], tabId: 7 });
  await new Promise((r) => setTimeout(r));
  fire("onBeforeRequest", { requestId: "1", url: "http://a.test/x", method: "GET", type: "xmlhttprequest", timeStamp: 1, frameId: 0 });
  fire("onBeforeRedirect", { requestId: "1", statusCode: 302, timeStamp: 2 });
  fire("onBeforeRequest", { requestId: "1", url: "http://a.test/y", method: "GET", type: "xmlhttprequest", timeStamp: 2, frameId: 0 });
  fire("onCompleted", { requestId: "1", statusCode: 200, timeStamp: 4 });
  assert.deepEqual(ring(7).map((e) => [e.url, e.status]), [["http://a.test/x", 302], ["http://a.test/y", 200]]);
  fire("onBeforeRequest", { requestId: "2", url: "http://a.test/page2", method: "GET", type: "main_frame", timeStamp: 5, frameId: 0 });
  assert.equal(ring(7).length, 3, "same-origin navigation keeps the log");
  fire("onBeforeRequest", { requestId: "3", url: "http://b.test/", method: "GET", type: "main_frame", timeStamp: 6, frameId: 0 });
  fire("onErrorOccurred", { requestId: "2", error: "NS_BINDING_ABORTED", timeStamp: 6 });
  assert.deepEqual(ring(7).map((e) => e.url), ["http://b.test/"], "cross-origin navigation resets the log");
  for (let i = 0; i < 2100; i++) fire("onBeforeRequest", { requestId: `r${i}`, url: `http://b.test/${i}`, method: "GET", type: "image", timeStamp: 10 + i, frameId: 0 });
  assert.equal(ring(7).length, 2000);
  assert.deepEqual(tabs(), [7]);
  unwatch(7);
  assert.equal(listeners.onBeforeRequest.length + listeners.onCompleted.length + listeners.onErrorOccurred.length + listeners.onBeforeRedirect.length, 0);
  assert.deepEqual(ring(7), []);
});
