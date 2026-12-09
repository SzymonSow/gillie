window.__log = [];
window.__record = (entry) => {
  const e = { t: performance.now(), ...entry };
  window.__log.push(e);
  return e;
};
window.__post = (entry) => fetch('/log', { method: 'POST', body: JSON.stringify(window.__record(entry)), keepalive: true });
