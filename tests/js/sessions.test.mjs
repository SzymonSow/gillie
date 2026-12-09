import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// The real sessions module over an in-memory tabs/tabGroups/windows fake.
const require = createRequire(import.meta.url);
const EXT = "moz-extension://u/";
let tabs, groups, windows, local, badge, onMessage, nextId, created, removedWindows, winRemoved;

function reset() {
  nextId = 100;
  windows = [{ id: 1, incognito: false, type: "normal" }, { id: 2, incognito: true, type: "normal" }];
  tabs = [];
  groups = [];
  local = { instanceId: "abc", label: "work" };
  badge = "";
  created = [];
  removedWindows = [];
  winRemoved = new Set();
}
reset();

const addTab = (p) => {
  const t = { id: nextId++, windowId: 1, groupId: -1, url: "about:blank", title: "", incognito: false, active: false, ...p };
  tabs.push(t);
  return t;
};
const addGroup = (p) => {
  const g = { id: nextId++, windowId: 1, title: "", color: "grey", ...p };
  groups.push(g);
  return g;
};
const dropEmptyGroups = () => (groups = groups.filter((g) => tabs.some((t) => t.groupId === g.id)));

globalThis.browser = {
  runtime: { id: "ffa", getURL: (p) => EXT + p, onMessage: { addListener: (fn) => (onMessage = fn) } },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async (k) => ({ [k]: local[k] }) },
  },
  action: { getBadgeText: async () => badge, setBadgeText: async ({ text }) => (badge = text) },
  windows: {
    getLastFocused: async () => windows[1],
    getAll: async () => windows,
    create: async (p) => {
      const w = { id: nextId++, incognito: !!p.incognito, type: p.type ?? "normal" };
      windows.push(w);
      created.push(p);
      return w;
    },
    remove: async (id) => removedWindows.push(id),
    onRemoved: { addListener: (fn) => winRemoved.add(fn), removeListener: (fn) => winRemoved.delete(fn) },
  },
  tabs: {
    get: async (id) => {
      const t = tabs.find((t) => t.id === id);
      if (!t) throw new Error(`Invalid tab ID: ${id}`);
      return { ...t };
    },
    query: async (q) =>
      tabs.filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (!q.windowType || windows.find((w) => w.id === t.windowId)?.type === q.windowType)),
    create: async (p) => {
      // the AMO review asks for no permission that is not needed: without "cookies" a cookieStoreId throws
      if (p.cookieStoreId) throw new Error(`No permission for cookieStoreId: ${p.cookieStoreId}`);
      created.push(p);
      return addTab({ windowId: p.windowId, url: p.url, cookieStoreId: p.cookieStoreId ?? "firefox-default" });
    },
    remove: async (ids) => {
      ids = [].concat(ids);
      tabs = tabs.filter((t) => !ids.includes(t.id));
      dropEmptyGroups();
    },
    group: async ({ tabIds, groupId }) => {
      const t0 = tabs.find((t) => t.id === tabIds[0]);
      const g = groupId != null ? groups.find((g) => g.id === groupId) : addGroup({ windowId: t0.windowId });
      for (const t of tabs) if (tabIds.includes(t.id)) Object.assign(t, { groupId: g.id, windowId: g.windowId });
      dropEmptyGroups();
      return g.id;
    },
    ungroup: async (ids) => {
      for (const t of tabs) if ([].concat(ids).includes(t.id)) t.groupId = -1;
      dropEmptyGroups();
    },
  },
  tabGroups: {
    get: async (id) => {
      const g = groups.find((g) => g.id === id);
      if (!g) throw new Error("no group");
      return { ...g };
    },
    query: async () => groups.map((g) => ({ ...g })),
    update: async (id, p) => Object.assign(groups.find((g) => g.id === id), p),
  },
};

require("../../extension/shared/sanitize.js");
const ffa = globalThis.__ffa;
require("../../extension/background/dispatch.js");
// policy.js has its own tests; this stub keeps the decision visible to the assertions below
const authorized = [];
ffa.policy = {
  allowedUrl: (u) => u === "about:blank" || /^(https?|file):/.test(u),
  blocked: (u) => (/^https:\/\/bank\.example\//.test(u) ? "bank.example" : null),
  check: ({ session }) => (session?.paused ? { ok: false, code: "paused", message: "paused" } : { ok: true }),
  authorize: async (ctx, input) => {
    authorized.push(input);
    if (input.member === false) throw ffa.dispatch.err("not_in_group", "Must be a tab in the current group. Use tabs_context_mcp first");
    return { origin: "o", pin: null };
  },
  // the real badge() shows "?" while a switch waits, else the session count ("2" in the switch test)
  badge: () => (badge = ffa.sessions.switching() ? "?" : "2"),
};
const injected = [];
ffa.listeners = { sync: async () => {}, injectAgent: async (tabId, frameId) => injected.push([tabId, frameId]) };
ffa.queue = { isUnresponsive: () => false };
ffa.instanceId = async () => local.instanceId;
require("../../extension/background/sessions.js");
const S = ffa.sessions;
const H = ffa.handlers;

const ctxFor = (session, args = {}, ms = 60000) => {
  const seen = [];
  return {
    session, args, seen, deadline: Date.now() + ms,
    start() {}, check() {}, race: (p) => p,
    progress: (kind, message, extend_ms) => seen.push({ kind, message, extend_ms }),
  };
};
const pickSender = (req) => ({ id: "ffa", url: `${EXT}pages/pick-tab.html?req=${req}`, tab: { id: 1 } });
const popupSender = { id: "ffa", url: `${EXT}pages/popup.html` };
const tick = () => new Promise((r) => setTimeout(r, 0));
async function pickReq() {
  for (let i = 0; i < 50 && !created.some((p) => p.type === "popup"); i++) await tick();
  const p = created.find((p) => p.type === "popup");
  assert.ok(p, "pick window opened");
  assert.equal(p.focused, false, "the pick window does not take focus");
  return new URL(p.url).searchParams.get("req");
}
const err = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  assert.fail("expected a rejection");
};

beforeEach(async () => {
  reset();
  ffa.testConfig = null;
  for (const sid of Object.keys(S.all())) delete S.all()[sid];
  injected.length = 0;
  authorized.length = 0;
});

test("createIfEmpty: non-private window, default container, titled orange group", async () => {
  const s = await S.create("aaaa1111");
  const tab = tabs.find((t) => t.groupId === s.groupId);
  assert.equal(tab.windowId, 1, "the private last-focused window is skipped");
  assert.equal(tab.cookieStoreId, "firefox-default");
  assert.deepEqual(groups.find((g) => g.id === s.groupId), { id: s.groupId, windowId: 1, title: "Gillie·aaaa", color: "orange" });
});

test("a focused popup window (approval, picker) never holds the group", async () => {
  // Firefox ignores windowTypes in getLastFocused, and this fake ignores it in getAll too
  windows = [{ id: 1, incognito: false, type: "normal" }, { id: 3, incognito: false, type: "popup" }];
  const s = await S.create("dddd4444");
  assert.equal(s.windowId, 1);
  windows = [{ id: 3, incognito: false, type: "popup" }];
  const t = await S.create("eeee5555");
  assert.equal(windows.find((w) => w.id === t.windowId).type, "normal", "a new normal window when only popups are open");
});

test("every normal window private: a new non-private window holds the group", async () => {
  windows = [{ id: 2, incognito: true, type: "normal" }];
  const s = await S.create("cccc3333");
  const w = windows.find((w) => w.id === s.windowId);
  assert.equal(w.incognito, false);
  assert.equal(created[0].focused, false);
});

test("orphan sweep closes blank-only Gillie groups, ungroups the rest, leaves mapped and user groups alone", async () => {
  const blank = addGroup({ title: "Gillie·dead" });
  addTab({ groupId: blank.id });
  addTab({ groupId: blank.id });
  const used = addGroup({ title: "Gillie·beef" });
  const kept = addTab({ groupId: used.id, url: "https://example.com/" });
  addTab({ groupId: used.id });
  const user = addGroup({ title: "Shopping" });
  const userBlank = addTab({ groupId: user.id });
  const live = await S.create("dddd4444");

  await S.sweepOrphans();
  assert.deepEqual(groups.map((g) => g.id).sort(), [user.id, live.groupId].sort());
  assert.ok(tabs.some((t) => t.id === kept.id && t.groupId === -1), "a used orphan tab is kept, ungrouped");
  assert.equal(tabs.filter((t) => t.groupId === -1).length, 2, "both tabs of the used orphan are kept");
  assert.ok(tabs.some((t) => t.id === userBlank.id && t.groupId === user.id));
});

test("createIfEmpty also sweeps orphans", async () => {
  const g = addGroup({ title: "Gillie·old0" });
  addTab({ groupId: g.id });
  await S.create("eeee5555");
  assert.ok(!groups.some((x) => x.id === g.id));
});

test("session_end: shared tabs go back to the user, a blank-only group closes", async () => {
  const s = await S.create("ffff6666");
  const mine = addTab({ url: "https://user.example/", title: "Mine" });
  await S.adopt("ffff6666", mine.id);
  await S.end("ffff6666");
  assert.equal(S.get("ffff6666"), null);
  assert.deepEqual(groups, []);
  assert.deepEqual(tabs.map((t) => [t.id, t.groupId]), [[mine.id, -1]]);
  void s;
});

test("session_end leaves a group with agent work in it", async () => {
  const s = await S.create("abab7777");
  tabs.find((t) => t.groupId === s.groupId).url = "https://site/";
  await S.end("abab7777");
  assert.equal(groups.length, 1);
});

test("request_user_tab: the picker lists only shareable tabs, a click adopts the tab into the group", async () => {
  const s = await S.create("1234abcd");
  const want = addTab({ url: "https://mail.example/inbox", title: "Inbox" });
  addTab({ url: "about:addons", title: "Add-ons" });
  addTab({ url: "https://private.example/", incognito: true, windowId: 2 });
  addTab({ url: "about:blank" });
  const call = H.request_user_tab(ctxFor("1234abcd", { hint: "mail" }));
  const req = await pickReq();

  assert.equal(onMessage({ type: "ffa_pick_list", req }, { id: "ffa", url: "https://evil.example/" }), undefined, "web pages are ignored");
  assert.equal(onMessage({ type: "ffa_pick_list", req }, pickSender("other")), undefined, "another picker's req is ignored");
  const list = await onMessage({ type: "ffa_pick_list", req }, pickSender(req));
  assert.equal(list.hint, "mail");
  assert.deepEqual(list.tabs, [{ id: want.id, title: "Inbox", url: "https://mail.example/inbox" }]);

  assert.equal(await onMessage({ type: "ffa_pick", req, tabId: want.id }, pickSender(req)), true);
  const r = await call;
  assert.match(r.content[0].text, new RegExp(`^Tab ${want.id} shared by the user: "Inbox" \\(https://mail\\.example/inbox\\)`));
  assert.match(r.content[0].text, /Tab Context:/);
  assert.equal(tabs.find((t) => t.id === want.id).groupId, s.groupId);
  assert.ok(S.get("1234abcd").adopted.includes(want.id));
  assert.deepEqual(injected, [[want.id, 0]]);
  assert.equal(winRemoved.size, 0, "the window listener is removed");
  assert.equal(removedWindows.length, 1, "the picker window is closed");
});

test("request_user_tab without a group starts one around the shared tab", async () => {
  const want = addTab({ url: "https://a.example/", title: "A" });
  const call = H.request_user_tab(ctxFor("5678abcd"));
  const req = await pickReq();
  await onMessage({ type: "ffa_pick", req, tabId: want.id }, pickSender(req));
  await call;
  const s = S.get("5678abcd");
  assert.equal(tabs.find((t) => t.id === want.id).groupId, s.groupId);
  assert.equal(groups.find((g) => g.id === s.groupId).title, "Gillie·5678");
});

test("Tab Context hides the title and address of a tab on a blocked site", async () => {
  const s = await S.create("bbbb0000");
  const t = addTab({ url: "https://bank.example/acct", title: "My account 1234", groupId: s.groupId });
  const text = await S.tabContext("bbbb0000", null);
  assert.match(text, new RegExp(`tabId ${t.id}: \\(a site blocked in Gillie settings: bank\\.example\\)`));
  assert.doesNotMatch(text, /My account|bank\.example\/acct/);
});

test("request_user_tab: decline, closed window and timeout give permission_denied", async () => {
  addTab({ url: "https://a.example/" });
  let call = H.request_user_tab(ctxFor("9999aaaa"));
  let req = await pickReq();
  await onMessage({ type: "ffa_pick", req, tabId: null }, pickSender(req));
  let e = await err(call);
  assert.equal(e.code, "permission_denied");
  assert.match(e.message, /declined/);

  created = [];
  call = H.request_user_tab(ctxFor("9999aaaa"));
  req = await pickReq();
  const winId = windows.at(-1).id;
  for (const fn of winRemoved) fn(winId);
  e = await err(call);
  assert.equal(e.code, "permission_denied");
  assert.match(e.message, /closed the tab picker/);

  created = [];
  ffa.testConfig = { approval_timeout_ms: 20 };
  call = H.request_user_tab(ctxFor("9999aaaa"));
  e = await err(call);
  assert.equal(e.code, "permission_denied");
  assert.match(e.message, /did not pick a tab within/);
  assert.equal(onMessage({ type: "ffa_pick_list", req }, pickSender(req)), undefined, "an answered request is forgotten");
});

test("request_user_tab refuses a tab another session already uses", async () => {
  const other = await S.create("0000bbbb");
  const theirs = tabs.find((t) => t.groupId === other.groupId);
  theirs.url = "https://theirs.example/";
  const call = H.request_user_tab(ctxFor("1111cccc"));
  const req = await pickReq();
  await onMessage({ type: "ffa_pick", req, tabId: theirs.id }, pickSender(req));
  assert.equal((await err(call)).code, "permission_denied");
});

test("request_user_tab progress extends the deadline and names the window", async () => {
  ffa.testConfig = { approval_timeout_ms: 20 };
  const ctx = ctxFor("2222dddd");
  await err(H.request_user_tab(ctx));
  assert.equal(ctx.seen[0].kind, "approval");
  assert.match(ctx.seen[0].message, /Gillie: share a tab/);
  assert.ok(ctx.seen[0].extend_ms > 20);
});

test("shortcuts: list in the CiC shape, execute by id or command", async () => {
  local.shortcuts = [
    { id: "s1", command: "/summarize", description: "Sum it up", prompt: "Summarize the page." },
    { id: "s2", command: "triage", prompt: "Triage my inbox." },
    { id: 3, command: "bad", prompt: "x" },
  ];
  const list = JSON.parse((await H.shortcuts_list(ctxFor("x"))).content[0].text);
  assert.deepEqual(list, [
    { id: "s1", command: "summarize", description: "Sum it up", isWorkflow: false },
    { id: "s2", command: "triage", description: "", isWorkflow: false },
  ]);
  assert.equal((await H.shortcuts_execute(ctxFor("x", { shortcutId: "s2" }))).content[0].text, "Triage my inbox.");
  assert.equal((await H.shortcuts_execute(ctxFor("x", { command: "summarize" }))).content[0].text, "Summarize the page.");
  assert.equal((await H.shortcuts_execute(ctxFor("x", { command: "/summarize" }))).content[0].text, "Summarize the page.");
  const e = await err(H.shortcuts_execute(ctxFor("x", { shortcutId: "nope" })));
  assert.equal(e.code, "bad_args");
  assert.match(e.message, /Shortcut not found: nope/);
  assert.equal((await err(H.shortcuts_execute(ctxFor("x")))).code, "bad_args");
  local.shortcuts = undefined;
  assert.equal((await H.shortcuts_list(ctxFor("x"))).content[0].text, "[]");
});

test("switch_browser: a deviceId must be this browser; without one the popup confirms", async () => {
  const r = await H.switch_browser(ctxFor("x", { deviceId: "abc" }));
  assert.equal(r.meta.instanceId, "abc");
  assert.match(r.content[0].text, /"work"/);
  assert.equal((await err(H.switch_browser(ctxFor("x", { deviceId: "zzz" })))).code, "bad_args");

  badge = "2";
  const call = H.switch_browser(ctxFor("x"));
  for (let i = 0; i < 20 && badge !== "?"; i++) await tick();
  assert.equal(badge, "?");
  assert.equal(await onMessage({ type: "ffa_switch_pending" }, popupSender), true);
  assert.equal(onMessage({ type: "ffa_switch_confirm" }, { id: "ffa", url: "https://evil/" }), undefined);
  assert.equal(await onMessage({ type: "ffa_switch_confirm" }, popupSender), true);
  assert.equal((await call).meta.instanceId, "abc");
  await tick();
  assert.equal(badge, "2", "the badge is restored");

  ffa.testConfig = { approval_timeout_ms: 20 };
  assert.equal((await err(H.switch_browser(ctxFor("x")))).code, "permission_denied");
  assert.equal(await onMessage({ type: "ffa_switch_pending" }, popupSender), false);
});

test("browser listing and pinning are local to gillie mcp", async () => {
  assert.equal((await err(Promise.resolve().then(() => H.list_connected_browsers({ tool: "list_connected_browsers" })))).code, "unsupported");
});

test("agentTab runs policy.authorize with membership and keeps its result on the tab", async () => {
  const s = await S.create("3333eeee");
  const id = tabs.find((t) => t.groupId === s.groupId).id;
  const tab = await S.agentTab(ctxFor("3333eeee"), id, { permClass: "read" });
  assert.deepEqual(tab.auth, { origin: "o", pin: null });
  assert.equal(authorized[0].member, true);
  assert.equal(authorized[0].permClass, "read");
  assert.equal(authorized[0].url, undefined, "undefined url = the tab's URL inside authorize");
  const user = addTab({ url: "https://u/" });
  assert.equal((await err(S.agentTab(ctxFor("3333eeee"), user.id, { permClass: "read" }))).code, "not_in_group");
  assert.equal((await err(S.agentTab(ctxFor("3333eeee"), 424242))).code, "no_such_tab");
});

test("request_user_tab honours pause", async () => {
  (await S.create("4444ffff")).paused = true;
  assert.equal((await err(H.request_user_tab(ctxFor("4444ffff")))).code, "paused");
  assert.ok(!created.some((p) => p.type === "popup"));
});

test("session_end while createIfEmpty or a tab share is in flight does not bring the session back", async () => {
  const p = S.create("dead0001");
  await S.end("dead0001");
  assert.equal((await err(p)).code, "cancelled");
  assert.equal(S.get("dead0001"), null);
  assert.deepEqual(groups, []);
  assert.deepEqual(tabs, []);

  const user = addTab({ url: "https://shop.example/", title: "Shop" });
  const a = S.adopt("dead0002", user.id);
  await S.end("dead0002");
  assert.equal((await err(a)).code, "cancelled");
  assert.equal(S.get("dead0002"), null);
  assert.equal(tabs.find((t) => t.id === user.id).groupId, -1, "the shared tab goes back to the user");
  assert.deepEqual(groups, []);

  await S.create("dead0001");
  assert.ok(S.get("dead0001"), "a session that reconnects after its end can start again");
});

test("request_user_tab: a pause while the picker is open refuses the pick", async () => {
  const user = addTab({ url: "https://shop.example/", title: "Shop" });
  const check = ffa.policy.check;
  let paused = false;
  ffa.policy.check = () => (paused ? { ok: false, code: "paused", message: "paused" } : { ok: true });
  try {
    const p = H.request_user_tab(ctxFor("fresh001"));
    const r = await pickReq();
    paused = true;
    await onMessage({ type: "ffa_pick", req: r, tabId: user.id }, pickSender(r));
    assert.equal((await err(p)).code, "paused");
    assert.equal(S.get("fresh001"), null);
    assert.equal(tabs.find((t) => t.id === user.id).groupId, -1);
  } finally {
    ffa.policy.check = check;
  }
});
