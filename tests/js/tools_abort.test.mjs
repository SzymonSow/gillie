import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

// The real dispatch, queue, tools and batch modules with browser stubs: what happens after a call was already answered.
const require = createRequire(import.meta.url);
const toolsJson = JSON.parse(readFileSync(new URL("../../extension/tools.json", import.meta.url), "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
const ev = () => ({ addListener() {}, removeListener() {} });
globalThis.browser = {
  runtime: { getURL: (p) => p },
  storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({ jsEnabled: true }) } },
  webNavigation: Object.fromEntries(
    ["onCommitted", "onDOMContentLoaded", "onCompleted", "onReferenceFragmentUpdated", "onHistoryStateUpdated", "onErrorOccurred", "onBeforeNavigate"].map((k) => [k, ev()]),
  ),
  tabs: { update: async (id, p) => log.push(`tabs.update ${id} ${p.url}`), get: async (id) => ({ id, url: "https://a/" }) },
  scripting: {
    executeScript: async ({ args }) => {
      if (args?.[0]?.op) return [{ result: { ok: true, text: `did ${args[0].op}` } }];
      log.push(`page code ${args?.[0]?.[0]?.[1] ?? "?"}`);
      return [{ result: { ok: '"1"' } }];
    },
  },
  permissions: { contains: async () => false },
};
globalThis.fetch = async () => ({ json: async () => toolsJson });
require("../../extension/shared/sanitize.js");
const ffa = globalThis.__ffa;
const { createDispatcher } = require("../../extension/background/dispatch.js");
require("../../extension/background/queue.js");
require("../../extension/shared/batch.js");
require("../../extension/shared/refs.js");
ffa.dispatch.toolMeta.load(toolsJson);
ffa.sessions = { agentTab: async (ctx, id) => ({ id, url: "https://a/", auth: { pin: null, approved: "none" } }), withContext: async (s, t, r) => r };
ffa.policy = { pinCheck: async () => {}, authorize: async () => ({ pin: null, approved: "none" }) };
ffa.gif = { recording: () => false };
ffa.listeners = { holdOrigin: async () => () => {} };
ffa.capture = { frameOf: () => null };
ffa.dialogs = {
  beforeNavigate: () => sleep(300),
  check: () => sleep(300),
  notes: async () => [],
  restoreBeforeunload: async () => {},
};
require("../../extension/background/tools.js");
require("../../extension/background/batch.js");

function dispatcher() {
  const sent = [];
  const d = createDispatcher({ send: (m) => sent.push({ ...m, at: log.length }), handlers: ffa.handlers, log: { warn() {} } });
  return { d, sent };
}

test("a navigate or javascript_tool cancelled during its pre-checks never navigates or runs code afterwards", async () => {
  log.length = 0;
  const { d, sent } = dispatcher();
  d.call({ id: "s:1", session: "s", tool: "navigate", args: { tabId: 5, url: "https://b/" }, deadline_ms: Date.now() + 30000 });
  d.call({ id: "s:2", session: "s", tool: "javascript_tool", args: { tabId: 6, action: "javascript_exec", text: "1" }, deadline_ms: Date.now() + 30000 });
  await sleep(50);
  d.cancel("s:1");
  d.cancel("s:2");
  await sleep(600);
  assert.deepEqual(sent.map((m) => [m.id, m.error?.code]), [["s:1", "cancelled"], ["s:2", "cancelled"]]);
  assert.deepEqual(log, [], "nothing ran after the cancel was answered");
});

test("a browser_batch that hits its deadline still names the failing item, what completed and the partial outputs", async () => {
  log.length = 0;
  const { d, sent } = dispatcher();
  const computer = ffa.handlers.computer;
  after(() => (ffa.handlers.computer = computer));
  ffa.handlers.computer = async (ctx) => {
    ctx.start();
    if (ctx.args.n === 1) await ctx.race(new Promise(() => {}));
    return { content: [{ type: "text", text: `clicked ${ctx.args.n}` }] };
  };
  const item = (n) => ({ name: "computer", input: { action: "left_click", tabId: 5, coordinate: [1, 1], n } });
  d.call({ id: "s:3", session: "s", tool: "browser_batch", args: { actions: [item(0), item(1), item(2)] }, deadline_ms: Date.now() + 150 });
  await sleep(300);
  assert.equal(sent.length, 1);
  const [r] = sent;
  assert.equal(r.error.code, "timeout");
  assert.match(r.error.message, /^actions\[1\] \(computer:left_click\) failed: timed out after \d+ ms; the action may or may not have run[^\n]* \(1 completed, 1 remaining\)\n\n\[computer:left_click\] clicked 0$/);
});

test("computer scroll_to waits in the per-tab queue (it scrolls the page); computer wait does not", async () => {
  const { d, sent } = dispatcher();
  let release;
  const holder = { signal: new AbortController().signal, check() {}, start() {} };
  const held = ffa.queue.run(7, holder, () => new Promise((r) => (release = r)));
  const call = (id, tool, args) => d.call({ id, session: "s", tool, args: { tabId: 7, ...args }, deadline_ms: Date.now() + 10000 });
  call("s:4", "computer", { action: "scroll_to", ref: "ref_1" });
  call("s:5", "computer", { action: "wait", duration: 0 });
  await sleep(500);
  assert.deepEqual(sent.map((m) => m.id), ["s:5"], `only the wait ran while another action held the tab: ${JSON.stringify(sent)}`);
  release();
  await held;
  await sleep(500);
  assert.deepEqual(sent.map((m) => [m.id, m.ok]), [["s:5", true], ["s:4", true]]);
});

test("queue.run's before step runs in the call's turn, before the call counts as started; its failure frees the turn", async () => {
  const ctx = () => {
    const c = { signal: new AbortController().signal, started: false, check() {}, start() { c.started = true; } };
    return c;
  };
  const a = ctx();
  const seen = [];
  await assert.rejects(ffa.queue.run(8, a, async () => seen.push("ran"), async () => {
    seen.push(`before started=${a.started}`);
    throw new Error("denied");
  }), /denied/);
  const b = ctx();
  assert.equal(await ffa.queue.run(8, b, async () => "next", async () => seen.push(`before started=${b.started}`)), "next");
  assert.deepEqual(seen, ["before started=false", "before started=false"]);
  assert.equal(a.started, false, "a denied call never started");
});
