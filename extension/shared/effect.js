(() => {
  const ffa = (globalThis.__ffa ??= {});

  // webRequest types that can be a page's reaction to an action; beacon, ping, image, media, font, stylesheet and csp_report never count
  const COUNTED_TYPES = new Set(["xmlhttprequest", "fetch", "main_frame", "sub_frame"]);
  const STATES = ["aria-expanded", "aria-checked", "aria-selected", "aria-pressed", "checked", "open"];
  const OVERLAY_VERB = { dialog: "dialog opened", alertdialog: "dialog opened", menu: "menu opened", listbox: "listbox opened" };
  const MAX_EFFECTS = 3;
  const BASELINE_MS = 2000;

  const show = (v) => (v == null ? "unset" : String(v));
  const quote = (s) => {
    const t = String(s ?? "").replace(/\s+/g, " ").trim();
    return t ? ` "${t.length > 80 ? t.slice(0, 79) + "…" : t}"` : "";
  };

  function pathKey(url) {
    try {
      const u = new URL(url);
      return u.origin + u.pathname;
    } catch {
      return String(url).split(/[?#]/)[0];
    }
  }

  // a cache buster or request id: a timestamp, a long hex or base64url token, a UUID
  const VOLATILE = /^(\d{8,}|[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

  // a poll with a cache buster matches its earlier runs; "Next page" (page=2 after page=1) is a new request (R12)
  function requestKey(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return String(url).split("#")[0];
    }
    const q = u.search.slice(1).split("&").filter((p) => {
      if (!p) return false;
      const i = p.indexOf("=");
      const [k, v] = i < 0 ? ["", p] : [p.slice(0, i), p.slice(i + 1)];
      return k !== "_" && !VOLATILE.test(decodeURIComponent(v.replace(/\+/g, " ")).trim());
    });
    return `${u.origin}${u.pathname}?${q.sort().join("&")}`;
  }

  // records per ms over the last ≤2 s of 100 ms buckets: [{t: bucket start ms, n}]
  function baselineRate(buckets, now, startedAt = -Infinity) {
    const from = Math.max(now - BASELINE_MS, startedAt);
    let n = 0;
    for (const b of buckets) if (b.t >= from - 100 && b.t < now) n += b.n;
    return n / Math.max(now - from, 100);
  }

  // INPUT.md §4.4: a body-wide burst counts only above max(3 × expected, expected + 20) records
  const burstThreshold = (rate, windowMs) => {
    const expected = rate * Math.max(windowMs, 0);
    return Math.max(3 * expected, expected + 20);
  };

  // o: {before, after, selfFocus, target, added:[{role,name}], live:[text], fresh, body:{count, rate, windowMs}}
  // before/after probes: {url, focus:{id, desc}, state:{name: value}, value, overlays, connected}
  function classify(o) {
    const out = [];
    const b = o.before ?? {};
    const a = o.after ?? {};
    if (b.url && a.url && b.url !== a.url) out.push({ kind: "url", text: `URL changed → ${a.url}` });
    for (const added of o.added ?? []) {
      const verb = OVERLAY_VERB[added.role];
      out.push({ kind: "overlay", text: verb ? `${verb}${quote(added.name)}` : `${added.role}${quote(added.name)}` });
    }
    if (!(o.added ?? []).length && (a.overlays ?? 0) > (b.overlays ?? 0)) out.push({ kind: "overlay", text: "dialog or menu opened" });
    for (const t of o.live ?? []) out.push({ kind: "live", text: `live region${quote(t)}` });
    for (const k of STATES) {
      const from = b.state?.[k];
      const to = a.state?.[k];
      if (from !== to && !(from == null && to == null)) out.push({ kind: "state", text: `${k} ${show(from)}→${show(to)}` });
    }
    if (b.value !== undefined && b.value !== a.value) out.push({ kind: "value", text: "value changed" });
    const bf = b.focus?.id ?? null;
    const af = a.focus?.id ?? null;
    if (bf !== af && af !== o.selfFocus) out.push({ kind: "focus", text: `focus moved to ${a.focus?.desc || "the page"}` });
    // key and type probes also carry the selection and the page scroll position
    if ((b.state?.selection ?? null) !== (a.state?.selection ?? null)) out.push({ kind: "selection", text: "selection changed" });
    if ((b.state?.scroll ?? null) !== (a.state?.scroll ?? null)) out.push({ kind: "scroll", text: `scrolled to ${a.state?.scroll}` });
    if (b.connected && a.connected === false) out.push({ kind: "target", text: "target removed" });
    else if (o.target > 0) out.push({ kind: "target", text: `target changed (${o.target} mutation${o.target === 1 ? "" : "s"})` });
    const body = o.body ?? { count: 0, rate: 0, windowMs: 0 };
    const burst = body.count > burstThreshold(body.rate, body.windowMs);
    // fresh: records on nodes that were quiet during the baseline, so a ticking clock or carousel is not one
    if (!out.length && (o.fresh > 0 || burst)) {
      const n = burst ? body.count : o.fresh;
      out.push({ kind: "elsewhere", weak: true, text: `dom changed elsewhere (${n} mutation${n === 1 ? "" : "s"})` });
    }
    return out;
  }

  // requests: [{method, url, type}] seen since the action; baseline: URLs requested in the 10 s before it
  function requestEffects(requests, baseline) {
    const seen = new Set([...(baseline ?? [])].map(requestKey));
    const keysOf = new Map();
    for (const k of seen) keysOf.set(pathKey(k), (keysOf.get(pathKey(k)) ?? 0) + 1);
    for (const r of requests ?? []) {
      if (!COUNTED_TYPES.has(r.type)) continue;
      if (r.type === "main_frame") return [{ kind: "navigation", text: `navigation started → ${r.url}` }];
      // a path whose query already varied on its own is a poll, whatever its next query
      if (seen.has(requestKey(r.url)) || (keysOf.get(pathKey(r.url)) ?? 0) >= 2) continue;
      let p;
      try {
        p = new URL(r.url).pathname;
      } catch {
        p = pathKey(r.url);
      }
      return [{ kind: "request", text: `request ${r.method ?? "GET"} ${p}` }];
    }
    return [];
  }

  const NOTE_HIDDEN = "[note: background tab — the page may defer work until the tab is visible]";

  // in: {effects (content classify), requests, baseline, navigation (url), newTab (id), dialog (one was answered), prevented, hidden, l1a}
  function summarize(i) {
    const lead = [];
    if (i.navigation) lead.push({ kind: "navigation", text: `navigation started → ${i.navigation}` });
    if (i.newTab != null) lead.push({ kind: "tab", text: `new tab ${i.newTab}` });
    if (i.dialog) lead.push({ kind: "dialog", text: "page dialog opened" });
    const req = requestEffects(i.requests, i.baseline).filter((e) => !(i.navigation && e.kind === "navigation"));
    let effects = [...lead, ...(i.effects ?? []), ...req];
    if (effects.some((e) => !e.weak)) effects = effects.filter((e) => !e.weak);
    const parts = effects.slice(0, MAX_EFFECTS).map((e) => `[effect: ${e.text}]`);
    if (!effects.length)
      parts.push(
        `[effect: none — the page may ignore synthetic input; try form_input, key "Enter", ${i.l1a ? "javascript_tool, or trusted:true" : "or javascript_tool"}]`,
      );
    if (i.prevented) parts.push("[note: page called preventDefault]");
    if (!effects.length && i.hidden) parts.push(NOTE_HIDDEN);
    return { counted: effects.length > 0, effects, text: parts.join(" ") };
  }

  ffa.effect = { classify, requestEffects, summarize, baselineRate, burstThreshold, pathKey, requestKey, NOTE_HIDDEN, COUNTED_TYPES };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.effect;
