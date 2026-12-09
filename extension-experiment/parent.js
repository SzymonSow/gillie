/* global ExtensionAPI, ExtensionUtils, Services, ChromeUtils, Ci */
"use strict";

// INPUT.md §5: privileged, so it trusts nothing from the background; the API is status plus mouse, drag, key and text
const ACTOR = "FfaTrusted";
const SUBST = "gillie-trusted";
// Gecko majors S7 and the trusted suite ran on; EventUtils and windowUtils internals may change outside them
const GECKO_TESTED = [161, 161];
const MAX_TEXT = 10000;
const PING_MS = 5000;
const timeout = (ms, v) => new Promise((r) => ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs").setTimeout(r, ms, v));
const NAV_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const MOD_NAMES = ["shift", "ctrl", "alt", "meta"];

function geckoUnavailable(platformVersion) {
  const major = parseInt(platformVersion, 10);
  return major >= GECKO_TESTED[0] && major <= GECKO_TESTED[1]
    ? ""
    : `Gecko ${platformVersion} is outside the tested range ${GECKO_TESTED[0]}-${GECKO_TESTED[1]}`;
}

function bad(msg) {
  throw new Error(`bad args: ${msg}`);
}

function modifiers(m) {
  if (m == null) return { shift: false, ctrl: false, alt: false, meta: false };
  if (typeof m !== "object" || Object.keys(m).some((k) => !MOD_NAMES.includes(k))) bad("modifiers");
  const out = {};
  for (const k of MOD_NAMES) {
    if (m[k] != null && typeof m[k] !== "boolean") bad(`modifiers.${k}`);
    out[k] = m[k] === true;
  }
  return out;
}

const coord = (v, what) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100000 ? v : bad(what));

// the browser-shortcut allowlist (INPUT.md §5): printable keys, editing and navigation keys with Shift, Ctrl/Cmd+A/C/X/Z/Shift+Z/Y
function chordAllowed(key, m) {
  if (m.alt) return false;
  if (m.ctrl || m.meta) return !(m.ctrl && m.meta) && /^[acxzy]$/i.test(key) && (!m.shift || /^z$/i.test(key));
  if ([...key].length === 1) return /^[^\p{C}]$/u.test(key);
  return NAV_KEYS.has(key);
}

function check(name, a) {
  if (!a || typeof a !== "object") bad(name);
  if (name === "mouse") {
    if (a.type !== "click" && a.type !== "move") bad("type");
    const clickCount = a.clickCount ?? 1;
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) bad("clickCount");
    const mods = modifiers(a.modifiers);
    // alt+click saves a link to disk; the background sends those as synthetic input
    if (mods.alt) bad("alt is not allowed for trusted clicks");
    return { type: a.type, x: coord(a.x, "x"), y: coord(a.y, "y"), clickCount, modifiers: mods };
  }
  if (name === "drag") {
    if (!Array.isArray(a.path) || a.path.length < 2 || a.path.length > 21) bad("path");
    const mods = modifiers(a.modifiers);
    if (mods.alt) bad("alt is not allowed for trusted drags");
    return { path: a.path.map((p, i) => ({ x: coord(p?.x, `path[${i}].x`), y: coord(p?.y, `path[${i}].y`) })), modifiers: mods };
  }
  if (name === "key") {
    if (typeof a.key !== "string" || !a.key || a.key.length > 16) bad("key");
    const mods = modifiers(a.modifiers);
    if (!chordAllowed(a.key, mods)) bad(`chord not on the trusted allowlist: ${a.key}`);
    return { key: a.key, modifiers: mods };
  }
  if (name === "text") {
    if (typeof a.text !== "string" || !a.text || a.text.length > MAX_TEXT) bad("text");
    return { text: a.text };
  }
  bad(`unknown method ${name}`);
}

this.ffTrusted = class extends ExtensionAPI {
  register(extension) {
    this.unavailable = geckoUnavailable(Services.appinfo.platformVersion);
    // measured: sandboxed content processes cannot load the actor module from an unpacked directory (about:debugging), only from the .xpi
    if (!this.unavailable && !extension.rootURI.schemeIs("jar")) this.unavailable = "the trusted flavor must be installed from its .xpi, not from a directory";
    if (this.unavailable) return;
    try {
      // no ALLOW_CONTENT_ACCESS flag: pages cannot load the actor module through this resource: host
      Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler).setSubstitution(SUBST, extension.rootURI);
      ChromeUtils.registerWindowActor(ACTOR, {
        child: { esModuleURI: `resource://${SUBST}/experiment/child.sys.mjs` },
        allFrames: true,
        // Gecko 161 refuses web and file content processes for actors without it (S7); the checks in run() keep it safe
        safeForUntrustedWebProcess: true,
        remoteTypes: ["web", "webIsolated", "file"],
        matches: ["http://*/*", "https://*/*", "file:///*"],
      });
      this.registered = true;
    } catch (e) {
      this.unavailable = `the trusted input actor did not register: ${e?.message ?? e}`;
    }
  }

  onShutdown(isAppShutdown) {
    if (isAppShutdown || !this.registered) return;
    ChromeUtils.unregisterWindowActor(ACTOR);
    Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler).setSubstitution(SUBST, null);
  }

  getAPI(context) {
    const { extension } = context;
    if (this.unavailable === undefined) this.register(extension);
    const { ExtensionError } = ExtensionUtils;
    // "unavailable:" means nothing was dispatched, so the background may fall back to synthetic input
    const unavailable = (why) => new ExtensionError(`unavailable: ${why}`);
    const run = async (tabId, frameId, name, args) => {
      if (context.viewType !== "background") throw new ExtensionError("ffTrusted is available to the background page only");
      if (!this.registered) throw unavailable(this.unavailable || "the trusted input actor is not registered");
      let data;
      try {
        data = check(name, args);
      } catch (e) {
        throw new ExtensionError(e.message);
      }
      const top = extension.tabManager.get(tabId).nativeTab.linkedBrowser.browsingContext;
      // the tab's own subtree only: a frameId of another tab is refused (S7)
      const bc = frameId === 0 ? top : top.getAllBrowsingContextsInSubtree().find((b) => b.id === frameId);
      const wgp = bc?.currentWindowGlobal;
      if (!wgp) throw unavailable(`frame ${frameId} is not in tab ${tabId}`);
      const p = wgp.documentPrincipal;
      if (!p?.isContentPrincipal || !["http", "https", "file"].some((s) => p.schemeIs(s))) throw unavailable("the frame is not an http, https or file page");
      let actor;
      try {
        actor = wgp.getActor(ACTOR);
      } catch (e) {
        throw unavailable(`no actor for the frame: ${e.message ?? e}`);
      }
      // measured: under load the first query to a fresh actor sometimes never answered, and every later one in that frame
      // hung too; a side-effect-free ping first made that rare, and one that fails or times out means nothing was sent
      const pong = await Promise.race([actor.sendQuery("ping", {}).then(() => true, () => false), timeout(PING_MS, false)]);
      if (!pong) throw unavailable("the trusted input actor did not answer");
      try {
        return await actor.sendQuery(name, data);
      } catch (e) {
        // a plain throw reaches the background as "An unexpected error occurred" (S7)
        throw new ExtensionError(String(e?.message ?? e));
      }
    };
    return {
      ffTrusted: {
        status: async () => this.unavailable,
        mouse: (tabId, frameId, event) => run(tabId, frameId, "mouse", event),
        drag: (tabId, frameId, drag) => run(tabId, frameId, "drag", drag),
        key: (tabId, frameId, event) => run(tabId, frameId, "key", event),
        text: (tabId, frameId, text) => run(tabId, frameId, "text", { text }),
      },
    };
  }
};
