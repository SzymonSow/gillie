(() => {
  const ffa = (globalThis.__ffa ??= {});
  if (ffa.wait) return;

  const A = () => ffa.agent;
  const SKIP = new Set(["script", "style", "template", "noscript"]);
  const STATES = new Set(["visible", "hidden", "attached"]);
  const waits = new Map();
  // observer callbacks of waits already stopped: a leaked observer would re-evaluate on every page mutation (test probe)
  let late = 0;

  // text of el without script-like children, which a page does not show
  const textOf = (el) =>
    [...el.childNodes].map((n) => (n.nodeType === 3 ? n.data : n.nodeType === 1 && !SKIP.has(n.localName) ? n.textContent : "")).join("");
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const visible = (el) => {
    if (!el?.isConnected || el.checkVisibility?.({ checkVisibilityCSS: true, opacityProperty: true }) === false) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };

  // the smallest elements whose text contains the needle, script-like content skipped; the first visible one when asked
  function findText(root, needle, wantVisible) {
    let fallback = null;
    const visit = (el) => {
      let inner = false;
      for (const c of el.children) {
        if (SKIP.has(c.localName) || !norm(textOf(c)).includes(needle)) continue;
        inner = true;
        const hit = visit(c);
        if (hit) return hit;
      }
      if (inner) return null;
      if (!wantVisible || visible(el)) return el;
      fallback ??= el;
      return null;
    };
    const root0 = root ?? document.documentElement;
    if (!root0 || !norm(textOf(root0)).includes(needle)) return null;
    return visit(root0) ?? (wantVisible ? null : fallback);
  }

  function urlMatcher(s) {
    const m = /^\/(.+)\/([a-z]*)$/.exec(s);
    if (!m) return (u) => u.includes(s);
    const re = new RegExp(m[1], m[2]);
    return (u) => re.test(u);
  }

  // one evaluation of the condition: {met, line}; the line (and its ref) is made only once the condition holds
  function evaluate(w) {
    const { kind, state } = w;
    if (kind === "url") return { met: w.match(location.href), line: location.href };
    if (kind === "ref_gone") {
      const el = w.el?.deref();
      return { met: !el || !el.isConnected || !visible(el), line: `${w.value} is gone` };
    }
    let el;
    if (kind === "ref") el = w.el?.deref() ?? null;
    else if (kind === "selector") {
      const all = [...document.querySelectorAll(w.value)];
      el = state === "attached" ? (all[0] ?? null) : (all.find(visible) ?? null);
    } else el = findText(document.body ?? document.documentElement, w.needle, state !== "attached");
    if (state === "hidden") {
      const met = !el || !visible(el);
      return { met, line: met ? `${kind} ${JSON.stringify(w.value)} is hidden` : null };
    }
    const met = state === "attached" ? !!el?.isConnected : visible(el);
    if (!met) return { met, line: null };
    const line = A().describeRef(el);
    // a nameless match (a paragraph) would not show the text that matched
    const text = kind === "text" && !line.includes('"') ? ` ${JSON.stringify(textOf(el).replace(/\s+/g, " ").trim().slice(0, 100))}` : "";
    return { met, line: line + text };
  }

  function stop(cmd) {
    const w = waits.get(cmd.id);
    if (w) {
      w.mo.disconnect();
      waits.delete(cmd.id);
    }
    return { ok: true, stopped: !!w };
  }

  // cmd: {id, text|selector|ref|ref_gone|url, state}; network_idle_ms is background-only
  function arm(cmd) {
    const { fail } = A();
    const kinds = ["text", "selector", "ref", "ref_gone", "url"].filter((k) => cmd[k] != null);
    if (kinds.length !== 1) return fail("bad_args", "exactly one of text, selector, ref, ref_gone, url is required");
    const kind = kinds[0];
    const value = cmd[kind];
    const state = cmd.state ?? "visible";
    if (!STATES.has(state)) return fail("bad_args", "state must be visible, hidden or attached");
    if (typeof value !== "string" || !value) return fail("bad_args", `${kind} must be a non-empty string`);
    stop(cmd);
    const w = { id: cmd.id, kind, value, state, t0: performance.now(), metAt: null, metLine: null };
    if (kind === "text") w.needle = norm(value);
    if (kind === "url") {
      try {
        w.match = urlMatcher(value);
      } catch (e) {
        return fail("bad_args", `invalid url pattern: ${e.message}`);
      }
    }
    if (kind === "selector") {
      try {
        document.querySelector(value);
      } catch {
        return fail("bad_args", `invalid selector: ${value}`);
      }
    }
    if (kind === "ref" || kind === "ref_gone") {
      const r = A().resolveRef(value);
      if (!r.ok && kind === "ref") return r;
      w.el = r.ok ? new WeakRef(r.el) : null;
    }
    // records the first moment the condition held, so a state that flips back between background polls still counts
    w.mo = new MutationObserver(() => {
      if (waits.get(w.id) !== w) return void late++;
      if (w.metAt != null) return;
      const r = evaluate(w);
      if (!r.met) return;
      w.metAt = performance.now();
      w.metLine = r.line;
      browser.runtime.sendMessage({ type: "ffa_wait", id: w.id }).catch(() => {});
    });
    w.mo.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
    waits.set(cmd.id, w);
    A().onAbort(cmd.id, () => stop(cmd));
    return check(cmd);
  }

  // background poll every 100 ms: {met, line, ms, hidden}; a met wait is stopped
  function check(cmd) {
    const w = waits.get(cmd.id);
    if (!w) return A().fail("cancelled", "this wait is not armed here (the page navigated or the wait was stopped)");
    let met = w.metAt != null;
    let line = w.metLine;
    let at = w.metAt;
    if (!met) {
      const r = evaluate(w);
      met = r.met;
      line = r.line;
      at = performance.now();
    }
    if (met) stop(cmd);
    return { ok: true, met, line: met ? line : null, ms: Math.round((met ? at : performance.now()) - w.t0), hidden: document.hidden };
  }

  ffa.wait = { arm, check, stop, active: () => waits.size, late: () => late };
})();
