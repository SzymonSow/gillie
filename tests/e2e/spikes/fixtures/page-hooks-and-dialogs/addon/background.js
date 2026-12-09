const PATH = '/spikes/page-hooks-and-dialogs/';

// 127.0.0.1 = design as written (both hooks at commit); localhost = S6 fallback (console buffer registered at document_start)
browser.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  const u = new URL(url);
  if (!u.pathname.startsWith(PATH)) return;
  const files = u.hostname === '127.0.0.1' ? ['console_hook.js', 'dialog_hook.js'] : ['dialog_hook.js'];
  browser.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: 'MAIN', injectImmediately: true, files })
    .catch((e) => console.error('spike inject failed', url, e));
});

const registered = browser.scripting.registerContentScripts([{
  id: 'console-buffer', matches: [`*://localhost${PATH}*`], js: ['console_hook.js'],
  runAt: 'document_start', world: 'MAIN', allFrames: true, persistAcrossSessions: false,
}]).catch((e) => console.error('registerContentScripts failed', e));

browser.runtime.onMessage.addListener(async (msg, sender) => {
  if (msg.ready) {
    await registered;
    return (await browser.scripting.getRegisteredContentScripts()).map((s) => s.id);
  }
  if (msg.navigate) {
    browser.tabs.update(sender.tab.id, { url: msg.navigate });
    return true;
  }
});
