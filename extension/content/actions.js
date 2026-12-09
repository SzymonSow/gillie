(() => {
  const ffa = (globalThis.__ffa ??= {});
  if (ffa.actions) return;

  const A = () => ffa.agent;
  const FOCUSABLE =
    "a[href],area[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[tabindex],[contenteditable]:not([contenteditable=false])";
  const TEXT_INPUTS = new Set(["", "text", "search", "url", "tel", "password", "email", "number"]);
  const SELECTABLE = new Set(["", "text", "search", "url", "tel", "password"]);
  const BLOCKS_IMPLICIT_SUBMIT = new Set(["text", "search", "url", "tel", "email", "password", "date", "datetime-local", "month", "number", "time", "week"]);
  const LIST_WIDGET = "[role=listbox],[role=menu],[role=menubar],[role=grid],[role=treegrid],[role=tree],[role=tablist]";
  const PID = 1;
  const NO_MODS = { ctrl: false, shift: false, alt: false, meta: false };
  const mac = () => /^Mac/.test(navigator.platform);

  const isTextField = (el) =>
    el?.localName === "textarea" || (el?.localName === "input" && TEXT_INPUTS.has((el.getAttribute("type") || "").toLowerCase()));
  const isFrame = (el) => el?.localName === "iframe" || el?.localName === "frame";
  const composedParent = (n) => n.parentElement ?? n.getRootNode?.()?.host ?? null;

  function closestFocusable(el) {
    for (let n = el; n; n = composedParent(n)) {
      if (n.nodeType === 1 && n.matches(FOCUSABLE) && !n.matches(":disabled")) return n;
    }
    return null;
  }

  function mouseInit(win, x, y, button, mods, extra) {
    return {
      clientX: x,
      clientY: y,
      screenX: x + (win.mozInnerScreenX ?? 0),
      screenY: y + (win.mozInnerScreenY ?? 0),
      button,
      buttons: 0,
      ctrlKey: mods.ctrl,
      shiftKey: mods.shift,
      altKey: mods.alt,
      metaKey: mods.meta,
      ...extra,
    };
  }

  function inits(target, x, y, button, mods) {
    const win = target.ownerDocument.defaultView;
    const m = (extra) => mouseInit(win, x, y, button, mods, extra);
    const p = (extra) => ({ ...m(extra), pointerId: PID, pointerType: "mouse", isPrimary: true, width: 1, height: 1 });
    return { m, p };
  }

  // setPointerCapture throws NotFoundError for a synthetic pointerId (S12), so it is shimmed for PID while L0 holds the pointer
  function captureShim(win) {
    const s = { el: null, got: false, restore() {} };
    const P = win.wrappedJSObject?.Element?.prototype;
    if (!P || typeof exportFunction !== "function") return s;
    const orig = { setPointerCapture: P.setPointerCapture, releasePointerCapture: P.releasePointerCapture, hasPointerCapture: P.hasPointerCapture };
    exportFunction(
      function (id) {
        if (id !== PID) return orig.setPointerCapture.call(this, id);
        s.el = this;
        s.got = false;
      },
      P,
      { defineAs: "setPointerCapture" },
    );
    exportFunction(
      function (id) {
        if (id !== PID) return orig.releasePointerCapture.call(this, id);
        if (s.el !== this) return;
        s.el = null;
        if (s.got) s.lost = this;
      },
      P,
      { defineAs: "releasePointerCapture" },
    );
    exportFunction(
      function (id) {
        return id === PID ? s.el === this : orig.hasPointerCapture.call(this, id);
      },
      P,
      { defineAs: "hasPointerCapture" },
    );
    s.restore = () => {
      for (const [k, f] of Object.entries(orig)) P[k] = f;
    };
    return s;
  }

  // pointer events go to the capturing element once the page captured PID
  function captured(s, fallback, p) {
    release(s, p, true);
    if (!s.el) return fallback;
    if (!s.got) {
      s.got = true;
      A().fire(s.el, "PointerEvent", "gotpointercapture", p({ button: -1, cancelable: false }));
    }
    return s.el;
  }

  // lostpointercapture for a capture the page released (pendingOnly) or that ends with pointerup
  function release(s, p, pendingOnly = false) {
    const el = s.lost ?? (pendingOnly || !s.got ? null : s.el);
    s.lost = null;
    if (!pendingOnly) s.el = null;
    if (el) A().fire(el, "PointerEvent", "lostpointercapture", p({ button: -1, cancelable: false }));
  }

  let hovered = null;
  const chainOf = (el) => {
    const out = [];
    for (let n = el; n; n = composedParent(n)) out.push(n);
    return out;
  };

  // boundary events fire only on a change, on every ancestor left and entered, in Gecko order (P1)
  function moveTo(target, x, y, mods, buttons = 0, to = target) {
    const { fire, page } = A();
    const { m, p } = inits(to, x, y, 0, mods);
    const was = hovered?.deref();
    const prev = was?.isConnected ? was : null;
    const changed = was !== target;
    let left = [];
    let entered = [];
    if (changed) {
      const up = prev ? chainOf(prev) : [];
      const down = chainOf(target);
      const common = up.find((n) => down.includes(n));
      left = common ? up.slice(0, up.indexOf(common)) : up;
      entered = (common ? down.slice(0, down.indexOf(common)) : down).reverse();
      hovered = new WeakRef(target);
    }
    const boundary = (Ctor, init, pre, extra) => {
      if (!changed) return;
      const quiet = { ...extra, bubbles: false, cancelable: false };
      if (prev) {
        fire(prev, Ctor, `${pre}out`, init({ ...extra, relatedTarget: page(target) }));
        for (const n of left) fire(n, Ctor, `${pre}leave`, init({ ...quiet, relatedTarget: page(target) }));
      }
      fire(target, Ctor, `${pre}over`, init({ ...extra, relatedTarget: page(prev) }));
      for (const n of entered) fire(n, Ctor, `${pre}enter`, init({ ...quiet, relatedTarget: page(prev) }));
    };
    boundary("PointerEvent", p, "pointer", { button: -1, buttons });
    fire(to, "PointerEvent", "pointermove", p({ button: -1, buttons }));
    boundary("MouseEvent", m, "mouse", { buttons });
    return fire(to, "MouseEvent", "mousemove", m({ buttons }));
  }

  const focusValue = new WeakMap();
  const real = (el) => (el && el !== el.ownerDocument.body && el !== el.ownerDocument.documentElement ? el : null);

  // blur, focusout on the old element (and change when its value changed since focus); focus, focusin on the new one
  function focusEvents(from, to) {
    const { fire, page } = A();
    const ev = (el, type, rel, bubbles) => fire(el, "FocusEvent", type, { bubbles, cancelable: false, relatedTarget: page(rel) });
    if (from?.isConnected) {
      // Gecko fires change itself on a synthetic blur when it saw the synthetic focus (P12); only a field it did not track needs one
      let changed = false;
      const on = () => (changed = true);
      from.addEventListener("change", on, true);
      ev(from, "blur", to, false);
      from.removeEventListener("change", on, true);
      if (!changed && isTextField(from) && focusValue.has(from) && focusValue.get(from) !== from.value) fire(from, "Event", "change", { cancelable: false });
      ev(from, "focusout", to, true);
    }
    if (from) focusValue.delete(from);
    if (!to) return;
    if (isTextField(to)) focusValue.set(to, to.value);
    ev(to, "focus", from, false);
    ev(to, "focusin", from, true);
  }

  // S16: without system focus (a hidden tab) focus() and blur() move activeElement but fire no focus events, so they are synthesized
  function focusTo(el, opts) {
    const from = real(A().deepActive());
    let native = false;
    const on = () => (native = true);
    for (const t of ["focusin", "focusout"]) document.addEventListener(t, on, true);
    try {
      if (el) el.focus(opts);
      else from?.blur();
    } finally {
      for (const t of ["focusin", "focusout"]) document.removeEventListener(t, on, true);
    }
    const to = real(A().deepActive());
    if (native) {
      if (from) focusValue.delete(from);
    } else if (to !== from) focusEvents(from, to);
  }

  const selectable = (t) =>
    t?.localName === "textarea" || (t?.localName === "input" && SELECTABLE.has((t.getAttribute("type") || "").toLowerCase()));

  // the caret offset a click at (x, y) gives in a text field; Gecko reports the field itself as offsetNode
  function fieldOffset(f, x, y) {
    const cp = f.ownerDocument.caretPositionFromPoint?.(x, y);
    return cp?.offsetNode === f ? Math.min(cp.offset, f.value.length) : f.value.length;
  }

  // mousedown's default: focus the focusable ancestor (or blur), and place the caret a real click would place
  function pressFocus(target, x, y) {
    const f = closestFocusable(target);
    if (f) {
      const sel = selectable(f) ? `${f.selectionStart},${f.selectionEnd}` : null;
      focusTo(f, { preventScroll: true });
      if (f.isContentEditable) caretAt(f, x, y);
      // a focus handler that selected the text (select-on-focus fields) keeps its selection
      else if (sel !== null && sel === `${f.selectionStart},${f.selectionEnd}`) {
        const o = fieldOffset(f, x, y);
        f.setSelectionRange(o, o);
      }
      return f;
    }
    if (real(A().deepActive())) focusTo(null);
    return null;
  }

  // Gecko selects a listbox option only on a trusted mousedown (P17), so the default is emulated
  function listboxPick(target, mods) {
    const opt = target.closest?.("option");
    const sel = opt?.closest("select");
    if (!sel || !(sel.multiple || sel.size > 1) || opt.matches(":disabled") || sel.matches(":disabled")) return;
    const opts = [...sel.options];
    const before = opts.map((o) => o.selected).join();
    if (sel.multiple && (mods.ctrl || mods.meta)) opt.selected = !opt.selected;
    else if (sel.multiple && mods.shift && sel.selectedIndex >= 0) {
      const [a, b] = [sel.selectedIndex, opt.index].sort((i, j) => i - j);
      for (const o of opts) o.selected = o.index >= a && o.index <= b;
    } else for (const o of opts) o.selected = o === opt;
    if (opts.map((o) => o.selected).join() === before) return;
    A().fire(sel, "Event", "input", { cancelable: false });
    A().fire(sel, "Event", "change", { cancelable: false });
  }

  const FORM_CONTROL = "button,input,select,textarea,option,optgroup";
  const windows = () => /^Win/.test(navigator.platform);

  // one L0 pointer sequence (INPUT.md §3.1); a cancelled pointerdown suppresses mousedown/mouseup and focus (S12)
  function sequence(target, x, y, { button = 0, count = 1, mods } = {}) {
    const { fire, deepFromPoint } = A();
    mods ??= NO_MODS;
    const { m, p } = inits(target, x, y, button, mods);
    const mask = button === 2 ? 2 : button === 1 ? 4 : 1;
    const shim = captureShim(target.ownerDocument.defaultView);
    // Gecko delivers only pointer events to a disabled form control: no mouse events, click, focus or menu (P8)
    const disabled = !!target.closest?.(FORM_CONTROL)?.matches(":disabled");
    const hitNow = () => deepFromPoint(document, x, y) ?? document.documentElement;
    let prevented = false;
    let pressed = true;
    let focused;
    let down = target;
    try {
      moveTo(target, x, y, mods);
      for (let i = 1; i <= count; i++) {
        if (!down.isConnected) down = hitNow();
        const pd = fire(down, "PointerEvent", "pointerdown", p({ buttons: mask, pressure: 0.5 }));
        if (pd.defaultPrevented) prevented = true;
        const compat = !disabled && !pd.defaultPrevented;
        if (!compat) pressed = false;
        if (compat) {
          const md = fire(down, "MouseEvent", "mousedown", m({ buttons: mask, detail: i }));
          if (md.defaultPrevented) (prevented = true), (pressed = false);
          else if (i === 1) {
            focused = pressFocus(down, x, y);
            if (button === 0) listboxPick(down, mods);
          }
        }
        // Linux and macOS open the context menu on press, Windows on release
        const menu = () => fire(down, "MouseEvent", "contextmenu", m({ detail: i, buttons: mask })).defaultPrevented && (prevented = true);
        if (button === 2 && !disabled && !windows()) menu();
        // the release is hit-tested again: a press handler may have replaced the element (P10)
        const up = captured(shim, down.isConnected ? down : hitNow(), p);
        fire(up, "PointerEvent", "pointerup", p({}));
        if (compat) fire(up, "MouseEvent", "mouseup", m({ detail: i }));
        release(shim, p);
        // no click when the pressed element went away
        if (disabled || !down.isConnected) continue;
        if (button === 2) {
          if (windows()) menu();
          else fire(down, "MouseEvent", "auxclick", m({ detail: i }));
          continue;
        }
        const ev = fire(down, "MouseEvent", button === 1 ? "auxclick" : "click", m({ detail: i }));
        if (ev.defaultPrevented) prevented = true;
        if (i === 2 && button === 0) fire(down, "MouseEvent", "dblclick", m({ detail: 2 }));
      }
    } finally {
      shim.restore();
    }
    if (pressed && button === 0 && down.isConnected) {
      if (count === 2) selectWord(down, x, y);
      if (count === 3) selectBlock(down);
    }
    return { prevented, focused, disabled };
  }

  const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });
  const wordAt = (text, i) => {
    for (const s of WORDS.segment(text)) if (s.isWordLike && i >= s.index && i <= s.index + s.segment.length) return [s.index, s.index + s.segment.length];
    return null;
  };

  // a double click's default: select the word under the pointer (P13)
  function selectWord(target, x, y) {
    if (selectable(target)) {
      const w = wordAt(target.value, fieldOffset(target, x, y));
      if (w) target.setSelectionRange(w[0], w[1]);
      return;
    }
    const doc = target.ownerDocument;
    const cp = doc.caretPositionFromPoint?.(x, y);
    const w = cp?.offsetNode?.nodeType === 3 && wordAt(cp.offsetNode.data, cp.offset);
    if (w) doc.getSelection().setBaseAndExtent(cp.offsetNode, w[0], cp.offsetNode, w[1]);
  }

  // synthetic mousedown has no default action, so the caret a real click would place is set here
  function caretAt(host, x, y) {
    const doc = host.ownerDocument;
    const sel = doc.getSelection();
    const cp = doc.caretPositionFromPoint?.(x, y);
    if (cp && A().contains(host, cp.offsetNode)) sel.collapse(cp.offsetNode, cp.offset);
    else {
      sel.selectAllChildren(host);
      sel.collapseToEnd();
    }
  }

  function selectBlock(target) {
    if (isTextField(target)) {
      target.select?.();
      return;
    }
    const doc = target.ownerDocument;
    let b = target;
    while (b.parentElement && doc.defaultView.getComputedStyle(b).display.startsWith("inline")) b = b.parentElement;
    doc.getSelection()?.selectAllChildren(b);
  }

  const centre = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, r };
  };

  function covering(hit) {
    for (let n = hit; n && n !== n.ownerDocument?.body; n = composedParent(n)) {
      if (n.nodeType === 1 && ffa.ax.role(n) !== "generic") return n;
    }
    return hit;
  }

  function parseMods(cmd) {
    return ffa.keys.parseModifiers(cmd.modifiers, { mac: mac() });
  }

  // parent CSS px → the frame's own: past its border and padding, scaled when the iframe is transformed (INPUT.md §2)
  const forwardTo = (frame, x, y, extra) => {
    const rc = frame.getBoundingClientRect();
    const cs = frame.ownerDocument.defaultView.getComputedStyle(frame);
    const sx = frame.offsetWidth ? rc.width / frame.offsetWidth : 1;
    const sy = frame.offsetHeight ? rc.height / frame.offsetHeight : 1;
    const ox = rc.left + (frame.clientLeft + parseFloat(cs.paddingLeft)) * sx;
    const oy = rc.top + (frame.clientTop + parseFloat(cs.paddingTop)) * sy;
    const local = (px, py) => ({ x: (px - ox) / sx, y: (py - oy) / sy });
    return { ok: true, forward: { frameId: browser.runtime.getFrameId(frame), ...local(x, y), ...extra?.(local) } };
  };

  // {ref} | {x, y} in CSS px → {target, x, y, note} after scroll-into-view and the occlusion check, or a fail/forward result
  function locate(cmd) {
    const { fail, deepFromPoint, contains } = A();
    if (cmd.ref) {
      const r = A().resolveRef(cmd.ref);
      if (!r.ok) return r;
      r.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const { x, y, r: rr } = centre(r.el);
      if (rr.width === 0 && rr.height === 0) return fail("obscured", `${cmd.ref} has no size on the page; it may be hidden`);
      const hit = deepFromPoint(document, x, y);
      if (!hit) return fail("obscured", `${cmd.ref} is outside the visible area of the page`);
      if (!contains(r.el, hit)) return fail("obscured", `${cmd.ref} is covered by ${A().describeRef(covering(hit))}`);
      return { ok: true, target: hit, x, y, note: r.note };
    }
    if (!Number.isFinite(cmd.x) || !Number.isFinite(cmd.y)) return fail("bad_args", "coordinate or ref is required");
    const target = deepFromPoint(document, cmd.x, cmd.y);
    if (!target) return fail("no_such_element", `No element at (${cmd.label ?? `${cmd.x}, ${cmd.y}`})`);
    if (isFrame(target)) return forwardTo(target, cmd.x, cmd.y);
    return { ok: true, target, x: cmd.x, y: cmd.y };
  }

  const where = (cmd, x, y) => (cmd.ref ? `on element ${cmd.ref}` : `at (${cmd.label ?? `${Math.round(x)}, ${Math.round(y)}`})`);
  const hoverWhere = (cmd, x, y) => (cmd.ref ? `over element ${cmd.ref}` : where(cmd, x, y));

  // ---------- effect detection, content side (INPUT.md §4) ----------

  const BUCKET_MS = 100;
  const NBUCKETS = 20;
  const BASELINE_MS = 2000;
  // the background collects within 250 ms; an abandoned watcher must not freeze the baseline for long
  const MAX_ARMED_MS = 1000;
  const buckets = Array.from({ length: NBUCKETS }, () => ({ t: -Infinity, n: 0 }));
  const lastMut = new WeakMap();
  const startedAt = performance.now();
  let watch = null;

  const OVERLAY_SEL = "[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=alert],[role=status],dialog[open]";
  const OVERLAY_COUNT_SEL = "[role=dialog],[role=alertdialog],[role=menu],[role=listbox],dialog[open]";
  const LIVE_SEL = '[aria-live]:not([aria-live="off"]),[role=status],[role=alert],[role=log]';
  const STATE_SEL = "[aria-expanded],[aria-checked],[aria-selected],[aria-pressed],details,dialog";

  // passive baseline: record counts per 100 ms bucket and when each node last changed outside an action window
  function onMutations(records) {
    const now = performance.now();
    const t = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    const b = buckets[(t / BUCKET_MS) % NBUCKETS];
    if (b.t !== t) Object.assign(b, { t, n: 0 });
    b.n += records.length;
    if (watch && now - watch.t0 > MAX_ARMED_MS) disarm();
    if (watch) watch.see(records, now);
    else for (const r of records) lastMut.set(r.target, now);
  }
  const passive = new MutationObserver(onMutations);
  passive.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });

  const ids = new WeakMap();
  let nextId = 1;
  const idOf = (el) => {
    if (!el) return 0;
    if (!ids.has(el)) ids.set(el, nextId++);
    return ids.get(el);
  };
  const descOf = (el) => {
    const { role, name } = ffa.ax.describe(el);
    return `${role}${name ? ` "${name}"` : ""}`;
  };

  function probe(scope, own) {
    const doc = document;
    const a = A().deepActive();
    const focusEl = a && a !== doc.body && a !== doc.documentElement ? a : null;
    const field = scope?.closest?.("label")?.control ?? scope;
    const st = field?.closest?.(STATE_SEL);
    const state = {};
    if (st) for (const k of ["aria-expanded", "aria-checked", "aria-selected", "aria-pressed"]) state[k] = st.getAttribute(k);
    if (st?.localName === "details" || st?.localName === "dialog") state.open = String(st.open);
    if (field?.localName === "input" && (field.type === "checkbox" || field.type === "radio")) state.checked = String(field.checked);
    let value;
    if (field?.localName === "select" || field?.localName === "textarea" || field?.localName === "input") value = field.value;
    else if (field?.isContentEditable) value = field.textContent;
    const out = {
      url: location.href,
      focus: { id: idOf(focusEl), desc: focusEl ? descOf(focusEl) : "" },
      state,
      value,
      overlays: doc.querySelectorAll(OVERLAY_COUNT_SEL).length,
      connected: !!scope?.isConnected,
    };
    // our own emulated defaults (caret, select-all, key scrolling) are outcomes too; only key and type observe them
    if (own) {
      if (isTextField(field)) state.selection = `${field.selectionStart},${field.selectionEnd}`;
      else state.selection = String(doc.getSelection() ?? "").slice(0, 200) || null;
      state.scroll = `${Math.round(scrollX)},${Math.round(scrollY)}`;
    }
    return out;
  }

  function overlayOf(node) {
    if (node.nodeType !== 1) return null;
    const el = node.matches(OVERLAY_SEL) ? node : node.querySelector(OVERLAY_SEL);
    if (!el || el.checkVisibility?.({ checkVisibilityCSS: true }) === false) return null;
    const { role, name } = ffa.ax.describe(el);
    return { role, name: name || (role === "alert" || role === "status" ? el.textContent : "") };
  }

  // visible overlays per role: a node re-rendered in place keeps the count, a new one raises it
  function overlayRoles() {
    const m = new Map();
    for (const el of document.querySelectorAll(OVERLAY_SEL)) {
      if (el.checkVisibility?.({ checkVisibilityCSS: true }) === false) continue;
      const role = ffa.ax.role(el);
      m.set(role, (m.get(role) ?? 0) + 1);
    }
    return m;
  }

  function disarm(id) {
    if (!watch || (id != null && watch.id !== id)) return;
    watch = null;
  }

  // id: the call id the background polls with; scope: the element whose subtree counts as "the target"
  function arm(id, scope, { own = false } = {}) {
    disarm();
    onMutations(passive.takeRecords());
    const t0 = performance.now();
    const w = {
      id,
      scope,
      own,
      t0,
      rate: ffa.effect.baselineRate(buckets, t0, startedAt),
      before: probe(scope, own),
      roles: overlayRoles(),
      target: 0,
      fresh: 0,
      body: 0,
      added: [],
      live: new Set(),
      selfFocus: undefined,
      notified: false,
      seen: new WeakSet(),
    };
    const quietSince = t0 - BASELINE_MS;
    w.see = (records) => {
      w.body += records.length;
      let roles = null;
      const grew = (role) => ((roles ??= overlayRoles()).get(role) ?? 0) > (w.roles.get(role) ?? 0);
      for (const r of records) {
        const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        // fresh: the node was quiet during the baseline, so a ticking clock or countdown label is no effect (R5)
        const fresh = !(lastMut.get(r.target) >= quietSince);
        if (fresh && scope && A().contains(scope, r.target)) w.target++;
        if (fresh && !w.seen.has(r.target)) {
          w.seen.add(r.target);
          w.fresh++;
        }
        // a widget that re-renders its status or listbox with innerHTML is no new overlay (P6)
        if (r.type === "childList") for (const n of r.addedNodes) {
          const o = overlayOf(n);
          if (o && (fresh || grew(o.role)) && !w.added.some((x) => x.role === o.role && x.name === o.name)) w.added.push(o);
        }
        if (r.type === "attributes" && fresh && el?.matches?.(OVERLAY_COUNT_SEL)) {
          const o = overlayOf(el);
          if (o && !w.added.some((x) => x.role === o.role && x.name === o.name)) w.added.push(o);
        }
        const live = fresh && el?.closest?.(LIVE_SEL);
        if (live) w.live.add(live);
      }
      if (!w.notified && (w.target || w.added.length || w.live.size)) {
        w.notified = true;
        browser.runtime.sendMessage({ type: "ffa_effect", id: w.id }).catch(() => {});
      }
    };
    watch = w;
    return w;
  }

  // the content-side observations so far: {id, frameId, counted, effects, hidden, ms}; disarms when final or counted
  function observe(final) {
    const w = watch;
    if (!w) return null;
    onMutations(passive.takeRecords());
    const now = performance.now();
    const live = [...w.live].map((el) => el.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
    const effects = ffa.effect.classify({
      before: w.before,
      after: probe(w.scope, w.own),
      selfFocus: w.selfFocus,
      target: w.target,
      added: w.added,
      live,
      fresh: w.fresh,
      body: { count: w.body, rate: w.rate, windowMs: now - w.t0 },
    });
    const counted = effects.length > 0;
    if (final || counted) disarm();
    return { id: w.id, frameId: browser.runtime.getFrameId(window), counted, effects, hidden: document.hidden, ms: Math.round(now - w.t0) };
  }

  // background poll: {id, final}; effect null when this document never armed that id (it navigated, or detection is off)
  function effectPoll(cmd) {
    if (!watch || watch.id !== cmd.id) return { ok: true, effect: null };
    return { ok: true, effect: observe(!!cmd.final) };
  }

  const wants = (cmd) => cmd.effect !== false && cmd.id != null && !!ffa.effect;
  // the whole document is no "target": its subtree would count every clock tick
  const scopeOf = (el) => (el && el !== el.ownerDocument.body && el !== el.ownerDocument.documentElement ? el : null);
  const STRUCTURAL = new Set(["generic", "group", "main", "region", "article", "document", "none", "presentation"]);
  // a tabindex=-1 page wrapper (Gatsby, Reach Router) is focusable but is no widget: the hit element is the target then (P5)
  function scopeFor(target) {
    const f = closestFocusable(target);
    const wrapper = f && f.getAttribute("tabindex") === "-1" && !f.matches("a[href],area[href],button,input,select,textarea,summary,iframe") &&
      !f.isContentEditable && STRUCTURAL.has(ffa.ax.role(f));
    return scopeOf(f && !wrapper ? f : target);
  }

  // ---------- pointer actions ----------

  // cmd: {ref} | {x, y} in CSS px; button 0|1|2; count 1..3; modifiers "ctrl+shift"; label "(x, y)" for the message
  function click(cmd) {
    let mods;
    try {
      mods = parseMods(cmd);
    } catch (e) {
      return A().fail("bad_args", e.message);
    }
    const loc = locate(cmd);
    if (!loc.ok || loc.forward) return loc;
    const { target, x, y, note } = loc;
    const button = cmd.button ?? 0;
    const count = cmd.count ?? 1;
    const w = wants(cmd) ? arm(cmd.id, scopeFor(target), { own: count >= 2 }) : null;
    const { prevented, focused, disabled } = sequence(target, x, y, { button, count, mods });
    if (w) w.selfFocus = idOf(focused ?? null);
    A().lastClicked = target;
    const verb = button === 2 ? "Right-clicked" : count === 2 ? "Double-clicked" : count === 3 ? "Triple-clicked" : "Clicked";
    const notes = [note, disabled && "[note: the element is disabled]"].filter(Boolean).map((n) => " " + n).join("");
    return { ok: true, text: `${verb} ${where(cmd, x, y)}${notes}`, defaultPrevented: prevented, effect: w && observe(false) };
  }

  function hover(cmd) {
    let mods;
    try {
      mods = parseMods(cmd);
    } catch (e) {
      return A().fail("bad_args", e.message);
    }
    const loc = locate(cmd);
    if (!loc.ok || loc.forward) return loc;
    moveTo(loc.target, loc.x, loc.y, mods);
    return { ok: true, text: `Hovered ${hoverWhere(cmd, loc.x, loc.y)}${loc.note ? " " + loc.note : ""}` };
  }

  // ---------- drag: start, background-paced steps, end (INPUT.md §3.5, ARCHITECTURE.md §2.7) ----------

  const drags = new Map();
  const DRAG_STEPS = 5;

  function dragCleanup(id) {
    const s = drags.get(id);
    if (!s) return;
    drags.delete(id);
    s.shim.restore();
  }

  // the drag source a real drag would pick: the nearest element whose draggable is true (a[href] and img by default)
  const draggableOf = (el) => {
    for (let n = el; n; n = composedParent(n)) if (n.nodeType === 1 && n.draggable) return n;
    return null;
  };

  function commonAncestor(a, b) {
    for (let n = a; n; n = composedParent(n)) if (A().contains(n, b)) return n;
    return document.documentElement;
  }

  // cmd: {id, x, y, x1, y1, modifiers, steps, label, label1}; CSS px of this frame
  function dragStart(cmd) {
    const { fail, fire, deepFromPoint } = A();
    let mods;
    try {
      mods = parseMods(cmd);
    } catch (e) {
      return fail("bad_args", e.message);
    }
    if (![cmd.x, cmd.y, cmd.x1, cmd.y1].every(Number.isFinite)) return fail("bad_args", "start_coordinate and coordinate are required for left_click_drag");
    const src = deepFromPoint(document, cmd.x, cmd.y);
    if (!src) return fail("no_such_element", `No element at (${cmd.label ?? `${cmd.x}, ${cmd.y}`})`);
    if (isFrame(src)) return forwardTo(src, cmd.x, cmd.y, (local) => (({ x, y }) => ({ x1: x, y1: y }))(local(cmd.x1, cmd.y1)));
    dragCleanup(cmd.id);
    const end = deepFromPoint(document, cmd.x1, cmd.y1) ?? document.documentElement;
    const win = src.ownerDocument.defaultView;
    const s = {
      src,
      x: cmd.x,
      y: cmd.y,
      x1: cmd.x1,
      y1: cmd.y1,
      mods,
      n: Math.max(1, Math.min(20, cmd.steps ?? DRAG_STEPS)),
      shim: captureShim(win),
      dt: null,
      dragging: false,
      over: null,
      accepted: false,
      label: cmd.label,
      label1: cmd.label1,
    };
    drags.set(cmd.id, s);
    A().onAbort(cmd.id, () => dragCleanup(cmd.id));
    const w = wants(cmd) ? arm(cmd.id, scopeOf(commonAncestor(src, end)) ?? scopeOf(src)) : null;
    const { m, p } = inits(src, cmd.x, cmd.y, 0, mods);
    moveTo(src, cmd.x, cmd.y, mods);
    const pd = fire(src, "PointerEvent", "pointerdown", p({ buttons: 1, pressure: 0.5 }));
    s.compat = !pd.defaultPrevented;
    if (s.compat && !fire(src, "MouseEvent", "mousedown", m({ buttons: 1, detail: 1 })).defaultPrevented) {
      const f = pressFocus(src, cmd.x, cmd.y);
      if (w) w.selfFocus = idOf(f);
    }
    s.prevented = !s.compat;
    // draggability counts once the press is delivered: SortableJS sets draggable in its pointerdown handler (R1)
    const html5 = draggableOf(src);
    if (html5) Object.assign(s, { src: html5, dt: new win.wrappedJSObject.DataTransfer() });
    return { ok: true, steps: s.n, html5: !!s.dt };
  }

  function dragEvent(s, el, type, x, y, extra) {
    const { m } = inits(el, x, y, 0, s.mods);
    return A().fire(el, "DragEvent", type, m({ buttons: 1, dataTransfer: s.dt, ...extra }));
  }

  // HTML5 leg: enter/over the element under (x, y); dragover cancelled means the element accepts the drop
  function dragOver(s, x, y) {
    const el = A().deepFromPoint(document, x, y) ?? document.documentElement;
    if (el !== s.over) {
      if (s.over?.isConnected) dragEvent(s, s.over, "dragleave", x, y, { cancelable: false });
      dragEvent(s, el, "dragenter", x, y);
      s.over = el;
    }
    s.accepted = dragEvent(s, el, "dragover", x, y).defaultPrevented;
  }

  // cmd: {id, i} for i = 1..steps
  function dragStep(cmd) {
    const s = drags.get(cmd.id);
    if (!s) return A().fail("cancelled", "the drag was not started or was cancelled");
    const i = Math.max(1, Math.min(s.n, cmd.i ?? 1));
    const x = s.x + ((s.x1 - s.x) * i) / s.n;
    const y = s.y + ((s.y1 - s.y) * i) / s.n;
    if (s.dt && !s.dragging) {
      s.dragging = true;
      if (dragEvent(s, s.src, "dragstart", s.x, s.y).defaultPrevented) s.dt = null;
      else A().fire(s.src, "PointerEvent", "pointercancel", inits(s.src, x, y, 0, s.mods).p({ button: -1, cancelable: false }));
    }
    if (s.dt) {
      dragEvent(s, s.src, "drag", x, y);
      dragOver(s, x, y);
    } else {
      const hit = A().deepFromPoint(document, x, y) ?? document.documentElement;
      const { p } = inits(hit, x, y, 0, s.mods);
      moveTo(hit, x, y, s.mods, 1, captured(s.shim, hit, p));
    }
    return { ok: true, step: i };
  }

  // cmd: {id}; finishes at the end point: drop + dragend for HTML5, else pointerup/mouseup and a drop-zone probe
  function dragEnd(cmd) {
    const s = drags.get(cmd.id);
    if (!s) return A().fail("cancelled", "the drag was not started or was cancelled");
    const { fire, deepFromPoint } = A();
    const { x1, y1 } = s;
    try {
      if (s.dt && s.dragging) {
        dragOver(s, x1, y1);
        if (s.accepted) dragEvent(s, s.over, "drop", x1, y1);
        else if (s.over?.isConnected) dragEvent(s, s.over, "dragleave", x1, y1, { cancelable: false });
        dragEvent(s, s.src, "dragend", x1, y1, { buttons: 0 });
      } else {
        const hit = deepFromPoint(document, x1, y1) ?? document.documentElement;
        const { m, p } = inits(hit, x1, y1, 0, s.mods);
        const up = captured(s.shim, hit, p);
        fire(up, "PointerEvent", "pointerup", p({}));
        if (s.compat) fire(up, "MouseEvent", "mouseup", m({ detail: 1 }));
        release(s.shim, p);
        if (!draggableOf(s.src)) {
          s.dt = new hit.ownerDocument.defaultView.wrappedJSObject.DataTransfer();
          dragOver(s, x1, y1);
          if (s.accepted) dragEvent(s, s.over, "drop", x1, y1);
          else dragEvent(s, s.over, "dragleave", x1, y1, { cancelable: false });
        }
      }
    } finally {
      dragCleanup(cmd.id);
    }
    const from = s.label ?? `${Math.round(s.x)}, ${Math.round(s.y)}`;
    const to = s.label1 ?? `${Math.round(x1)}, ${Math.round(y1)}`;
    return { ok: true, text: `Dragged from (${from}) to (${to})`, defaultPrevented: s.prevented, effect: watch?.id === cmd.id ? observe(false) : null };
  }

  // ---------- scrolling (always L0, instant; INPUT.md §3.4) ----------

  // the viewport takes the root's overflow, or body's when the root's is visible; hidden is a modal's scroll lock (R2)
  function viewportScrolls(doc, axis) {
    const k = axis === "y" ? "overflowY" : "overflowX";
    let o = doc.defaultView.getComputedStyle(doc.documentElement)[k];
    if (o === "visible" && doc.body) o = doc.defaultView.getComputedStyle(doc.body)[k];
    return o !== "hidden" && o !== "clip";
  }

  function scrollableOn(el, axis) {
    const se = el.ownerDocument.scrollingElement;
    const fits = axis === "y" ? el.scrollHeight <= el.clientHeight : el.scrollWidth <= el.clientWidth;
    if (fits) return false;
    if (el === se) return viewportScrolls(el.ownerDocument, axis);
    const o = el.ownerDocument.defaultView.getComputedStyle(el)[axis === "y" ? "overflowY" : "overflowX"];
    return o === "auto" || o === "scroll" || o === "overlay";
  }

  const posOf = (el, axis) => (axis === "y" ? el.scrollTop : el.scrollLeft);
  function canMove(el, axis, d) {
    const pos = posOf(el, axis);
    const max = axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
    return d > 0 ? pos < max - 1 : pos > 0;
  }

  // the nearest scrollable ancestor that can still move that way, else the nearest scrollable one, else null
  function scrollerFor(el, axis, d) {
    let first = null;
    for (let n = el; n; n = composedParent(n)) {
      if (n.nodeType !== 1 || !scrollableOn(n, axis)) continue;
      first ??= n;
      if (canMove(n, axis, d)) return n;
    }
    return first;
  }

  function scrollMeasured(el, dx, dy) {
    const x0 = el.scrollLeft;
    const y0 = el.scrollTop;
    el.scrollBy({ left: dx, top: dy, behavior: "instant" });
    return { x: el.scrollLeft - x0, y: el.scrollTop - y0 };
  }

  const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  const TICK = 100;

  // noForward: scroll this document even over an iframe (the rest of a wheel the frame could not use)
  function scroll(cmd) {
    const { fail, deepFromPoint } = A();
    const dir = DIRS[cmd.direction];
    if (!dir) return fail("bad_args", "scroll_direction must be one of up, down, left, right");
    const amount = cmd.amount ?? 3;
    if (!Number.isInteger(amount) || amount < 1 || amount > 10) return fail("bad_args", "scroll_amount must be an integer from 1 to 10");
    const x = Number.isFinite(cmd.x) ? cmd.x : innerWidth / 2;
    const y = Number.isFinite(cmd.y) ? cmd.y : innerHeight / 2;
    const hit = deepFromPoint(document, x, y);
    if (isFrame(hit) && !cmd.noForward) return forwardTo(hit, x, y);
    const total = Number.isFinite(cmd.px) ? cmd.px : amount * TICK;
    const [dx, dy] = [dir[0] * total, dir[1] * total];
    const axis = dy ? "y" : "x";
    const el = scrollerFor(hit ?? document.documentElement, axis, dy || dx);
    const moved = el ? scrollMeasured(el, dx, dy) : { x: 0, y: 0 };
    const got = Math.abs(axis === "y" ? moved.y : moved.x);
    const at = cmd.label ?? `${Math.round(x)}, ${Math.round(y)}`;
    let text = `Scrolled ${cmd.direction} by ${amount} tick${amount === 1 ? "" : "s"} at (${at})`;
    const reachedEnd = got < total - 1;
    if (got === 0) text += " [note: reached end]";
    else if (reachedEnd) text += ` [note: moved ${got} px, reached end]`;
    return { ok: true, text, moved, rest: Math.max(0, total - got), reachedEnd, hidden: document.hidden };
  }

  function scrollTo(cmd) {
    if (!cmd.ref) return A().fail("bad_args", "ref is required for scroll_to");
    const r = A().resolveRef(cmd.ref);
    if (!r.ok) return r;
    r.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return { ok: true, text: `Scrolled to element ${cmd.ref}${r.note ? " " + r.note : ""}` };
  }

  // zoom: {region:[x0,y0,x1,y1]} in CSS px or {ref} → the rect in document CSS px (viewport + scroll) for captureTab
  function rect(cmd) {
    const { fail } = A();
    let r;
    if (cmd.ref) {
      const res = A().resolveRef(cmd.ref);
      if (!res.ok) return res;
      const b = res.el.getBoundingClientRect();
      r = { x: b.left, y: b.top, width: b.width, height: b.height };
    } else {
      const g = cmd.region;
      if (!Array.isArray(g) || g.length !== 4 || !g.every(Number.isFinite) || g[2] <= g[0] || g[3] <= g[1])
        return fail("bad_args", "region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0");
      r = { x: g[0], y: g[1], width: g[2] - g[0], height: g[3] - g[1] };
    }
    return {
      ok: true,
      rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height },
      viewport: { innerWidth, innerHeight, scrollX, scrollY, dpr: devicePixelRatio },
    };
  }

  // ---------- typing and keys (INPUT.md §3.2, §3.3) ----------

  function fieldKind(t) {
    if (!t) return "other";
    const tag = t.localName;
    if (tag === "textarea") return "textarea";
    if (tag === "select") return "select";
    if (tag === "input") {
      const ty = (t.getAttribute("type") || "").toLowerCase();
      if (ty === "checkbox") return "checkbox";
      if (ty === "radio") return "radio";
      if (["button", "submit", "reset", "image", "file", "color"].includes(ty)) return "button";
      return TEXT_INPUTS.has(ty) ? "text" : "other";
    }
    if (t.isContentEditable) return "editable";
    // a role=button div gets no native Enter/Space activation, so emulating one could double-activate it
    if (tag === "button" || tag === "summary") return "button";
    if ((tag === "a" || tag === "area") && t.hasAttribute("href")) return "link";
    if (t.closest?.(LIST_WIDGET)) return "listwidget";
    return "other";
  }

  // ARCHITECTURE §7.1 act phase: before every key, the focused field (or the target, which may have turned into a
  // password field) must not need more than was approved, focus must not have moved to another protected field (an approval
  // covers the one resolved field) and not into another frame
  function guard(cmd, state) {
    A().checkAbort(cmd.id);
    const cur = A().deepActive();
    const cls = ffa.ax.protectionClass(cur);
    if (isFrame(cur) || (cls !== "none" && (cls !== state.approved || cur !== state.resolved)))
      throw Object.assign(new Error("focus moved to a protected field during the action; nothing more was typed"), {
        code: "permission_denied",
      });
    state.target = cur;
  }

  // the field the first chunk of a long type call started in; later chunks may not start in another protected field
  let chunkStart = null;

  function startState(cmd) {
    const target = A().deepActive();
    const cls = ffa.ax.protectionClass(target);
    const approved = cmd.approved ?? "none";
    if (cmd.first !== false) chunkStart = target;
    const pinned = A().resolvedFor(cmd.id);
    const resolved = cmd.first === false ? chunkStart : pinned !== undefined ? pinned : target;
    if (cls !== "none" && (cls !== approved || target !== resolved))
      throw Object.assign(new Error(`the focused field is protected (${cls}); approval is required`), { code: "permission_denied" });
    return { target, approved, resolved };
  }

  function insert(t, text, state) {
    const doc = t?.ownerDocument ?? document;
    if (doc.execCommand("insertText", false, text)) return true;
    if (!isTextField(t)) return false;
    const before = A().fire(t, "InputEvent", "beforeinput", { inputType: "insertText", data: text });
    if (before.defaultPrevented) return false;
    try {
      t.setRangeText(text, t.selectionStart, t.selectionEnd, "end");
    } catch {
      t.value = t.value + text;
    }
    A().fire(t, "InputEvent", "input", { inputType: "insertText", data: text, cancelable: false });
    state.fallback = true;
    return true;
  }

  const frameForward = (t) => (isFrame(t) ? { ok: true, forward: { frameId: browser.runtime.getFrameId(t) } } : null);

  function placeCaret(t) {
    if (!t) return;
    if (t.isContentEditable && !isTextField(t)) {
      const sel = t.ownerDocument.getSelection();
      if (t === A().lastClicked && sel.rangeCount && A().contains(t, sel.anchorNode)) return;
      sel.selectAllChildren(t);
      sel.collapseToEnd();
      return;
    }
    if (t === A().lastClicked) return;
    if (isTextField(t)) {
      if (SELECTABLE.has((t.getAttribute("type") || "").toLowerCase()) || t.localName === "textarea")
        t.setSelectionRange(t.value.length, t.value.length);
    }
  }

  const ENTER = () => ffa.keys.parseChord("Enter");

  // cmd: {text, keys: per-character key events (total text ≤ 200 chars), first: first chunk of the call, approved}
  function type(cmd) {
    const { fail } = A();
    if (typeof cmd.text !== "string") return fail("bad_args", "text is required for type");
    const fwd = frameForward(A().deepActive());
    if (fwd) return fwd;
    const state = startState(cmd);
    if (isTextField(state.target) && !focusValue.has(state.target)) focusValue.set(state.target, state.target.value);
    if (cmd.first !== false) placeCaret(state.target);
    if (cmd.first !== false && wants(cmd)) arm(cmd.id, scopeOf(state.target));
    let inserted = 0;
    let prevented = 0;
    if (cmd.keys) {
      for (const ch of cmd.text) {
        guard(cmd, state);
        if (ch === "\n") {
          press(ENTER(), state);
          continue;
        }
        let k;
        try {
          k = ffa.keys.parseChord(ch === " " ? "space" : ch);
        } catch {
          k = { key: ch, code: "", keyCode: 0 };
        }
        const t = state.target ?? document.body;
        const init = { key: ch, code: k.code, keyCode: k.keyCode, shiftKey: ch !== ch.toLowerCase() };
        const kd = A().fire(t, "KeyboardEvent", "keydown", init);
        let ok = !kd.defaultPrevented;
        if (ok) ok = !A().fire(t, "KeyboardEvent", "keypress", { ...init, keyCode: 0, charCode: ch.codePointAt(0) }).defaultPrevented;
        if (ok && insert(state.target, ch, state)) inserted++;
        else if (!ok) prevented++;
        A().fire(t, "KeyboardEvent", "keyup", init);
      }
    } else {
      const parts = cmd.text.split("\n");
      parts.forEach((part, i) => {
        guard(cmd, state);
        if (i > 0) press(ENTER(), state);
        if (part && insert(state.target, part, state)) inserted += [...part].length;
      });
    }
    if (state.fallback && isTextField(state.target)) {
      A().fire(state.target, "Event", "change", { cancelable: false });
      focusValue.set(state.target, state.target.value);
    }
    const out = { ok: true, inserted, prevented };
    if (!inserted && cmd.text.replace(/\n/g, "") && !isTextField(state.target) && !state.target?.isContentEditable)
      out.note = "[note: no editable element is focused; click a field first]";
    if (watch?.id === cmd.id) out.effect = observe(false);
    return out;
  }

  const inert = (e) => !!e.closest("[inert]");
  // Gecko reports tabIndex -1 for an editing host without a tabindex attribute, yet Tab reaches it
  const tabIndexOf = (e) => (!e.hasAttribute("tabindex") && e.isContentEditable ? 0 : e.tabIndex);
  function tabbable(e) {
    if (e.matches(":disabled") || tabIndexOf(e) < 0 || inert(e) || e.checkVisibility?.({ checkVisibilityCSS: true }) === false) return false;
    if (e.localName !== "input" || e.type !== "radio" || !e.name || e.checked) return true;
    // in a radio group only the checked radio, or the first one when none is checked, is in the tab order
    const group = [...(e.form ?? e.ownerDocument).querySelectorAll(`input[type=radio][name="${CSS.escape(e.name)}"]`)];
    return !group.some((r) => r.checked) && group[0] === e;
  }

  // sequential focus order with shadow trees visited at their host's position
  function tabbables(doc) {
    const all = [];
    const walk = (root) => {
      const w = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = w.nextNode(); el; el = w.nextNode()) {
        if (el.matches(FOCUSABLE) && tabbable(el)) all.push(el);
        const sr = ffa.ax.shadowOf(el);
        if (sr) walk(sr);
      }
    };
    walk(doc);
    const pos = all.filter((e) => e.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...pos, ...all.filter((e) => tabIndexOf(e) === 0)];
  }

  function focusMove(t, doc, back) {
    const list = tabbables(doc);
    if (!list.length) return;
    let i = list.indexOf(t);
    if (i < 0 && t && t !== doc.body) {
      // from a non-tabbable element, continue from its position in document order (shadow content compared via its host)
      const inTree = (e) => {
        while (e.getRootNode() !== t.getRootNode() && e.getRootNode().host) e = e.getRootNode().host;
        return e;
      };
      const after = list.findIndex((e) => inTree(e) === t || t.compareDocumentPosition(inTree(e)) & Node.DOCUMENT_POSITION_FOLLOWING);
      i = after < 0 ? list.length : after;
      if (!back) i--;
    }
    const next = back ? list[(i < 0 ? 0 : i - 1 + list.length) % list.length] : list[(i + 1) % list.length];
    focusTo(next);
    if (isTextField(next)) next.select?.();
  }

  function moveCaretEditable(t, c) {
    const sel = t.ownerDocument.getSelection();
    const word = c.mods.ctrl || c.mods.meta;
    const alter = c.mods.shift ? "extend" : "move";
    if (word && (c.key === "Home" || c.key === "End")) {
      if (alter === "extend") sel.extend(t, c.key === "Home" ? 0 : t.childNodes.length);
      else {
        sel.selectAllChildren(t);
        c.key === "Home" ? sel.collapseToStart() : sel.collapseToEnd();
      }
      return;
    }
    const back = c.key === "ArrowLeft" || c.key === "ArrowUp" || c.key === "Home";
    const unit = c.key === "Home" || c.key === "End" ? "lineboundary" : c.key === "ArrowUp" || c.key === "ArrowDown" ? "line" : word ? "word" : "character";
    sel.modify(alter, back ? "backward" : "forward", unit);
  }

  function selectMove(t, c) {
    const opts = [...t.options];
    const ok = (o) => !o.disabled && !o.parentElement?.disabled;
    const i = t.selectedIndex;
    let j = -1;
    if (c.key === "Home") j = opts.findIndex(ok);
    else if (c.key === "End") j = opts.findLastIndex(ok);
    else if (c.key === "ArrowDown" || c.key === "ArrowRight") j = opts.findIndex((o, k) => k > i && ok(o));
    else j = opts.findLastIndex((o, k) => k < i && ok(o));
    if (j < 0 || j === i) return;
    t.selectedIndex = j;
    A().fire(t, "Event", "input", { cancelable: false });
    A().fire(t, "Event", "change", { cancelable: false });
  }

  function radioMove(t, c) {
    const group = [...(t.form ?? t.ownerDocument).querySelectorAll(`input[type=radio][name="${CSS.escape(t.name)}"]`)].filter(
      (r) => !r.matches(":disabled"),
    );
    if (group.length < 2) return;
    const step = c.key === "ArrowDown" || c.key === "ArrowRight" ? 1 : -1;
    const next = group[(group.indexOf(t) + step + group.length) % group.length];
    focusTo(next);
    A().fire(next, "MouseEvent", "click", { detail: 0 });
  }

  function keyScroll(t, c) {
    const d = ffa.keys.scrollFor(c, innerHeight, innerWidth);
    if (!d) return;
    const axis = d.left ? "x" : "y";
    const el = scrollerFor(t && t !== document.body ? t : document.documentElement, axis, d.to === "start" ? -1 : (d.top ?? d.left ?? 1));
    if (!el) return;
    if (d.to) el.scrollTo({ top: d.to === "start" ? 0 : el.scrollHeight, behavior: "instant" });
    else el.scrollBy({ left: d.left ?? 0, top: d.top ?? 0, behavior: "instant" });
  }

  function emulate(action, t, c) {
    const doc = t?.ownerDocument ?? document;
    switch (action) {
      case "submit": {
        const form = t.form;
        if (!form) return;
        const btn = [...form.elements].find((e) => e.matches("button:not([type]),button[type=submit],input[type=submit],input[type=image]"));
        if (btn) {
          if (!btn.matches(":disabled")) A().fire(btn, "MouseEvent", "click", { detail: 0 });
          return;
        }
        // implicit submission without a submit button only when a single field blocks it (HTML §4.10.21.2)
        const blocking = [...form.elements].filter((e) => e.localName === "input" && BLOCKS_IMPLICIT_SUBMIT.has(e.type)).length;
        if (blocking <= 1) form.requestSubmit();
        return;
      }
      case "insertLineBreak":
      case "insertParagraph":
      case "delete":
      case "forwardDelete":
      case "undo":
      case "redo":
        doc.execCommand(action, false, null);
        return;
      case "insert":
        doc.execCommand("insertText", false, c.char);
        return;
      case "focusNext":
      case "focusPrev":
        focusMove(t, doc, action === "focusPrev");
        return;
      case "selectAll":
        if (isTextField(t)) t.select();
        else doc.getSelection()?.selectAllChildren(t?.isContentEditable ? t : doc.body);
        return;
      case "caret": {
        if (t?.isContentEditable && !isTextField(t)) return moveCaretEditable(t, c);
        if (!isTextField(t) || (t.localName === "input" && !SELECTABLE.has((t.getAttribute("type") || "").toLowerCase()))) return;
        const r = ffa.keys.caretMove(t.value, t.selectionStart, t.selectionEnd, t.selectionDirection, c, t.localName === "textarea");
        if (r) t.setSelectionRange(r.start, r.end, r.direction);
        return;
      }
      case "selectMove":
        return selectMove(t, c);
      case "radioMove":
        return radioMove(t, c);
      case "scroll":
        return keyScroll(t, c);
      case "click":
        // keyboard activation: a lone click with detail 0, no pointer events
        A().fire(t, "MouseEvent", "click", { detail: 0 });
        return;
      case "cancelDialog": {
        // Firefox closes the topmost modal <dialog> on Escape: a cancelable cancel, then close (P14)
        const d = [...doc.querySelectorAll("dialog:modal")].pop();
        if (d && !A().fire(d, "Event", "cancel", { bubbles: false }).defaultPrevented) d.close();
        return;
      }
    }
  }

  const MOD_ORDER = [
    ["ctrl", "Control", "ControlLeft", 17],
    ["shift", "Shift", "ShiftLeft", 16],
    ["alt", "Alt", "AltLeft", 18],
    ["meta", "Meta", "MetaLeft", 224],
  ];

  function press(c, state) {
    const t = state.target ?? document.body;
    const mods = { ctrlKey: c.mods.ctrl, shiftKey: c.mods.shift, altKey: c.mods.alt, metaKey: c.mods.meta };
    const held = MOD_ORDER.filter(([m]) => c.mods[m] && c.modifierOnly !== m);
    for (const [, key, code, keyCode] of held) A().fire(t, "KeyboardEvent", "keydown", { key, code, keyCode, ...mods });
    const init = { key: c.key, code: c.code, keyCode: c.keyCode, ...mods };
    const kd = A().fire(t, "KeyboardEvent", "keydown", init);
    let ok = !kd.defaultPrevented;
    if (ok && (c.char !== null || (c.key === "Enter" && !c.mods.ctrl && !c.mods.alt && !c.mods.meta)))
      ok = !A().fire(t, "KeyboardEvent", "keypress", { ...init, keyCode: c.char ? 0 : c.keyCode, charCode: c.char ? c.char.codePointAt(0) : 0 }).defaultPrevented;
    const action = ok ? ffa.keys.defaultAction(c, { kind: fieldKind(state.target) }) : null;
    // Space activates a button on keyup, as in browsers
    if (action && !(action === "click" && c.key === " ")) emulate(action, state.target, c);
    const ku = A().fire(state.target ?? t, "KeyboardEvent", "keyup", init);
    if (action === "click" && c.key === " " && !ku.defaultPrevented) emulate(action, state.target, c);
    for (const [, key, code, keyCode] of held.reverse()) A().fire(state.target ?? t, "KeyboardEvent", "keyup", { key, code, keyCode });
    return ok;
  }

  // cmd: {text, repeat, approved}; returns {reload:{bypassCache}} instead of pressing a reload chord
  function key(cmd) {
    const { fail } = A();
    let seq;
    try {
      seq = ffa.keys.parseSequence(cmd.text, { mac: mac() });
    } catch (e) {
      return fail("bad_args", e.message);
    }
    const repeat = cmd.repeat ?? 1;
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) return fail("bad_args", "repeat must be an integer from 1 to 100");
    if (seq.some((c) => ffa.keys.special(c)?.zoom))
      return fail("page_zoom_shortcut_unsupported", "Page zoom keyboard shortcuts are not supported; use resize_window or zoom instead");
    const fwd = frameForward(A().deepActive());
    if (fwd) return fwd;
    const state = startState(cmd);
    if (wants(cmd)) arm(cmd.id, scopeOf(state.target), { own: true });
    let prevented = 0;
    for (let r = 0; r < repeat; r++) {
      for (const c of seq) {
        guard(cmd, state);
        const sp = ffa.keys.special(c);
        if (sp?.reload) {
          disarm(cmd.id);
          return { ok: true, reload: { bypassCache: sp.bypassCache }, text: ffa.keys.describe(cmd.text, repeat) };
        }
        if (!press(c, state)) prevented++;
      }
    }
    const out = { ok: true, text: ffa.keys.describe(cmd.text, repeat), prevented };
    if (watch?.id === cmd.id) out.effect = observe(false);
    return out;
  }

  // L1a (INPUT.md §5): the L0 op's targeting, protection check and effect arming without its dispatch; the background
  // then sends trusted events at {x, y} of this frame through the experiment
  function trustedPrep(cmd) {
    const { fail, deepFromPoint } = A();
    if (cmd.act === "type" || cmd.act === "key") {
      const fwd = frameForward(A().deepActive());
      if (fwd) return fwd;
      const state = startState(cmd);
      if (cmd.act === "type") placeCaret(state.target);
      if (wants(cmd)) arm(cmd.id, scopeOf(state.target), { own: cmd.act === "key" });
      const editable = isTextField(state.target) || !!state.target?.isContentEditable;
      return { ok: true, note: cmd.act === "type" && !editable ? "[note: no editable element is focused; click a field first]" : undefined };
    }
    try {
      parseMods(cmd);
    } catch (e) {
      return fail("bad_args", e.message);
    }
    if (cmd.act === "drag") {
      if (![cmd.x, cmd.y, cmd.x1, cmd.y1].every(Number.isFinite)) return fail("bad_args", "start_coordinate and coordinate are required for left_click_drag");
      const src = deepFromPoint(document, cmd.x, cmd.y);
      if (!src) return fail("no_such_element", `No element at (${cmd.label ?? `${cmd.x}, ${cmd.y}`})`);
      if (isFrame(src)) return forwardTo(src, cmd.x, cmd.y, (local) => (({ x, y }) => ({ x1: x, y1: y }))(local(cmd.x1, cmd.y1)));
      if (draggableOf(src)) return { ok: true, draggable: true };
      const end = deepFromPoint(document, cmd.x1, cmd.y1) ?? document.documentElement;
      if (wants(cmd)) arm(cmd.id, scopeOf(commonAncestor(src, end)) ?? scopeOf(src));
      const from = cmd.label ?? `${Math.round(cmd.x)}, ${Math.round(cmd.y)}`;
      const to = cmd.label1 ?? `${Math.round(cmd.x1)}, ${Math.round(cmd.y1)}`;
      return { ok: true, x: cmd.x, y: cmd.y, x1: cmd.x1, y1: cmd.y1, text: `Dragged from (${from}) to (${to})` };
    }
    const loc = locate(cmd);
    if (!loc.ok || loc.forward) return loc;
    const { target, x, y, note } = loc;
    if (cmd.act === "click") {
      const w = wants(cmd) ? arm(cmd.id, scopeFor(target), { own: (cmd.count ?? 1) >= 2 }) : null;
      // the press focuses the closest focusable natively; that is the click's own default, no effect (INPUT.md §4)
      if (w) w.selfFocus = idOf(closestFocusable(target) ?? null);
      A().lastClicked = target;
    }
    const verb = cmd.act === "hover" ? "Hovered" : cmd.count === 2 ? "Double-clicked" : cmd.count === 3 ? "Triple-clicked" : "Clicked";
    return { ok: true, x, y, text: `${verb} ${(cmd.act === "hover" ? hoverWhere : where)(cmd, x, y)}${note ? " " + note : ""}` };
  }

  ffa.actions = {
    trustedPrep,
    forwardTo,
    click,
    hover,
    type,
    key,
    scroll,
    scrollTo,
    rect,
    dragStart,
    dragStep,
    dragEnd,
    effectPoll,
    sequence,
    press,
    fieldKind,
    isTextField,
    closestFocusable,
  };
})();
