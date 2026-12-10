import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, extensionDir } from './harness.mjs';
import { poll } from './m1_helpers.mjs';
import { m4Prefs, openExtPage } from './site/m4/m4_lib.mjs';

// AMO review installs the add-on before the companion: the popup must say so, and installing it later must connect
test('without the companion the popup shows "Not connected" with the install link, and connects once it is installed', { timeout: 120000 }, async () => {
  const h = await startHarness({ prefs: m4Prefs() });
  try {
    const nm = path.join(h.dirs.nm, 'gillie.json');
    const manifest = fs.readFileSync(nm);
    fs.rmSync(nm);
    await h.bidi.installExtension(extensionDir);
    const pop = await openExtPage(h);
    const state = () => h.bidi.evaluate(pop, `({ status: document.getElementById('status').textContent, head: document.getElementById('head').dataset.state,
      row: !document.getElementById('host-row').hidden, href: document.querySelector('#host-row a')?.href })`);

    const down = await poll(async () => { const s = await state(); return s.row && s; }, 'popup in the not-connected state');
    assert.deepEqual(down, { status: 'Not connected', head: 'down', row: true, href: 'https://github.com/SzymonSow/gillie#installation' });

    fs.writeFileSync(nm, manifest);
    const up = await poll(async () => { const s = await state(); return !s.row && s; }, 'popup connected after the companion is installed', 60000);
    assert.equal(up.head, 'running');
    assert.match(up.status, /^Running/);
  } finally {
    await h.close();
  }
});
