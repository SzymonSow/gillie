import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'site');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.txt': 'text/plain',
};

export async function startServer(dir = SITE) {
  const log = [];
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/log') {
      let body = '';
      for await (const chunk of req) body += chunk;
      try { log.push(JSON.parse(body)); } catch { log.push(body); }
      res.writeHead(204).end();
      return;
    }
    let file;
    try {
      file = path.join(dir, decodeURIComponent(url.pathname));
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (file.endsWith(path.sep)) file = path.join(file, 'index.html');
    if (file !== dir && !file.startsWith(dir + path.sep)) { res.writeHead(403).end(); return; }
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(data);
    } catch {
      res.writeHead(404).end();
    }
  };
  const listen = () => new Promise((resolve) => {
    const s = createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
  });
  const [a, b] = await Promise.all([listen(), listen()]);
  return {
    a: `http://127.0.0.1:${a.address().port}`,
    b: `http://localhost:${b.address().port}`,
    log,
    close: () => Promise.all([a, b].map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))),
  };
}
