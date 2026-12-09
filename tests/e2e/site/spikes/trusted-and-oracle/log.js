window.__log = [];
for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'keydown', 'input']) {
  document.addEventListener(type, (e) => window.__log.push({ type, trusted: e.isTrusted, target: e.target.id }), true);
}
