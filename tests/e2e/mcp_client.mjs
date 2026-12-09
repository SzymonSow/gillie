import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function spawnMcp(cmd, args = [], { env, cwd } = {}) {
  const proc = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 0;
  const pending = new Map();
  const notifications = [];
  const listeners = new Set();
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => proc.on('exit', (code, signal) => {
    for (const p of pending.values()) p.reject(new Error(`MCP server exited (${code ?? signal}) during ${p.method}\n${stderr}`));
    pending.clear();
    resolve({ code, signal });
  }));

  const write = (msg) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

  createInterface({ input: proc.stdout }).on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method && msg.id != null) {
      if (msg.method === 'ping') write({ id: msg.id, result: {} });
      else write({ id: msg.id, error: { code: -32601, message: `client does not implement ${msg.method}` } });
    } else if (msg.method) {
      notifications.push(msg);
      for (const fn of listeners) fn(msg);
    } else {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(`MCP ${p.method}: ${msg.error.message}`), { rpc: msg.error }));
      else p.resolve(msg.result);
    }
  });

  const request = (method, params = {}, { timeoutMs = 60000 } = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
    pending.set(id, { resolve, reject, method, timer });
    write({ id, method, params });
  });
  const notify = (method, params) => write({ method, ...(params && { params }) });

  return {
    proc,
    notifications,
    get stderr() { return stderr; },
    request,
    notify,
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async initialize(protocolVersion = '2025-06-18') {
      const r = await request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'gillie-e2e', version: '0' } });
      notify('notifications/initialized');
      return r;
    },
    listTools: () => request('tools/list'),
    callTool: (name, args = {}, opts) => request('tools/call', { name, arguments: args }, opts),
    async close() {
      proc.stdin.end();
      const t = setTimeout(() => proc.kill('SIGKILL'), 3000);
      const r = await exited;
      clearTimeout(t);
      return r;
    },
  };
}
