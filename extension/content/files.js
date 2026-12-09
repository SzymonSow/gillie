(() => {
  const ffa = (globalThis.__ffa ??= {});
  if (ffa.files) return;

  const A = () => ffa.agent;
  const isFrame = (el) => el?.localName === "iframe" || el?.localName === "frame";
  const isFileInput = (el) => el?.localName === "input" && el.type === "file";

  // a styled "Choose file" button or label stands for the one file input it controls or wraps
  function fileInputOf(el) {
    if (isFileInput(el)) return el;
    if (el.localName === "label" && isFileInput(el.control)) return el.control;
    const inner = el.querySelectorAll?.("input[type=file]") ?? [];
    return inner.length === 1 ? inner[0] : null;
  }

  function drag(el, type, x, y, dt) {
    const win = el.ownerDocument.defaultView;
    const sx = x + (win.mozInnerScreenX ?? 0);
    const sy = y + (win.mozInnerScreenY ?? 0);
    return A().fire(el, "DragEvent", type, { clientX: x, clientY: y, screenX: sx, screenY: sy, dataTransfer: dt });
  }

  // cmd: {ref} | {x, y, label} in CSS px of this frame, files: [{name, type, b64}] (INPUT.md §3.6)
  function set(cmd) {
    const { fail, resolveRef, deepFromPoint } = A();
    if (!Array.isArray(cmd.files) || !cmd.files.length) return fail("bad_args", "no files to upload");
    let el, x, y;
    if (cmd.ref) {
      const r = resolveRef(cmd.ref);
      if (!r.ok) return r;
      el = r.el;
      const rc = el.getBoundingClientRect();
      x = rc.left + rc.width / 2;
      y = rc.top + rc.height / 2;
    } else {
      if (!Number.isFinite(cmd.x) || !Number.isFinite(cmd.y)) return fail("bad_args", "ref or coordinate is required");
      ({ x, y } = cmd);
      el = deepFromPoint(document, x, y);
      if (!el) return fail("no_such_element", `No element at (${cmd.label ?? `${x}, ${y}`})`);
    }
    if (isFrame(el)) return ffa.actions.forwardTo(el, x, y);
    const where = cmd.ref ?? `(${cmd.label ?? `${Math.round(x)}, ${Math.round(y)}`})`;
    const input = fileInputOf(el);
    if (!input && el.localName === "input") return fail("bad_args", `${where} is an <input type=${el.type}>, not a file input`);
    if (input?.disabled) return fail("bad_args", `the file input at ${where} is disabled`);
    if (input && !input.multiple && cmd.files.length > 1) return fail("bad_args", `the file input at ${where} takes one file; ${cmd.files.length} were given`);

    const win = (input ?? el).ownerDocument.defaultView;
    const dt = new (win.wrappedJSObject ?? win).DataTransfer();
    for (const f of cmd.files) dt.items.add(new File([Uint8Array.fromBase64(f.b64)], f.name, { type: f.type ?? "" }));

    if (input) {
      input.files = dt.files;
      A().fire(input, "Event", "input", { cancelable: false });
      A().fire(input, "Event", "change", { cancelable: false });
      return { ok: true, mode: "input" };
    }
    dt.effectAllowed = "copy";
    drag(el, "dragenter", x, y, dt);
    let accepted = false;
    for (let i = 0; i < 3; i++) accepted = drag(el, "dragover", x, y, dt).defaultPrevented;
    // a real drop only happens where dragover was cancelled
    if (!accepted) {
      drag(el, "dragleave", x, y, dt);
      return fail("bad_args", `${where} is neither a file input nor a drop target that accepts files (dragover was not cancelled)`);
    }
    drag(el, "drop", x, y, dt);
    return { ok: true, mode: "drop" };
  }

  ffa.files = { set };
})();
