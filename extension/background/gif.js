(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const MAX_FRAMES = 50;
  const MAX_W = 800;
  const DELAY_MS = 800;
  const LAST_DELAY_MS = 2000;
  const RED = "#e5383b";
  const DEFAULTS = { showClickIndicators: true, showDragPaths: true, showActionLabels: true, showProgressBar: true, showWatermark: true, quality: 10 };

  // per session (one tab group each): {on, options, frames: [{blob, label?, click?: [fx, fy], drag?: [fx0, fy0, fx1, fy1]}]}
  const recs = new Map();
  const rec = (sid) => recs.get(sid) ?? recs.set(sid, { on: false, options: {}, frames: [] }).get(sid);

  function push(r, f) {
    r.frames.push(f);
    if (r.frames.length > MAX_FRAMES) r.frames.shift();
  }

  function checkOptions(o) {
    if (o === undefined) return {};
    if (!o || typeof o !== "object" || Array.isArray(o)) throw err("bad_args", "options must be an object");
    for (const [k, v] of Object.entries(o)) {
      if (!(k in DEFAULTS)) throw err("bad_args", `unknown option ${k}`);
      if (k === "quality" ? !(Number.isInteger(v) && v >= 1 && v <= 30) : typeof v !== "boolean")
        throw err("bad_args", k === "quality" ? "options.quality must be an integer from 1 to 30" : `options.${k} must be a boolean`);
    }
    return o;
  }

  // typed text can be a password and URLs can carry tokens, so labels show neither
  function label({ tool, args: a }) {
    if (tool === "navigate") return `navigate ${String(a.url ?? "").split(/[?#]/)[0].slice(0, 60)}`;
    if (a.action === "type") return `type (${[...String(a.text ?? "")].length} chars)`;
    if (a.action === "key") return `key ${String(a.text ?? "").slice(0, 30)}`;
    if (a.action === "scroll") return `scroll ${a.scroll_direction ?? ""}`.trim();
    const at = a.ref ?? (Array.isArray(a.coordinate) ? `(${a.coordinate.join(", ")})` : "");
    return [a.action ?? tool, at].filter(Boolean).join(" ");
  }

  // one viewport frame at most MAX_W wide: captureTab draws CSS px × scale × zoom
  async function capture(ctx, tab) {
    const zoom = await browser.tabs.getZoom(tab.id).catch(() => 1);
    const vp = await ffa.capture.viewport(ctx, tab, zoom);
    const dataUrl = await ctx.race(browser.tabs.captureTab(tab.id, { format: "jpeg", quality: 80, scale: Math.min(1, MAX_W / vp.w) / zoom }));
    return (await fetch(dataUrl)).blob();
  }

  // Called by the integrator after every successful computer or navigate call; never fails the call.
  async function record(ctx, tab) {
    const r = recs.get(ctx.session);
    if (!r?.on) return;
    try {
      const a = ctx.args;
      const fr = ffa.capture.frameOf(tab.id);
      const frac = (p) => (fr && Array.isArray(p) && p.length === 2 ? [p[0] / fr.width, p[1] / fr.height] : null);
      const click = /click$/.test(a.action ?? "") ? frac(a.coordinate) : null;
      const drag = a.action === "left_click_drag" && frac(a.start_coordinate) && frac(a.coordinate) ? [...frac(a.start_coordinate), ...frac(a.coordinate)] : null;
      const last = r.frames.at(-1);
      const marked = last && (click || drag);
      // the pointer marker goes on the state the click landed on, which is the previous frame
      if (marked) push(r, { blob: last.blob, label: label(ctx), click, drag });
      const blob = await capture(ctx, tab);
      if (r.on) push(r, { blob, label: marked ? undefined : label(ctx) });
    } catch {}
  }

  function overlay(g, f, i, n, W, H, o) {
    g.lineWidth = 3;
    g.strokeStyle = g.fillStyle = RED;
    const dot = (x, y, rad, fill) => {
      g.beginPath();
      g.arc(x * W, y * H, rad, 0, 2 * Math.PI);
      fill ? g.fill() : g.stroke();
    };
    if (o.showClickIndicators && f.click) {
      dot(f.click[0], f.click[1], 14, false);
      dot(f.click[0], f.click[1], 4, true);
    }
    if (o.showDragPaths && f.drag) {
      const [x0, y0, x1, y1] = f.drag;
      g.beginPath();
      g.moveTo(x0 * W, y0 * H);
      g.lineTo(x1 * W, y1 * H);
      g.stroke();
      dot(x0, y0, 6, false);
      dot(x1, y1, 6, true);
    }
    if (o.showActionLabels && f.label) {
      g.font = "bold 14px sans-serif";
      g.fillStyle = "rgba(0,0,0,0.7)";
      g.fillRect(8, H - 38, g.measureText(f.label).width + 16, 24);
      g.fillStyle = "#fff";
      g.fillText(f.label, 16, H - 21);
    }
    if (o.showProgressBar) {
      g.fillStyle = RED;
      g.fillRect(0, H - 4, (W * (i + 1)) / n, 4);
    }
    if (o.showWatermark) {
      g.font = "12px sans-serif";
      const w = g.measureText("Gillie").width;
      g.fillStyle = "rgba(0,0,0,0.5)";
      g.fillRect(W - w - 14, 6, w + 8, 17);
      g.fillStyle = "#fff";
      g.fillText("Gillie", W - w - 10, 18);
    }
  }

  // quality follows gif.js: 1 is best, 30 fastest; here it sets the palette size
  const colors = (q) => Math.round(256 - ((q - 1) * 240) / 29);

  async function encode(frames, o) {
    const { GIFEncoder, quantize, applyPalette } = ffa.gifenc;
    const first = await createImageBitmap(frames[0].blob);
    const [W, H] = [first.width, first.height];
    first.close();
    const g = new OffscreenCanvas(W, H).getContext("2d", { willReadFrequently: true });
    const enc = GIFEncoder();
    for (const [i, f] of frames.entries()) {
      const bmp = await createImageBitmap(f.blob);
      g.drawImage(bmp, 0, 0, W, H);
      bmp.close();
      overlay(g, f, i, frames.length, W, H, o);
      const { data } = g.getImageData(0, 0, W, H);
      const palette = quantize(data, colors(o.quality));
      enc.writeFrame(applyPalette(data, palette), W, H, { palette, delay: i === frames.length - 1 ? LAST_DELAY_MS : DELAY_MS });
    }
    enc.finish();
    return { bytes: enc.bytes(), W, H };
  }

  async function download(ctx, bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/gif" }));
    const states = new Map();
    let wake = () => {};
    const on = (d) => d.state && (states.set(d.id, d.state.current), wake());
    browser.downloads.onChanged.addListener(on);
    try {
      const id = await browser.downloads.download({ url, filename: `gillie/${name}`, conflictAction: "uniquify", saveAs: false });
      const [first] = await browser.downloads.search({ id });
      let st;
      while ((st = states.get(id) ?? first?.state) === "in_progress") await ctx.race(new Promise((r) => (wake = r)));
      const [item] = await browser.downloads.search({ id });
      if (st !== "complete") throw err("internal", `the GIF download did not complete (${item?.error ?? st})`);
      return item.filename;
    } finally {
      browser.downloads.onChanged.removeListener(on);
      URL.revokeObjectURL(url);
    }
  }

  async function exportGif(ctx, tab, deps, r) {
    const { download: dl, coordinate, filename = `recording-${Date.now()}.gif` } = ctx.args;
    if (typeof filename !== "string" || !ffa.upload.FILENAME.test(filename)) throw err("bad_args", "filename must be a plain file name without a path");
    if (!r.frames.length) throw err("bad_args", "No frames recorded; use start_recording, then act on the page");
    const where = coordinate === undefined ? null : deps.point(ctx, tab.id, coordinate, "coordinate [x, y]");
    const name = /\.gif$/i.test(filename) ? filename : `${filename}.gif`;
    const { bytes, W, H } = await encode(r.frames, { ...DEFAULTS, ...r.options, ...checkOptions(ctx.args.options) });
    ctx.check();
    const head = `Exported GIF (${r.frames.length} frames, ${W}x${H}, ${Math.round(bytes.length / 1024)} KB)`;
    const b64 = bytes.toBase64();
    if (where) return `${head}. ${await ffa.upload.put(ctx, tab, deps, where, [{ name, type: "image/gif", b64, size: bytes.length }])}`;
    if (dl === true) return `${head} to ${await download(ctx, bytes, name)}`;
    // gillie mcp writes the file to the session tmp dir and appends " to <path>" before the Tab Context suffix
    return { content: [{ type: "text", text: head }], host_hook: { save_gif: { filename: name, data: b64 } } };
  }

  // deps: {point, forwarded} from background/tools.js, for the coordinate drop
  async function tool(ctx, tab, deps) {
    const r = rec(ctx.session);
    switch (ctx.args.action) {
      case "start_recording": {
        const options = checkOptions(ctx.args.options);
        ffa.capture.needCapture();
        Object.assign(r, { on: true, options, frames: [] });
        const blob = await capture(ctx, tab).catch(() => (ctx.check(), null));
        if (blob) push(r, { blob });
        return "Started recording";
      }
      case "stop_recording":
        r.on = false;
        return `Stopped recording (${r.frames.length} frames)`;
      case "clear": {
        const n = r.frames.length;
        r.frames = [];
        return `Cleared ${n} frames`;
      }
      case "export":
        return exportGif(ctx, tab, deps, r);
      default:
        throw err("bad_args", "action must be one of start_recording, stop_recording, export, clear");
    }
  }

  ffa.gif = { tool, record, recording: (sid) => !!recs.get(sid)?.on, end: (sid) => recs.delete(sid), label, checkOptions, colors, encode, MAX_FRAMES };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.gif;
