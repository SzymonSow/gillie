(() => {
  const ffa = (globalThis.__ffa ??= {});
  const PROTO = 1;
  const HOST_NAME = "gillie";
  const WATCHDOG = "gillie-watchdog";
  const RECONNECT = "gillie-reconnect";
  const SWEEP = "gillie-sweep";
  // set in storage.session while the companion is not connected: the popup shows it, and it carries the backoff across event-page restarts
  const HOST = "ffaHost";

  const toolsP = fetch(browser.runtime.getURL("tools.json")).then((r) => r.arrayBuffer());
  const selfP = browser.management.getSelf();
  selfP.then((s) => (ffa.installType = s.installType));
  ffa.testConfig = null;

  const ready = Promise.all([
    toolsP.then((buf) => ffa.dispatch.toolMeta.load(JSON.parse(new TextDecoder().decode(buf)))),
    ffa.sessions.load().then(() => ffa.listeners.init()),
    selfP,
    ffa.policy.ready,
    ffa.trusted?.ready,
  ]);
  ready.catch((e) => console.error("Gillie: background init failed", e));
  const sweep = () => ready.then(() => ffa.sessions.sweepOrphans()).catch((e) => console.warn("Gillie: orphan sweep failed", e?.message));

  async function instanceId() {
    const { instanceId } = await browser.storage.local.get("instanceId");
    if (instanceId) return instanceId;
    const id = crypto.getRandomValues(new Uint8Array(16)).toHex();
    await browser.storage.local.set({ instanceId: id });
    return id;
  }
  ffa.instanceId = instanceId;

  const toolsHash = async () => new Uint8Array(await crypto.subtle.digest("SHA-256", await toolsP)).toHex();

  async function buildHello() {
    const [id, hash, info, self, { label, jsEnabled }, us] = await Promise.all([
      instanceId(),
      toolsHash(),
      browser.runtime.getBrowserInfo(),
      selfP,
      browser.storage.local.get(["label", "jsEnabled"]),
      browser.permissions.contains({ permissions: ["userScripts"] }).catch(() => false),
      ffa.trusted?.ready,
    ]);
    return {
      type: "hello",
      proto: PROTO,
      ext_version: browser.runtime.getManifest().version,
      tools_hash: hash,
      instanceId: id,
      label: label ?? "default",
      flavor: browser.ffTrusted ? "trusted" : browser.runtime.getManifest().optional_permissions?.includes("userScripts") ? "dev" : "amo",
      browser: {
        name: info.name,
        version: info.version,
        gecko: navigator.userAgent.match(/rv:([\d.]+)/)?.[1] ?? null,
      },
      caps: {
        documentIds: true,
        tabGroups: !!browser.tabGroups,
        mainWorld: true,
        userScripts: us ? "granted" : browser.runtime.getManifest().optional_permissions?.includes("userScripts") ? "available" : "absent",
        trustedInput: ffa.trusted?.available() ? "experiment" : "none",
        jsEnabled: jsEnabled === true,
        installType: self.installType,
      },
    };
  }

  let helloP = null;
  const hello = () =>
    (helloP ??= buildHello().catch((e) => {
      helloP = null;
      throw e;
    }));

  const TEST_KEYS = new Set(["type", "auto_approve", "approval_timeout_ms", "ax_probe"]);
  function applyTestConfig(m) {
    if (ffa.installType !== "development") return console.warn("Gillie: test_config ignored: not a development install");
    const valid =
      Object.keys(m).every((k) => TEST_KEYS.has(k)) &&
      Array.isArray(m.auto_approve) &&
      m.auto_approve.every((h) => typeof h === "string" && /^[a-z0-9.-]{1,253}$/i.test(h)) &&
      Number.isInteger(m.approval_timeout_ms) &&
      m.approval_timeout_ms >= 1000 &&
      m.approval_timeout_ms <= 120000 &&
      typeof m.ax_probe === "boolean";
    if (!valid) return console.warn("Gillie: test_config rejected: schema mismatch");
    ffa.testConfig = Object.freeze({
      auto_approve: Object.freeze([...m.auto_approve]),
      approval_timeout_ms: m.approval_timeout_ms,
      ax_probe: m.ax_probe,
    });
  }

  const pageAbort = (tabId, frameId, id) =>
    browser.scripting
      .executeScript({ target: { tabId, frameIds: [frameId] }, func: (id) => globalThis.__ffa?.abort?.(id), args: [id] })
      .catch(() => {});

  for (const k of Object.keys(ffa.handlers)) ffa.handlers[k] = ffa.policy.pinned(ffa.handlers[k]);

  const dispatcher = ffa.dispatch.createDispatcher({
    send: (m) => port.send(m),
    handlers: ffa.handlers,
    ready: () => ready,
    onStuckInPage: (tabId) => ffa.queue.markUnresponsive(tabId),
    pageAbort,
  });

  function onFrame(m) {
    switch (m?.type) {
      case "call":
        return dispatcher.call(m);
      case "cancel":
        return dispatcher.cancel(m.id);
      case "session_end":
        if (typeof m.session !== "string") return;
        dispatcher.abortSession(m.session);
        ffa.dialogs.sessionEnded(m.session);
        ffa.gif.end(m.session);
        return void ready.then(() => ffa.sessions.end(m.session)).catch((e) => console.warn("Gillie: session_end cleanup failed", e?.message));
      case "test_config":
        return void selfP.then(() => applyTestConfig(m));
      case "approval_answer":
        return void ready.then(() => ffa.approval.answer(m));
      default:
        console.warn("Gillie: unknown frame type", m?.type);
    }
  }

  let retryAt = 0;
  const port = ffa.port.createPort({
    connect: () => browser.runtime.connectNative(HOST_NAME),
    hello,
    onFrame,
    onDown: () => {
      dispatcher.abortAll();
      ffa.testConfig = null;
    },
    // with no port open the event page may be suspended before the backoff timer fires; the alarm wakes it
    onRetry: (ms, attempt) => {
      retryAt = Date.now() + ms;
      browser.alarms.create(RECONNECT, { when: retryAt + 500 });
      browser.storage.session.set({ [HOST]: { attempt } }).catch(() => {});
    },
    onUp: () => browser.storage.session.remove(HOST).catch(() => {}),
  });

  Object.assign(ffa.policy.hooks, {
    abortSession: (sid, why) => dispatcher.abortSession(sid, why),
    abortAll: (why) => dispatcher.abortAll(why),
    send: (f) => port.send(f),
  });

  browser.runtime.onStartup.addListener(() => port.start());
  // session restore can bring groups back after the background started, so the startup sweep runs again a little later
  browser.runtime.onStartup.addListener(() => browser.alarms.create(SWEEP, { when: Date.now() + 5000 }));
  browser.runtime.onInstalled.addListener(() => port.start());
  browser.alarms.onAlarm.addListener((a) => (a.name === SWEEP ? sweep() : (a.name === WATCHDOG || a.name === RECONNECT) && port.start()));
  // the parent can suspend the page (port already dead there) before a slow child's onRetry alarm reaches it; the parent
  // awaits this listener, so this alarm lands first; it keeps a pending backoff, so a missing companion is not retried at every wake
  browser.runtime.onSuspend.addListener(() => browser.alarms.create(RECONNECT, { when: Math.max(retryAt, Date.now()) + 500 }));
  browser.alarms.create(WATCHDOG, { periodInMinutes: 1 });
  browser.storage.session.get(HOST).then((s) => port.start(s[HOST]?.attempt), () => port.start());
  // every background start: browser startup, extension (re)load, event-page restart (storage.session keeps live sessions mapped)
  sweep();
})();
