#!/usr/bin/env node
// Downloads the pinned stock Firefox release (linux-x86_64, en-US) into .tools/ and prints the binary path.
// Bump VERSION and SHA256 together; the hash is the tarball's line in releases/<VERSION>/SHA256SUMS.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '162.0';
const SHA256 = '3cd015b2a42a2ae679680bfc711c3fcc1e18efc76c0c1a91e3a020b5a1747c03';
const URL_ = `https://ftp.mozilla.org/pub/firefox/releases/${VERSION}/linux-x86_64/en-US/firefox-${VERSION}.tar.xz`;

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('fetch-firefox: only linux-x86_64 is pinned');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, '.tools', `firefox-${VERSION}`);
const bin = path.join(dir, 'firefox', 'firefox');
const done = path.join(dir, '.ok');

if (!fs.existsSync(done)) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const res = await fetch(URL_);
  if (!res.ok) throw new Error(`fetch-firefox: ${URL_}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== SHA256) throw new Error(`fetch-firefox: sha256 mismatch for ${URL_}: got ${got}, want ${SHA256}`);
  const tarball = path.join(dir, `firefox-${VERSION}.tar.xz`);
  fs.writeFileSync(tarball, buf);
  const r = spawnSync('tar', ['-xJf', tarball, '-C', dir], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`fetch-firefox: tar exited ${r.status}`);
  fs.rmSync(tarball);
  if (!fs.existsSync(bin)) throw new Error(`fetch-firefox: ${bin} missing after extraction`);
  fs.writeFileSync(done, `${SHA256}\n`);
}
process.stdout.write(`${bin}\n`);
