(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const S = () => ffa.sessions;
  const PAGE_MS = 1000;
  // ARCHITECTURE.md §9 wording; the dialog opened before Gillie's hook could answer it
  const BLOCKING = "a page dialog may be blocking; ask the user to dismiss it";

  const nextOf = new Map();
  const sessionOf = new Map();
  // [dialog: …] notes drained from documents that were navigated away from, and those drains still running
  const pending = new Map();
  const drains = new Map();

  // MAIN world, all frames. A paused page task means a native modal opened before the hook landed (measured: executeScript
  // still runs during the modal; an inline script shows as currentScript, a DOMContentLoaded/load handler as a started, unfinished event).
  function pageDialogs(drain) {
    const nt = performance.getEntriesByType("navigation")[0];
    const paused = !!document.currentScript ||
      (!!nt && ((nt.domContentLoadedEventStart > 0 && nt.domContentLoadedEventEnd === 0) || (nt.loadEventStart > 0 && nt.loadEventEnd === 0)));
    let records = [];
    try {
      if (drain) records = globalThis.__ffa?.hook?.drainDialogs?.() ?? [];
    } catch {}
    return { paused, records };
  }

  const inPage = (tabId, func, args = [], frameIds) => {
    const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
    const run = browser.scripting.executeScript({ target, world: "MAIN", func, args, injectImmediately: true }).catch(() => []);
    return Promise.race([run, new Promise((r) => setTimeout(r, PAGE_MS, []))]);
  };

  async function sessionFor(tabId) {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    return tab && Object.entries(S().all()).find(([, s]) => S().isMember(s, tab))?.[0];
  }

  const policyFor = async (tabId) => ({ next: nextOf.get(tabId) ?? null, session: sessionOf.get(await sessionFor(tabId)) ?? null });

  // MAIN world: "next" goes to the top document only, "session" to same-origin frames only; a cross-origin frame never gets the answer
  function pagePolicy(p) {
    let same = window === top;
    try {
      same ||= top.location.origin === location.origin;
    } catch {}
    globalThis.__ffa?.hook?.setPolicy?.(window === top ? p : { next: null, session: same ? p.session : null });
  }

  const push = (tabId, p, frameIds) => inPage(tabId, pagePolicy, [p], frameIds);

  // the drain of the document this tab left decides first whether a "next" was used there
  async function arm(tabId, frameId) {
    await drains.get(tabId);
    if (!nextOf.has(tabId) && !sessionOf.size) return;
    const p = await policyFor(tabId);
    if (p.next || p.session) await push(tabId, p, [frameId]);
  }

  // "next" is one-shot per tab: reported at once, so a document left before its drain cannot leave it armed for the next one
  globalThis.browser?.runtime.onMessage.addListener((m, sender) => {
    if (m?.type === "ffa_next_used" && sender.frameId === 0 && sender.tab?.id != null) nextOf.delete(sender.tab.id);
  });

  const answerText = (r) =>
    r.type === "alert" ? "ok" : r.type === "confirm" ? String(!!r.answer) : typeof r.answer === "string" ? ffa.sanitize.quote(r.answer, 80) : "null";

  function note(r) {
    const type = ["alert", "confirm", "prompt"].includes(r?.type) ? r.type : "dialog";
    const head = `[dialog: ${type} ${ffa.sanitize.quote(r?.message)} → `;
    if (r?.by === "next" || r?.by === "session") return `${head}answered ${answerText(r)} (handle_dialog ${r.by})]`;
    return `${head}auto-answered ${answerText(r)}${type === "alert" ? "" : "; change with handle_dialog"}]`;
  }

  function collect(res) {
    const out = [];
    let usedNext = false;
    let paused = false;
    for (const r of res) {
      const v = r?.result;
      if (!v || typeof v !== "object") continue;
      for (const rec of Array.isArray(v.records) ? v.records.slice(0, 20) : []) {
        if (!rec || typeof rec !== "object") continue;
        usedNext ||= rec.by === "next" && r.frameId === 0;
        out.push(note(rec));
      }
      paused ||= v.paused === true;
    }
    return { out, usedNext, paused };
  }

  // integrator: top-frame webNavigation.onBeforeNavigate of an agent tab; the leaving document's dialogs are kept for the next result
  function leaving(tabId) {
    const p = (async () => {
      await drains.get(tabId);
      const { out, usedNext } = collect(await inPage(tabId, pageDialogs, [true]));
      if (out.length) pending.set(tabId, [...(pending.get(tabId) ?? []), ...out].slice(-20));
      if (usedNext) nextOf.delete(tabId);
    })().catch(() => {});
    const mine = p.finally(() => drains.get(tabId) === mine && drains.delete(tabId));
    drains.set(tabId, mine);
    return mine;
  }

  // [dialog: …] lines for the next result: dialogs the hook answered since the last call, plus a note while one may be blocking
  async function notes(tabId) {
    await drains.get(tabId);
    const { out, usedNext, paused } = collect(await inPage(tabId, pageDialogs, [true]));
    const left = pending.get(tabId) ?? [];
    pending.delete(tabId);
    if (usedNext && nextOf.delete(tabId)) push(tabId, await policyFor(tabId));
    return paused ? [...left, ...out, `[dialog: ${BLOCKING}]`] : [...left, ...out];
  }

  // a dialog the hook answered since the last result, without draining it (notes() still reports it)
  async function answered(tabId) {
    if (pending.get(tabId)?.length) return true;
    const res = await inPage(tabId, () => (globalThis.__ffa?.hook?.dialogCount?.() ?? 0) > 0);
    return res.some((r) => r?.result === true);
  }

  // throws dialog_blocking when a native dialog that escaped the hook holds the tab
  async function check(tabId) {
    const res = await inPage(tabId, pageDialogs, [false]);
    if (res.some((r) => r?.result?.paused === true)) throw err("dialog_blocking", BLOCKING);
  }

  async function handle(ctx) {
    const { tabId, accept, text, scope = "next" } = ctx.args;
    if (typeof accept !== "boolean") throw err("bad_args", "accept must be a boolean");
    if (text !== undefined && typeof text !== "string") throw err("bad_args", "text must be a string");
    if (scope !== "next" && scope !== "session") throw err("bad_args", 'scope must be "next" or "session"');
    const tab = await S().agentTab(ctx, tabId, { permClass: ffa.dispatch.toolMeta.permission(ctx.tool, ctx.args) });
    return ffa.queue.run(tab.id, ctx, async () => {
      ctx.start();
      const p = { accept, ...(text !== undefined ? { text } : {}) };
      if (scope === "next") nextOf.set(tab.id, p);
      else sessionOf.set(ctx.session, p);
      const tabs = scope === "next" ? [tab] : await S().tabsOf(ctx.session);
      await Promise.all(tabs.map(async (t) => push(t.id, await policyFor(t.id))));
      const what = `${scope === "next" ? "Next dialog" : "Dialogs in this session"} will be answered: accept=${accept}`;
      const out = text !== undefined ? `${what}, text=${ffa.sanitize.quote(text, 80)}` : what;
      return S().withContext(ctx.session, tab.id, { content: [{ type: "text", text: out }] });
    });
  }

  // MAIN world, all frames: activation decides (S8); handlers registered before the hook are invisible, so they are never counted
  function pageBeforeunload(force) {
    const active = !!navigator.userActivation?.hasBeenActive;
    const ffa = (globalThis.__ffa ??= {});
    if (force && !ffa.unforce) {
      const P = BeforeUnloadEvent.prototype;
      const saved = { rv: Object.getOwnPropertyDescriptor(P, "returnValue"), pd: Object.getOwnPropertyDescriptor(P, "preventDefault") };
      let removed = [];
      try {
        removed = ffa.hook?.removeBeforeunload?.() ?? [];
      } catch {}
      const onb = window.onbeforeunload;
      window.onbeforeunload = null;
      const stop = (e) => e.stopImmediatePropagation();
      EventTarget.prototype.addEventListener.call(window, "beforeunload", stop, true);
      // a capture listener registered before this one still runs first; its cancel calls become no-ops
      Object.defineProperty(P, "returnValue", { configurable: true, get: () => "", set() {} });
      Object.defineProperty(P, "preventDefault", { configurable: true, value() {} });
      ffa.unforce = () => {
        delete ffa.unforce;
        EventTarget.prototype.removeEventListener.call(window, "beforeunload", stop, true);
        for (const [k, d] of [["returnValue", saved.rv], ["preventDefault", saved.pd]]) d ? Object.defineProperty(P, k, d) : delete P[k];
        window.onbeforeunload ??= onb;
        for (const [fn, opts] of removed) window.addEventListener("beforeunload", fn, opts);
      };
    }
    return active;
  }

  const restoreBeforeunload = (tabId) => inPage(tabId, () => globalThis.__ffa?.unforce?.());

  // call before navigating an agent tab away from its document; best effort (S8)
  async function beforeNavigate(tabId, force) {
    const res = await inPage(tabId, pageBeforeunload, [!!force]);
    if (!force && res.some((r) => r?.result === true))
      throw err("navigate_beforeunload_blocked",
        "The page has user activation and may ask to confirm leaving (beforeunload); pass force: true to leave anyway");
  }

  const forget = (tabId) => (nextOf.delete(tabId), pending.delete(tabId));
  const sessionEnded = (sid) => sessionOf.delete(sid);

  ffa.dialogs = { handle, notes, answered, check, arm, beforeNavigate, restoreBeforeunload, leaving, forget, sessionEnded, note };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.dialogs;
