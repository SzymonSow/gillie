window.__log = [];
document.getElementById('allow').addEventListener('click', (e) => window.__log.push({ type: 'click', isTrusted: e.isTrusted }));
window.addEventListener('focus', () => window.__log.push({ type: 'focus' }));
