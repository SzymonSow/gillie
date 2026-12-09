(() => {
  const ffa = (globalThis.__ffa ??= {});

  // Firefox's default extensions.webextensions.restrictedDomains
  const RESTRICTED_DOMAINS = new Set([
    "accounts-static.cdn.mozilla.net", "accounts.firefox.com", "addons.cdn.mozilla.net", "addons.mozilla.org",
    "api.accounts.firefox.com", "content.cdn.mozilla.net", "discovery.addons.mozilla.org", "install.mozilla.org",
    "oauth.accounts.firefox.com", "profile.accounts.firefox.com", "support.mozilla.org", "sync.services.mozilla.com",
  ]);
  const CLASSES = new Set([
    "navigate", "read", "click", "type", "upload_image", "execute_javascript", "read_console_messages", "read_network_requests",
  ]);
  const READ_CLASSES = new Set(["read", "read_console_messages", "read_network_requests"]);
  const MODES = ["ask", "allow_listed_only", "skip"];
  const PROTECTED = new Set(["password", "otp", "cc"]);
  const NOT_IN_GROUP = "Must be a tab in the current group. Use tabs_context_mcp first";
  const PAUSED = "Gillie is paused; ask the user to resume it in the Gillie toolbar popup";
  const STOPPED = "the user stopped this session in the Gillie toolbar popup; call tabs_context_mcp to continue";
  const DENIED = "Permission denied by user. Do not attempt to work around this.";
  const WITHHELD = "this result was withheld, because the tab left the site that this call was checked on";
  const VERBS = {
    navigate: "navigate to", read: "read", click: "click on", type: "type on", upload_image: "upload files to",
    execute_javascript: "run JavaScript on", read_console_messages: "read console messages of",
    read_network_requests: "read network requests of",
  };

  function parse(url) {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  }

  // "bank.example." is the same site as "bank.example"
  const hostName = (u) => (u?.hostname ?? "").replace(/\.+$/, "");

  function allowedUrl(url) {
    if (url === "about:blank") return true;
    const u = parse(url);
    if (!u || !["http:", "https:", "file:"].includes(u.protocol)) return false;
    return !RESTRICTED_DOMAINS.has(hostName(u));
  }

  // grant key of a URL or origin string; null for about:blank, which holds nothing of a site until a frame origin says so
  function originOf(url) {
    if (url == null || url === "about:blank") return null;
    if (url === "null") return "null";
    const u = parse(url);
    if (!u) return String(url);
    if (u.origin !== "null") return u.origin.replace(/\.+(?=(:\d+)?$)/, "");
    return u.protocol === "file:" ? "file://" : `${u.protocol}${u.pathname}`;
  }

  const hostOf = (origin) => (origin && origin !== "null" ? hostName(parse(origin)) : "");

  function normPattern(p) {
    let s = String(p ?? "").trim().toLowerCase();
    if (s.includes("://")) s = hostName(parse(s));
    s = s.replace(/^\*?\.+/, "").replace(/[/:].*$/, "").replace(/\.+$/, "");
    // a URL hostname is always punycode, so a Unicode entry is compared in that form
    return s ? hostName(parse(`http://${s}`)) || s : null;
  }

  function blockedBy(url, blocklist) {
    const host = hostName(parse(url)).toLowerCase();
    if (!host) return null;
    for (const raw of blocklist ?? []) {
      const p = normPattern(raw);
      if (p && (host === p || host.endsWith(`.${p}`))) return p;
    }
    return null;
  }

  // a deny anywhere beats any allow
  function grantFor(grants, origin, cls) {
    let found = null;
    for (const g of grants ?? []) {
      if (g?.origin !== origin || (g.cls !== cls && g.cls !== "*")) continue;
      if (g.decision === "deny") return "deny";
      if (g.decision === "allow") found = "allow";
    }
    return found;
  }

  const label = (origin, parent) => {
    const h = (o) => hostOf(o) || o;
    return parent ? `${h(origin)} inside ${h(parent)}` : h(origin);
  };

  const allow = (via, origin = null) => ({ ok: true, via, origin });
  const deny = (code, message) => ({ ok: false, code, message });

  // i: {session, paused, stopped, member, tool, permClass, url, tabUrl, target, blocklist, grants, mode, testConfig,
  //     installType, approvedOrigin}
  //   url: where the action lands (the target for navigate); null skips the scheme rule (screenshots) and tabUrl gives the
  //   origin and, for a permission class other than navigate, the blocklist host
  //   target: the resolve phase's {frameOrigin, protectionClass}
  // → {ok:true, via, origin} | {ok:false, code, message} | {ok:false, ask:true, code:"permission_denied", ...prompt}
  function decide(i) {
    const { session = null, member, tool, permClass, url = null, tabUrl = null, target = null } = i;
    if (i.paused || session?.paused) return deny("paused", PAUSED);
    if (i.stopped && tool !== "tabs_context_mcp") return deny("paused", STOPPED);
    if (member === false) return deny("not_in_group", NOT_IN_GROUP);

    const fo = target?.frameOrigin ?? null;
    const site = url ?? (permClass && permClass !== "none" && permClass !== "navigate" ? tabUrl : null);
    if (url !== null && !allowedUrl(url)) return deny("restricted_page", `Cannot access a restricted page: ${url}`);
    // an opaque ("null") frame is page content under the top page's rules
    if (fo && fo !== "null" && !allowedUrl(fo)) return deny("restricted_page", `Cannot access a restricted frame: ${fo}`);
    for (const u of [site, fo]) {
      const p = u && u !== "null" ? blockedBy(u, i.blocklist) : null;
      if (p) return deny("blocked_site", `This site is blocked in Gillie settings (${p}); ask the user before trying another way`);
    }

    if (!permClass || permClass === "none") return allow("no_permission_needed");
    if (!CLASSES.has(permClass)) return deny("internal", `unknown permission class: ${permClass}`);

    const top = originOf(url ?? tabUrl);
    const foKey = fo ? originOf(fo) : null;
    const origin = foKey && foKey !== top ? foKey : top;
    const parent = origin !== top ? top : null;
    if (i.approvedOrigin !== undefined && i.approvedOrigin === origin) return allow("user_once", origin);
    if (origin === null) {
      if ((url ?? tabUrl) === "about:blank") return allow("blank_page");
      return { ok: false, ask: true, code: "permission_denied", message: DENIED, origin: null, parent: null,
        label: "an unknown page", permClass, protection: "none", fresh: true, options: ["once", "deny"] };
    }

    const protection = permClass === "type" && PROTECTED.has(target?.protectionClass) ? target.protectionClass : "none";

    const where = label(origin, parent);
    const g = grantFor(i.grants, origin, permClass);
    if (g === "deny") return deny("permission_denied", `${permClass} on ${where} is denied in Gillie settings. Do not attempt to work around this.`);
    const mode = MODES.includes(i.mode) ? i.mode : "ask";
    const unlisted = deny("permission_denied",
      `${where} is not on the Gillie allowed list for ${permClass}; ask the user to allow it in the Gillie toolbar popup`);
    if (mode === "allow_listed_only" && g !== "allow") return unlisted;
    // a file_upload reads local files the page could not reach, so like a protected input every one is asked once
    const once = protection !== "none" || tool === "file_upload";
    if (!once) {
      if (g === "allow") return allow("grant", origin);
      if (mode === "skip") return allow("mode_skip", origin);
    }

    // auto_approve stands in for the user answering "once"; it never overrides a deny or the allowed list
    const host = hostOf(origin);
    if (host && i.installType === "development" && i.testConfig?.auto_approve?.includes(host)) return allow("test_auto_approve", origin);
    const fresh = once || origin === "null";
    return {
      ok: false, ask: true, code: "permission_denied", message: DENIED,
      origin, parent, label: where, permClass, protection, fresh, options: fresh ? ["once", "deny"] : ["once", "always", "deny"],
    };
  }

  const clip = (s, n) => {
    const t = String(s ?? "").replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };

  // what the approval window says the call will do; protected text is never shown, only its length
  function describeAction(tool, args = {}, protection = "none") {
    const a = args ?? {};
    const at = a.ref ? ` on ${a.ref}` : Array.isArray(a.coordinate) ? ` at (${a.coordinate.join(", ")})` : "";
    const secret = protection && protection !== "none";
    switch (tool) {
      case "navigate":
        return `navigate to ${clip(a.url, 200)}`;
      case "form_input":
        return secret ? `fill a ${protection} field (${a.ref})` : `set ${a.ref} to "${clip(a.value, 80)}"`;
      case "javascript_tool":
        return `run JavaScript: ${clip(a.text, 300)}`;
      case "computer":
        if (a.action === "type")
          return secret ? `type ${String(a.text ?? "").length} characters into a ${protection} field` : `type "${clip(a.text, 80)}"`;
        if (a.action === "key") return `press ${clip(a.text, 60)}${secret ? ` in a ${protection} field` : ""}`;
        return `${a.action ?? "computer"}${at}`;
      case "upload_image":
        return `upload an image${at}`;
      case "file_upload": {
        // the file_upload host hook has already turned paths into files: [{name, size, ...}]
        const fs = Array.isArray(a.files) ? a.files : Array.isArray(a.paths) ? a.paths.map((p) => ({ path: String(p) })) : [];
        return `upload ${fs.length} file(s)${at}: ${clip(fs.map((f) => f?.path ?? f?.name).join(", "), 600)}`;
      }
      default:
        return tool;
    }
  }

  const notice = (ask) => `Gillie needs approval: ${VERBS[ask.permClass] ?? ask.permClass} ${ask.label}`;

  // origin pin (ARCHITECTURE §7.4): read-class payloads of a tab that left the checked site are replaced
  function withhold(result, { permClass, pinned, now }) {
    if (!pinned || !READ_CLASSES.has(permClass) || originOf(now) === pinned) return result;
    const { host_hook, ...rest } = result;
    return { ...rest, content: [{ type: "text", text: WITHHELD }] };
  }

  ffa.policyRules = {
    decide, allowedUrl, originOf, hostOf, normPattern, blockedBy, grantFor, describeAction, notice, withhold,
    RESTRICTED_DOMAINS, CLASSES, READ_CLASSES, MODES, VERBS, PROTECTED, NOT_IN_GROUP, PAUSED, STOPPED, DENIED, WITHHELD,
  };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.policyRules;
