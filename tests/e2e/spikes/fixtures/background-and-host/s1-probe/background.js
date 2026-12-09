const bootId = crypto.randomUUID();
const cfgP = fetch(browser.runtime.getURL("config.json")).then((r) => r.json());

// no-cors: the probe has no host permission and never reads the answer
async function post(type, extra = {}) {
  const cfg = await cfgP;
  await fetch(`${cfg.server}/log`, {
    method: "POST",
    mode: "no-cors",
    body: JSON.stringify({ type, mode: cfg.mode, bootId, t: Date.now(), ...extra }),
  });
}

browser.alarms.onAlarm.addListener((a) => a.name === "s1" && post("tick"));

(async () => {
  const cfg = await cfgP;
  if (!(await browser.alarms.get("s1"))) browser.alarms.create("s1", { periodInMinutes: 0.05 });
  await post("boot");
  if (cfg.mode !== "port") return;
  const port = browser.runtime.connectNative(cfg.host);
  port.onDisconnect.addListener((p) => post("port-down", { error: p.error?.message ?? null }));
  await post("connected");
})();
