(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);

  // INPUT.md §1 and §5: per call, L1a (experiment, isTrusted=true) or L0 (synthetic); scroll and scroll_to are always L0
  const L1A_ACTIONS = new Set(["left_click", "double_click", "triple_click", "hover", "left_click_drag", "type", "key"]);
  const MOUSE = new Set(["left_click", "double_click", "triple_click", "hover", "left_click_drag"]);
  const DRAG_STEPS = 5;
  const TYPE_CHUNK = 200;
  const NOTE = {
    chord: "[note: chord sent as synthetic input]",
    right: "[note: right click sent as synthetic input; a trusted one would open the browser's context menu]",
    alt: "[note: alt+click sent as synthetic input; a trusted one can save the link to disk]",
    protectedField: "[note: protected field typed with synthetic input]",
    draggable: "[note: drag of a draggable element sent as synthetic input]",
  };
  const unavailableNote = (why) => `[input: L0 (trusted unavailable: ${why})]`;

  const api = () => globalThis.browser?.ffTrusted;
  let why = "trusted input is still starting";
  // the experiment's verdict (version pin, actor registration) is read once; main.js waits for it before the hello
  const ready = api() ? api().status().then((s) => (why = s), (e) => (why = `status failed: ${e?.message ?? e}`)) : Promise.resolve();

  // {have, why}: have = this build carries the experiment; why = "" when it can be used
  function availability() {
    return api() ? { have: true, why } : { have: false, why: "" };
  }
  const available = () => {
    const a = availability();
    return a.have && !a.why;
  };

  const l1aChord = (c) => !c.modifierOnly && ffa.keys.l1aAllowed(c);

  // a: computer args; approved: the protection class the decide phase cleared ("none" unless a protected field was approved)
  // returns {mode: "L1a"} | {mode: "L0", note}; throws unsupported when trusted:true cannot get trusted input
  function choose(a, { have, why, approved = "none" }) {
    const forced = a.trusted === true;
    if (!L1A_ACTIONS.has(a.action)) return { mode: "L0", note: forced && a.action === "right_click" ? NOTE.right : null };
    if (a.trusted === false) return { mode: "L0", note: null };
    if (!have || why) {
      if (forced) throw err("unsupported", have ? `trusted input is unavailable: ${why}` : "trusted input is not available in this build; omit trusted to use synthetic input");
      return { mode: "L0", note: have ? unavailableNote(why) : null };
    }
    if (MOUSE.has(a.action)) {
      let mods;
      try {
        mods = ffa.keys.parseModifiers(a.modifiers);
      } catch {
        return { mode: "L0", note: null };
      }
      return mods.alt ? { mode: "L0", note: NOTE.alt } : { mode: "L1a" };
    }
    // protected fields keep L0's per-key check against the exact element the user approved (ARCHITECTURE.md §7.1)
    if (approved !== "none") return { mode: "L0", note: forced ? NOTE.protectedField : null };
    if (a.action === "key") {
      let seq;
      try {
        seq = ffa.keys.parseSequence(a.text);
      } catch {
        return { mode: "L0", note: null };
      }
      // reload and zoom chords keep their L0 mapping (tabs.reload, page_zoom_shortcut_unsupported)
      if (seq.some((c) => ffa.keys.special(c))) return { mode: "L0", note: null };
      if (!seq.every(l1aChord)) return { mode: "L0", note: NOTE.chord };
    }
    return { mode: "L1a" };
  }

  const path = (x, y, x1, y1, n = DRAG_STEPS) =>
    Array.from({ length: n + 1 }, (_, i) => ({ x: x + ((x1 - x) * i) / n, y: y + ((y1 - y) * i) / n }));

  const chunks = (text, n = TYPE_CHUNK) => {
    const cs = [...text];
    return Array.from({ length: Math.ceil(cs.length / n) }, (_, i) => cs.slice(i * n, (i + 1) * n).join(""));
  };

  const withNote = (r, note) => (note && r && typeof r === "object" ? { ...r, text: [r.text, note].filter(Boolean).join(" ") } : r);
  const unavailableMsg = (e) => /^unavailable: /.test(String(e?.message ?? "")) && String(e.message).slice(13);

  // L1a dispatch after the content agent located the target ("trusted_prep"); s.sent marks that a trusted event went out
  async function dispatch(ctx, tabId, r, op, s) {
    const T = api();
    const call = async (fn) => {
      ctx.check();
      const out = await fn();
      s.sent = true;
      if (out?.stopped) throw err("permission_denied", out.stopped);
      return out;
    };
    const modifiers = ffa.keys.parseModifiers(op.modifiers);
    switch (op.op) {
      case "click": {
        const out = await call(() => T.mouse(tabId, r.frameId, { type: "click", x: r.x, y: r.y, clickCount: op.count ?? 1, modifiers }));
        return { text: r.text, frameId: r.frameId, defaultPrevented: !!out?.prevented };
      }
      case "hover":
        await call(() => T.mouse(tabId, r.frameId, { type: "move", x: r.x, y: r.y, modifiers }));
        return { text: r.text, frameId: r.frameId };
      case "drag": {
        const out = await call(() => T.drag(tabId, r.frameId, { path: path(r.x, r.y, r.x1, r.y1), modifiers }));
        return { text: r.text, frameId: r.frameId, defaultPrevented: !!out?.prevented };
      }
      case "type":
        for (const part of chunks(op.text)) await call(() => T.text(tabId, r.frameId, part));
        return { text: [`Typed "${op.text}"`, r.note].filter(Boolean).join(" "), frameId: r.frameId };
      case "key": {
        const seq = ffa.keys.parseSequence(op.text);
        for (let i = 0; i < (op.repeat ?? 1); i++)
          for (const c of seq) {
            const m = { shift: c.mods.shift, ctrl: c.mods.ctrl, alt: c.mods.alt, meta: c.mods.meta };
            await call(() => T.key(tabId, r.frameId, { key: c.key, modifiers: m }));
          }
        return { text: ffa.keys.describe(op.text, op.repeat ?? 1), frameId: r.frameId };
      }
    }
    throw err("internal", `no trusted dispatch for ${op.op}`);
  }

  // op: {op: click|hover|drag|type|key, ...the fields of the matching L0 agent op}; l0: runs the action's L0 path;
  // forwarded: tools.js forwarded(ctx, tabId, op, lock). Returns the agent-style result {text, frameId, ...} of the
  // layer that ran and sets ctx.inputMode.
  async function act(ctx, tab, op, { l0, forwarded }) {
    const c = choose(ctx.args, { ...availability(), approved: tab.auth?.approved ?? "none" });
    const viaL0 = async (note) => {
      ctx.inputMode = "L0";
      return withNote(await l0(), note);
    };
    if (c.mode === "L0") return viaL0(c.note);
    const r = await forwarded(ctx, tab.id, { ...op, op: "trusted_prep", act: op.op }, tab.auth?.lock ?? null);
    // a native drag session started from synthetic widget events would reach the OS drag loop (and EventUtils never drops)
    if (r.draggable) return viaL0(ctx.args.trusted === true ? NOTE.draggable : null);
    const s = { sent: false };
    try {
      const out = await dispatch(ctx, tab.id, r, op, s);
      ctx.inputMode = "L1a";
      return out;
    } catch (e) {
      const why = unavailableMsg(e);
      if (!why) throw e?.code ? e : err("internal", `trusted input failed: ${e?.message ?? e}`);
      // never fall back after a trusted event went out: the action could run twice
      if (s.sent) throw err("internal", `trusted input stopped part way: ${why}`);
      if (ctx.args.trusted === true) throw err("unsupported", `trusted input is unavailable: ${why}`);
      return viaL0(unavailableNote(why));
    }
  }

  ffa.trusted = { ready, availability, available, choose, act, path, chunks, NOTE };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.trusted;
