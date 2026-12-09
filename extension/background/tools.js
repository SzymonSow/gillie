(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const text = (t) => ({ content: [{ type: "text", text: t }] });
  const S = () => ffa.sessions;
  const NO_GROUP = "No MCP tab groups found. Use createIfEmpty: true to create a group.";

  async function noop() {
    if (ffa.installType !== "development") throw err("unsupported", "__noop is available only in development installs");
    return text("noop");
  }

  async function tabsContext(ctx) {
    const d = ffa.policy.check({ sid: ctx.session, tool: ctx.tool, session: S().get(ctx.session) });
    if (!d.ok) throw err(d.code, d.message);
    let s = await S().groupFor(ctx.session);
    if (!s && ctx.args.createIfEmpty) {
      ctx.start();
      s = await S().create(ctx.session);
    }
    if (!s) return text(NO_GROUP);
    const tabs = await S().tabsOf(ctx.session);
    return {
      ...text(JSON.stringify({
        availableTabs: tabs.map((t) => {
          const p = ffa.policy.blocked(t.url);
          return p ? { tabId: t.id, title: `(a site blocked in Gillie settings: ${p})`, url: "" } : { tabId: t.id, title: S().esc(t.title), url: S().esc(t.url) };
        }),
        tabGroupId: s.groupId,
        selectedTabId: (tabs.find((t) => t.active) ?? tabs[0])?.id ?? null,
        inputMode: ffa.trusted?.available() ? "L1a" : "L0",
      })),
      meta: { input_mode: ffa.trusted?.available() ? "L1a" : "L0" },
    };
  }

  async function tabsCreate(ctx) {
    const d = ffa.policy.check({ sid: ctx.session, tool: ctx.tool, session: S().get(ctx.session) });
    if (!d.ok) throw err(d.code, d.message);
    const s = await S().groupFor(ctx.session);
    if (!s) throw err("not_in_group", "No MCP tab group for this session. Use tabs_context_mcp with createIfEmpty: true first");
    ctx.start();
    // the fresh tab's own about:blank can commit after the next navigate starts and be taken for it, so wait it out (capped)
    const done = new Set();
    let want, wake;
    const onDone = (d) => d.frameId === 0 && (done.add(d.tabId), d.tabId === want && wake());
    browser.webNavigation.onCompleted.addListener(onDone);
    let tab;
    try {
      tab = await browser.tabs.create({ active: false, url: "about:blank", windowId: s.windowId });
      try {
        await browser.tabs.group({ tabIds: [tab.id], groupId: s.groupId });
      } catch {
        await browser.tabs.remove(tab.id).catch(() => {});
        throw err("not_in_group", "The session's tab group is gone. Use tabs_context_mcp with createIfEmpty: true");
      }
      if (!done.has(tab.id)) await new Promise((r) => ((want = tab.id), (wake = r), setTimeout(r, 1000)));
    } finally {
      browser.webNavigation.onCompleted.removeListener(onDone);
    }
    await ffa.listeners.sync();
    return S().withContext(ctx.session, tab.id, text(`Created new tab. Tab ID: ${tab.id}`));
  }

  async function tabsClose(ctx) {
    const tab = await S().agentTab(ctx, ctx.args.tabId, { url: null, allowUnloaded: true, allowUnresponsive: true });
    ctx.start();
    const adopted = S().get(ctx.session).adopted.includes(tab.id);
    if (adopted) {
      await browser.tabs.ungroup(tab.id).catch(() => {});
      await S().release(ctx.session, tab.id);
    } else {
      await browser.tabs.remove(tab.id);
    }
    await ffa.listeners.sync();
    const msg = adopted ? `Tab ${tab.id} is the user's own tab, so it stays open. It is no longer shared, and you can no longer use it.` : `Closed tab ${tab.id}`;
    return S().withContext(ctx.session, null, text(msg));
  }

  const NAV_EVENT = { commit: "onCommitted", domcontentloaded: "onDOMContentLoaded", load: "onCompleted" };

  // webNavigation reports a bare nsresult ("Error code 2152398861"); error pages give the about:neterror `e` name
  const NET_ERRORS = {
    2152398861: "connection refused", connectionFailure: "connection refused",
    2152398878: "server not found (DNS lookup failed)", dnsNotFound: "server not found (DNS lookup failed)",
    2152398862: "connection timed out", netTimeout: "connection timed out",
    2152398868: "connection reset", netReset: "connection reset",
    2152398919: "connection interrupted", netInterrupt: "connection interrupted",
    2152398864: "the browser is offline", netOffline: "the browser is offline",
    2152398879: "redirect loop", redirectLoop: "redirect loop",
    2152398867: "port blocked by the browser", deniedPortAccess: "port blocked by the browser",
  };
  const HISTORY_MS = 1500;
  const HTTPS_HINT = "; if the site has no HTTPS, pass an explicit http:// URL";

  function netError(raw) {
    const s = String(raw ?? "error page");
    const n = Number(s.match(/\b(\d{9,10})\b/)?.[1]);
    const known = NET_ERRORS[n] ?? NET_ERRORS[s];
    if (known) return known;
    // NSS errors live in module 0x805A as -PRErrorCode
    if (n >>> 16 === 0x805a || /^nssFailure/.test(s)) return `secure connection failed${n ? ` (NSS error ${-(n & 0xffff)})` : ""}${HTTPS_HINT}`;
    return n ? `network error 0x${n.toString(16)}` : s;
  }

  const sameUrl = (a, b) => {
    try {
      return new URL(a).href === new URL(b).href;
    } catch {
      return false;
    }
  };

  // target: the URL being loaded, or null for back/forward
  function waitNavigation(tabId, t0, waitUntil, target) {
    const wn = browser.webNavigation;
    let off, begin, commit;
    const begun = new Promise((r) => (begin = r));
    const committedP = new Promise((r) => (commit = r));
    const p = new Promise((resolve, reject) => {
      let committed = false;
      const mine = (d) => d.tabId === tabId && d.frameId === 0 && d.timeStamp >= t0;
      // load/DOMContentLoaded can still arrive from the load before this call (a fresh tab's about:blank), so they prove nothing
      const started = (d) => mine(d) && (begin(), true);
      const fail = (why) => reject(err("navigation_failed", `Navigation failed: ${netError(why)}`));
      const on = (name) => (d) => {
        if (!(name === "onCommitted" ? started(d) : mine(d))) return;
        // a banned port fires no onErrorOccurred and no onCompleted, only an about:neterror document
        if (/^about:(neterror|certerror|blocked)/.test(d.url)) {
          const q = new URL(d.url).searchParams;
          // the previous call's error page can commit after this call started; `u` names the URL that failed
          return target === null || sameUrl(q.get("u"), target) ? fail(q.get("e")) : undefined;
        }
        if (name === "onCommitted") (committed = true), commit();
        if (name === NAV_EVENT[waitUntil] && committed) resolve();
      };
      const same = (d) => started(d) && resolve();
      // 2152398850 = NS_BINDING_ABORTED: the load this call replaced, or one replaced by a redirect
      const failed = (d) => started(d) && !/2152398850|BINDING_ABORTED/.test(d.error) && fail(d.error);
      const evs = [
        ...["onCommitted", "onDOMContentLoaded", "onCompleted"].map((n) => [wn[n], on(n)]),
        [wn.onReferenceFragmentUpdated, same], [wn.onHistoryStateUpdated, same], [wn.onErrorOccurred, failed],
        [wn.onBeforeNavigate, started],
      ];
      for (const [ev, fn] of evs) ev.addListener(fn);
      off = () => evs.forEach(([ev, fn]) => ev.removeListener(fn));
    });
    return { p, off, begun, committedP };
  }

  // an extension-initiated about:blank inherits the extension's principal, which scripting cannot reach; a page-initiated one inherits the page's
  const blankFromPage = (tabId) =>
    browser.scripting.executeScript({ target: { tabId }, world: "MAIN", func: () => location.assign("about:blank") }).then(() => true, () => false);

  const DIALOG_POLL_MS = 500;

  // a paused page can no longer load: free the tab's queue instead of holding it for the whole timeout
  function dialogWatch(tabId, committedP) {
    let on = true;
    const p = (async () => {
      await committedP;
      while (on) {
        await new Promise((r) => setTimeout(r, DIALOG_POLL_MS));
        if (on) await ffa.dialogs.check(tabId);
      }
    })();
    p.catch(() => {});
    return { p, stop: () => (on = false) };
  }

  async function navigate(ctx) {
    let { url, tabId, wait_until = "load", timeout_ms = 30000 } = ctx.args;
    if (typeof url !== "string" || !url.trim()) throw err("bad_args", "url is required");
    if (!NAV_EVENT[wait_until]) throw err("bad_args", 'wait_until must be "load", "domcontentloaded" or "commit"');
    if (!Number.isFinite(timeout_ms) || timeout_ms <= 0) throw err("bad_args", "timeout_ms must be a positive number");
    const dir = url === "back" || url === "forward" ? url : null;
    // a digit after the colon is a port ("localhost:3000"), not a scheme
    if (!dir && !/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(url)) url = `https://${url}`;
    if (tabId === undefined) {
      if (dir) throw err("bad_args", `tabId is required for navigate "${dir}"`);
      let s = await S().groupFor(ctx.session);
      if (!s) {
        ctx.start();
        s = await S().create(ctx.session);
      }
      tabId = (await S().tabsOf(ctx.session))[0]?.id;
    }
    const tab = await S().agentTab(ctx, tabId, { url: null, allowUnloaded: true });
    // decided in the tab's turn, like pageTool, so a pause or blocklist edit made while it waited still counts
    const prep = async () => {
      tab.auth = await ffa.policy.authorize(ctx, { tab, member: true, permClass: "navigate", url: dir ? null : url });
    };
    return ffa.queue.run(tab.id, ctx, async () => {
      const unhold = dir ? () => {} : await ffa.listeners.holdOrigin(url);
      const t0 = Date.now();
      const w = waitNavigation(tab.id, t0, wait_until, dir ? null : url);
      const force = ctx.args.force === true;
      let committed = false;
      w.committedP.then(() => (committed = true));
      const watch = dialogWatch(tab.id, w.committedP);
      try {
        ctx.check();
        await ffa.dialogs.beforeNavigate(tab.id, force);
        // drained while the old document is surely alive; onBeforeNavigate alone can reach it after it unloaded and lose its notes
        await ffa.dialogs.leaving(tab.id);
        // beforeNavigate does not race the abort, and nothing may navigate once the call was answered
        ctx.check();
        if (dir) {
          await (dir === "back" ? browser.tabs.goBack(tab.id) : browser.tabs.goForward(tab.id));
          // with no history entry goBack/goForward resolve and nothing happens at all
          const moved = await ctx.race(Promise.race([w.begun.then(() => true), new Promise((r) => setTimeout(r, HISTORY_MS, false))]));
          if (!moved) throw err("navigation_failed", `No ${dir === "back" ? "previous" : "next"} page in this tab's history; nothing was loaded`);
        } else if (url !== "about:blank" || !(await ctx.race(blankFromPage(tab.id)))) await browser.tabs.update(tab.id, { url });
        const budget = Math.max(0, Math.min(timeout_ms, ctx.deadline - Date.now() - 150));
        const loaded = await ctx.race(Promise.race([w.p.then(() => true), watch.p, new Promise((r) => setTimeout(r, budget, false))]));
        const now = await browser.tabs.get(tab.id);
        const p = ffa.policy.blocked(now.url);
        // a redirect URL can carry codes or tokens, so a blocked landing site is named by its pattern only (§7.1 rule 4)
        if (p) throw err("blocked_site", `The navigation ended on a site blocked in Gillie settings (${p}); ask the user before trying another way`);
        const msg = !loaded
          ? `Navigation still loading after ${Math.round(budget / 1000)}s; current URL ${now.url}`
          : dir ? `Navigated ${dir} to ${now.url}` : `Navigated to ${now.url}`;
        return S().withContext(ctx.session, tab.id, { ...text(msg), meta: { url: now.url } });
      } catch (e) {
        if (e?.code) throw e;
        throw err("navigation_failed", `Navigation failed: ${e?.message ?? e}`);
      } finally {
        watch.stop();
        w.off();
        unhold();
        // force patched the document; one that is still there (no history entry, 204, download) gets its beforeunload back
        if (force && !committed) ffa.dialogs.restoreBeforeunload(tab.id);
      }
    }, prep);
  }

  const refFloors = new Map();
  browser.storage.session.get("ffaRefFloors").then(({ ffaRefFloors }) => {
    for (const [k, v] of Object.entries(ffaRefFloors ?? {})) refFloors.set(Number(k), Math.max(v, refFloors.get(Number(k)) ?? 1));
  });

  // One call into the content agent (content/agent.js OPS); refs never repeat within a tab because the floor only grows.
  // Child frames need no floor: a new document there gets a new K, so its ref_fK_N cannot collide (AX-TREE.md §5.1).
  async function agentOp(ctx, tabId, frameId, op) {
    const r = await ctx.page(tabId, frameId, { id: ctx.id, refFloor: frameId === 0 ? (refFloors.get(tabId) ?? 1) : 1, ...op });
    if (frameId === 0 && r?.refNext > (refFloors.get(tabId) ?? 1)) {
      refFloors.set(tabId, r.refNext);
      browser.storage.session.set({ ffaRefFloors: Object.fromEntries(refFloors) }).catch(() => {});
    }
    if (!r || r.ok === false) throw err(r?.error?.code ?? "internal", r?.error?.message ?? "the content agent returned no result");
    if (typeof r.raw === "string") r.raw = JSON.parse(r.raw);
    return r;
  }

  // per tab: K ordinals for ref_fK_N, keyed by (frameId, agent docId)
  const frameTables = new Map();
  ffa.frameTables = frameTables;
  const tableOf = (tabId) => frameTables.get(tabId) ?? frameTables.set(tabId, ffa.refs.createFrameTable()).get(tabId);

  // Where a ref lives: ref_fK_N runs in the frame recorded for K, pinned to that document; anything else in the top frame.
  function refTarget(tabId, ref) {
    const p = ffa.refs.parse(ref);
    if (!p?.frame) return { frameId: 0 };
    const f = frameTables.get(tabId)?.lookup(p.frame);
    if (!f) throw (({ code, message }) => err(code, message))(ffa.refs.staleFrame(ref).error);
    return { frameId: f.frameId, frame: p.frame, docId: f.documentId };
  }

  const FRAME_MS = 1000;
  function frameOp(ctx, tabId, frameId, op) {
    let timer;
    const late = new Promise((_, reject) => (timer = setTimeout(reject, FRAME_MS, err("timeout", "frame snapshot timed out"))));
    return Promise.race([agentOp(ctx, tabId, frameId, op), late]).finally(() => clearTimeout(timer));
  }

  // AX-TREE.md §3.8: every child frame is read with its explicit frameId, in parallel and 1000 ms each, nested ones recursively.
  async function childFrames(ctx, tabId, nodes, op, table, out = new Map()) {
    const todo = ffa.shape.frameNodes(nodes).filter((f) => f.frameId != null && !out.has(f.frameId));
    for (const f of todo) out.set(f.frameId, { unavailable: true });
    await Promise.all(todo.map(async (f) => {
      try {
        const r = await frameOp(ctx, tabId, f.frameId, { ...op, raw: true });
        out.set(f.frameId, { nodes: r.raw.nodes, k: table.k(f.frameId, r.docId) });
        await childFrames(ctx, tabId, r.raw.nodes, op, table, out);
      } catch (e) {
        ctx.check();
      }
    }));
    return out;
  }

  // One snapshot with child frames composed in. Returns {text} when the agent could render alone, else {raw, frame}.
  async function snapshot(ctx, tabId, args, op) {
    const at = refTarget(tabId, args.ref_id);
    const frames = args.frames !== false;
    const r = await agentOp(ctx, tabId, at.frameId, { ...op, ref_id: args.ref_id, frame: at.frame, docId: at.docId, raw: op.raw ?? (frames ? "frames" : false) });
    if (!r.raw) return { text: r.text };
    // a frame inside a ref_id subtree is read whole, like the subtree itself
    const sub = { op: "read_page", filter: op.filter, scope: args.ref_id ? "page" : op.scope, tokens: op.tokens, shape: op.shape };
    const map = frames ? await childFrames(ctx, tabId, r.raw.nodes, sub, tableOf(tabId)) : new Map();
    return { raw: { ...r.raw, nodes: ffa.shape.compose(r.raw.nodes, map, at.frame) }, frame: at.frame };
  }

  // The agent answers {forward:{frameId, x?, y?}} when the target is an iframe; the action is re-run in that frame.
  // lock: the agent docId the decide phase resolved; only that document may act, the ones above it only hand the op on
  async function forwarded(ctx, tabId, op, lock = null) {
    const at = refTarget(tabId, op.ref);
    let frameId = at.frameId;
    op = { ...op, frame: at.frame, docId: at.docId, lock: lock ?? undefined };
    for (let hop = 0; hop < 8; hop++) {
      const r = await agentOp(ctx, tabId, frameId, op);
      if (!r.forward) return { ...r, frameId };
      if (lock && r.docId === lock)
        throw err("permission_denied", "the target moved to another frame or page after it was checked (focus or layout changed); nothing was done");
      let pos;
      ({ frameId, ...pos } = r.forward);
      op = { ...op, frame: undefined, docId: undefined };
      if (pos.x != null) op = { ...op, ref: undefined, ...pos };
      ctx.check();
    }
    throw err("internal", "frame forwarding nested too deeply");
  }

  function point(ctx, tabId, p, what) {
    if (!Array.isArray(p) || p.length !== 2) throw err("bad_args", `${what} is required`);
    // inside browser_batch the frame is the one from before the batch (TOOLS.md browser_batch)
    const frame = ctx.frame !== undefined ? ctx.frame : ffa.capture.frameOf(tabId);
    const r = ffa.capture_math.toCss(p, frame, { innerWidth: Infinity, innerHeight: Infinity });
    if (!r.ok) throw err(r.error.code, r.error.message);
    return { x: r.x, y: r.y, label: `${p[0]}, ${p[1]}` };
  }
  const at = (ctx, tab, a) => (a.ref ? { ref: a.ref } : point(ctx, tab.id, a.coordinate, "coordinate [x, y] or ref"));

  const BG_NOTE = "[note: background tab — the page may defer work until the tab is visible]";
  const EFFECT_MS = 250;
  const EFFECT_POLL_MS = 25;
  const BASELINE_MS = 10000;
  const tabNote = (id) => `[note: the link opened in a new tab (tab ID ${id}); pass that tab ID to interact with it]`;

  // INPUT.md §4, background half: the 250 ms window runs on the background clock; navigation, new tabs and the tab's
  // requests are watched here, the agent's own watchers (armed by an op with effect:true) answer the "effect" op
  async function withEffect(ctx, tab, act) {
    const on = ctx.effect !== false;
    const t0 = Date.now();
    const ring = () => ffa.listeners.network(tab.id);
    const baseline = ring().filter((e) => e.ts >= t0 - BASELINE_MS && e.ts < t0).map((e) => e.url);
    let nav = null;
    let signalled = false;
    const opened = [];
    const onNav = (d) => d.tabId === tab.id && d.frameId === 0 && d.timeStamp >= t0 && (nav ??= d.url);
    const onTab = (t) => t.openerTabId === tab.id && opened.push(t.id);
    const onMsg = (m, sender) => void (m?.type === "ffa_effect" && m.id === ctx.id && sender.tab?.id === tab.id && (signalled = true));
    browser.webNavigation.onBeforeNavigate.addListener(onNav);
    browser.tabs.onCreated.addListener(onTab);
    browser.runtime.onMessage.addListener(onMsg);
    try {
      const r = await act(on);
      if (!on) return [r.text, ...opened.map(tabNote)].join(" ");
      const requests = () => ring().filter((e) => e.ts >= t0);
      const outside = () => nav || opened.length || ffa.effect.requestEffects(requests(), baseline).length;
      let seen = r.effect ?? null;
      if (!seen?.counted) {
        for (let t = 0; !signalled && !outside() && t < EFFECT_MS; t += EFFECT_POLL_MS) await ctx.sleep(EFFECT_POLL_MS);
        if (!nav) {
          const f = await agentOp(ctx, tab.id, r.frameId ?? 0, { op: "effect", final: true }).catch(() => (ctx.check(), null));
          seen = f?.effect ?? seen;
        }
      }
      const input = {
        effects: seen?.effects ?? [],
        requests: requests(),
        baseline,
        navigation: nav,
        newTab: opened[0],
        prevented: !!(r.defaultPrevented || r.prevented > 0),
        hidden: seen?.hidden ?? !tab.active,
        l1a: !!ffa.trusted?.available(),
      };
      let sum = ffa.effect.summarize(input);
      if (!sum.counted && (await ffa.dialogs.answered(tab.id))) sum = ffa.effect.summarize({ ...input, dialog: true });
      return [r.text, sum.text, ...opened.map(tabNote)].join(" ");
    } finally {
      browser.webNavigation.onBeforeNavigate.removeListener(onNav);
      browser.tabs.onCreated.removeListener(onTab);
      browser.runtime.onMessage.removeListener(onMsg);
    }
  }

  // INPUT.md §1: L1a through the experiment when chosen for this call, else the action's L0 path
  const input = (ctx, tab, op, l0) => (ffa.trusted ? ffa.trusted.act(ctx, tab, op, { l0, forwarded }) : l0());

  const CLICKS = { left_click: [0, 1], right_click: [2, 1], double_click: [0, 2], triple_click: [0, 3] };
  const TYPE_KEYED_MAX = 200;
  const TYPE_CHUNK = 50;
  const DRAG_STEPS = 5;
  const DRAG_STEP_MS = 16;

  const ACTIONS = {
    ...Object.fromEntries(Object.entries(CLICKS).map(([name, [button, count]]) => [name, (ctx, tab, a) => {
      const where = at(ctx, tab, a);
      return withEffect(ctx, tab, (effect) => {
        const op = { op: "click", button, count, modifiers: a.modifiers, effect, ...where };
        return input(ctx, tab, op, () => forwarded(ctx, tab.id, op, tab.auth.lock));
      });
    }])),
    type: (ctx, tab, a) => {
      if (typeof a.text !== "string") throw err("bad_args", "text is required for type");
      const chars = [...a.text];
      const keys = chars.length <= TYPE_KEYED_MAX;
      const chunks = keys
        ? [a.text]
        : Array.from({ length: Math.ceil(chars.length / TYPE_CHUNK) }, (_, i) => chars.slice(i * TYPE_CHUNK, (i + 1) * TYPE_CHUNK).join(""));
      return withEffect(ctx, tab, (effect) => input(ctx, tab, { op: "type", text: a.text, effect, approved: tab.auth.approved }, async () => {
        const notes = new Set();
        let r;
        let seen = null;
        for (const [i, text] of chunks.entries()) {
          ctx.check();
          r = await forwarded(ctx, tab.id, { op: "type", text, keys, first: i === 0, effect: effect && i === 0, approved: tab.auth.approved }, tab.auth.lock);
          if (r.note) notes.add(r.note);
          if (r.effect && !seen?.counted) seen = r.effect;
        }
        return { ...r, text: [`Typed "${a.text}"`, ...notes].join(" "), effect: seen };
      }));
    },
    key: (ctx, tab, a) =>
      withEffect(ctx, tab, (effect) => {
        const op = { op: "key", text: a.text, repeat: a.repeat ?? 1, effect, approved: tab.auth.approved };
        return input(ctx, tab, op, async () => {
          const r = await forwarded(ctx, tab.id, op, tab.auth.lock);
          if (r.reload) await browser.tabs.reload(tab.id, { bypassCache: !!r.reload.bypassCache });
          return r;
        });
      }),
    hover: async (ctx, tab, a) => {
      const op = { op: "hover", modifiers: a.modifiers, ...at(ctx, tab, a) };
      return (await input(ctx, tab, op, () => forwarded(ctx, tab.id, op))).text;
    },
    scroll_to: async (ctx, tab, a) => {
      if (typeof a.ref !== "string" || !a.ref) throw err("bad_args", "ref is required for scroll_to");
      return (await forwarded(ctx, tab.id, { op: "scroll_to", ref: a.ref })).text;
    },
    scroll: async (ctx, tab, a) => {
      const where = a.coordinate === undefined ? {} : point(ctx, tab.id, a.coordinate, "coordinate [x, y]");
      const op = { op: "scroll", direction: a.scroll_direction, amount: a.scroll_amount ?? 3, ...where };
      let r = await forwarded(ctx, tab.id, op);
      // a wheel the frame under the point cannot use scrolls the page around it (P7)
      // shortcut: a nested frame chains straight to the top document, skipping the frames between; upgrade if nested embeds need it
      if (r.reachedEnd && r.frameId !== 0 && r.rest > 0) {
        const p = await agentOp(ctx, tab.id, 0, { ...op, noForward: true, px: r.rest });
        if (!p.reachedEnd || Math.abs(p.moved.x || p.moved.y) > 0)
          r = { ...p, text: `${p.text} [note: the frame at that point could not scroll${r.rest < (a.scroll_amount ?? 3) * 100 ? " further" : ""}, so the page scrolled]` };
      }
      const out = r.reachedEnd && r.hidden ? `${r.text} ${BG_NOTE}` : r.text;
      const shot = await ffa.capture.shoot(ctx, tab).catch(() => (ctx.check(), null));
      return { content: [{ type: "text", text: out }, ...(shot ? [shot.image] : [])] };
    },
    // drag_step i = 1..steps, one executeScript each, paced by the background clock: a hidden page's timers are clamped to 1 s (§2.7)
    left_click_drag: (ctx, tab, a) => {
      const s = point(ctx, tab.id, a.start_coordinate, "start_coordinate [x, y]");
      const e = point(ctx, tab.id, a.coordinate, "coordinate [x, y]");
      const drag = { x: s.x, y: s.y, x1: e.x, y1: e.y, label: s.label, label1: e.label, modifiers: a.modifiers };
      return withEffect(ctx, tab, (effect) => input(ctx, tab, { op: "drag", ...drag, effect }, async () => {
        const start = { op: "drag_start", ...drag, steps: DRAG_STEPS, effect };
        const { frameId, steps = DRAG_STEPS } = await forwarded(ctx, tab.id, start, tab.auth.lock);
        // each step waits from the one before, at least half a step, so a slow press or step never bunches the rest into a burst
        let t = Date.now();
        for (let i = 1; i <= steps + 1; i++) {
          await ctx.sleep(Math.max(DRAG_STEP_MS / 2, t + DRAG_STEP_MS - Date.now()));
          t = Date.now();
          if (i <= steps) await agentOp(ctx, tab.id, frameId, { op: "drag_step", i });
        }
        return { ...(await agentOp(ctx, tab.id, frameId, { op: "drag_end" })), frameId };
      }));
    },
    wait: async (ctx, tab, a) => {
      const d = a.duration;
      if (!(typeof d === "number" && d >= 0 && d <= 10)) throw err("bad_args", "duration must be a number of seconds from 0 to 10");
      await ctx.sleep(d * 1000);
      return `Waited for ${d} seconds`;
    },
  };

  function computerAction(ctx, tab) {
    const act = ACTIONS[ctx.args.action];
    if (!act) throw err("unsupported", `computer action ${ctx.args.action} is not implemented in this build`);
    return act(ctx, tab, ctx.args);
  }

  const MAX_CHARS = 200000;
  const maxChars = (v) => {
    if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= MAX_CHARS)) throw err("bad_args", `max_chars must be an integer from 1 to ${MAX_CHARS}`);
  };
  const READ_FILES = ["vendor/Readability-readerable.js", "vendor/Readability.js"];
  const READ_DEADLINE_MS = 1500;
  const READ_RESERVE_MS = 200;

  const PAGE_TOOLS = {
    read_page: async (ctx, tab) => {
      const { filter, ref_id, depth, max_chars, scope, frames } = ctx.args;
      maxChars(max_chars);
      if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1)) throw err("bad_args", "depth must be a positive integer");
      if (filter !== undefined && filter !== "interactive" && filter !== "all") throw err("bad_args", 'filter must be "interactive" or "all"');
      if (scope !== undefined && scope !== "viewport" && scope !== "page") throw err("bad_args", 'scope must be "viewport" or "page"');
      if (frames !== undefined && typeof frames !== "boolean") throw err("bad_args", "frames must be a boolean");
      const o = { filter, ref_id, depth, max_chars, scope };
      // ARCHITECTURE §8: the 1500 ms deadline is the call's wall time, so the walk gets what is left after the work before it
      // and a reserve for shaping, formatting and IPC
      const deadlineMs = Math.max(200, READ_DEADLINE_MS - READ_RESERVE_MS - (performance.now() - (ctx.t0 ?? performance.now())));
      const s = await snapshot(ctx, tab.id, ctx.args, { op: "read_page", ...o, deadlineMs, shape: { filter, scope, ref_id } });
      return s.text ?? ffa.format.render(s.raw, { ...o, frame: s.frame }).text;
    },
    find: async (ctx, tab) => {
      const { query, role, limit } = ctx.args;
      if (typeof query !== "string" || !query.trim()) throw err("bad_args", "query is required");
      if (role !== undefined && typeof role !== "string") throw err("bad_args", "role must be a string");
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 20)) throw err("bad_args", "limit must be an integer from 1 to 20");
      const s = await snapshot(ctx, tab.id, {}, { op: "read_page", filter: "all", raw: true, tokens: true });
      const r = ffa.find.find(query, ffa.find.candidates(s.raw.nodes), { role, limit, truncated: s.raw.meta?.truncated === "time" });
      if (!r.ok) throw err(r.error.code, r.error.message);
      return r.text;
    },
    get_page_text: async (ctx, tab) => {
      const { max_chars, offset } = ctx.args;
      maxChars(max_chars);
      if (offset !== undefined && !(Number.isInteger(offset) && offset >= 0)) throw err("bad_args", "offset must be a non-negative integer");
      // Readability is 90 KB, so it is loaded only for this tool; its top level is function/var only, so reloading is harmless
      await browser.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: READ_FILES }).catch(() => {});
      return (await agentOp(ctx, tab.id, 0, { op: "get_page_text", isArticle: !!tab.isArticle, max_chars, offset })).text;
    },
    form_input: async (ctx, tab) => {
      const at = refTarget(tab.id, ctx.args.ref);
      const op = { op: "form_input", ref: ctx.args.ref, value: ctx.args.value, frame: at.frame, docId: at.docId, approved: tab.auth.approved, lock: tab.auth.lock };
      return (await agentOp(ctx, tab.id, at.frameId, op)).text;
    },
    computer: computerAction,
    file_upload: (ctx, tab) => ffa.upload.fileUpload(ctx, tab, pageDeps),
    upload_image: (ctx, tab) => ffa.upload.uploadImage(ctx, tab, pageDeps),
    gif_creator: (ctx, tab) => ffa.gif.tool(ctx, tab, pageDeps),
  };
  const pageDeps = { forwarded, point };

  const READS = new Set(["read_page", "find", "get_page_text"]);
  const TARGETED = new Set(["left_click", "right_click", "double_click", "triple_click", "left_click_drag", "type", "key"]);
  const DROPS = new Set(["file_upload", "upload_image", "gif_creator"]);

  // dropping a GIF onto the page is an upload, which tools.json cannot express per argument
  const permissionOf = (ctx) =>
    ctx.tool === "gif_creator" && ctx.args.action === "export" && ctx.args.coordinate !== undefined
      ? "upload_image"
      : ffa.dispatch.toolMeta.permission(ctx.tool, ctx.args);

  // where the action lands, for the resolve phase: {ref} | {x, y} | {} (the focused element); null = the top origin decides
  function resolveOp(ctx) {
    const a = ctx.args;
    if (ctx.tool === "computer" ? !TARGETED.has(a.action) : !(ctx.tool === "form_input" || (DROPS.has(ctx.tool) && permissionOf(ctx) === "upload_image")))
      return null;
    if (a.action === "type" || a.action === "key") return {};
    const p = a.action === "left_click_drag" ? a.start_coordinate : a.coordinate;
    if (typeof a.ref === "string" && a.ref && a.action !== "left_click_drag") return { ref: a.ref };
    return Array.isArray(p) && p.length === 2 ? point(ctx, a.tabId, p, "coordinate") : null;
  }

  // ARCHITECTURE §7.1 two phases: resolve the target read-only (frame origin, protection class), then decide on it;
  // the content agent re-checks against tab.auth.approved before every key
  async function decide(ctx, tab) {
    const permClass = permissionOf(ctx);
    const op = resolveOp(ctx);
    if (!op) return ffa.policy.authorize(ctx, { tab, member: true, permClass });
    const r = await forwarded(ctx, tab.id, { op: "resolve", ...op, into: DROPS.has(ctx.tool) });
    const fr = ffa.capture.frameOf(tab.id);
    const shown = r.frameId === 0 ? r.point : op.x != null && fr ? { x: op.x, y: op.y, vw: fr.cssW, vh: fr.cssH } : null;
    // the top document's own origin comes from its URL (a file: page reports "null")
    const target = { frameOrigin: r.frameId === 0 ? null : r.frameOrigin, protectionClass: r.protectionClass, point: shown };
    return { ...(await ffa.policy.authorize(ctx, { tab, member: true, permClass, target })), lock: r.docId };
  }

  async function pageTool(ctx) {
    const fn = PAGE_TOOLS[ctx.tool];
    if (!fn || !ffa.dispatch.toolMeta.has(ctx.tool)) throw err("unsupported", `tool ${ctx.tool} is not implemented in this build`);
    const tab = await S().agentTab(ctx, ctx.args.tabId, { permClass: null });
    // only reads skip the per-tab queue (ARCHITECTURE §2.6); the readonly rule means "safe to retry" and covers scroll_to too
    const read = READS.has(ctx.tool) || (ctx.tool === "computer" && ctx.args.action === "wait");
    // in the tab's turn, so an action is decided on the page the actions queued before it left behind
    const prep = async () => {
      // a native dialog that escaped the hook pauses the page, and every page op would otherwise wait out its deadline
      await ffa.dialogs.check(tab.id);
      Object.assign(tab, await browser.tabs.get(tab.id).catch(() => Promise.reject(err("no_such_tab", `No tab with id: ${tab.id}`))));
      tab.auth = await decide(ctx, tab);
    };
    const run = async () => {
      ctx.start();
      const out = await fn(ctx, tab);
      const r = typeof out === "string" ? text(out) : out;
      // observe agent: [dialog: …] lines for dialogs the MAIN hook answered since the last result
      const dialogs = (await ffa.dialogs?.notes(tab.id)) ?? [];
      if (dialogs.length) r.content[0] = { ...r.content[0], text: [r.content[0].text, ...dialogs].join(" ") };
      return S().withContext(ctx.session, tab.id, { ...r, meta: { input_mode: ctx.inputMode ?? "L0" } });
    };
    if (!read) return ffa.queue.run(tab.id, ctx, run, prep);
    await prep();
    return run();
  }

  const WAIT_KEYS = ["text", "selector", "ref", "ref_gone", "url", "network_idle_ms"];
  const WAIT_POLL_MS = 100;
  const WAIT_PROGRESS_MS = 5000;
  const PENDING_MS = 10000;

  function urlMatcher(v) {
    const m = /^\/(.*)\/([dgimsuvy]*)$/s.exec(v);
    if (!m) return (u) => u.includes(v);
    let re;
    try {
      re = new RegExp(m[1], m[2]);
    } catch (e) {
      throw err("bad_args", `url is not a valid /regex/: ${e.message}`);
    }
    return (u) => re.test(u);
  }

  // idle = no request started or finished since max(t0, the last one); a request still pending counts as activity for 10 s
  function idleFor(tabId, t0, now) {
    return now - Math.max(t0, ...ffa.listeners.network(tabId).map((e) => e.end ?? (now - e.ts < PENDING_MS ? now : e.ts)));
  }

  // TOOLS.md §4: polled every 100 ms from the background clock (§2.7); the agent's MutationObserver (wait_arm) also
  // reports a match that held only between two polls; a met wait disarms itself, wait_stop disarms the others
  async function waitFor(ctx) {
    const a = ctx.args;
    const keys = WAIT_KEYS.filter((k) => a[k] !== undefined);
    if (keys.length !== 1) throw err("bad_args", `exactly one of ${WAIT_KEYS.join(", ")} is required`);
    const [k] = keys;
    const v = a[k];
    if (k === "network_idle_ms" ? !(Number.isInteger(v) && v >= 1 && v <= 60000) : !(typeof v === "string" && v))
      throw err("bad_args", k === "network_idle_ms" ? "network_idle_ms must be an integer from 1 to 60000" : `${k} must be a non-empty string`);
    const state = a.state ?? "visible";
    if (!["visible", "hidden", "attached"].includes(state)) throw err("bad_args", 'state must be "visible", "hidden" or "attached"');
    const timeout = a.timeout_ms ?? 10000;
    if (!(Number.isInteger(timeout) && timeout >= 0 && timeout <= 60000)) throw err("bad_args", "timeout_ms must be an integer from 0 to 60000");
    const urlOk = k === "url" ? urlMatcher(v) : null;
    const tab = await S().agentTab(ctx, a.tabId, { permClass: "read" });
    if (k !== "url" && k !== "network_idle_ms") await ffa.dialogs.check(tab.id);
    let at = { frameId: 0 };
    try {
      if (k === "ref" || k === "ref_gone") at = refTarget(tab.id, v);
    } catch (e) {
      if (k === "ref") throw e;
      ctx.start();
      return S().withContext(ctx.session, tab.id, text(`Condition met after 0 ms: ${v} is gone`));
    }
    const what = k === "network_idle_ms" ? `network idle for ${v} ms` : `${k} ${ffa.sanitize.quote(v)}${k === "url" ? "" : ` (${state})`}`;
    ctx.start();
    const t0 = Date.now();
    const budget = Math.max(0, Math.min(timeout, ctx.deadline - t0 - 300));
    let armed = false;
    const cond = { [k]: v, state, frame: at.frame, docId: at.docId };
    const check = async () => {
      if (k === "url") {
        const u = (await browser.tabs.get(tab.id)).url;
        return urlOk(u) ? u : null;
      }
      if (k === "network_idle_ms") {
        const idle = idleFor(tab.id, t0, Date.now());
        return idle >= v ? `network idle for ${idle} ms` : null;
      }
      let r;
      try {
        r = await agentOp(ctx, tab.id, at.frameId, armed ? { op: "wait_check", frame: at.frame } : { op: "wait_arm", ...cond });
      } catch (e) {
        ctx.check();
        if (k === "ref_gone" && (e.code === "no_such_element" || e.code === "stale_ref")) return `${v} is gone`;
        // a new document has no observer for this call yet
        if (!armed || e.code !== "cancelled") throw e;
        armed = false;
        return null;
      }
      armed = !r.met;
      return r.met ? r.line || what : null;
    };
    try {
      for (let next = t0 + WAIT_PROGRESS_MS; ; ) {
        const line = await check();
        if (line != null) return S().withContext(ctx.session, tab.id, text(`Condition met after ${Date.now() - t0} ms: ${line}`));
        const left = t0 + budget - Date.now();
        if (left <= 0) break;
        if (Date.now() >= next) {
          ctx.progress("working", `wait_for: still waiting for ${what}`);
          next += WAIT_PROGRESS_MS;
        }
        await ctx.sleep(Math.min(WAIT_POLL_MS, left));
      }
      const hidden = !(await browser.tabs.get(tab.id).catch(() => tab)).active;
      return S().withContext(ctx.session, tab.id, text(`Timeout after ${budget} ms: ${what} not met${hidden ? ` ${BG_NOTE}` : ""}`));
    } finally {
      if (armed && !ctx.signal.aborted) agentOp(ctx, tab.id, at.frameId, { op: "wait_stop" }).catch(() => {});
    }
  }

  const JS_MAX = 51200;
  const JS_PROBE_MS = 1000;
  const JS_TIMEOUT = Symbol("timeout");

  // The last top-level statement, cut after a ";" or after a "}" that ends a line; strings, comments and (roughly) regex
  // literals are skipped. Callers only compile the result, so a wrong cut costs a SyntaxError, never a second run.
  function splitLast(code) {
    const src = code.replace(/[\s;]+$/, "");
    const lineEnd = /[ \t]*(\r?\n|$)/y;
    let depth = 0;
    let cut = -1;
    let prev = "";
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "/" && src[i + 1] === "/") {
        i = src.indexOf("\n", i) - 1;
        if (i < 0) break;
        continue;
      }
      if (c === "/" && src[i + 1] === "*") {
        i = src.indexOf("*/", i + 2) + 1;
        if (i <= 0) return null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`" || (c === "/" && /^$|[(,=:[!&|?{};]$/.test(prev))) {
        for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
        prev = c;
        continue;
      }
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      lineEnd.lastIndex = i + 1;
      if (depth === 0 && (c === ";" || (c === "}" && lineEnd.test(src)))) cut = i + 1;
      if (!/\s/.test(c)) prev = c;
    }
    const tail = cut > 0 ? src.slice(cut).trim() : "";
    return tail ? [src.slice(0, cut), tail] : null;
  }

  // CiC returns the last expression's value: an expression, then a script's completion value (no top-level await),
  // then the last statement returned from an async body, then the plain async body (which needs an explicit return)
  function jsCandidates(code) {
    const split = splitLast(code);
    return [
      ["af", `return (${code.replace(/[\s;]+$/, "")}\n)`],
      ["eval", code],
      ...(split ? [["af", `${split[0]}\nreturn (${split[1]}\n)`]] : []),
      ["af", code],
    ];
  }

  // Runs in the page's MAIN world, so it must stay self-contained. redact: null or the sources of sanitize's JS_KEY and
  // JS_VALUE. compiled is the userScripts path's wrapped code; otherwise the first candidate that compiles runs, exactly once.
  async function pageJs(cands, redact, compiled) {
    const AF = (async () => {}).constructor;
    const csp = (e) => e?.name === "EvalError";
    const describe = (e) => (e && typeof e === "object" && "message" in e ? `${e.name}: ${e.message}` : String(e));
    let fn = compiled;
    if (!fn) {
      try {
        let last;
        for (const [kind, src] of cands) {
          try {
            if (kind === "eval") {
              // compiled, never run: a class static block rejects top-level return and await, so eval cannot fail on syntax
              Function(`(class { static {\n${src}\n} })`);
              fn = () => (0, eval)(src);
            } else fn = new AF(src);
            break;
          } catch (e) {
            if (csp(e)) throw e;
            last = e;
          }
        }
        if (!fn) throw last;
      } catch (e) {
        return csp(e) ? { csp: describe(e) } : { error: describe(e) };
      }
    }
    let v;
    try {
      v = await fn();
    } catch (e) {
      return { error: describe(e) };
    }
    const [KEY, VALUE] = redact ? redact.map((src) => new RegExp(src)) : [];
    const seen = new WeakSet();
    const replace = (k, x) => {
      if (redact && k && x != null && KEY.test(k.toLowerCase().replace(/[-_ ]/g, ""))) return "[REDACTED]";
      if (x === undefined) return "undefined";
      if (typeof x === "function") return `[Function: ${x.name || "anonymous"}]`;
      if (typeof x === "bigint") return `${x}n`;
      if (typeof x === "symbol") return x.toString();
      if (typeof x === "string") return redact && VALUE.test(x) ? "[REDACTED]" : x;
      if (!x || typeof x !== "object") return x;
      if (typeof Node === "function" && x instanceof Node) {
        if (x.nodeType !== 1) return `[${x.nodeName}]`;
        return `<${x.localName}${x.id ? `#${x.id}` : ""}${x.classList.length ? `.${[...x.classList].join(".")}` : ""}>`;
      }
      if (x instanceof Error) return describe(x);
      if (seen.has(x)) return "[Circular]";
      seen.add(x);
      if (x instanceof Map) return Object.fromEntries(x);
      if (x instanceof Set || (typeof NodeList === "function" && (x instanceof NodeList || x instanceof HTMLCollection))) return [...x];
      return x;
    };
    try {
      return { ok: v === undefined ? "undefined" : (JSON.stringify(v, replace, 2) ?? String(v)) };
    } catch (e) {
      return { ok: `${String(v)} (not serialisable: ${describe(e)})` };
    }
  }

  // path 1 (ADR-16): userScripts bypasses the page CSP; the code becomes source, so a statement body needs `return`
  async function viaUserScripts(target, code, redact) {
    const bodies = jsCandidates(code).filter(([kind]) => kind === "af").map(([, src]) => src);
    for (const [i, body] of bodies.entries()) {
      let r;
      try {
        [r] = await browser.userScripts.execute({
          js: [{ code: `(${pageJs})(null, ${JSON.stringify(redact)}, async () => {${body}\n})` }],
          target,
          world: "MAIN",
        });
      } catch (e) {
        r = { error: e, rejected: true };
      }
      const e = r?.error;
      if (e === undefined) return r?.result;
      // pageJs catches whatever the code throws, so a compile error is the only way a SyntaxError gets here: nothing ran
      const msg = e?.message ? `${e.name ?? "Error"}: ${e.message}` : String(e);
      const syntax = e?.name === "SyntaxError" || /SyntaxError|expected|unexpected|missing|unterminated|illegal/i.test(msg);
      if (syntax && i < bodies.length - 1) continue;
      if (r.rejected && !syntax) throw e;
      return { error: msg };
    }
  }

  async function javascriptTool(ctx) {
    const { action, text: code } = ctx.args;
    if (action !== "javascript_exec") throw err("bad_args", 'action must be "javascript_exec"');
    if (typeof code !== "string" || !code.trim()) throw err("bad_args", "text is required");
    const limit = Math.round((ctx.deadline - Date.now()) / 1000);
    const { jsEnabled, jsRedact } = await browser.storage.local.get(["jsEnabled", "jsRedact"]);
    if (jsEnabled !== true) throw err("js_disabled", "JavaScript execution is disabled in Gillie settings; ask the user to enable it.");
    const tab = await S().agentTab(ctx, ctx.args.tabId, { permClass: "execute_javascript" });
    const target = { tabId: tab.id, frameIds: [0] };
    const redact = jsRedact !== false ? [ffa.sanitize.JS_KEY.source, ffa.sanitize.JS_VALUE.source] : null;
    const userScripts = !!browser.userScripts?.execute && (await browser.permissions.contains({ permissions: ["userScripts"] }).catch(() => false));
    return ffa.queue.run(tab.id, ctx, async () => {
      await ffa.dialogs.check(tab.id);
      await ffa.policy.pinCheck(tab.auth.pin);
      ctx.check();
      const exec = userScripts
        ? viaUserScripts(target, code, redact)
        : browser.scripting.executeScript({ target, world: "MAIN", func: pageJs, args: [jsCandidates(code), redact] }).then(([r]) => r?.result);
      exec.catch(() => {});
      const budget = Math.max(0, ctx.deadline - Date.now() - JS_PROBE_MS - 500);
      let timer;
      let r;
      try {
        r = await ctx.race(Promise.race([exec, new Promise((res) => (timer = setTimeout(res, budget, JS_TIMEOUT)))]));
      } catch (e) {
        throw ffa.dispatch.scriptingError(e, tab.id, 0, tab.url);
      } finally {
        clearTimeout(timer);
      }
      if (r === JS_TIMEOUT) {
        // neither path can stop running code (TOOLS.md javascript_tool); a tab that no longer answers is wedged
        const alive = await Promise.race([
          browser.scripting.executeScript({ target, func: () => 1 }).then(() => true, () => true),
          new Promise((res) => setTimeout(res, JS_PROBE_MS, false)),
        ]);
        if (!alive) ffa.queue.markUnresponsive(tab.id);
        const wedged = alive ? "" : `; tab ${tab.id} stopped responding, so calls to it fail with tab_unresponsive until the user reloads or discards it`;
        throw err("timeout", `Execution timeout: Code exceeded ${limit}-second limit; the code may have run and may still be running in the page${wedged}`);
      }
      if (r?.csp !== undefined)
        throw err("csp_blocked", `The page's Content Security Policy blocks running code strings (${r.csp}); ${browser.runtime.getManifest().optional_permissions?.includes("userScripts") ? "ask the user to grant Gillie the optional userScripts permission, which bypasses it" : "this build cannot bypass it, so use read_page, find and computer on this page instead"}`);
      if (r?.error !== undefined) throw err("script_error", `JavaScript execution error: ${r.error}`);
      if (typeof r?.ok !== "string") throw err("script_error", "JavaScript execution error: the page returned no result");
      const out = r.ok.length > JS_MAX ? `${r.ok.slice(0, JS_MAX)}\n[OUTPUT TRUNCATED: Exceeded 50KB limit]` : r.ok;
      return S().withContext(ctx.session, tab.id, text(out));
    });
  }

  const RESIZE_SETTLE_MS = 500;

  async function resizeWindow(ctx) {
    const { width, height } = ctx.args;
    for (const [n, v, max] of [["width", width, 7680], ["height", height, 4320]])
      if (!(Number.isInteger(v) && v >= 1 && v <= max)) throw err("bad_args", `${n} must be an integer from 1 to ${max}`);
    const tab = await S().agentTab(ctx, ctx.args.tabId, { url: null });
    const z = await browser.tabs.getZoom(tab.id).catch(() => 1);
    const shown = async () => (await browser.tabs.query({ active: true, windowId: tab.windowId }))[0];
    const [w0, a0] = [await browser.windows.get(tab.windowId), await shown()];
    ctx.start();
    await browser.windows.update(tab.windowId, { state: "normal", width, height });
    for (const t of await S().tabsOf(ctx.session)) if (t.windowId === tab.windowId) ffa.capture.forget(t.id);
    // the shown tab gets the new size a moment after windows.update resolves; a window the WM left alone has nothing to wait for
    let win, a;
    for (const t0 = Date.now(); ; await ctx.sleep(50)) {
      [win, a] = [await browser.windows.get(tab.windowId), await shown()];
      const same = win.width === w0.width && win.height === w0.height;
      if (same || a.width !== a0.width || a.height !== a0.height || Date.now() - t0 > RESIZE_SETTLE_MS) break;
    }
    // measured: Firefox resizes a hidden tab's page only when the tab is shown (tabs.warmup does not), so the page's real viewport is reported
    const vp = await ffa.capture.viewport(ctx, tab, z);
    const note = a.id === tab.id ? ""
      : ` [note: the tab is in the background; Firefox resizes its page only when it is shown, so until then it keeps this viewport, while the shown tab now has ${Math.round(a.width / z)}×${Math.round(a.height / z)}]`;
    return S().withContext(ctx.session, tab.id,
      text(`Successfully resized window containing tab ${tab.id} to ${win.width}x${win.height} pixels (viewport: ${Math.round(vp.w)}×${Math.round(vp.h)})${note}`));
  }

  // the observe agent's modules (background/{console,network,dialogs}.js) own these tools
  const observe = (mod, fn) => (ctx) => {
    if (!ffa[mod]?.[fn]) throw err("unsupported", `tool ${ctx.tool} is not implemented in this build`);
    return ffa[mod][fn](ctx);
  };

  // gif_creator records a frame after every successful computer and navigate call of a recording session
  const recorded = (h) => async (ctx) => {
    const r = await h(ctx);
    if (ffa.gif.recording(ctx.session) && r?.meta?.tabId != null) await ffa.gif.record(ctx, await browser.tabs.get(r.meta.tabId));
    return r;
  };

  ffa.handlers = Object.assign(ffa.handlers ?? {}, {
    __noop: noop,
    __page: pageTool,
    // TEST-PLAN.md §4.4: the oracle parses the text as JSON, so no Tab Context suffix
    _ax_probe: async (ctx) => {
      if (ffa.installType !== "development" || !ffa.testConfig?.ax_probe)
        throw err("unsupported", "_ax_probe is available only in development installs with the test probe enabled");
      const { selectors, waits } = ctx.args;
      if (!Array.isArray(selectors) || !selectors.every((x) => typeof x === "string")) throw err("bad_args", "selectors must be an array of strings");
      const tab = await S().agentTab(ctx, ctx.args.tabId, { permClass: "read" });
      ctx.start();
      return text((await agentOp(ctx, tab.id, 0, { op: "ax_probe", selectors, waits: waits === true })).text);
    },
    tabs_context_mcp: tabsContext,
    tabs_create_mcp: tabsCreate,
    tabs_close_mcp: tabsClose,
    navigate: recorded(navigate),
    computer: recorded(async (ctx) => {
      if (ctx.args.trusted === true && !ffa.trusted) throw err("unsupported", "trusted input is not available in this build; omit trusted to use synthetic input");
      if (ctx.args.action === "screenshot") return ffa.capture.screenshot(ctx);
      return ctx.args.action === "zoom" ? ffa.capture.zoom(ctx) : pageTool(ctx);
    }),
    wait_for: waitFor,
    javascript_tool: javascriptTool,
    resize_window: resizeWindow,
    read_console_messages: observe("console", "read"),
    read_network_requests: observe("network", "read"),
    handle_dialog: observe("dialogs", "handle"),
  });
})();
