(() => {
  const ffa = (globalThis.__ffa ??= {});
  const SS_CAP = 20;
  const SS_TTL_MS = 10 * 60 * 1000;
  const frames = new Map();
  const shots = new Map();
  const err = (...a) => ffa.dispatch.err(...a);

  async function viewport(ctx, tab, zoom) {
    const read = browser.scripting
      .executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: () => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY }),
      })
      .then(([r]) => r?.result);
    const vp = await ctx.race(Promise.race([read.catch(() => null), new Promise((r) => setTimeout(r, 1000, null))]));
    if (vp?.w > 0 && vp?.h > 0) return vp;
    return { w: tab.width / zoom, h: tab.height / zoom, dpr: zoom * (globalThis.devicePixelRatio || 1), sx: 0, sy: 0 };
  }

  function remember(tabId, dataUrl) {
    const now = Date.now();
    for (const [k, v] of shots) if (now - v.at > SS_TTL_MS || shots.size >= SS_CAP) shots.delete(k);
    const id = `ss_${crypto.getRandomValues(new Uint8Array(4)).toHex()}`;
    shots.set(id, { tabId, dataUrl, at: now });
    return id;
  }

  const checkScale = (scale) => {
    if (scale !== undefined && !(typeof scale === "number" && scale >= 0.1 && scale <= 1))
      throw err("bad_args", "scale must be a number between 0.1 and 1");
  };

  // MV3 tabs.captureTab arrived in Firefox 152; the amo flavor still installs on ESR 140
  function needCapture() {
    if (typeof browser.tabs.captureTab !== "function")
      throw err("unsupported", "this Firefox has no tabs.captureTab (Firefox 152 or later), so screenshots, zoom and GIF recording are unavailable; the other tools work");
  }

  async function capturable(ctx) {
    needCapture();
    const tab = await ffa.sessions.agentTab(ctx, ctx.args.tabId, { permClass: "read", url: null });
    const win = await browser.windows.get(tab.windowId);
    if (win.state === "minimized")
      throw err("unsupported", "the tab's window is minimised, so Firefox cannot capture it; ask the user to restore the window");
    ctx.start();
    return tab;
  }

  // the real image size, not the planned one, is the coordinate frame
  async function size(dataUrl) {
    const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
    const s = { width: bmp.width, height: bmp.height };
    bmp.close();
    return s;
  }

  const image = (dataUrl, mimeType) => ({ type: "image", data: dataUrl.slice(dataUrl.indexOf(",") + 1), mimeType });

  // A full viewport capture; it becomes the tab's coordinate frame (TOOLS.md §0).
  async function shoot(ctx, tab, scale = 1) {
    const zoom = await browser.tabs.getZoom(tab.id).catch(() => 1);
    const vp = await viewport(ctx, tab, zoom);
    const plan = ffa.capture_math.plan({ innerWidth: vp.w, innerHeight: vp.h, dpr: vp.dpr }, scale);
    // captureTab draws rect × scale × zoom and ignores the screen's dpr once a scale is given
    const dataUrl = await ctx.race(browser.tabs.captureTab(tab.id, { format: "jpeg", quality: 75, scale: (plan.scale * vp.dpr) / zoom }));
    const frame = { ...(await size(dataUrl)), cssW: vp.w, cssH: vp.h };
    frames.set(tab.id, frame);
    return { frame, id: remember(tab.id, dataUrl), image: image(dataUrl, "image/jpeg") };
  }

  async function screenshot(ctx) {
    checkScale(ctx.args.scale);
    const tab = await capturable(ctx);
    const scale = ctx.args.scale ?? 1;
    const s = await shoot(ctx, tab, scale);
    const { width: w, height: hgt } = s.frame;
    const view = scale < 1 ? ` — ${scale}-scale view; coordinate frame: ${w}x${hgt}.` : "";
    return ffa.sessions.withContext(ctx.session, tab.id, {
      content: [
        { type: "text", text: `Successfully captured screenshot (${w}x${hgt}, jpeg) - ID: ${s.id}${view}` },
        s.image,
      ],
    });
  }

  // region is in frame px of the last full screenshot; captureTab's rect is document CSS px (S5)
  async function zoom(ctx) {
    const { region, scale } = ctx.args;
    checkScale(scale);
    if (!Array.isArray(region) || region.length !== 4 || !region.every(Number.isFinite))
      throw err("bad_args", "region [x0, y0, x1, y1] is required for zoom");
    const [x0, y0, x1, y1] = region;
    if (!(x1 > x0 && y1 > y0)) throw err("bad_args", "region needs x1 > x0 and y1 > y0");
    const tab = await capturable(ctx);
    const z = await browser.tabs.getZoom(tab.id).catch(() => 1);
    const vp = await viewport(ctx, tab, z);
    const frame = ctx.frame !== undefined ? ctx.frame : frameOf(tab.id);
    const css = (p) => {
      const r = ffa.capture_math.toCss(p, frame, { innerWidth: vp.w, innerHeight: vp.h });
      if (!r.ok) throw err(r.error.code, r.error.message);
      return r;
    };
    const a = css([x0, y0]);
    const b = css([x1, y1]);
    const rect = { x: a.x + vp.sx, y: a.y + vp.sy, width: b.x - a.x, height: b.y - a.y };
    const plan = ffa.capture_math.plan({ innerWidth: rect.width, innerHeight: rect.height, dpr: vp.dpr }, scale ?? 1);
    const dataUrl = await ctx.race(browser.tabs.captureTab(tab.id, { format: "png", rect, scale: (plan.scale * vp.dpr) / z }));
    const s = await size(dataUrl);
    return ffa.sessions.withContext(ctx.session, tab.id, {
      content: [
        { type: "text", text: `Successfully captured zoomed screenshot of region (${x0},${y0}) to (${x1},${y1}) - ${s.width}x${s.height} pixels` },
        image(dataUrl, "image/png"),
      ],
    });
  }

  const frameOf = (tabId) => frames.get(tabId) ?? null;

  ffa.capture = {
    screenshot,
    zoom,
    shoot,
    viewport,
    frameOf,
    needCapture,
    shot: (id) => (Date.now() - (shots.get(id)?.at ?? -Infinity) <= SS_TTL_MS ? shots.get(id) : null),
    forget: (tabId) => frames.delete(tabId),
  };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.capture;
