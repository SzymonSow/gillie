import net from 'node:net';

export async function connectMarionette(port, host = '127.0.0.1') {
  const sock = net.connect(port, host);
  let buf = Buffer.alloc(0);
  let nextId = 0;
  const pending = new Map();
  let hello;
  const helloP = new Promise((resolve, reject) => { hello = { resolve, reject }; });
  sock.on('error', (e) => { hello.reject(e); for (const p of pending.values()) p.reject(e); pending.clear(); });
  sock.on('close', () => { for (const p of pending.values()) p.reject(new Error('Marionette socket closed')); pending.clear(); });
  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const colon = buf.indexOf(':');
      if (colon < 0) return;
      const len = Number(buf.subarray(0, colon).toString());
      if (buf.length < colon + 1 + len) return;
      const msg = JSON.parse(buf.subarray(colon + 1, colon + 1 + len).toString());
      buf = buf.subarray(colon + 1 + len);
      if (!Array.isArray(msg)) { hello.resolve(msg); continue; }
      const [, id, error, result] = msg;
      const p = pending.get(id);
      if (!p) continue;
      pending.delete(id);
      if (error) p.reject(new Error(`Marionette ${p.name}: ${error.error}: ${error.message}`));
      else p.resolve(result);
    }
  });
  await Promise.race([helloP, new Promise((_, reject) => setTimeout(() => reject(new Error('Marionette hello timed out')), 10000).unref())]);

  const send = (name, params = {}, { timeoutMs = 30000 } = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Marionette ${name} timed out after ${timeoutMs} ms`)); }, timeoutMs);
    const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
    pending.set(id, { resolve: done(resolve), reject: done(reject), name });
    const body = Buffer.from(JSON.stringify([0, id, name, params]));
    sock.write(`${body.length}:`);
    sock.write(body);
  });

  return {
    send,
    newSession: (capabilities = {}) => send('WebDriver:NewSession', { capabilities }),
    deleteSession: () => send('WebDriver:DeleteSession'),
    setContext: (value) => send('Marionette:SetContext', { value }),
    async execute(script, args = []) { return (await send('WebDriver:ExecuteScript', { script, args })).value; },
    close() { sock.destroy(); },
  };
}
