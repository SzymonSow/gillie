(() => {
  const ffa = (globalThis.__ffa ??= {});
  const MAX_BYTES = 10 * 1024 * 1024;
  const err = (...a) => ffa.dispatch.err(...a);
  const MIME = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    pdf: "application/pdf", txt: "text/plain", csv: "text/csv", json: "application/json", html: "text/html",
    zip: "application/zip", mp4: "video/mp4", mp3: "audio/mpeg",
  };
  const mime = (name) => MIME[/\.([^.]+)$/.exec(name)?.[1].toLowerCase()] ?? "";
  const b64Size = (s) => Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
  const human = (n) => (n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`);
  const FILENAME = /^[^/\\\x00-\x1f.][^/\\\x00-\x1f]{0,199}$/;

  // files as the file_upload host hook put them into args: [{name, type?, b64}]
  function checkFiles(files) {
    if (!Array.isArray(files) || !files.length || !files.every((f) => typeof f?.name === "string" && f.name && typeof f?.b64 === "string"))
      throw err("bad_args", "file_upload arrived without the file contents that gillie mcp reads from paths; nothing was uploaded");
    const out = files.map((f) => ({ name: f.name, type: (typeof f.type === "string" && f.type) || mime(f.name), b64: f.b64, size: b64Size(f.b64) }));
    const total = out.reduce((a, f) => a + f.size, 0);
    if (total > MAX_BYTES) throw err("bad_args", `the files total ${total} bytes, over the 10 MB upload limit (${MAX_BYTES} bytes); nothing was uploaded`);
    return out;
  }

  const target = (ctx, tab, deps, ref, coordinate) =>
    typeof ref === "string" && ref ? { ref } : deps.point(ctx, tab.id, coordinate, "ref or coordinate [x, y]");

  // deps: {forwarded, point} from background/tools.js; the bytes cross into the frame as base64 strings (S19)
  async function put(ctx, tab, deps, where, files) {
    await deps.forwarded(ctx, tab.id, { op: "files", ...where, files: files.map(({ name, type, b64 }) => ({ name, type, b64 })) }, tab.auth?.lock);
    return `Uploaded ${files.length} file(s) to ${where.ref ?? `(${where.label})`}: ${files.map((f) => `${f.name} (${human(f.size)})`).join(", ")}`;
  }

  async function fileUpload(ctx, tab, deps) {
    if (typeof ctx.args.ref !== "string" || !ctx.args.ref) throw err("bad_args", "ref is required: a file input or a drop zone");
    return put(ctx, tab, deps, { ref: ctx.args.ref }, checkFiles(ctx.args.files));
  }

  async function imageFile(dataUrl, name) {
    let blob = await (await fetch(dataUrl)).blob();
    // screenshots are jpeg; any other requested name gets real PNG bytes
    if (!/\.jpe?g$/i.test(name)) {
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext("2d").drawImage(bmp, 0, 0);
      bmp.close();
      blob = await c.convertToBlob({ type: "image/png" });
    }
    const b64 = new Uint8Array(await blob.arrayBuffer()).toBase64();
    return { name, type: blob.type, b64, size: blob.size };
  }

  async function uploadImage(ctx, tab, deps) {
    const { imageId, ref, coordinate, filename = "image.png" } = ctx.args;
    if (typeof filename !== "string" || !FILENAME.test(filename)) throw err("bad_args", "filename must be a plain file name without a path");
    const where = target(ctx, tab, deps, ref, coordinate);
    const shot = typeof imageId === "string" ? ffa.capture.shot(imageId) : null;
    if (!shot) throw err("bad_args", `Image ${imageId} not found or expired; take a new screenshot`);
    return put(ctx, tab, deps, where, [await imageFile(shot.dataUrl, filename)]);
  }

  ffa.upload = { fileUpload, uploadImage, put, target, checkFiles, human, FILENAME, MAX_BYTES };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.upload;
