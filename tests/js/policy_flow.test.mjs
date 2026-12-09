import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// The real background policy and approval modules with browser stubs: approval window, grants, pause/stop, origin pin.
const require = createRequire(import.meta.url);
const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn, what) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const store = { local: {}, session: {} };
const changed = [];
const area = (name) => ({
  get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in store[name]).map((k) => [k, structuredClone(store[name][k])])),
  set: async (o) => {
    const changes = {};
    for (const [k, v] of Object.entries(o)) (changes[k] = { oldValue: store[name][k], newValue: structuredClone(v) }), (store[name][k] = structuredClone(v));
    for (const l of changed) l(changes, name);
  },
});
const on = () => {
  const ls = [];
  return { ls, addListener: (f) => ls.push(f), removeListener: (f) => ls.splice(ls.indexOf(f), 1) };
};
const windows = { created: [], removed: [], updated: [], onRemoved: on() };
const notes = { created: [], cleared: [], onClicked: on() };
const tabUrls = new Map([[7, "https://shop.example/cart"]]);
const onMessage = on();
let nextWin = 100;
globalThis.browser = {
  runtime: { id: "ext", getURL: (p) => `moz-extension://x/${p}`, onMessage },
  storage: { local: area("local"), session: area("session"), onChanged: { addListener: (f) => changed.push(f) } },
  windows: {
    create: async (o) => (windows.created.push(o), { id: nextWin++ }),
    remove: async (id) => (windows.removed.push(id), windows.onRemoved.ls.forEach((f) => f(id))),
    update: async (id, o) => windows.updated.push([id, o]),
    onRemoved: windows.onRemoved,
  },
  notifications: { create: async (id, o) => notes.created.push([id, o]), clear: async (id) => notes.cleared.push(id), onClicked: notes.onClicked },
  tabs: { get: async (id) => ({ id, url: tabUrls.get(id) }), captureTab: async () => "data:image/jpeg;base64,AAAA" },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
};
require("../../extension/shared/policy.js");
require("../../extension/background/dispatch.js");
require("../../extension/background/policy.js");
require("../../extension/background/approval.js");
const ffa = globalThis.__ffa;
ffa.sessions = { get: () => ({ paused: false }), all: () => ({ s1: {}, s2: {} }) };
ffa.installType = "normal";
const aborted = [];
const sent = [];
ffa.policy.hooks.abortSession = (sid, why) => aborted.push([sid, why]);
ffa.policy.hooks.abortAll = (why) => aborted.push(["*", why]);
ffa.policy.hooks.send = (m) => sent.push(m);

let seq = 0;
function makeCtx(o = {}) {
  const ctl = new AbortController();
  const prog = [];
  return {
    id: `s1:${++seq}`, session: "s1", tool: "computer", args: { action: "left_click", ref: "ref_1" }, signal: ctl.signal, ctl, prog,
    check() { if (ctl.signal.aborted) throw ctl.signal.reason; },
    race: (p) => p,
    progress: (...a) => prog.push(a),
    ...o,
  };
}
const tab = { id: 7, url: "https://shop.example/cart" };
const req = (i = windows.created.length - 1) => new URL(windows.created[i].url).searchParams.get("req");
const sender = (id) => ({ id: "ext", url: `moz-extension://x/pages/approve.html?req=${id}` });
const page = (m, s) => onMessage.ls.map((f) => f(m, s)).find((x) => x !== undefined);

async function prompt(input, ctx = makeCtx()) {
  const n = windows.created.length;
  const p = ffa.policy.authorize(ctx, { tab, member: true, permClass: "click", ...input });
  p.catch(() => {});
  await until(() => windows.created.length > n, "the approval window");
  return { p, id: req(), ctx };
}

test("ask: an unfocused popup approval window, a notification and progress text; Allow once grants nothing", async () => {
  await ffa.policy.ready;
  const { p, id, ctx } = await prompt({ target: { frameOrigin: "https://shop.example", protectionClass: "none", point: { x: 5, y: 6, vw: 10, vh: 12 } } });
  const w = windows.created.at(-1);
  assert.deepEqual([w.type, w.focused, w.url.split("?")[0]], ["popup", false, "moz-extension://x/pages/approve.html"]);
  assert.equal(notes.created.at(-1)[1].message, "Gillie needs approval: click on shop.example");
  await until(() => windows.updated.length, "the attention request");
  assert.deepEqual(windows.updated, [[100, { drawAttention: true }]], "the window asks for attention and never takes focus");
  assert.deepEqual(ctx.prog[0].slice(0, 2), ["approval", 'waiting for approval in the Firefox window "Gillie approval"']);
  assert.equal(ctx.prog[0][3], undefined, "no elicitation question unless the user opted in");
  assert.equal(ctx.prog[0][2], 120000, "the deadline is extended by the approval timeout");
  const view = await page({ type: "ffa_approval_get", req: id }, sender(id));
  assert.equal(view.heading, "Claude wants to click on shop.example");
  assert.equal(view.action, "left_click on ref_1");
  assert.deepEqual(view.options, ["once", "always", "deny"]);
  assert.equal(view.shot, "data:image/jpeg;base64,AAAA", "a click shows a screenshot");
  assert.deepEqual(view.point, { x: 5, y: 6, vw: 10, vh: 12 });
  assert.equal(view.callId, undefined, "the page never sees ids it could answer through another channel");
  assert.equal(await page({ type: "ffa_approval_answer", req: id, decision: "once" }, sender(id)), true);
  const r = await p;
  assert.equal(r.via, "user_once");
  assert.deepEqual(r.pin, { tabId: 7, origin: "https://shop.example" });
  assert.equal(r.approved, "none");
  assert.ok(windows.removed.includes(100) && notes.cleared.includes(id), "window and notification are cleaned up");
  assert.equal(store.local.grants, undefined, "once is not stored");
  assert.equal(ffa.approval.pending, 0);
});

test("Always allow stores a grant for (origin, class); the next call needs no window", async () => {
  const { p, id } = await prompt({});
  await page({ type: "ffa_approval_answer", req: id, decision: "always" }, sender(id));
  assert.equal((await p).via, "user_once");
  assert.deepEqual(store.local.grants.map(({ origin, cls, decision }) => [origin, cls, decision]), [["https://shop.example", "click", "allow"]]);
  const n = windows.created.length;
  assert.equal((await ffa.policy.authorize(makeCtx(), { tab, member: true, permClass: "click" })).via, "grant");
  assert.equal(windows.created.length, n);
  await until(() => ffa.policy.state().grants.length === 1, "the cache follows storage");
});

test("Deny, timeout and a closed window all deny with CiC's text", async () => {
  const denied = { code: "permission_denied", message: "Permission denied by user. Do not attempt to work around this." };
  let { p, id } = await prompt({ permClass: "read" });
  await page({ type: "ffa_approval_answer", req: id, decision: "deny" }, sender(id));
  await assert.rejects(p, denied);

  ({ p } = await prompt({ permClass: "read" }));
  windows.onRemoved.ls.forEach((f) => f(windows.created.length - 1 + 100));
  await assert.rejects(p, denied);

  ffa.testConfig = { approval_timeout_ms: 20 };
  ({ p } = await prompt({ permClass: "read" }));
  await assert.rejects(p, denied);
  ffa.testConfig = null;
});

test("an approval window never outlives the call: a batch item with little deadline left gets a shorter window", async () => {
  const t0 = Date.now();
  const { p, id } = await prompt({ permClass: "read" }, makeCtx({ deadline: t0 + 600 }));
  const r = await page({ type: "ffa_approval_get", req: id }, sender(id));
  assert.ok(r.until <= t0 + 600, `until ${r.until - t0} ms`);
  await assert.rejects(p, { code: "permission_denied" });
  assert.ok(Date.now() - t0 < 1000);
});

test("only the approval page opened for that request can answer it, and only with an offered option", async () => {
  const { p, id } = await prompt({ permClass: "type", target: { protectionClass: "password" } });
  assert.equal(await page({ type: "ffa_approval_answer", req: id, decision: "once" }, { id: "ext", url: "https://shop.example/" }), null);
  assert.equal(await page({ type: "ffa_approval_answer", req: id, decision: "once" }, { id: "other", url: sender(id).url }), null);
  assert.equal(await page({ type: "ffa_approval_answer", req: id, decision: "once" }, sender("forged")), null);
  assert.equal(await page({ type: "ffa_approval_answer", req: id, decision: "always" }, sender(id)), false, "protected: no always");
  assert.equal(ffa.approval.answer({ id: `s1:${seq}`, decision: "once" }), false, "elicitation answers are off by default");
  await browser.storage.local.set({ acceptMcpApprovals: true });
  assert.equal(ffa.approval.answer({ id: `s1:${seq}`, decision: "once" }), false, "never for protected inputs");
  await page({ type: "ffa_approval_answer", req: id, decision: "once" }, sender(id));
  const r = await p;
  assert.equal(r.approved, "password", "the content agent gets the class the user cleared");
  assert.equal(store.local.grants.some((g) => g.cls === "type"), false);
});

test("without the opt-in an elicitation answer cannot settle a normal prompt", async () => {
  await browser.storage.local.set({ acceptMcpApprovals: false });
  const { p, id, ctx } = await prompt({ permClass: "read" });
  assert.equal(ffa.approval.answer({ id: ctx.id, decision: "once" }), false);
  let settled = false;
  p.then(() => (settled = true), () => (settled = true));
  await tick();
  assert.equal(settled, false, "the prompt stays pending");
  await page({ type: "ffa_approval_answer", req: id, decision: "once" }, sender(id));
  assert.equal((await p).via, "user_once");
});

test("an opted-in elicitation answer settles a normal prompt and closes the window", async () => {
  await browser.storage.local.set({ acceptMcpApprovals: true });
  const { p, ctx } = await prompt({ permClass: "read" });
  assert.deepEqual(ctx.prog[0][3], { elicit: { message: "Claude wants to read shop.example: left_click on ref_1", protected: false } }, "S20: the question rides on the progress");
  assert.equal(ffa.approval.answer({ id: ctx.id, decision: "once" }), true);
  assert.equal((await p).via, "user_once");
  await browser.storage.local.set({ acceptMcpApprovals: false });
});

test("an abort while waiting (cancel, deadline, Stop) rejects with its reason and closes the window", async () => {
  const { p, ctx } = await prompt({ permClass: "read" });
  const win = windows.created.length - 1 + 100;
  ctx.ctl.abort(Object.assign(new Error("cancelled"), { code: "cancelled" }));
  await assert.rejects(p, { code: "cancelled" });
  assert.ok(windows.removed.includes(win));
  assert.equal(ffa.approval.pending, 0);
});

test("a pause made while the window was open still refuses the approved call", async () => {
  const { p, id } = await prompt({ permClass: "read" });
  await browser.storage.local.set({ paused: true });
  assert.deepEqual(aborted.splice(0), [["*", "paused by the user"]], "every in-flight call, also of a session with no record yet");
  await page({ type: "ffa_approval_answer", req: id, decision: "once" }, sender(id));
  await assert.rejects(p, { code: "paused" });
  assert.equal(ffa.policy.check({ sid: "s1", tool: "tabs_context_mcp", member: undefined, permClass: "none" }).code, "paused");
  await browser.storage.local.set({ paused: false });
  assert.equal(ffa.policy.check({ sid: "s1", tool: "tabs_context_mcp", permClass: "none" }).ok, true);
});

test("Stop aborts that session, tells the host, and lasts until its next tabs_context_mcp", async () => {
  await browser.storage.session.set({ ffaStopped: ["s1"] });
  assert.deepEqual(aborted.splice(0), [["s1", "stopped by the user"]]);
  assert.deepEqual(sent.splice(0), [{ type: "event", name: "stop", data: { session: "s1" } }]);
  assert.equal(ffa.policy.check({ sid: "s1", tool: "find", member: true, permClass: "read", url: tab.url }).code, "paused");
  assert.equal(ffa.policy.check({ sid: "s2", tool: "find", member: true, permClass: "click", url: tab.url }).ok, true, "other sessions go on");
  assert.equal(ffa.policy.check({ sid: "s1", tool: "tabs_context_mcp", permClass: "none" }).ok, true);
  await tick();
  assert.deepEqual(store.session.ffaStopped, []);
  assert.equal(ffa.policy.check({ sid: "s1", tool: "find", member: true, permClass: "click", url: tab.url }).ok, true);
});

test("the sync check fails closed on a prompt; blocklist edits apply at once", async () => {
  const d = ffa.policy.check({ sid: "s1", tool: "find", member: true, permClass: "read", url: "https://new.example/" });
  assert.deepEqual([d.ok, d.ask, d.code], [false, true, "permission_denied"]);
  await browser.storage.local.set({ blocklist: ["*.Shop.example", "", "https://new.example/x"] });
  assert.deepEqual(ffa.policy.state().blocklist, ["shop.example", "new.example"]);
  await assert.rejects(ffa.policy.authorize(makeCtx(), { tab, member: true, permClass: "click" }), { code: "blocked_site" });
  await browser.storage.local.set({ blocklist: [] });
});

test("origin pin: origin_changed before dispatch, withheld read payloads after", async () => {
  const pin = { tabId: 7, origin: "https://shop.example" };
  await ffa.policy.pinCheck(pin);
  await ffa.policy.pinCheck(null);
  const r = { content: [{ type: "text", text: "cart contents" }] };
  assert.equal(await ffa.policy.withhold(pin, "read", r), r);
  tabUrls.set(7, "https://evil.example/");
  await assert.rejects(ffa.policy.pinCheck(pin), { code: "origin_changed" });
  assert.equal((await ffa.policy.withhold(pin, "read", r)).content[0].text,
    "this result was withheld, because the tab left the site that this call was checked on");
  assert.equal(await ffa.policy.withhold(pin, "click", r), r);
  tabUrls.set(7, "https://shop.example/cart");
  const nav = await ffa.policy.authorize(makeCtx({ tool: "navigate", args: { url: "https://shop.example/x" } }),
    { tab, member: true, permClass: "navigate", url: "about:blank" });
  assert.equal(nav.pin, null, "navigate leaves the site by design");
});
