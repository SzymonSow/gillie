import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startM1, openMcp, agentTab, poll } from './m1_helpers.mjs';

// resize_window (TOOLS.md §3): outer size applied, viewport read back from the page.
let h, c, t;
before(async () => {
  h = await startM1();
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/counter.html`);
});
after(async () => { await h?.close(); });

const win = async () => {
  const { windowId } = (await h.tabs()).find((x) => x.id === t.tabId);
  return h.ext(`browser.windows.get(${windowId}).then((w) => ({ width: w.width, height: w.height, state: w.state }))`);
};

const BG = /\[note: the tab is in the background; Firefox resizes its page only when it is shown/;

// measured: Firefox lays out a hidden tab's page again only when the tab is shown, so a shown agent tab (as when the user
// looks at it) gets the new viewport, and a hidden one reports the viewport its page still has, with a note
for (const [w, hh, shown] of [[1000, 700, true], [1280, 800, true], [1100, 760, false]]) {
  test(`resize to ${w}x${hh} (${shown ? 'shown' : 'hidden'} tab): CiC text, the window's outer size, and the viewport the page really has`, async () => {
    if (shown) await h.ext(`browser.tabs.update(${t.tabId}, { active: true }).then(() => true)`);
    try {
      const r = await c.ok('resize_window', { tabId: t.tabId, width: w, height: hh });
      const m = r.text.match(new RegExp(`^Successfully resized window containing tab ${t.tabId} to ${w}x${hh} pixels \\(viewport: (\\d+)[x×](\\d+)\\)`));
      assert.ok(m, r.text);
      assert.deepEqual(await win(), { width: w, height: hh, state: 'normal' });
      const vp = [Number(m[1]), Number(m[2])];
      if (shown) {
        assert.ok(vp[0] <= w && vp[1] < hh, `the viewport ${vp} fits inside the outer window`);
        assert.doesNotMatch(r.text, BG);
      } else assert.match(r.text, BG);
      await poll(async () => JSON.stringify(await h.page(t.ctx, '[innerWidth, innerHeight]')) === JSON.stringify(vp), `page innerWidth x innerHeight = reported ${vp}`, 3000);
    } finally {
      if (shown) await h.ext(`browser.tabs.update(${h.userTabId}, { active: true }).then(() => true)`);
    }
  });
}

test('out-of-range sizes are refused and the window is unchanged', async () => {
  const w0 = await win();
  for (const args of [{ width: 7681, height: 600 }, { width: 800, height: 4321 }, { width: 0, height: 600 }]) {
    const r = await c.call('resize_window', { tabId: t.tabId, ...args });
    assert.equal(r.isError, true, `${JSON.stringify(args)}: ${r.text}`);
  }
  assert.deepEqual(await win(), w0);
});

test('a tab outside the session group is refused; the user tab stays selected', async () => {
  const r = await c.call('resize_window', { tabId: h.userTabId, width: 900, height: 600 });
  assert.equal(r.isError, true, r.text);
  assert.ok(r.text.includes('Must be a tab in the current group. Use tabs_context_mcp first'), r.text);
  assert.equal(await h.activeTabId(), h.userTabId);
});
