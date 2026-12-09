(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const CAP = 2000;

  const watched = new Map();

  const originOf = (url) => {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  };

  // one non-blocking listener set per agent tab, filtered by tabId, so other tabs are never observed (ADR-24)
  function watch(tabId) {
    if (watched.has(tabId)) return;
    const w = { ring: [], byId: new Map(), origin: null };
    const before = (d) => {
      if (d.type === "main_frame") {
        const o = originOf(d.url);
        // a cross-origin top-level navigation starts a fresh log (TOOLS.md)
        if (w.origin && o !== w.origin) w.ring.length = 0, w.byId.clear();
        w.origin = o;
      }
      const e = { requestId: d.requestId, url: d.url, method: d.method, type: d.type, ts: d.timeStamp, frameId: d.frameId };
      w.ring.push(e);
      w.byId.set(d.requestId, e);
      if (w.ring.length > CAP) w.byId.delete(w.ring.shift().requestId);
    };
    const end = (d, k) => {
      const e = w.byId.get(d.requestId);
      if (e) (e[k] = k === "error" ? d.error : d.statusCode), (e.end = d.timeStamp);
    };
    const redirected = (d) => end(d, "status");
    const completed = (d) => end(d, "status");
    const failed = (d) => end(d, "error");
    const filter = { urls: ["<all_urls>"], tabId };
    const wr = browser.webRequest;
    wr.onBeforeRequest.addListener(before, filter);
    wr.onBeforeRedirect.addListener(redirected, filter);
    wr.onCompleted.addListener(completed, filter);
    wr.onErrorOccurred.addListener(failed, filter);
    w.stop = () => {
      wr.onBeforeRequest.removeListener(before);
      wr.onBeforeRedirect.removeListener(redirected);
      wr.onCompleted.removeListener(completed);
      wr.onErrorOccurred.removeListener(failed);
    };
    watched.set(tabId, w);
    browser.tabs.get(tabId).then((t) => (w.origin ??= originOf(t.url)), () => {});
  }

  function unwatch(tabId) {
    watched.get(tabId)?.stop();
    watched.delete(tabId);
  }

  const ring = (tabId) => watched.get(tabId)?.ring ?? [];
  const tabs = () => [...watched.keys()];

  const redact = (url) => ffa.sanitize.redactUrl(url);

  const status = (e) => (e.error ? `failed (${e.error})` : e.status ?? "pending");

  // pure: the tool's text for a ring
  function format(entries, { urlPattern, limit = 100 } = {}) {
    const list = entries.map((e) => ({ ...e, url: redact(e.url) })).filter((e) => !urlPattern || e.url.includes(urlPattern));
    const filtered = urlPattern ? ` (filtered by URL pattern: ${ffa.sanitize.quote(urlPattern)})` : "";
    if (!list.length)
      return `No network requests found for this tab${filtered}. Recording starts when the tab joins the agent group; reload the page to capture its load.`;
    const shown = list.slice(0, limit);
    const head = `Found ${list.length} network requests${filtered}${shown.length < list.length ? ` (showing first ${shown.length} of ${list.length})` : ""}:`;
    const item = (e, i) => [
      `${i}. url: ${ffa.sanitize.escapeTitleUrl(e.url.length > 2000 ? `${e.url.slice(0, 2000)}…` : e.url)}`,
      `   method: ${e.method}`,
      `   statusCode: ${status(e)}`,
      `   type: ${e.type}`,
      ...(e.end != null ? [`   duration: ${Math.round(e.end - e.ts)} ms`] : []),
    ].join("\n");
    return `${head}\n\n${shown.map((e, i) => item(e, i + 1)).join("\n\n")}`;
  }

  async function read(ctx) {
    const { tabId, urlPattern, clear = false, limit = 100 } = ctx.args;
    if (urlPattern !== undefined && typeof urlPattern !== "string") throw err("bad_args", "urlPattern must be a string");
    if (typeof clear !== "boolean") throw err("bad_args", "clear must be a boolean");
    if (!(Number.isInteger(limit) && limit >= 1)) throw err("bad_args", "limit must be a positive integer");
    const S = ffa.sessions;
    const tab = await S.agentTab(ctx, tabId, { permClass: ffa.dispatch.toolMeta.permission(ctx.tool, ctx.args) });
    ctx.start();
    const w = watched.get(tab.id);
    const out = format(w?.ring ?? [], { urlPattern, limit });
    if (clear && w) w.ring.length = 0, w.byId.clear();
    return S.withContext(ctx.session, tab.id, { content: [{ type: "text", text: out }] });
  }

  ffa.network = { watch, unwatch, ring, tabs, read, format, redact };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.network;
