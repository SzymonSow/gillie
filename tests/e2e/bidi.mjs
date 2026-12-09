export async function connectBidi(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error(`BiDi connect failed: ${url}`)), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    const p = msg.id != null && pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.type === 'error') p.reject(new Error(`BiDi ${p.method}: ${msg.error}: ${msg.message}`));
      else p.resolve(msg.result);
    } else if (msg.type === 'event') {
      for (const fn of listeners) fn(msg);
    }
  });
  ws.addEventListener('close', () => {
    for (const p of pending.values()) p.reject(new Error(`BiDi socket closed during ${p.method}`));
    pending.clear();
  });

  const send = (method, params = {}, { timeoutMs = 30000 } = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`BiDi ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
    const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
    pending.set(id, { resolve: done(resolve), reject: done(reject), method });
    ws.send(JSON.stringify({ id, method, params }));
  });

  return {
    send,
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    waitForEvent(method, pred = () => true, ms = 10000) {
      return new Promise((resolve, reject) => {
        const off = this.on((m) => { if (m.method === method && pred(m.params)) { off(); clearTimeout(t); resolve(m.params); } });
        const t = setTimeout(() => { off(); reject(new Error(`timeout waiting for ${method}`)); }, ms);
      });
    },
    newSession: (capabilities = {}) => send('session.new', { capabilities }),
    endSession: () => send('session.end'),
    subscribe: (events, contexts) => send('session.subscribe', { events, ...(contexts && { contexts }) }),
    async contexts() { return (await send('browsingContext.getTree', {})).contexts; },
    async createTab({ background = true } = {}) {
      return (await send('browsingContext.create', { type: 'tab', background })).context;
    },
    navigate: (context, url, wait = 'complete') => send('browsingContext.navigate', { context, url, wait }),
    closeContext: (context) => send('browsingContext.close', { context }),
    // Values cross as JSON so callers never deal with BiDi RemoteValue trees.
    async evaluate(context, expression) {
      const r = await send('script.evaluate', {
        expression: `(async () => JSON.stringify(await (${expression})))()`,
        target: { context }, awaitPromise: true, resultOwnership: 'none',
      });
      if (r.type === 'exception') throw new Error(`page threw: ${r.exceptionDetails.text}`);
      return r.result.type === 'undefined' ? undefined : JSON.parse(r.result.value);
    },
    async installExtension(dir) {
      return (await send('webExtension.install', { extensionData: { type: 'path', path: dir } })).extension;
    },
    async installArchive(archivePath) {
      return (await send('webExtension.install', { extensionData: { type: 'archivePath', path: archivePath } })).extension;
    },
    uninstallExtension: (extension) => send('webExtension.uninstall', { extension }),
    close() { ws.close(); },
  };
}
