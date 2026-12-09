(() => {
  const ffa = (globalThis.__ffa ??= {});
  // console_buffer.js first: its guard makes it a no-op where the registered document_start copy already ran
  const MAIN_FILES = ["content/console_buffer.js", "content/main_hook.js"];
  const AGENT_FILES = [
    "shared/sanitize.js", "shared/refs.js", "shared/shape.js", "shared/format.js", "shared/keys.js",
    "vendor/pw-roleutils.js", "ax/collect.js", "shared/effect.js", "content/agent.js", "content/actions.js", "content/files.js", "content/wait.js",
    "content/form.js", "content/text.js",
  ];
  const CONSOLE_SCRIPT = { id: "ffa-console-buffer", file: "content/console_buffer.js" };

  let agentTabs = new Set();
  const joined = new Map();
  let globalOn = false;
  const pendingOrigins = new Map();
  let consoleKey = "";
  let chain = Promise.resolve();

  const isAgentTab = (tabId) => agentTabs.has(tabId);

  function injectAgent(tabId, frameId) {
    const target = { tabId, frameIds: [frameId] };
    const main = browser.scripting.executeScript({ target, files: MAIN_FILES, world: "MAIN", injectImmediately: true })
      .then(() => ffa.dialogs.arm(tabId, frameId));
    return Promise.all([main, browser.scripting.executeScript({ target, files: AGENT_FILES })]);
  }

  // agentTabs lags behind a user dragging a tab out of the group, so membership is re-read before injecting
  const memberNow = async (tabId) => {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    return !!tab && Object.values(ffa.sessions.all()).some((s) => ffa.sessions.isMember(s, tab));
  };

  const onCommitted = async (d) => {
    if (!agentTabs.has(d.tabId)) return;
    if (d.frameId === 0) sync();
    if (await memberNow(d.tabId)) injectAgent(d.tabId, d.frameId).catch(() => {});
  };

  const onGroupChanged = () => sync();

  // the leaving document's console entries and dialog records are drained first, so a navigation keeps them
  const onBeforeNavigate = (d) => {
    if (d.frameId !== 0 || !agentTabs.has(d.tabId)) return;
    ffa.console.beforeNavigate(d.tabId);
    ffa.dialogs.leaving(d.tabId);
  };

  // a tab opened by an agent tab (window.open) is selected by Firefox; the user's view is put back (ADR-14, ADR-33)
  const opened = new Set();
  const onActivated = ({ tabId, previousTabId }) => {
    if (!opened.delete(tabId) || previousTabId == null) return;
    browser.tabs.update(previousTabId, { active: true }).catch(() => {});
  };

  const onCreated = async (tab) => {
    if (tab.openerTabId == null || !agentTabs.has(tab.openerTabId)) return;
    opened.add(tab.id);
    setTimeout(() => opened.delete(tab.id), 2000);
    const opener = await browser.tabs.get(tab.openerTabId).catch(() => null);
    const s = opener && Object.values(ffa.sessions.all()).find((s) => ffa.sessions.isMember(s, opener));
    if (!s?.groupId) return;
    await browser.tabs.group({ tabIds: [tab.id], groupId: s.groupId }).catch((e) => console.warn("Gillie: auto-group failed", e?.message));
    sync();
  };

  const onRemoved = async (tabId) => {
    if (!agentTabs.has(tabId)) return;
    ffa.queue.forget(tabId);
    ffa.capture?.forget(tabId);
    ffa.frameTables?.delete(tabId);
    ffa.console.forget(tabId);
    ffa.dialogs.forget(tabId);
    await ffa.sessions.tabRemoved(tabId);
    sync();
  };

  const onGroupRemoved = async (g) => {
    await ffa.sessions.groupRemoved(g.id);
    sync();
  };

  function setGlobal(on) {
    if (on === globalOn) return;
    globalOn = on;
    const op = on ? "addListener" : "removeListener";
    browser.webNavigation.onCommitted[op](onCommitted);
    browser.webNavigation.onBeforeNavigate[op](onBeforeNavigate);
    browser.tabs.onCreated[op](onCreated);
    browser.tabs.onActivated[op](onActivated);
    browser.tabs.onRemoved[op](onRemoved);
    browser.tabGroups.onRemoved[op](onGroupRemoved);
    if (on) browser.tabs.onUpdated.addListener(onGroupChanged, { properties: ["groupId"] });
    else browser.tabs.onUpdated.removeListener(onGroupChanged);
  }

  function matchPattern(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (u.protocol === "http:" || u.protocol === "https:") return `${u.protocol}//${u.hostname}/*`;
    return u.protocol === "file:" ? "file:///*" : null;
  }

  async function setConsoleOrigins(urls) {
    const matches = [...new Set(urls.map(matchPattern).filter(Boolean))].sort();
    const key = matches.join(" ");
    if (key === consoleKey) return;
    if (consoleKey) await browser.scripting.unregisterContentScripts({ ids: [CONSOLE_SCRIPT.id] }).catch(() => {});
    consoleKey = "";
    if (!matches.length) return;
    await browser.scripting.registerContentScripts([{
      id: CONSOLE_SCRIPT.id, js: [CONSOLE_SCRIPT.file], matches, world: "MAIN",
      runAt: "document_start", allFrames: true, persistAcrossSessions: false,
    }]);
    consoleKey = key;
  }

  async function doSync() {
    const ids = new Set();
    const urls = [...pendingOrigins.keys()];
    for (const sid of Object.keys(ffa.sessions.all())) {
      for (const t of await ffa.sessions.tabsOf(sid)) {
        ids.add(t.id);
        if (t.url) urls.push(t.url);
      }
    }
    for (const id of ids) if (!joined.has(id)) joined.set(id, Date.now());
    for (const id of joined.keys()) if (!ids.has(id)) joined.delete(id);
    agentTabs = ids;
    setGlobal(ids.size > 0 || Object.values(ffa.sessions.all()).some((s) => s.groupId != null));
    for (const tabId of ffa.network.tabs()) if (!ids.has(tabId)) ffa.network.unwatch(tabId);
    for (const tabId of ids) ffa.network.watch(tabId);
    await setConsoleOrigins(urls).catch((e) => console.warn("Gillie: console buffer registration failed", e?.message));
  }

  function sync() {
    chain = chain.then(doSync).catch((e) => console.warn("Gillie: listener sync failed", e?.message));
    return chain;
  }

  // Registers the console buffer for a navigation target before the load starts, so its first document is covered.
  async function holdOrigin(url) {
    pendingOrigins.set(url, (pendingOrigins.get(url) ?? 0) + 1);
    await sync();
    return () => {
      const n = pendingOrigins.get(url) - 1;
      if (n > 0) pendingOrigins.set(url, n);
      else pendingOrigins.delete(url);
    };
  }

  async function init() {
    await browser.scripting.unregisterContentScripts({ ids: [CONSOLE_SCRIPT.id] }).catch(() => {});
    await sync();
  }

  ffa.listeners = {
    init, sync, injectAgent, holdOrigin, isAgentTab, matchPattern,
    // when the tab last joined the agent group (ms since epoch); Infinity for a tab that is not an agent tab
    joinedAt: (tabId) => joined.get(tabId) ?? Infinity,
    network: (tabId) => ffa.network.ring(tabId),
    MAIN_FILES, AGENT_FILES,
  };
})();
