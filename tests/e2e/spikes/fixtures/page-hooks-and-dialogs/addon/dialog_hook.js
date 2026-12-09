(() => {
  const h = (window.__spikeHook ??= {});
  if (h.dialogs) return;
  h.dialogs = [];
  h.dialogAt = { t: performance.now(), step: window.__step ?? 0, readyState: document.readyState };
  const answers = { alert: undefined, confirm: false, prompt: null };
  for (const name of Object.keys(answers)) {
    window[name] = { [name](msg) { h.dialogs.push(String(msg)); return answers[name]; } }[name];
  }
  const tracked = [];
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = { addEventListener(type, fn, opts) {
    if (type === 'beforeunload' && this === window) tracked.push([fn, opts]);
    return add.call(this, type, fn, opts);
  } }.addEventListener;
  h.beforeunloadCount = () => tracked.length + (window.onbeforeunload ? 1 : 0);
  h.neutralise = (layered = true) => {
    for (const [fn, opts] of tracked) remove.call(window, 'beforeunload', fn, opts);
    window.onbeforeunload = null;
    if (!layered) return;
    add.call(window, 'beforeunload', (e) => e.stopImmediatePropagation(), true);
    // a capture listener registered before the hook still runs first; make its cancel calls no-ops
    Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', { configurable: true, get: () => '', set() {} });
    Object.defineProperty(BeforeUnloadEvent.prototype, 'preventDefault', { configurable: true, value() {} });
  };
})();
