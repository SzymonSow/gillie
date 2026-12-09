import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startM1, openMcp, agentTab, jpegSize, pixelAt, near } from './m1_helpers.mjs';

const { plan } = createRequire(import.meta.url)('../../extension/shared/capture_math.js');

// S5 only measured screen dpr 1; captureTab ignores the screen dpr once a scale is passed
let h, c, t;
before(async () => {
  h = await startM1({ prefs: { 'layout.css.devPixelsPerPx': '2' } });
  c = await openMcp(h);
  t = await agentTab(h, c, `${h.server.a}/counter.html`);
});
after(async () => { await h?.close(); });

test('screen dpr 2: the screenshot has the planned device-pixel size and clicks map back to CSS px', async () => {
  const vp = await h.page(t.ctx, '({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })');
  assert.equal(vp.dpr, 2);
  const r = await c.ok('computer', { action: 'screenshot', tabId: t.tabId });
  const size = jpegSize(r.images[0].data);
  const want = plan({ innerWidth: vp.w, innerHeight: vp.h, dpr: vp.dpr });
  assert.ok(Math.abs(size.w - want.width) <= 1 && Math.abs(size.h - want.height) <= 1, `got ${size.w}x${size.h}, planned ${want.width}x${want.height} for ${JSON.stringify(vp)}`);
  const px = await pixelAt(h, r.images[0].data, size.w / 2, (size.h * 210) / vp.h);
  assert.ok(near(px), `the pixels are the agent page: ${px} in ${JSON.stringify(vp)}`);

  const [fx, fy] = [Math.round((size.w * 50) / vp.w), Math.round((size.h * 60) / vp.h)];
  await c.ok('computer', { action: 'left_click', tabId: t.tabId, coordinate: [fx, fy] });
  const [click] = await h.page(t.ctx, 'window.__log.filter((e) => e.type === "click")');
  assert.ok(Math.abs(click.x - 50) <= 1 && Math.abs(click.y - 60) <= 1, JSON.stringify(click));
});
