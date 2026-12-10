(() => {
  const ffa = (globalThis.__ffa ??= {});
  const $ = (id) => document.getElementById(id);
  // the tab group titles set in background/sessions.js, so a session row matches its group
  const GROUP = "Gillie·";
  const offered = browser.runtime.getManifest().optional_permissions?.includes("userScripts");
  const LOCAL = ["mode", "blocklist", "grants", "paused", "acceptMcpApprovals", "jsEnabled", "jsRedact", "shortcuts"];
  // same URL in README.md and .github/FUNDING.yml; the placeholder keeps the link hidden
  const DONATE_URL = "https://buycoffee.to/clayy";
  const list = (v) => (Array.isArray(v) ? v : []);
  // settings change only from the user's own input, never from a scripted event
  const trusted = (fn) => (e) => e.isTrusted && fn(e);

  const item = (text, button, onClick, cls = "quiet", badge) => {
    const li = document.createElement("li");
    const span = Object.assign(document.createElement("span"), { className: "text", textContent: text, title: text });
    if (badge) li.append(Object.assign(document.createElement("span"), { className: `badge ${badge.toLowerCase()}`, textContent: badge }));
    li.append(span);
    if (button) {
      const b = Object.assign(document.createElement("button"), { type: "button", className: cls, textContent: button });
      b.setAttribute("aria-label", `${button} ${badge ? `${badge} ` : ""}${text}`);
      b.addEventListener("click", trusted(onClick));
      li.append(b);
    }
    return li;
  };

  async function showGrant() {
    const on = offered && !(await browser.permissions.contains({ permissions: ["userScripts"] }).catch(() => false));
    $("us-row").hidden = !on;
    $("us-hint").hidden = !on;
  }

  async function stop(sid) {
    const { ffaStopped } = await browser.storage.session.get("ffaStopped");
    await browser.storage.session.set({ ffaStopped: [...new Set([...list(ffaStopped), sid])] });
  }

  async function removeWhere(key, keep) {
    const v = (await browser.storage.local.get(key))[key];
    await browser.storage.local.set({ [key]: list(v).filter(keep) });
  }

  async function render() {
    const [l, s] = await Promise.all([browser.storage.local.get(LOCAL), browser.storage.session.get(["ffaSessions", "ffaStopped", "ffaHost"])]);
    const stopped = new Set(list(s.ffaStopped));
    const sids = Object.keys(s.ffaSessions ?? {});
    // background/main.js keeps ffaHost while the native companion is not connected
    const down = !!s.ffaHost;
    $("head").dataset.state = l.paused ? "paused" : down ? "down" : "running";
    $("status").textContent = l.paused ? "Paused: Claude can't act in this browser" : down ? "Not connected"
      : `Running · ${sids.length} session${sids.length === 1 ? "" : "s"}`;
    $("host-row").hidden = !down;
    $("pause").textContent = l.paused ? "Resume" : "Pause";
    $("pause").className = l.paused ? "primary" : "";
    $("sessions").replaceChildren(...sids.map((sid) =>
      stopped.has(sid) ? item(`${GROUP}${sid.slice(0, 4)} (stopped)`) : item(`${GROUP}${sid.slice(0, 4)}`, "Stop", () => stop(sid), "danger")));
    $("no-sessions").hidden = sids.length > 0;

    $("mode").value = ["ask", "allow_listed_only", "skip"].includes(l.mode) ? l.mode : "ask";
    $("skip-warn").hidden = $("mode").value !== "skip";
    const grants = list(l.grants);
    $("grants").replaceChildren(...grants.map((g) =>
      item(`${g.cls} on ${g.origin}`, "Remove",
        () => removeWhere("grants", (x) => !(x.origin === g.origin && x.cls === g.cls)), "quiet", g.decision === "deny" ? "Denied" : "Allowed")));
    $("no-grants").hidden = grants.length > 0;
    if (document.activeElement !== $("blocklist")) $("blocklist").value = list(l.blocklist).join("\n");

    $("js").checked = l.jsEnabled === true;
    $("js-redact").checked = l.jsRedact !== false;
    $("mcp-approvals").checked = l.acceptMcpApprovals === true;
    $("shortcuts").replaceChildren(...list(l.shortcuts).map((x) =>
      item(`/${x.command}: ${x.prompt}`, "Remove", () => removeWhere("shortcuts", (y) => y.id !== x.id))));
  }

  async function showSwitch() {
    $("switch-row").hidden = !(await browser.runtime.sendMessage({ type: "ffa_switch_pending" }).catch(() => false));
  }

  async function init() {
    document.title = ffa.NAME;
    const set = (k) => trusted((e) => browser.storage.local.set({ [k]: e.target.checked }));
    $("js").addEventListener("change", set("jsEnabled"));
    $("js-redact").addEventListener("change", set("jsRedact"));
    $("mcp-approvals").addEventListener("change", set("acceptMcpApprovals"));
    $("mode").addEventListener("change", trusted(() => browser.storage.local.set({ mode: $("mode").value })));
    $("pause").addEventListener("click", trusted(async () => {
      const { paused } = await browser.storage.local.get("paused");
      await browser.storage.local.set({ paused: paused !== true });
    }));
    $("blocklist").addEventListener("change", trusted(() =>
      browser.storage.local.set({ blocklist: [...new Set($("blocklist").value.split(/\s+/).map((x) => x.trim().toLowerCase()).filter(Boolean))] })));
    $("add-shortcut").addEventListener("submit", trusted(async (e) => {
      e.preventDefault();
      const command = $("sc-command").value.trim().replace(/^\//, "");
      const prompt = $("sc-prompt").value.trim();
      if (!command || !prompt) return;
      const { shortcuts } = await browser.storage.local.get("shortcuts");
      await browser.storage.local.set({ shortcuts: [...list(shortcuts), { id: crypto.randomUUID(), command, prompt }] });
      $("add-shortcut").reset();
    }));
    $("switch").addEventListener("click", trusted(() =>
      browser.runtime.sendMessage({ type: "ffa_switch_confirm" }).then(() => ($("switch-row").hidden = true))));
    // permissions.request needs the click's user activation, so nothing may be awaited before it
    $("us").addEventListener("click", () => browser.permissions.request({ permissions: ["userScripts"] }).then(showGrant, showGrant));
    browser.storage.onChanged.addListener(() => render());
    if (/^https:\/\/buycoffee\.to\/[\w-]+$/.test(DONATE_URL) && !DONATE_URL.endsWith("/your-profile")) {
      $("donate").href = DONATE_URL;
      $("donate-row").hidden = false;
    }
    await Promise.all([render(), showGrant(), showSwitch()]);
  }

  ffa.popup = init();
})();
