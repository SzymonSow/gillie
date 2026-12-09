(() => {
  const ffa = (globalThis.__ffa ??= {});

  const MAX_SIDE = 1568;
  const MAX_TILES = 1568;
  const TILE = 28;

  const fits = (w, h) => w <= MAX_SIDE && h <= MAX_SIDE && Math.ceil(w / TILE) * Math.ceil(h / TILE) <= MAX_TILES;

  // captureTab output = css size × dpr × scale (S5), so the budget is solved on device px
  function plan({ innerWidth, innerHeight, dpr = 1 }, userScale = 1) {
    if (!(innerWidth > 0 && innerHeight > 0 && dpr > 0)) throw new Error("bad viewport");
    const W = innerWidth * dpr;
    const H = innerHeight * dpr;
    let s = Math.min(1, userScale, MAX_SIDE / W, MAX_SIDE / H, Math.sqrt((MAX_TILES * TILE * TILE) / (W * H)));
    const M = Math.max(W, H);
    while (!fits(Math.ceil(W * s), Math.ceil(H * s))) s = (Math.ceil(M * s) - 1 - 1e-9) / M;
    return {
      scale: s,
      width: Math.round(W * s),
      height: Math.round(H * s),
      cssW: innerWidth,
      cssH: innerHeight,
      dpr,
    };
  }

  // frame: {width, height, cssW, cssH} of the last full screenshot, or null before any
  function toCss([x, y], frame, viewport) {
    const w = frame?.width ?? viewport.innerWidth;
    const h = frame?.height ?? viewport.innerHeight;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > w || y > h)
      return {
        ok: false,
        error: {
          code: "bad_args",
          message: `Coordinate (${x}, ${y}) is outside the coordinate frame (${w}x${h}); take a new screenshot first`,
        },
      };
    if (!frame) return { ok: true, x, y };
    return { ok: true, x: (x * frame.cssW) / frame.width, y: (y * frame.cssH) / frame.height };
  }

  ffa.capture_math = { plan, toCss, fits, MAX_SIDE, MAX_TILES, TILE };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.capture_math;
