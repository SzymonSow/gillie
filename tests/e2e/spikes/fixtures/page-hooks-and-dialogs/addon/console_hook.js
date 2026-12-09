(() => {
  const h = (window.__spikeHook ??= {});
  if (h.console) return;
  h.console = [];
  h.consoleAt = { t: performance.now(), step: window.__step ?? 0, readyState: document.readyState };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level];
    console[level] = { [level](...args) { try { h.console.push(String(args[0])); } catch {} return orig.apply(this, args); } }[level];
  }
})();
