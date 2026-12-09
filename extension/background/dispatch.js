(() => {
  const ffa = (globalThis.__ffa ??= {});
  const DEDUPE = 1024;
  const MAY_HAVE_RUN = "the action may or may not have run — check with read_page/screenshot before retrying";
  const CODES = new Set([
    "no_browser", "browser_disconnected", "auth", "proto_mismatch", "session_in_use", "version_mismatch", "timeout",
    "cancelled", "not_started", "bad_args", "permission_denied", "paused", "blocked_site", "restricted_page",
    "not_in_group", "no_such_tab", "no_such_element", "stale_ref", "obscured", "find_no_match", "tab_unresponsive", "tab_unloaded",
    "navigation_failed", "navigate_beforeunload_blocked", "navigated_during_action", "origin_changed",
    "dialog_blocking", "script_error", "csp_blocked", "js_disabled", "unsupported", "page_zoom_shortcut_unsupported",
    "internal",
  ]);

  class FfaError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  const err = (code, message) => new FfaError(code, message);

  const race = (p, signal) =>
    signal.aborted
      ? Promise.reject(signal.reason)
      : new Promise((resolve, reject) => {
          const on = () => reject(signal.reason);
          signal.addEventListener("abort", on, { once: true });
          Promise.resolve(p).then(
            (v) => (signal.removeEventListener("abort", on), resolve(v)),
            (e) => (signal.removeEventListener("abort", on), reject(e)),
          );
        });
  const sleep = (ms, signal) => race(new Promise((r) => setTimeout(r, ms)), signal);

  function toFailure(e) {
    const code = CODES.has(e?.code) ? e.code : "internal";
    return { ok: false, error: { code, message: String(e?.message ?? e) } };
  }

  // page text reaches the model through every tool's text and error messages (§7.6), so it is neutralised once, here
  function neutral(r) {
    const n = ffa.sanitize.neutralize;
    if (!r.ok) return { ...r, error: { ...r.error, message: n(r.error.message) } };
    if (!Array.isArray(r.content)) return r;
    return { ...r, content: r.content.map((x) => (x?.type === "text" ? { ...x, text: n(x.text) } : x)) };
  }

  function assertJsonOnly(v, depth = 0) {
    if (v === null || typeof v !== "object") return;
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) throw err("internal", "typed array passed to executeScript args (S19: JSON only)");
    if (depth > 64) throw err("internal", "executeScript args nested too deeply");
    for (const k in v) assertJsonOnly(v[k], depth + 1);
  }

  const meta = new Map();
  const toolMeta = {
    load(json) {
      meta.clear();
      for (const t of json.tools ?? []) meta.set(t.name, t._meta ?? {});
    },
    has: (tool) => meta.has(tool),
    readonly(tool, args = {}) {
      const r = meta.get(tool)?.["gillie/readonly"];
      if (typeof r === "boolean") return r;
      if (!r || typeof r !== "object") return false;
      if (r.action_in && !r.action_in.includes(args.action)) return false;
      return !(r.unless ?? []).some((k) => args[k]);
    },
    permission(tool, args = {}) {
      const p = meta.get(tool)?.["gillie/permission"];
      return typeof p === "string" ? p : (p?.by_action?.[args.action] ?? null);
    },
  };

  function createDispatcher({ send, handlers, ready = () => null, onStuckInPage = () => {}, pageAbort = () => {}, log = console }) {
    const seen = new Set();
    const order = [];
    const calls = new Map();

    function remember(id) {
      seen.add(id);
      order.push(id);
      if (order.length > DEDUPE) seen.delete(order.shift());
    }

    function call(m) {
      if (typeof m?.id !== "string") return log.warn("Gillie: call frame without a string id dropped");
      const reply = (r) => send({ type: "result", id: m.id, ...r });
      if (seen.has(m.id)) return reply(toFailure(err("not_started", "duplicate id; not executed again")));
      remember(m.id);
      if (typeof m.session !== "string" || typeof m.tool !== "string" || !Number.isFinite(m.deadline_ms))
        return reply(toFailure(err("bad_args", "malformed call frame; not executed")));
      if (m.deadline_ms < Date.now())
        return reply(toFailure(err("not_started", "the call's deadline had already passed when it arrived; not executed")));

      const ctl = new AbortController();
      const c = {
        id: m.id, session: m.session, tool: m.tool, ctl,
        started: false, done: false, deadline: m.deadline_ms, extended: 0,
        frames: new Map(), inPageTab: null, timer: null, t0: performance.now(),
      };
      calls.set(c.id, c);
      armDeadline(c);

      const ctx = {
        id: c.id,
        session: c.session,
        tool: c.tool,
        t0: c.t0,
        args: m.args && typeof m.args === "object" ? m.args : {},
        signal: ctl.signal,
        get deadline() { return c.deadline; },
        get started() { return c.started; },
        // call right before the first side effect: an abort already answered not_started must stay true
        start() {
          if (ctl.signal.aborted) throw ctl.signal.reason;
          c.started = true;
        },
        check() { if (ctl.signal.aborted) throw ctl.signal.reason; },
        race: (p) => race(p, ctl.signal),
        // fn(failure) → the failure to send when the call is aborted (deadline, cancel, disconnect) while it runs
        onAbort: (fn) => (c.describe = fn),
        sleep: (ms) => sleep(ms, ctl.signal),
        progress(kind, message, extend_ms, extra) {
          if (c.done) return;
          const ext = Math.max(0, Math.min(extend_ms ?? 0, 120000 - c.extended));
          c.extended += ext;
          c.deadline += ext;
          armDeadline(c);
          send({ ...extra, type: "progress", id: c.id, kind, message, ...(ext ? { extend_ms: ext } : {}) });
        },
        page: (tabId, frameId, cmd) => pageRun(c, tabId, frameId, cmd),
      };

      Promise.resolve()
        .then(ready)
        .then(() => {
          ctx.check();
          const h = handlers[c.tool] ?? handlers.__page;
          return h(ctx);
        })
        .then(
          (r) => finish(c, { ok: true, ...r, meta: { ...r?.meta, ms: Math.round(performance.now() - c.t0) } }),
          (e) => finish(c, toFailure(e)),
        );
    }

    function armDeadline(c) {
      clearTimeout(c.timer);
      c.timer = setTimeout(() => {
        if (c.inPageTab !== null) onStuckInPage(c.inPageTab);
        abort(c, c.started
          ? err("timeout", `timed out after ${Math.round(performance.now() - c.t0)} ms; ${MAY_HAVE_RUN}`)
          : err("not_started", "the call expired while waiting for an earlier action on this tab; not executed"));
      }, Math.max(0, c.deadline - Date.now()));
    }

    function finish(c, r) {
      if (c.done) return;
      c.done = true;
      clearTimeout(c.timer);
      calls.delete(c.id);
      send({ type: "result", id: c.id, ...neutral(r) });
    }

    function abort(c, reason) {
      if (c.done) return;
      c.ctl.abort(reason);
      let r = toFailure(reason);
      try {
        r = c.describe?.(r) ?? r;
      } catch {}
      finish(c, r);
      if (c.started) for (const [tabId, frameId] of c.frames.values()) pageAbort(tabId, frameId, c.id);
    }

    const stoppedReason = (c, why) =>
      c.started ? err(why === "disconnect" ? "browser_disconnected" : "cancelled", `${why}; ${MAY_HAVE_RUN}`)
        : err("not_started", `${why} before the call started; not executed`);

    function cancel(id) {
      const c = calls.get(id);
      if (c) abort(c, stoppedReason(c, "cancelled"));
    }

    function abortSession(session, why = "session ended") {
      for (const c of [...calls.values()]) if (c.session === session) abort(c, stoppedReason(c, why));
    }

    function abortAll(why = "disconnect") {
      for (const c of [...calls.values()]) abort(c, stoppedReason(c, why));
    }

    const RUN = (cmd) => (globalThis.__ffa?.run ? globalThis.__ffa.run(cmd) : "__ffa_not_loaded");

    async function pageRun(c, tabId, frameId, cmd) {
      assertJsonOnly(cmd);
      c.frames.set(`${tabId}:${frameId}`, [tabId, frameId]);
      const target = { tabId, frameIds: [frameId] };
      const exec = () => browser.scripting.executeScript({ target, func: RUN, args: [cmd] });
      c.inPageTab = tabId;
      try {
        let [r] = await race(exec(), c.ctl.signal);
        if (r?.result === "__ffa_not_loaded") {
          await race(ffa.listeners.injectAgent(tabId, frameId), c.ctl.signal);
          [r] = await race(exec(), c.ctl.signal);
          if (r?.result === "__ffa_not_loaded") throw err("internal", "the content agent did not load into the page");
        }
        if (r?.error) throw err("script_error", String(r.error?.message ?? r.error));
        return r?.result;
      } catch (e) {
        throw scriptingError(e, tabId, frameId, (await browser.tabs.get(tabId).catch(() => null))?.url);
      } finally {
        c.inPageTab = null;
      }
    }

    return { call, cancel, abortSession, abortAll, get inflight() { return calls.size; } };
  }

  function scriptingError(e, tabId, frameId, url) {
    if (e instanceof FfaError || e?.name === "AbortError") return e;
    const msg = String(e?.message ?? e);
    if (/invalid tab id|no tab with id/i.test(msg)) return err("no_such_tab", `No tab with id: ${tabId}`);
    if (/frame/i.test(msg) && /not found|invalid/i.test(msg)) return err("no_such_tab", `frame ${frameId} of tab ${tabId} is gone`);
    if (/missing host permission|cannot access|restricted/i.test(msg)) {
      const blank = url === "about:blank" ? "; navigate the tab to a web page first" : "";
      return err("restricted_page", `Cannot access this page (tab ${tabId}${url ? `, ${url}` : ""}): extensions are not allowed to run there${blank}`);
    }
    return err("script_error", msg);
  }

  ffa.dispatch = { createDispatcher, err, FfaError, race, sleep, toolMeta, scriptingError, assertJsonOnly, MAY_HAVE_RUN };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.dispatch;
