import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startM1, openMcp, agentTab } from './m1_helpers.mjs';
import { repoRoot } from './harness.mjs';
import { build } from '../../extension-amo/build.mjs';

// The file uploaded to AMO (extension-amo/build.mjs), not extension/: min 140, no userScripts, data_collection_permissions.
const tmp = path.join(repoRoot, 'tests/e2e/tmp');
let h, c, t, xpi;
before(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  xpi = build(path.join(tmp, `amo-${process.pid}.xpi`));
  h = await startM1({ extension: xpi });
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/counter.html`);
});
after(async () => {
  await h?.close();
  if (xpi) fs.rmSync(xpi, { force: true });
});

const code = (r) => r._meta?.['gillie/code'];

test('the amo build installs and connects as flavor amo, and read_page works', async () => {
  const [inst] = h.instances();
  assert.equal(inst.flavor, 'amo');
  assert.equal(inst.caps.userScripts, 'absent');
  const r = await c.ok('read_page', { tabId: t.tabId, filter: 'all' });
  assert.match(r.text, /button/);
});

test('the amo build keeps javascript_tool off by default', async () => {
  const r = await c.call('javascript_tool', { action: 'javascript_exec', tabId: t.tabId, text: 'window.__ran = 1' });
  assert.equal(code(r), 'js_disabled', r.text);
  assert.equal(await h.page(t.ctx, 'window.__ran ?? null'), null);
});

test('the amo build: a screenshot on Firefox 152+, a clear unsupported before that', async () => {
  const gecko = Number(String(h.instances()[0].browser?.gecko ?? '0').split('.')[0]);
  const r = await c.call('computer', { action: 'screenshot', tabId: t.tabId });
  if (gecko >= 152) {
    assert.ok(!r.isError, r.text);
    assert.equal(r.images.length, 1, r.text);
  } else {
    assert.equal(code(r), 'unsupported', r.text);
    assert.match(r.text, /captureTab/);
  }
});
