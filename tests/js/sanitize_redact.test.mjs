import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { redactUrl, redactJs, JS_KEY, JS_VALUE } = require("../../extension/shared/sanitize.js");

test("redactUrl: auth-like query values, credentials and fragment pairs; other params untouched", () => {
  for (const [url, want] of [
    ["https://u:p@x.test/a?q=a%20b&access_token=s3&X-Amz-Signature=abc&page=2&api_key=k",
      "https://REDACTED@x.test/a?q=a%20b&access_token=REDACTED&X-Amz-Signature=REDACTED&page=2&api_key=REDACTED"],
    ["https://x.test/?v=eyJhbGciOi.eyJzdWIiOi.c2ln&flag", "https://x.test/?v=REDACTED&flag"],
    ["https://x.test/cb?code=xyz&state=1", "https://x.test/cb?code=REDACTED&state=1"],
    ["http://h/d.html?ticket=ST-1&pwd=hunter2&pass=x&z=1#access_token=FRAG&id_token=eyJa.b.c&state=s",
      "http://h/d.html?ticket=REDACTED&pwd=REDACTED&pass=REDACTED&z=1#access_token=REDACTED&id_token=REDACTED&state=s"],
    ["https://h/app#/callback?code=abc&tab=2", "https://h/app#/callback?code=REDACTED&tab=2"],
    ["https://h/a?passenger=1&compass=2#section-2", "https://h/a?passenger=1&compass=2#section-2"],
    ["https://h/a?Session-Id=1&otp=2&nonce=3&sig=4", "https://h/a?Session-Id=REDACTED&otp=REDACTED&nonce=REDACTED&sig=REDACTED"],
    ["https://h/a?pass%77ord=x", "https://h/a?pass%77ord=REDACTED"],
    ["not a url", "not a url"],
  ])
    assert.equal(redactUrl(url), want, url);
});

test("the shared redactUrl matches the network log's", () => {
  const { redact } = require("../../extension/background/network.js");
  for (const u of ["https://u:p@x.test/?token=1&a=2#id_token=eyJa.b.c", "https://h/?code=1", "https://h/?q=1"]) assert.equal(redactUrl(u), redact(u));
});

test("redactJs: sensitive keys at any depth and token-shaped values", () => {
  const v = {
    user: "ann", password: "p", api_key: "k", Authorization: "Bearer x", nested: { session_id: "s", list: [{ cardNumber: "4111" }] },
    jwt: "eyJhbGciOi.eyJzdWIiOi.c2ln", card: "4111111111111111", short: "1234", auth: "a", author: "kept", token: null,
  };
  assert.deepEqual(redactJs(v), {
    user: "ann", password: "[REDACTED]", api_key: "[REDACTED]", Authorization: "[REDACTED]",
    nested: { session_id: "[REDACTED]", list: [{ cardNumber: "[REDACTED]" }] },
    jwt: "[REDACTED]", card: "[REDACTED]", short: "1234", auth: "[REDACTED]", author: "kept", token: null,
  });
  assert.equal(redactJs("eyJa.b.c"), "[REDACTED]");
  assert.equal(redactJs(42), 42);
});

test("the MAIN-world serialiser gets the same rules as regex sources", () => {
  assert.equal(new RegExp(JS_KEY.source).test("privatekey"), true);
  assert.equal(new RegExp(JS_VALUE.source).test("4111111111111111"), true);
  assert.equal(new RegExp(JS_VALUE.source).test("411111111111"), false);
});
