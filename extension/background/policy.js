(() => {
  const ffa = (globalThis.__ffa ??= {});
  const R = () => ffa.policyRules;
  const err = (...a) => ffa.dispatch.err(...a);
  const LOCAL_KEYS = ["mode", "blocklist", "grants", "paused", "acceptMcpApprovals"];

  let st = { mode: "ask", blocklist: [], grants: [], paused: false, acceptMcpApprovals: false };
  let stopped = new Set();
  // set by main.js: abortSession(sid, why) and abortAll(why) abort in-flight calls; send(frame) writes to the native port
  const hooks = { abortSession: () => {}, abortAll: () => {}, send: () => {} };

  const validGrant = (g) =>
    g && typeof g.origin === "string" && typeof g.cls === "string" && (g.decision === "allow" || g.decision === "deny");

  function normalize(l) {
    return {
      mode: R().MODES.includes(l.mode) ? l.mode : "ask",
      blocklist: Array.isArray(l.blocklist) ? l.blocklist.map(R().normPattern).filter(Boolean) : [],
      grants: Array.isArray(l.grants) ? l.grants.filter(validGrant) : [],
      paused: l.paused === true,
      acceptMcpApprovals: l.acceptMcpApprovals === true,
    };
  }

  async function load() {
    const [l, s] = await Promise.all([browser.storage.local.get(LOCAL_KEYS), browser.storage.session.get("ffaStopped")]);
    st = normalize(l);
    stopped = new Set(Array.isArray(s.ffaStopped) ? s.ffaStopped : []);
    badge();
  }
  const ready = load();
  ready.catch((e) => console.error("Gillie: policy state failed to load", e));

  function badge() {
    const n = Object.keys(ffa.sessions?.all?.() ?? {}).length;
    const text = st.paused ? "II" : ffa.sessions?.switching?.() ? "?" : n ? String(n) : "";
    browser.action?.setBadgeText({ text }).catch(() => {});
    browser.action?.setBadgeBackgroundColor({ color: st.paused ? "#b00020" : "#e66000" }).catch(() => {});
  }

  function onStorage(changes, area) {
    if (area === "local" && LOCAL_KEYS.some((k) => k in changes)) {
      const was = st.paused;
      st = normalize(Object.fromEntries(LOCAL_KEYS.map((k) => [k, k in changes ? changes[k].newValue : st[k]])));
      // every call, also of a session with no record yet (a first request_user_tab or createIfEmpty)
      if (st.paused && !was) hooks.abortAll("paused by the user");
    }
    if (area === "session" && "ffaStopped" in changes) {
      const next = new Set(Array.isArray(changes.ffaStopped.newValue) ? changes.ffaStopped.newValue : []);
      for (const sid of next) {
        if (stopped.has(sid)) continue;
        hooks.abortSession(sid, "stopped by the user");
        hooks.send({ type: "event", name: "stop", data: { session: sid } });
      }
      stopped = next;
    }
    badge();
  }
  browser.storage.onChanged.addListener(onStorage);

  const state = () => ({ ...st, stopped: [...stopped] });

  // the one choke point (ARCHITECTURE §7.1), synchronous: an approval prompt comes back as a fail-closed
  // {ok:false, ask:true, code:"permission_denied"}; authorize() is the path that shows it.
  // input: {sid, tool, session, member, permClass, url, tabUrl, target, approvedOrigin}
  function check(input) {
    const sid = input.sid ?? null;
    const isStopped = sid !== null && stopped.has(sid);
    const d = R().decide({
      ...input,
      paused: st.paused,
      stopped: isStopped,
      mode: st.mode,
      blocklist: st.blocklist,
      grants: st.grants,
      testConfig: ffa.testConfig ?? null,
      installType: ffa.installType ?? null,
    });
    if (d.ok && isStopped && input.tool === "tabs_context_mcp") {
      stopped.delete(sid);
      browser.storage.session.set({ ffaStopped: [...stopped] }).catch(() => {});
    }
    return d;
  }

  async function addGrant(origin, cls, decision = "allow") {
    const { grants } = await browser.storage.local.get("grants");
    const list = (Array.isArray(grants) ? grants.filter(validGrant) : []).filter((g) => !(g.origin === origin && g.cls === cls));
    list.push({ origin, cls, decision, at: Date.now() });
    st.grants = list;
    await browser.storage.local.set({ grants: list });
  }

  // check plus the approval window; url defaults to the tab's URL and only an explicit null skips the scheme rule.
  // Returns {origin, via, approved, pin}; throws FfaError on any denial.
  //   approved: the protection class the user cleared, passed to the content agent as cmd.approved (per-key re-check)
  //   pin: {tabId, origin} for pinCheck/withhold; null for navigate, which leaves the site by design
  async function authorize(ctx, { tab = null, member, permClass, url = tab?.url ?? null, tabUrl = tab?.url ?? null, target = null }) {
    await ready;
    const input = { sid: ctx.session, tool: ctx.tool, session: ffa.sessions?.get?.(ctx.session) ?? null, member, permClass, url, tabUrl, target };
    let d = check(input);
    const asked = !!d.ask;
    if (d.ask) {
      ctx.check();
      const answer = await ffa.approval.request(ctx, {
        ...d,
        tabId: tab?.id ?? null,
        action: R().describeAction(ctx.tool, ctx.args, d.protection),
        point: target?.point ?? null,
      });
      if (answer !== "once" && answer !== "always") throw err("permission_denied", R().DENIED);
      if (answer === "always" && d.origin && !d.fresh) await addGrant(d.origin, permClass);
      ctx.check();
      // pause, stop or a blocklist edit made while the window was open still count
      d = check({ ...input, approvedOrigin: d.origin });
    }
    if (!d.ok) throw err(d.code, d.message);
    const auth = {
      origin: d.origin,
      via: d.via,
      permClass,
      approved: target?.protectionClass ?? "none",
      pin: permClass === "navigate" || !tab ? null : { tabId: tab.id, origin: R().originOf(tabUrl ?? url) },
    };
    if (asked) await pinCheck(auth.pin);
    // read by pinned() once the handler returns, so a read result of a tab that left the site is withheld
    ctx.auth = auth;
    return auth;
  }

  // before dispatch: the tab must still be on the origin the call was checked on
  async function pinCheck(pin) {
    if (!pin) return;
    const now = (await browser.tabs.get(pin.tabId).catch(() => null))?.url;
    if (R().originOf(now) !== pin.origin)
      throw err("origin_changed", `the tab left the site this call was checked on (${pin.origin ?? "about:blank"}, now ${R().originOf(now) ?? "about:blank"}); nothing was done`);
  }

  async function withhold(pin, permClass, result) {
    if (!pin || !R().READ_CLASSES.has(permClass)) return result;
    const now = (await browser.tabs.get(pin.tabId).catch(() => null))?.url ?? null;
    return R().withhold(result, { permClass, pinned: pin.origin, now });
  }

  // wraps a tool handler: whatever it returns goes through the origin pin of the authorize() it ran (ARCHITECTURE §7.4)
  const pinned = (h) => async (ctx) => {
    const r = await h(ctx);
    const a = Object.hasOwn(ctx, "auth") ? ctx.auth : null;
    return a ? withhold(a.pin, a.permClass, r) : r;
  };

  ffa.policy = {
    check, authorize, pinCheck, withhold, pinned, addGrant, load, ready, state, badge, hooks,
    allowedUrl: (u) => R().allowedUrl(u),
    blocked: (u) => R().blockedBy(u, st.blocklist),
    get NOT_IN_GROUP() { return R().NOT_IN_GROUP; },
    get RESTRICTED_DOMAINS() { return R().RESTRICTED_DOMAINS; },
  };
})();
