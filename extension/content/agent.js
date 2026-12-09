(() => {
  const ffa = (globalThis.__ffa ??= {});
  if (ffa.agent) return;

  const registry = ffa.refs.createRegistry(1);
  const aborted = new Set();
  const cleanups = new Map();
  let lastClicked = null;

  const fail = (code, message) => ({ ok: false, error: { code, message } });

  function abort(id) {
    aborted.add(id);
    if (aborted.size > 256) aborted.delete(aborted.values().next().value);
    for (const fn of cleanups.get(id) ?? []) {
      try {
        fn();
      } catch {}
    }
    cleanups.delete(id);
    return true;
  }

  const onAbort = (id, fn) => cleanups.set(id, [...(cleanups.get(id) ?? []), fn]);
  const checkAbort = (id) => {
    if (id != null && aborted.has(id)) throw Object.assign(new Error("cancelled"), { code: "cancelled" });
  };

  function deepFromPoint(doc, x, y) {
    let el = doc.elementFromPoint(x, y);
    for (;;) {
      const sr = el && ffa.ax.shadowOf(el);
      const inner = sr?.elementFromPoint(x, y);
      if (!inner || inner === el) return el;
      el = inner;
    }
  }

  const deepActive = () => ffa.ax.deepActive(document);

  // composed-tree containment, so a hit inside a shadow root counts as inside its host
  function contains(outer, node) {
    for (let n = node; n; n = n.parentNode ?? n.host) if (n === outer) return true;
    return false;
  }

  // a DOM object as the page sees it, for event init members such as relatedTarget
  const page = (o) => o?.wrappedJSObject ?? o ?? null;

  // events are built in the page compartment so page listeners get ordinary page objects
  function fire(el, Ctor, type, props) {
    const win = el.ownerDocument.defaultView;
    const W = win.wrappedJSObject;
    const init = W ? new W.Object() : {};
    Object.assign(init, { bubbles: true, cancelable: true, composed: true }, Ctor === "Event" ? null : { view: W ?? win }, props);
    const ev = W ? new W[Ctor](type, init) : new win[Ctor](type, init);
    el.dispatchEvent(ev);
    return ev;
  }

  const hooks = {
    describe: (el) => ffa.ax.describe(el),
    rescan: (role, name) => ffa.ax.findByRoleName(role, name),
    container: (el) => ffa.ax.container(el),
  };

  // the frame ordinal K this agent was addressed as (ref_fK_N); the background routes frame refs to their frame
  let frameK = null;

  function resolveRef(ref) {
    const p = ffa.refs.parse(ref);
    if (p && p.frame !== frameK)
      return fail("no_such_element", `No element found with reference: "${ref}". The element may have been removed from the page.`);
    return registry.resolve(ref, hooks);
  }

  function describeRef(el) {
    const { role, name } = ffa.ax.describe(el);
    const n = registry.assign(el, role, name);
    return `${role}${name ? ` "${name}"` : ""} [${ffa.refs.format(n, frameK)}]`;
  }

  function viewport() {
    return {
      ok: true,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      hidden: document.hidden,
    };
  }

  // cmd.raw: true always returns the Stage 1 result; "frames" only when the page has child frames to compose (background).
  // cmd.shape: the read_page options; the nodes are then shaped here, so only what read_page prints crosses to the background
  function readPage(cmd) {
    let root = null;
    if (cmd.ref_id) {
      const r = resolveRef(cmd.ref_id);
      if (!r.ok) return r;
      root = r.el;
    }
    registry.purge();
    const viewport = !cmd.ref_id && (cmd.scope ?? (cmd.filter === "all" ? "page" : "viewport")) === "viewport";
    const c = ffa.ax.collect(registry, { root, deadlineMs: cmd.deadlineMs, desc: cmd.filter === "all", tokens: cmd.tokens, viewport });
    if (cmd.raw === true || (cmd.raw === "frames" && ffa.shape.frameNodes(c.nodes).some((f) => f.frameId != null)))
      return { ok: true, raw: cmd.shape ? { ...c, nodes: ffa.shape.shape(c.nodes, ffa.format.shapeOpts(cmd.shape)), shaped: true } : c };
    return { ok: true, ...ffa.format.render(c, { ...cmd, frame: frameK }) };
  }

  function probe(cmd) {
    if (cmd.waits) return { ok: true, text: JSON.stringify({ waits: ffa.wait?.active() ?? 0, late: ffa.wait?.late() ?? 0 }) };
    const items = cmd.selectors.map((selector) => {
      try {
        const d = ffa.ax.probe(selector);
        return d ? { selector, role: d.role ?? "generic", name: d.name ?? "" } : { selector, error: "no element matches" };
      } catch (e) {
        return { selector, error: String(e?.message ?? e) };
      }
    });
    return { ok: true, text: JSON.stringify(items) };
  }

  // the element the resolve phase of call `id` judged; the act phase may only spend a protected approval on that one
  let resolved = null;
  const resolvedFor = (id) => (resolved?.id === id ? (resolved.el?.deref() ?? null) : undefined);

  const MOVED = "the target moved to another frame or page after it was checked (focus or layout changed); nothing was done";

  // A document other than the one the decide phase resolved may only hand the action on towards that one (ARCHITECTURE §7.1)
  function passOn(cmd) {
    const r = resolveTarget({ ...cmd, into: cmd.op === "files" });
    return r.ok && !r.forward ? fail("permission_denied", MOVED) : r;
  }

  function resolveTarget(cmd) {
    let el;
    let note;
    if (cmd.ref) {
      const r = resolveRef(cmd.ref);
      if (!r.ok) return r;
      el = r.el;
      note = r.note;
    } else if (cmd.x != null) {
      el = deepFromPoint(document, cmd.x, cmd.y);
      if (!el) return fail("no_such_element", `No element at (${cmd.x}, ${cmd.y})`);
    } else el = deepActive();
    const fr = el?.localName === "iframe" || el?.localName === "frame";
    // the action lands inside the frame, so its document is the one to judge (ARCHITECTURE §7.1 rule 5); a file drop by ref does too
    if (fr && (!cmd.ref || cmd.into)) {
      if (cmd.x == null && !cmd.ref) return { ok: true, forward: { frameId: browser.runtime.getFrameId(el) } };
      const b = el.getBoundingClientRect();
      const [x, y] = cmd.ref ? [b.left + b.width / 2, b.top + b.height / 2] : [cmd.x, cmd.y];
      return ffa.actions.forwardTo(el, x, y, cmd.x1 != null ? (local) => (({ x, y }) => ({ x1: x, y1: y }))(local(cmd.x1, cmd.y1)) : undefined);
    }
    if (cmd.op === "resolve") resolved = { id: cmd.id, el: el ? new WeakRef(el) : null };
    const r = cmd.ref ? el.getBoundingClientRect() : null;
    return {
      ok: true,
      frameOrigin: location.origin,
      protectionClass: ffa.ax.protectionClass(el),
      tag: el?.localName ?? null,
      point: { x: r ? r.left + r.width / 2 : cmd.x, y: r ? r.top + r.height / 2 : cmd.y, vw: innerWidth, vh: innerHeight },
      note,
    };
  }

  const OPS = {
    ping: () => ({ ok: true }),
    viewport,
    read_page: readPage,
    resolve: resolveTarget,
    click: (c) => ffa.actions.click(c),
    trusted_prep: (c) => ffa.actions.trustedPrep(c),
    type: (c) => ffa.actions.type(c),
    key: (c) => ffa.actions.key(c),
    form_input: (c) => ffa.form.input(c),
    files: (c) => ffa.files.set(c),
    get_page_text: (c) => ffa.text.get(c),
    ax_probe: probe,
    hover: (c) => ffa.actions.hover(c),
    scroll: (c) => ffa.actions.scroll(c),
    scroll_to: (c) => ffa.actions.scrollTo(c),
    rect: (c) => ffa.actions.rect(c),
    drag_start: (c) => ffa.actions.dragStart(c),
    drag_step: (c) => ffa.actions.dragStep(c),
    drag_end: (c) => ffa.actions.dragEnd(c),
    effect: (c) => ffa.actions.effectPoll(c),
    wait_arm: (c) => ffa.wait.arm(c),
    wait_check: (c) => ffa.wait.check(c),
    wait_stop: (c) => ffa.wait.stop(c),
  };

  // one agent per document, so this tells the background which document answered (frame ordinals K, AX-TREE.md §5.1)
  // getRandomValues, not randomUUID: the latter is SecureContext-only and plain-http pages are not secure contexts
  const docId = crypto.getRandomValues(new Uint32Array(4)).join("-");

  function run(cmd) {
    try {
      if (cmd.docId && cmd.docId !== docId) return { ...ffa.refs.staleFrame(cmd.ref ?? cmd.ref_id), docId };
      if (cmd.refFloor) registry.setFloor(cmd.refFloor);
      frameK = cmd.frame ?? null;
      checkAbort(cmd.id);
      const op = cmd.lock && cmd.lock !== docId && cmd.op !== "resolve" ? passOn : OPS[cmd.op];
      const res = op ? op(cmd) : fail("unsupported", `unknown agent op ${cmd.op}`);
      // one string clones across the message boundary much faster than thousands of small node objects
      if (res.raw) res.raw = JSON.stringify(res.raw);
      res.refNext = registry.next;
      res.docId = docId;
      return res;
    } catch (e) {
      return { ...fail(e.code ?? "internal", e.code ? e.message : `agent error: ${e.message}`), refNext: registry.next };
    }
  }

  // main_hook.js consumed a handle_dialog "next" in this document (background/dialogs.js keeps it one-shot per tab)
  document.addEventListener("__ffa_next_used", () => void browser.runtime.sendMessage({ type: "ffa_next_used" }).catch(() => {}), true);

  ffa.agent = {
    run,
    abort,
    onAbort,
    checkAbort,
    registry,
    resolveRef,
    resolvedFor,
    describeRef,
    deepFromPoint,
    deepActive,
    contains,
    fire,
    page,
    fail,
    get lastClicked() {
      return lastClicked?.deref() ?? null;
    },
    set lastClicked(el) {
      lastClicked = el ? new WeakRef(el) : null;
    },
  };
  ffa.run = run;
  ffa.abort = abort;
})();
