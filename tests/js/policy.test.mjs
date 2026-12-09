import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const P = createRequire(import.meta.url)("../../extension/shared/policy.js");

const SHOP = "https://shop.example/cart";
const PAY = "https://pay.example";
const DEV = { installType: "development", testConfig: { auto_approve: ["127.0.0.1", "localhost"] } };
const base = { sid: "s1", tool: "computer", session: { paused: false }, member: true, permClass: "click", url: SHOP, mode: "ask" };
const d = (o) => P.decide({ ...base, ...o });
const allow = (origin, cls, decision = "allow") => ({ origin, cls, decision });
const verdict = (r) => (r.ok ? `allow:${r.via}` : r.ask ? `ask${r.fresh ? ":fresh" : ""}` : `deny:${r.code}`);

test("decision table", () => {
  const rows = [
    // [name, input overrides, expected verdict]
    ["global pause beats everything", { paused: true, grants: [allow("https://shop.example", "click")] }, "deny:paused"],
    ["legacy session pause", { session: { paused: true } }, "deny:paused"],
    ["stopped session refused", { stopped: true }, "deny:paused"],
    ["stopped session: tabs_context_mcp starts again", { stopped: true, tool: "tabs_context_mcp", permClass: "none" }, "allow:no_permission_needed"],
    ["pause also refuses tabs_context_mcp", { paused: true, tool: "tabs_context_mcp", permClass: "none" }, "deny:paused"],
    ["not a group tab", { member: false }, "deny:not_in_group"],
    ["no tab involved", { member: undefined, permClass: "none", url: null }, "allow:no_permission_needed"],
    ["about: page restricted", { url: "about:config" }, "deny:restricted_page"],
    ["moz-extension restricted", { url: "moz-extension://abc/pages/approve.html" }, "deny:restricted_page"],
    ["Firefox restricted domain", { url: "https://addons.mozilla.org/x" }, "deny:restricted_page"],
    ["Firefox restricted domain with a trailing dot", { url: "https://addons.mozilla.org./x" }, "deny:restricted_page"],
    ["restricted domain frame with a trailing dot", { target: { frameOrigin: "https://addons.mozilla.org." } }, "deny:restricted_page"],
    ["restricted frame inside a granted page", { grants: [allow("https://shop.example", "click")], target: { frameOrigin: "moz-extension://abc" } }, "deny:restricted_page"],
    ["screenshot skips the scheme rule; origin from tabUrl", { url: null, tabUrl: "about:addons", permClass: "read" }, "ask"],
    ["screenshot with no URL at all: once only", { url: null, permClass: "read" }, "ask:fresh"],
    ["blocklist", { blocklist: ["shop.example"], grants: [allow("https://shop.example", "click")] }, "deny:blocked_site"],
    ["blocklist covers subdomains", { url: "https://m.shop.example/", blocklist: ["*.shop.example"] }, "deny:blocked_site"],
    ["blocklist is not a substring match", { url: "https://myshop.example/", blocklist: ["shop.example"] }, "ask"],
    ["blocklist checks the navigate target", { permClass: "navigate", url: "https://bank.example/", blocklist: ["https://bank.example/login"] }, "deny:blocked_site"],
    ["blocklist checks the frame origin", { target: { frameOrigin: PAY }, blocklist: ["pay.example"] }, "deny:blocked_site"],
    ["blocklist even for classless tools", { permClass: "none", blocklist: ["shop.example"] }, "deny:blocked_site"],
    ["blocklist ignores a trailing dot on the host", { permClass: "navigate", url: "https://bank.example./", blocklist: ["bank.example"] }, "deny:blocked_site"],
    ["blocklist ignores a trailing dot before a port", { url: "http://localhost.:8080/x", blocklist: ["localhost"] }, "deny:blocked_site"],
    ["blocklist ignores a trailing dot on the frame origin", { target: { frameOrigin: "https://pay.example." }, blocklist: ["pay.example"] }, "deny:blocked_site"],
    ["blocklist pattern with a trailing dot", { url: "https://bank.example/", blocklist: ["bank.example."] }, "deny:blocked_site"],
    ["screenshot skips the scheme rule, not the blocklist", { url: null, tabUrl: "https://bank.example/", permClass: "read", blocklist: ["bank.example"], grants: [allow("https://bank.example", "read")] }, "deny:blocked_site"],
    ["screenshot in skip mode on a blocked tab", { url: null, tabUrl: "https://bank.example/", permClass: "read", mode: "skip", blocklist: ["bank.example"] }, "deny:blocked_site"],
    ["a classless call on a blocked tab (tabs_close) still runs", { url: null, tabUrl: "https://bank.example/", permClass: "none", blocklist: ["bank.example"] }, "allow:no_permission_needed"],
    ["navigate back/forward off a blocked tab still runs", { url: null, tabUrl: "https://bank.example/", permClass: "navigate", mode: "skip", blocklist: ["bank.example"] }, "allow:mode_skip"],
    ["no grant, mode ask", {}, "ask"],
    ["grant for the class", { grants: [allow("https://shop.example", "click")] }, "allow:grant"],
    ["grant for another class does not cover", { grants: [allow("https://shop.example", "read")] }, "ask"],
    ["grant for another origin does not cover", { grants: [allow("https://shop.example:8443", "click")] }, "ask"],
    ["deny grant", { grants: [allow("https://shop.example", "click", "deny")] }, "deny:permission_denied"],
    ["a trailing dot does not escape a deny grant", { url: "https://shop.example./", grants: [allow("https://shop.example", "click", "deny")] }, "deny:permission_denied"],
    ["a trailing-dot frame does not escape its deny grant", { grants: [allow("https://shop.example", "click"), allow(PAY, "click", "deny")], target: { frameOrigin: "https://pay.example." } }, "deny:permission_denied"],
    ["deny beats allow", { grants: [allow("https://shop.example", "click"), allow("https://shop.example", "click", "deny")] }, "deny:permission_denied"],
    ["mode skip", { mode: "skip" }, "allow:mode_skip"],
    ["mode skip still honours a deny grant", { mode: "skip", grants: [allow("https://shop.example", "click", "deny")] }, "deny:permission_denied"],
    ["mode allow_listed_only, listed", { mode: "allow_listed_only", grants: [allow("https://shop.example", "click")] }, "allow:grant"],
    ["mode allow_listed_only, unlisted: no prompt", { mode: "allow_listed_only" }, "deny:permission_denied"],
    ["unknown mode falls back to ask", { mode: "yolo" }, "ask"],
    ["unknown class fails closed", { permClass: "teleport" }, "deny:internal"],
    ["about:blank needs no grant", { url: "about:blank", permClass: "read" }, "allow:blank_page"],
    ["about:blank holding an inherited origin is that origin", { url: "about:blank", target: { frameOrigin: "https://shop.example" } }, "ask"],
    ["file: pages are one origin", { url: "file:///home/u/x.html", grants: [allow("file://", "click")] }, "allow:grant"],
    // frame-origin grants
    ["same-origin frame uses the page grant", { grants: [allow("https://shop.example", "click")], target: { frameOrigin: "https://shop.example" } }, "allow:grant"],
    ["cross-origin frame needs its own grant", { grants: [allow("https://shop.example", "click")], target: { frameOrigin: PAY } }, "ask"],
    ["cross-origin frame with its own grant", { grants: [allow(PAY, "click")], target: { frameOrigin: PAY } }, "allow:grant"],
    ["opaque frame: once only", { grants: [allow("https://shop.example", "click")], target: { frameOrigin: "null" } }, "ask:fresh"],
    // protected inputs
    ["password needs a fresh approval despite the grant", { permClass: "type", grants: [allow("https://shop.example", "type")], target: { frameOrigin: "https://shop.example", protectionClass: "password" } }, "ask:fresh"],
    ["otp too", { permClass: "type", grants: [allow("https://shop.example", "type")], target: { protectionClass: "otp" } }, "ask:fresh"],
    ["cc too, even in skip mode", { permClass: "type", mode: "skip", target: { protectionClass: "cc" } }, "ask:fresh"],
    ["protected in allow_listed_only, unlisted", { permClass: "type", mode: "allow_listed_only", target: { protectionClass: "password" } }, "deny:permission_denied"],
    ["protected in allow_listed_only, listed", { permClass: "type", mode: "allow_listed_only", grants: [allow("https://shop.example", "type")], target: { protectionClass: "password" } }, "ask:fresh"],
    ["protected but denied", { permClass: "type", grants: [allow("https://shop.example", "type", "deny")], target: { protectionClass: "password" } }, "deny:permission_denied"],
    ["a click on a password field is not protected", { grants: [allow("https://shop.example", "click")], target: { protectionClass: "password" } }, "allow:grant"],
    ["a plain text field is not protected", { permClass: "type", grants: [allow("https://shop.example", "type")], target: { protectionClass: "none" } }, "allow:grant"],
    ["file_upload: every call is a fresh once, whatever the grant", { tool: "file_upload", permClass: "upload_image", grants: [allow("https://shop.example", "upload_image")] }, "ask:fresh"],
    ["file_upload: a * grant does not cover it either", { tool: "file_upload", permClass: "upload_image", grants: [allow("https://shop.example", "*")] }, "ask:fresh"],
    ["file_upload: nor does skip mode", { tool: "file_upload", permClass: "upload_image", mode: "skip" }, "ask:fresh"],
    ["upload_image keeps its site grant", { tool: "upload_image", permClass: "upload_image", grants: [allow("https://shop.example", "upload_image")] }, "allow:grant"],
    ["the user's once answer, re-checked", { permClass: "type", approvedOrigin: "https://shop.example", target: { protectionClass: "password" } }, "allow:user_once"],
    ["a once answer for another origin does not carry", { approvedOrigin: PAY }, "ask"],
    ["a once answer does not survive a pause", { approvedOrigin: "https://shop.example", paused: true }, "deny:paused"],
    ["a once answer does not survive a blocklist edit", { approvedOrigin: "https://shop.example", blocklist: ["shop.example"] }, "deny:blocked_site"],
    // test_config
    ["auto_approve on a development install", { ...DEV, url: "http://127.0.0.1:8123/x" }, "allow:test_auto_approve"],
    ["auto_approve covers protected inputs", { ...DEV, url: "http://localhost:1/", permClass: "type", target: { protectionClass: "password" } }, "allow:test_auto_approve"],
    ["auto_approve ignored on a normal install", { ...DEV, installType: "normal", url: "http://127.0.0.1:8123/x" }, "ask"],
    ["auto_approve ignored with no install type", { testConfig: DEV.testConfig, url: "http://127.0.0.1:8123/x" }, "ask"],
    ["auto_approve is by hostname, not substring", { ...DEV, url: "http://127.0.0.1.evil.example/" }, "ask"],
    ["auto_approve never overrides a deny", { ...DEV, url: "http://127.0.0.1:1/", grants: [allow("http://127.0.0.1:1", "click", "deny")] }, "deny:permission_denied"],
    ["auto_approve never overrides allow_listed_only", { ...DEV, url: "http://127.0.0.1:1/", mode: "allow_listed_only" }, "deny:permission_denied"],
    ["auto_approve applies to the frame origin asked about", { ...DEV, url: "https://shop.example/", target: { frameOrigin: "http://localhost:9" } }, "allow:test_auto_approve"],
    // L1a trusted input goes through the same rules
    ["L1a: no bypass of the grant", { inputMode: "L1a" }, "ask"],
    ["L1a: cannot reach extension pages", { inputMode: "L1a", url: "moz-extension://x/pages/approve.html", mode: "skip" }, "deny:restricted_page"],
  ];
  for (const [name, o, want] of rows) assert.equal(verdict(d(o)), want, name);
});

test("rule order: pause, membership, scheme, blocklist, then grants", () => {
  const all = { paused: true, member: false, url: "about:config", blocklist: ["config"] };
  assert.equal(d(all).code, "paused");
  assert.equal(d({ ...all, paused: false }).code, "not_in_group");
  assert.equal(d({ ...all, paused: false, member: true }).code, "restricted_page");
  assert.equal(d({ url: "https://x.example/", blocklist: ["x.example"], grants: [allow("https://x.example", "click")] }).code, "blocked_site");
});

test("prompt fields: origin, frame parent, label, options", () => {
  let r = d({ target: { frameOrigin: PAY }, grants: [allow("https://shop.example", "click")] });
  assert.deepEqual(
    { origin: r.origin, parent: r.parent, label: r.label, options: r.options, code: r.code, message: r.message },
    { origin: PAY, parent: "https://shop.example", label: "pay.example inside shop.example", options: ["once", "always", "deny"],
      code: "permission_denied", message: P.DENIED },
  );
  r = d({ permClass: "type", target: { protectionClass: "password" } });
  assert.deepEqual([r.protection, r.fresh, r.options], ["password", true, ["once", "deny"]]);
  assert.equal(d({ grants: [allow("https://shop.example", "click")] }).origin, "https://shop.example");
});

test("a batch is one decision per item: an allowed item does not carry to the next", () => {
  const items = [
    { permClass: "read", grants: [allow("https://shop.example", "read")] },
    { permClass: "click", grants: [allow("https://shop.example", "read")] },
    { permClass: "read", url: "https://bank.example/", blocklist: ["bank.example"] },
  ];
  assert.deepEqual(items.map((o) => verdict(d(o))), ["allow:grant", "ask", "deny:blocked_site"]);
});

test("messages name the reason and how to recover", () => {
  assert.equal(d({ member: false }).message, "Must be a tab in the current group. Use tabs_context_mcp first");
  assert.match(d({ paused: true }).message, /paused.*resume/);
  assert.match(d({ stopped: true }).message, /tabs_context_mcp/);
  assert.match(d({ url: "about:config" }).message, /restricted page: about:config/);
  assert.match(d({ blocklist: ["shop.example"] }).message, /blocked.*shop\.example/);
  assert.match(d({ mode: "allow_listed_only" }).message, /shop\.example is not on the Gillie allowed list for click/);
});

test("originOf and blocklist patterns", () => {
  assert.equal(P.originOf("https://a.example:444/p?q#h"), "https://a.example:444");
  assert.equal(P.originOf("about:blank"), null);
  assert.equal(P.originOf("file:///x/y.html"), "file://");
  assert.equal(P.originOf("about:addons"), "about:addons");
  assert.equal(P.originOf("null"), "null");
  assert.equal(P.originOf("https://bank.example./x"), "https://bank.example");
  assert.equal(P.originOf("http://localhost.:8080/"), "http://localhost:8080");
  assert.equal(P.originOf("http://[::1]:8080/"), "http://[::1]:8080");
  assert.equal(P.hostOf("http://localhost.:1"), "localhost");
  for (const [p, want] of [["Bank.Example", "bank.example"], ["*.bank.example", "bank.example"], [".bank.example", "bank.example"],
    ["https://bank.example/login", "bank.example"], ["bank.example.", "bank.example"], ["https://bank.example./", "bank.example"], ["bank.example/path", "bank.example"], ["  ", null],
    ["bänk.example", "xn--bnk-qla.example"], ["*.Bänk.example", "xn--bnk-qla.example"], ["xn--bnk-qla.example", "xn--bnk-qla.example"]])
    assert.equal(P.normPattern(p), want, p);
  assert.equal(P.blockedBy("not a url", ["x"]), null);
  for (const entry of ["bänk.example", "xn--bnk-qla.example", "https://bänk.example"])
    assert.equal(P.blockedBy("https://www.bänk.example/", [entry]), "xn--bnk-qla.example", entry);
  assert.equal(P.decide({ tool: "navigate", permClass: "navigate", url: "https://bänk.example/", blocklist: ["bänk.example"], mode: "skip" }).code, "blocked_site");
});

test("describeAction never shows protected text", () => {
  assert.equal(P.describeAction("computer", { action: "type", text: "hunter2" }, "password"), "type 7 characters into a password field");
  assert.equal(P.describeAction("computer", { action: "type", text: "hello" }), 'type "hello"');
  assert.equal(P.describeAction("form_input", { ref: "ref_3", value: "4111111111111111" }, "cc"), "fill a cc field (ref_3)");
  assert.equal(P.describeAction("computer", { action: "left_click", coordinate: [10, 20] }), "left_click at (10, 20)");
  assert.equal(P.describeAction("computer", { action: "left_click", ref: "ref_9" }), "left_click on ref_9");
  assert.equal(P.describeAction("navigate", { url: "https://x.example/" }), "navigate to https://x.example/");
  assert.equal(P.describeAction("read_page", {}), "read_page");
  assert.equal(P.describeAction("file_upload", { ref: "ref_1", files: [{ name: "a.pdf", size: 3, b64: "AAAA" }, { name: "b.txt", b64: "" }] }),
    "upload 2 file(s) on ref_1: a.pdf, b.txt");
  assert.equal(P.describeAction("file_upload", { ref: "ref_1", paths: ["/home/u/a.pdf"] }), "upload 1 file(s) on ref_1: /home/u/a.pdf");
  assert.equal(P.describeAction("file_upload", { ref: "ref_1", files: [{ name: "a.pdf", path: "/home/u/docs/a.pdf", b64: "" }] }),
    "upload 1 file(s) on ref_1: /home/u/docs/a.pdf");
  assert.equal(P.notice({ permClass: "click", label: "shop.example" }), "Gillie needs approval: click on shop.example");
});

test("withhold: read-class payloads of a tab that left the pinned site", () => {
  const r = { content: [{ type: "text", text: "secret page text" }, { type: "image", data: "x" }], meta: { ms: 1 } };
  const w = P.withhold(r, { permClass: "read", pinned: "https://a.example", now: "https://b.example/" });
  assert.deepEqual(w.content, [{ type: "text", text: P.WITHHELD }]);
  assert.deepEqual(w.meta, r.meta);
  assert.equal(P.withhold(r, { permClass: "read", pinned: "https://a.example", now: "https://a.example/other" }), r);
  assert.equal(P.withhold(r, { permClass: "click", pinned: "https://a.example", now: "https://b.example/" }), r, "only read classes");
  assert.equal(P.withhold(r, { permClass: "read", pinned: null, now: null }), r, "about:blank pin");
  assert.equal(P.withhold(r, { permClass: "read_network_requests", pinned: "https://a.example", now: "about:blank" }).content[0].text, P.WITHHELD);
});
