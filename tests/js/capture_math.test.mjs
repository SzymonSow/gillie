import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const cm = createRequire(import.meta.url)("../../extension/shared/capture_math.js");

function check(vp, userScale = 1) {
  const p = cm.plan(vp, userScale);
  const W = vp.innerWidth * (vp.dpr ?? 1);
  const H = vp.innerHeight * (vp.dpr ?? 1);
  assert.ok(p.scale > 0 && p.scale <= Math.min(1, userScale) + 1e-12, `scale ${p.scale}`);
  assert.ok(cm.fits(Math.ceil(W * p.scale), Math.ceil(H * p.scale)), JSON.stringify({ vp, p }));
  assert.ok(Math.abs(p.width - W * p.scale) <= 1 && Math.abs(p.height - H * p.scale) <= 1, "one uniform scale keeps the aspect");
  return p;
}

test("small viewport is captured at device size", () => {
  const p = check({ innerWidth: 800, innerHeight: 600 });
  assert.deepEqual([p.scale, p.width, p.height], [1, 800, 600]);
});

test("1280x800 fits unscaled; 1920x1080 is scaled into the tile budget", () => {
  assert.equal(check({ innerWidth: 1280, innerHeight: 800 }).scale, 1);
  const p = check({ innerWidth: 1920, innerHeight: 1080 });
  assert.ok(p.scale < 1);
  assert.ok(Math.ceil(p.width / 28) * Math.ceil(p.height / 28) <= 1568);
  assert.ok(Math.ceil((p.width + 2) / 28) * Math.ceil((p.height + 2) / 28) > 1500, `not over-shrunk: ${p.width}x${p.height}`);
});

test("very tall or wide viewports respect the 1568 side limit", () => {
  assert.ok(check({ innerWidth: 400, innerHeight: 4000 }).height <= 1568);
  assert.ok(check({ innerWidth: 7680, innerHeight: 600 }).width <= 1568);
});

test("S5: zoom 1.5 → 1014 device px map to 676 CSS px", () => {
  const p = check({ innerWidth: 676, innerHeight: 435, dpr: 1.5 });
  assert.equal(p.width, 1014);
  const frame = { width: p.width, height: p.height, cssW: p.cssW, cssH: p.cssH };
  const r = cm.toCss([1014, 0], frame, { innerWidth: 676, innerHeight: 435 });
  assert.equal(r.x, 676);
});

test("user scale multiplies the budget scale", () => {
  const p = check({ innerWidth: 800, innerHeight: 600 }, 0.5);
  assert.deepEqual([p.width, p.height], [400, 300]);
});

test("property: random viewports always fit and keep aspect", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let i = 0; i < 500; i++) {
    check(
      { innerWidth: 50 + Math.floor(rnd() * 5000), innerHeight: 50 + Math.floor(rnd() * 5000), dpr: [1, 1.25, 1.5, 2][i % 4] },
      [1, 0.5, 0.1][i % 3],
    );
  }
});

test("frame→CSS mapping and out-of-frame errors", () => {
  const frame = { width: 507, height: 326, cssW: 1014, cssH: 652 };
  assert.deepEqual(cm.toCss([100, 50], frame), { ok: true, x: 200, y: 100 });
  const bad = cm.toCss([600, 10], frame);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "bad_args");
  assert.match(bad.error.message, /^Coordinate \(600, 10\) is outside the coordinate frame \(507x326\)/);
  assert.deepEqual(cm.toCss([10, 20], null, { innerWidth: 800, innerHeight: 600 }), { ok: true, x: 10, y: 20 });
  assert.equal(cm.toCss([900, 20], null, { innerWidth: 800, innerHeight: 600 }).ok, false);
  assert.equal(cm.toCss([-1, 20], frame).ok, false);
});
