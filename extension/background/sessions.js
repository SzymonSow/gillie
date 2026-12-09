(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  let state = { sessions: Object.create(null) };
  const creating = new Map();
  // bumped by end(): a create or adopt that awaited across a session_end must not bring the session back
  const epochs = new Map();
  const epoch = (sid) => epochs.get(sid) ?? 0;
  const ENDED = "the session ended while this call was running; nothing was kept";

  const title = (sid) => `Gillie·${sid.slice(0, 4)}`;
  const save = () => browser.storage.session.set({ ffaSessions: state.sessions });
  const all = () => state.sessions;
  const get = (sid) => state.sessions[sid] ?? null;

  async function load() {
    const { ffaSessions } = await browser.storage.session.get("ffaSessions");
    state = { sessions: Object.assign(Object.create(null), ffaSessions) };
  }

  const esc = (s) => ffa.sanitize.escapeTitleUrl(s);

  async function retitle(sid, groupId) {
    for (let i = 0; i < 2; i++) {
      try {
        await browser.tabGroups.update(groupId, { title: title(sid), color: "orange" });
        return true;
      } catch (e) {
        console.warn("Gillie: tabGroups.update failed", e?.message);
      }
    }
    return false;
  }

  // Returns the session record with a live group, repairing an untitled group left by a failed update (S13).
  async function groupFor(sid) {
    const s = get(sid);
    if (!s || s.groupId == null) return null;
    let g;
    try {
      g = await browser.tabGroups.get(s.groupId);
    } catch {
      s.groupId = null;
      await save();
      return null;
    }
    if (g.title !== title(sid) || g.color !== "orange") await retitle(sid, s.groupId);
    s.windowId = g.windowId;
    return s;
  }

  // Firefox ignores windowTypes in getLastFocused, so a focused approval or picker popup would win without the type check
  const usable = (w) => w && w.type === "normal" && !w.incognito;
  async function pickWindow() {
    const last = await browser.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    if (usable(last)) return last.id;
    const w = (await browser.windows.getAll({ windowTypes: ["normal"] })).find(usable);
    return w ? w.id : (await browser.windows.create({ focused: false, incognito: false })).id;
  }

  async function createGroup(sid) {
    const e = epoch(sid);
    const windowId = await pickWindow();
    const props = { active: false, url: "about:blank", windowId };
    // no cookieStoreId: tabs.create without it already opens in the default container, whatever the focused tab uses
    const tab = await browser.tabs.create(props);
    let groupId;
    try {
      groupId = await browser.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
    } catch (e) {
      await browser.tabs.remove(tab.id).catch(() => {});
      throw err("internal", `could not create the tab group: ${e?.message}`);
    }
    if (epoch(sid) !== e) {
      await browser.tabs.remove(tab.id).catch(() => {});
      throw err("cancelled", ENDED);
    }
    // persisted before the title update, so a failure there leaves a recorded, repairable group instead of an orphan
    const s = (state.sessions[sid] ??= { adopted: [], paused: false });
    Object.assign(s, { groupId, windowId });
    await save();
    await retitle(sid, groupId);
    await ffa.listeners.sync();
    await sweepOrphans();
    return s;
  }

  // ARCHITECTURE §4: restored or abandoned Gillie groups no session maps to are closed (only about:blank) or ungrouped
  async function sweepOrphans() {
    for (const g of await browser.tabGroups.query({}).catch(() => [])) {
      if (!g.title?.startsWith("Gillie·")) continue;
      // read after the query: a group titled by then was mapped before its title was set (createGroup)
      if (Object.values(state.sessions).some((s) => s.groupId === g.id)) continue;
      const tabs = await browser.tabs.query({ groupId: g.id }).catch(() => []);
      if (!tabs.length) continue;
      const ids = tabs.map((t) => t.id);
      await (tabs.every((t) => t.url === "about:blank") ? browser.tabs.remove(ids) : browser.tabs.ungroup(ids)).catch((e) =>
        console.warn("Gillie: orphan group cleanup failed", e?.message),
      );
    }
  }

  function create(sid) {
    let p = creating.get(sid);
    if (!p) {
      p = createGroup(sid).finally(() => creating.delete(sid));
      creating.set(sid, p);
    }
    return p;
  }

  async function tabsOf(sid) {
    const s = get(sid);
    if (!s) return [];
    const grouped = s.groupId != null ? await browser.tabs.query({ groupId: s.groupId }).catch(() => []) : [];
    const extra = await Promise.all(
      s.adopted.filter((id) => !grouped.some((t) => t.id === id)).map((id) => browser.tabs.get(id).catch(() => null)),
    );
    return [...grouped, ...extra.filter(Boolean)];
  }

  const isMember = (s, tab) => !!s && ((s.groupId != null && tab.groupId === s.groupId) || s.adopted.includes(tab.id));

  // Resolves a tab for a call and runs policy.authorize (check plus approval window) on it; the result rides on tab.auth
  // for the origin pin. url: undefined = the tab's URL, null = skip the scheme rule.
  async function agentTab(ctx, tabId, { permClass = null, url, allowUnloaded = false, allowUnresponsive = false } = {}) {
    if (!Number.isInteger(tabId)) throw err("bad_args", "tabId must be an integer; use tabs_context_mcp to list the session's tabs");
    let tab;
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      throw err("no_such_tab", `No tab with id: ${tabId}`);
    }
    tab.auth = await ffa.policy.authorize(ctx, { tab, member: isMember(get(ctx.session), tab), permClass, url });
    if (!allowUnloaded && tab.discarded)
      throw err("tab_unloaded", `tab ${tabId} was unloaded by Firefox to save memory; navigate it again to reload`);
    if (!allowUnresponsive && ffa.queue.isUnresponsive(tabId)) throw ffa.queue.unresponsiveErr(tabId);
    return tab;
  }

  async function tabContext(sid, tabId) {
    // a link or redirect can still land on a blocked site; its title and address stay out of results
    const lines = (await tabsOf(sid)).map((t) => {
      const p = ffa.policy.blocked(t.url);
      return p ? `  • tabId ${t.id}: (a site blocked in Gillie settings: ${p})` : `  • tabId ${t.id}: "${esc(t.title)}" ("${esc(t.url)}")`;
    });
    return `\n\nTab Context:${tabId != null ? `\n- Executed on tabId: ${tabId}` : ""}\n- Available tabs:\n${lines.join("\n")}`;
  }

  async function withContext(sid, tabId, r) {
    const content = [...(r.content ?? [])];
    const suffix = await tabContext(sid, tabId);
    const i = content.findIndex((c) => c?.type === "text");
    if (i < 0) content.unshift({ type: "text", text: suffix.trimStart() });
    else content[i] = { ...content[i], text: content[i].text + suffix };
    return { ...r, content, meta: { ...r.meta, tabId } };
  }

  async function end(sid) {
    epochs.set(sid, epoch(sid) + 1);
    const s = get(sid);
    if (!s) return;
    delete state.sessions[sid];
    await save();
    if (s.groupId != null) {
      let tabs = await browser.tabs.query({ groupId: s.groupId }).catch(() => []);
      // a shared tab goes back to the user; the agent's own tabs stay for the user to inspect (CiC exit behaviour)
      const shared = tabs.filter((t) => s.adopted.includes(t.id)).map((t) => t.id);
      if (shared.length) await browser.tabs.ungroup(shared).catch(() => {});
      tabs = tabs.filter((t) => !shared.includes(t.id));
      if (tabs.length && tabs.every((t) => t.url === "about:blank")) await browser.tabs.remove(tabs.map((t) => t.id)).catch(() => {});
    }
    await ffa.listeners.sync();
  }

  async function groupRemoved(groupId) {
    let changed = false;
    for (const s of Object.values(state.sessions)) if (s.groupId === groupId) (s.groupId = null), (changed = true);
    if (changed) await save();
  }

  async function tabRemoved(tabId) {
    let changed = false;
    for (const s of Object.values(state.sessions)) {
      const i = s.adopted.indexOf(tabId);
      if (i >= 0) s.adopted.splice(i, 1), (changed = true);
    }
    if (changed) await save();
  }

  async function release(sid, tabId) {
    const s = get(sid);
    s.adopted = s.adopted.filter((id) => id !== tabId);
    await save();
  }

  const text = (t) => ({ content: [{ type: "text", text: t }] });
  const PICK_URL = browser.runtime.getURL("pages/pick-tab.html");
  const POPUP_URL = browser.runtime.getURL("pages/popup.html");
  const PICK_TITLE = "Gillie: share a tab";
  const picks = new Map();

  const shareable = (t) =>
    !t.incognito && t.url !== "about:blank" && ffa.policy.allowedUrl(t.url) && !Object.values(state.sessions).some((s) => isMember(s, t));

  // the user's click (pick-tab.js, isTrusted) is the consent; the tab joins the session group, or starts one in its own window
  async function adopt(sid, tabId) {
    const e = epoch(sid);
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab || !shareable(tab)) throw err("permission_denied", `tab ${tabId} can no longer be shared (closed, private, restricted or already shared)`);
    if (epoch(sid) !== e) throw err("cancelled", ENDED);
    const s = (state.sessions[sid] ??= { adopted: [], paused: false });
    s.adopted.push(tab.id);
    await save();
    const live = await groupFor(sid);
    // membership comes from s.adopted, so a tab that cannot be grouped (pinned) is still shared
    const groupId = await browser.tabs.group({ tabIds: [tab.id], ...(live && { groupId: s.groupId }) })
      .catch((e) => console.warn("Gillie: grouping a shared tab failed", e?.message));
    if (epoch(sid) !== e) {
      await browser.tabs.ungroup(tab.id).catch(() => {});
      throw err("cancelled", ENDED);
    }
    if (!live && groupId != null) {
      Object.assign(s, { groupId, windowId: tab.windowId });
      await save();
      await retitle(sid, groupId);
    }
    await ffa.listeners.sync();
    await ffa.listeners.injectAgent(tab.id, 0).catch(() => {});
    return browser.tabs.get(tab.id);
  }

  async function requestUserTab(ctx) {
    const { hint = "" } = ctx.args;
    if (typeof hint !== "string") throw err("bad_args", "hint must be a string");
    const d = ffa.policy.check({ sid: ctx.session, tool: ctx.tool, session: get(ctx.session) });
    if (!d.ok) throw err(d.code, d.message);
    const wait = ffa.testConfig?.approval_timeout_ms ?? 120000;
    const req = crypto.getRandomValues(new Uint8Array(16)).toHex();
    let done;
    const answer = new Promise((r) => (done = r));
    const p = { hint: hint.slice(0, 200), done, windowId: null };
    const closed = (id) => id === p.windowId && done("the user closed the tab picker without sharing a tab");
    picks.set(req, p);
    browser.windows.onRemoved.addListener(closed);
    const timer = setTimeout(() => done(`the user did not pick a tab within ${Math.round(wait / 1000)} s`), wait);
    try {
      ctx.start();
      p.windowId = (await browser.windows.create({ type: "popup", url: `${PICK_URL}?req=${req}`, width: 520, height: 600, focused: false })).id;
      ctx.progress("approval", `waiting for the user to pick a tab in the Firefox window "${PICK_TITLE}"`, wait + 5000);
      const r = await ctx.race(answer);
      if (typeof r !== "number") throw err("permission_denied", `Permission denied: no tab was shared (${r}). Do not attempt to work around this.`);
      // a Pause or Stop while the picker was open still counts
      const d2 = ffa.policy.check({ sid: ctx.session, tool: ctx.tool, session: get(ctx.session) });
      if (!d2.ok) throw err(d2.code, d2.message);
      const tab = await adopt(ctx.session, r);
      return withContext(ctx.session, tab.id, text(`Tab ${tab.id} shared by the user: "${esc(tab.title)}" (${esc(tab.url)})`));
    } finally {
      clearTimeout(timer);
      picks.delete(req);
      browser.windows.onRemoved.removeListener(closed);
      if (p.windowId != null) browser.windows.remove(p.windowId).catch(() => {});
    }
  }

  const switchWaiters = new Set();

  async function switchBrowser(ctx) {
    const { deviceId } = ctx.args;
    const self = await ffa.instanceId();
    const { label = "default" } = await browser.storage.local.get("label");
    const ok = () => ({ ...text(`Switched to browser "${label}" (deviceId ${self})`), meta: { instanceId: self } });
    if (deviceId !== undefined) {
      if (deviceId !== self) throw err("bad_args", `deviceId ${deviceId} is not this browser; use list_connected_browsers`);
      return ok();
    }
    ctx.start();
    const wait = Math.min(ffa.testConfig?.approval_timeout_ms ?? 60000, ctx.deadline - Date.now() - 1000);
    let done;
    const answer = new Promise((r) => (done = r));
    const timer = setTimeout(() => done(false), wait);
    switchWaiters.add(done);
    ffa.policy.badge();
    try {
      ctx.progress("approval", 'waiting for the user to confirm in the Gillie toolbar popup of the browser to use', 0);
      if (!(await ctx.race(answer))) throw err("permission_denied", "The user did not confirm switching to this browser. Do not attempt to work around this.");
      return ok();
    } finally {
      clearTimeout(timer);
      switchWaiters.delete(done);
      ffa.policy.badge();
    }
  }

  async function storedShortcuts() {
    const { shortcuts } = await browser.storage.local.get("shortcuts");
    return (Array.isArray(shortcuts) ? shortcuts : [])
      .filter((x) => x && typeof x.id === "string" && typeof x.command === "string" && typeof x.prompt === "string")
      .map((x) => ({ ...x, command: x.command.replace(/^\//, "") }));
  }

  async function shortcutsList() {
    const list = await storedShortcuts();
    return text(JSON.stringify(list.map((x) => ({
      id: x.id, command: x.command, description: typeof x.description === "string" ? x.description : "", isWorkflow: false,
    }))));
  }

  async function shortcutsExecute(ctx) {
    const { shortcutId, command } = ctx.args;
    if (shortcutId === undefined && command === undefined) throw err("bad_args", "pass shortcutId or command; use shortcuts_list to see the saved shortcuts");
    if (![shortcutId, command].every((v) => v === undefined || typeof v === "string")) throw err("bad_args", "shortcutId and command must be strings");
    const cmd = command?.replace(/^\//, "");
    const list = await storedShortcuts();
    const x = list.find((x) => x.id === shortcutId) ?? list.find((x) => cmd !== undefined && x.command === cmd);
    if (!x) throw err("bad_args", `Shortcut not found: ${shortcutId ?? command}. Use shortcuts_list to see the saved shortcuts`);
    return text(x.prompt);
  }

  const local = (ctx) => {
    throw err("unsupported", `${ctx.tool} is answered by gillie mcp, not by the extension`);
  };

  const pageOf = (sender) => {
    if (sender.id !== browser.runtime.id || typeof sender.url !== "string") return null;
    return { page: sender.url.split(/[?#]/)[0], req: new URL(sender.url).searchParams.get("req") };
  };

  // extension pages only: content scripts share runtime.id but their sender.url is the web page's
  browser.runtime.onMessage.addListener((m, sender) => {
    if (m?.type === "ffa_pick_list" || m?.type === "ffa_pick") {
      const p = picks.get(m.req);
      const from = pageOf(sender);
      if (!p || from?.page !== PICK_URL || from.req !== m.req) return;
      if (m.type === "ffa_pick") return Promise.resolve((p.done(Number.isInteger(m.tabId) ? m.tabId : "the user declined to share a tab"), true));
      return browser.tabs.query({ windowType: "normal" }).then((ts) => ({
        hint: p.hint, tabs: ts.filter(shareable).map((t) => ({ id: t.id, title: t.title ?? "", url: t.url })),
      }));
    }
    if (m?.type === "ffa_switch_pending" && pageOf(sender)?.page === POPUP_URL) return Promise.resolve(switchWaiters.size > 0);
    if (m?.type === "ffa_switch_confirm" && pageOf(sender)?.page === POPUP_URL) {
      for (const done of switchWaiters) done(true);
      return Promise.resolve(true);
    }
  });

  ffa.handlers = Object.assign(ffa.handlers ?? {}, {
    request_user_tab: requestUserTab,
    switch_browser: switchBrowser,
    list_connected_browsers: local,
    select_browser: local,
    shortcuts_list: shortcutsList,
    shortcuts_execute: shortcutsExecute,
  });

  ffa.sessions = {
    switching: () => switchWaiters.size > 0,
    load, all, get, title, groupFor, create, tabsOf, isMember, agentTab, tabContext, withContext, end,
    groupRemoved, tabRemoved, release, esc, sweepOrphans, adopt, shareable, storedShortcuts,
  };
})();
