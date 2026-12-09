(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const PAGE = "pages/approve.html";
  const WAITING = 'waiting for approval in the Firefox window "Gillie approval"';
  const DEFAULT_MS = 120000;
  const pending = new Map();

  const pageUrl = () => browser.runtime.getURL(PAGE);

  async function thumbnail(tabId) {
    const shot = browser.tabs.captureTab?.(tabId, { format: "jpeg", quality: 60 }).catch(() => null) ?? null;
    return Promise.race([shot, new Promise((r) => setTimeout(r, 1500, null))]);
  }

  // ask: the decide() prompt plus {tabId, action, point}; resolves "once" | "always" | "deny" (timeout and a closed window deny)
  async function request(ctx, ask) {
    const timeout = ffa.testConfig?.approval_timeout_ms ?? DEFAULT_MS;
    const shot = ask.permClass === "click" && ask.tabId != null ? await ctx.race(thumbnail(ask.tabId)) : null;
    ctx.check();
    const id = crypto.randomUUID();
    const req = {
      id, callId: ctx.id, session: ctx.session, tool: ctx.tool, action: ask.action, origin: ask.origin, parent: ask.parent,
      label: ask.label, heading: `Claude wants to ${ffa.policyRules.VERBS[ask.permClass] ?? ask.permClass} ${ask.label}`,
      permClass: ask.permClass, protection: ask.protection, fresh: ask.fresh, options: ask.options, until: Date.now() + timeout,
      shot, point: ask.point,
    };
    // S20: the same question may be asked in the MCP client, only for profiles that opted in (answer() re-checks both gates)
    const elicit = ffa.policy.state().acceptMcpApprovals ? { elicit: { message: `${req.heading}: ${req.action}`, protected: !!req.fresh } } : undefined;
    ctx.progress("approval", WAITING, timeout, elicit);
    // the extension is capped per call (120 s, shared by a batch's items), so the window may not outlive the call itself
    const wait = Math.max(0, Math.min(timeout, (ctx.deadline ?? Infinity) - Date.now() - 500));
    req.until = Date.now() + wait;
    return new Promise((resolve, reject) => {
      const p = { req, winId: null, done: false };
      const onAbort = () => finish(() => reject(ctx.signal.reason));
      const timer = setTimeout(() => finish(() => resolve("deny")), wait);
      function finish(settle) {
        if (p.done) return;
        p.done = true;
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        pending.delete(id);
        if (p.winId != null) browser.windows.remove(p.winId).catch(() => {});
        browser.notifications?.clear(id).catch(() => {});
        settle();
      }
      p.answer = (d) => finish(() => resolve(d));
      p.closed = () => finish(() => resolve("deny"));
      pending.set(id, p);
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      browser.windows
        .create({ type: "popup", focused: false, url: `${pageUrl()}?req=${id}`, width: 480, height: shot ? 700 : 460 })
        .then((w) => {
          p.winId = w.id;
          if (p.done) return browser.windows.remove(w.id).catch(() => {});
          // flashes the taskbar entry without taking focus, so typing elsewhere never lands in this window
          browser.windows.update(w.id, { drawAttention: true }).catch(() => {});
        })
        .catch((e) => finish(() => reject(err("internal", `could not open the approval window: ${e?.message ?? e}`))));
      browser.notifications
        ?.create(id, { type: "basic", title: "Claude is waiting for your approval", message: ffa.policyRules.notice(ask) })
        .catch(() => {});
    });
  }

  // MCP elicitation answers (ARCHITECTURE §7.3): honoured only when the user opted in, never for protected or opaque-origin prompts
  // m: the host's {type:"approval_answer", id: callId, decision}
  function answer(m) {
    const { id: callId, decision } = m ?? {};
    if (!ffa.policy.state().acceptMcpApprovals) return false;
    for (const p of pending.values()) {
      if (p.req.callId !== callId || p.req.fresh || !p.req.options.includes(decision)) continue;
      p.answer(decision);
      return true;
    }
    return false;
  }

  // only the approval page opened for that request may read or answer it
  function fromPage(sender, reqId) {
    if (sender?.id !== browser.runtime.id || typeof sender.url !== "string" || typeof reqId !== "string") return false;
    return sender.url.split(/[?#]/)[0] === pageUrl() && new URL(sender.url).searchParams.get("req") === reqId;
  }

  browser.runtime.onMessage.addListener((m, sender) => {
    if (m?.type !== "ffa_approval_get" && m?.type !== "ffa_approval_answer") return undefined;
    if (!fromPage(sender, m.req)) return Promise.resolve(null);
    const p = pending.get(m.req);
    if (!p || p.done) return Promise.resolve(null);
    if (m.type === "ffa_approval_get") {
      const { callId, session, ...view } = p.req;
      return Promise.resolve(view);
    }
    if (!p.req.options.includes(m.decision)) return Promise.resolve(false);
    p.answer(m.decision);
    return Promise.resolve(true);
  });

  browser.windows.onRemoved.addListener((winId) => {
    for (const p of pending.values()) if (p.winId === winId) p.closed();
  });

  browser.notifications?.onClicked.addListener((nid) => {
    const p = pending.get(nid);
    if (p?.winId != null) browser.windows.update(p.winId, { focused: true }).catch(() => {});
  });

  ffa.approval = { request, answer, WAITING, get pending() { return pending.size; } };
})();
