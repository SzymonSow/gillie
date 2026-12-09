(async () => {
  const { server } = await (await fetch(browser.runtime.getURL('config.json'))).json();
  const post = (p, body) => fetch(server + p, { method: 'POST', body: JSON.stringify(body) });
  await post('/hello', { experiment: typeof browser.ffaSpike, gecko: (await browser.runtime.getBrowserInfo()).version });
  const handlers = {
    tabId: async ({ tag }) => (await browser.tabs.query({})).find((t) => t.url?.includes(`tag=${tag}&`))?.id ?? null,
    frames: ({ tabId }) => browser.webNavigation.getAllFrames({ tabId }),
    mouse: ({ tabId, frameId, type, x, y }) => browser.ffaSpike.mouse(tabId, frameId, type, x, y),
    text: ({ tabId, frameId, text }) => browser.ffaSpike.text(tabId, frameId, text),
  };
  for (;;) {
    let cmd;
    try { cmd = await (await fetch(server + '/next')).json(); } catch { await new Promise((r) => setTimeout(r, 500)); continue; }
    try { await post('/result', { id: cmd.id, ok: true, value: await handlers[cmd.cmd](cmd.args) }); }
    catch (e) { await post('/result', { id: cmd.id, ok: false, error: String(e?.message ?? e) }); }
  }
})();
