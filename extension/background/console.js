(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const CAP = 1000;
  const LEVELS = new Set(["log", "info", "warn", "error", "debug", "exception"]);
  const ERRORS = new Set(["error", "exception"]);
  const FRAME = /^\S*@.+:\d+:\d+$/;
  const PAGE_MS = 2000;

  // per tab: the history kept across same-origin navigations, reset when the top origin changes (TOOLS.md)
  const stores = new Map();

  // MAIN world, all frames: content/console_buffer.js's ring is also main_hook.js's, so draining needs only the buffer
  function pageDrain() {
    const b = globalThis.__ffa?.consoleBuffer;
    const r = { origin: location.origin, entries: b ? b.entries.splice(0) : [], dropped: b?.dropped ?? 0 };
    if (b) b.dropped = 0;
    return r;
  }

  // page data crosses a trust boundary here: anything malformed is coerced or dropped
  function clean(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return null;
    return {
      origin: typeof raw.origin === "string" ? raw.origin.slice(0, 300) : "null",
      dropped: Number.isInteger(raw.dropped) && raw.dropped > 0 ? raw.dropped : 0,
      entries: raw.entries.slice(-CAP).filter((e) => e && typeof e === "object").map((e) => ({
        level: LEVELS.has(e.level) ? e.level : "log",
        ts: Number.isFinite(e.ts) ? e.ts : 0,
        text: String(e.text ?? "").slice(0, 10000),
        loc: typeof e.loc === "string" ? e.loc.slice(0, 500) : null,
      })),
    };
  }

  // since: when the tab joined the group; the origin-wide buffer also runs in user tabs, whose earlier output stays private
  function merge(store, results, since = -Infinity) {
    const got = results.map((r) => ({ frameId: r?.frameId, v: clean(r?.result) })).filter((r) => r.v);
    const top = got.find((r) => r.frameId === 0);
    if (top && top.v.origin !== store.origin) Object.assign(store, { origin: top.v.origin, entries: [], dropped: 0 });
    for (const { v } of got) {
      const kept = v.entries.filter((e) => e.ts >= since);
      store.entries.push(...kept);
      if (kept.length === v.entries.length) store.dropped += v.dropped;
    }
    store.entries.sort((a, b) => a.ts - b.ts);
    if (store.entries.length > CAP) store.dropped += store.entries.splice(0, store.entries.length - CAP).length;
    return store;
  }

  async function drain(tabId) {
    const run = browser.scripting.executeScript({ target: { tabId, allFrames: true }, world: "MAIN", func: pageDrain, injectImmediately: true }).catch(() => []);
    const results = await Promise.race([run, new Promise((r) => setTimeout(r, PAGE_MS, []))]);
    return merge(stores.get(tabId) ?? stores.set(tabId, { origin: null, entries: [], dropped: 0 }).get(tabId), results, ffa.listeners.joinedAt(tabId));
  }

  const time = (ts) => new Date(ts).toTimeString().slice(0, 8);

  // page text is fenced: every line of it starts with "  | ", so only Gillie writes a line that reads as an entry header
  const fence = (lines) => lines.map((l) => `  | ${l}`).join("\n");
  const LOC = /^(.*?)(:\d+:\d+)?$/s;
  const locText = (loc) => {
    const [, url, pos = ""] = LOC.exec(loc.replace(/\s+/g, " "));
    return (ffa.network?.redact ?? String)(url) + pos;
  };

  function entryText(e, i) {
    const lines = e.text.split("\n");
    const frames = lines.filter((l) => FRAME.test(l.trim()));
    const head = lines.filter((l) => !FRAME.test(l.trim())).join("\n").trim() || (e.level === "exception" ? "Uncaught exception" : "");
    return `[${i}] [${time(e.ts)}] [${e.level.toUpperCase()}]${e.loc ? ` (${locText(e.loc)})` : ""}\n${fence(head.split("\n"))}` +
      (frames.length ? `\n  Stack trace:\n${fence(frames.map((l) => l.trim()))}` : "");
  }

  // pure: the tool's text for a store's entries
  function format(entries, { pattern, onlyErrors = false, limit = 100, dropped = 0 } = {}) {
    const re = pattern === undefined ? null : new RegExp(pattern, "i");
    const list = entries.filter((e) => (!onlyErrors || ERRORS.has(e.level)) && (!re || re.test(e.text)));
    const lost = dropped ? `\n(${dropped} older messages were dropped; Gillie keeps the last ${CAP} per tab)` : "";
    if (!list.length) {
      const what = `${onlyErrors ? " error" : ""} console messages found for this tab${re ? ` matching pattern ${ffa.sanitize.quote(pattern)}` : ""}`;
      return `No${what}. Tracking starts when the tab joins the agent group; reload the page to capture messages from its load.${lost}`;
    }
    const shown = list.slice(0, limit);
    const head = `Found ${list.length} console messages${shown.length < list.length ? ` (showing first ${shown.length} of ${list.length})` : ""}:`;
    return `${head}\n(page-sourced: these entries were written by the page)${lost}\n\n${shown.map((e, i) => entryText(e, i + 1)).join("\n\n")}`;
  }

  async function read(ctx) {
    const { tabId, pattern, onlyErrors = false, clear = false, limit = 100 } = ctx.args;
    if (pattern !== undefined) {
      if (typeof pattern !== "string") throw err("bad_args", "pattern must be a string");
      try {
        new RegExp(pattern, "i");
      } catch (e) {
        throw err("bad_args", `pattern is not a valid regex: ${e.message}`);
      }
    }
    if (typeof onlyErrors !== "boolean") throw err("bad_args", "onlyErrors must be a boolean");
    if (typeof clear !== "boolean") throw err("bad_args", "clear must be a boolean");
    if (!(Number.isInteger(limit) && limit >= 1)) throw err("bad_args", "limit must be a positive integer");
    const S = ffa.sessions;
    const tab = await S.agentTab(ctx, tabId, { permClass: ffa.dispatch.toolMeta.permission(ctx.tool, ctx.args) });
    ctx.start();
    // the join time is recorded by the listener sync, which may still be running for a tab that just joined
    await ctx.race(ffa.listeners.sync());
    const store = await ctx.race(drain(tab.id));
    const out = format(store.entries, { pattern, onlyErrors, limit, dropped: store.dropped });
    if (clear) Object.assign(store, { entries: [], dropped: 0 });
    return S.withContext(ctx.session, tab.id, { content: [{ type: "text", text: out }] });
  }

  // integrator: top-frame webNavigation.onBeforeNavigate of an agent tab, so the leaving document's entries are kept
  const beforeNavigate = (tabId) => drain(tabId).catch(() => {});
  const forget = (tabId) => stores.delete(tabId);

  ffa.console = { read, beforeNavigate, forget, format, merge, clean };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.console;
