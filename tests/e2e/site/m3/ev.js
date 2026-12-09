// Shared m3 page oracle: records the events of interest with the fields the suites assert on.
window.__ev = (e, extra) => window.__record({
  type: e.type, id: e.target?.id || e.target?.nodeName || null, isTrusted: e.isTrusted, x: e.clientX, y: e.clientY,
  button: e.button, buttons: e.buttons, detail: e.detail, key: e.key, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey,
  prevented: e.defaultPrevented, hidden: document.hidden, active: document.activeElement?.id || null, ...extra,
});
