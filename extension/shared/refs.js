(() => {
  const ffa = (globalThis.__ffa ??= {});

  const REF_RE = /^ref_(?:f([1-9]\d*)_)?([1-9]\d*)$/;

  function parse(s) {
    const m = typeof s === "string" ? REF_RE.exec(s) : null;
    if (!m) return null;
    const n = Number(m[2]);
    const frame = m[1] ? Number(m[1]) : null;
    return Number.isSafeInteger(n) && (frame === null || Number.isSafeInteger(frame)) ? { frame, n } : null;
  }

  const format = (n, frame = null) => (frame ? `ref_f${frame}_${n}` : `ref_${n}`);

  const RECYCLERS = new Set(["list", "listbox", "grid", "table", "treegrid", "tree", "feed", "rowgroup"]);

  const err = (code, message) => ({ ok: false, error: { code, message } });
  const notFound = (ref) =>
    err("no_such_element", `No element found with reference: "${ref}". The element may have been removed from the page.`);

  function createRegistry(floor = 1) {
    const byEl = new WeakMap();
    const byN = new Map();
    let next = Math.max(1, floor);
    let docFloor = null;

    function setFloor(f) {
      if (Number.isSafeInteger(f) && f > next) next = f;
      docFloor ??= next;
    }

    function assign(el, role, name) {
      docFloor ??= next;
      let r = byEl.get(el);
      if (!r || r.role !== role || r.name !== name) {
        r = { n: next++, role, name };
        byEl.set(el, r);
        byN.set(r.n, { ref: new WeakRef(el), role, name });
      }
      return r.n;
    }

    function purge() {
      for (const [n, e] of byN) if (!e.ref.deref()) byN.delete(n);
    }

    // hooks: describe(el) -> {role, name}; rescan(role, name) -> Element[]; container(el) -> role of nearest list-like ancestor or null
    function resolve(refStr, hooks) {
      const p = parse(refStr);
      if (!p) return err("bad_args", `Invalid reference "${refStr}"; expected ref_N from read_page.`);
      if (docFloor !== null && p.n < docFloor)
        return err("stale_ref", `page changed since snapshot (${refStr} is from a previous page); call read_page`);
      const e = byN.get(p.n);
      if (!e) return notFound(refStr);
      const el = e.ref.deref();
      if (!el || !el.isConnected) {
        const hits = hooks.rescan(e.role, e.name);
        if (hits.length !== 1)
          return err(
            "stale_ref",
            `${refStr} (${e.role} "${e.name}") is gone and ${hits.length ? "several elements" : "no element"} now match it; call read_page`,
          );
        const n = assign(hits[0], e.role, e.name);
        return { ok: true, el: hits[0], n, note: `[note: ${refStr} re-resolved to ${format(n, p.frame)}]` };
      }
      const now = hooks.describe(el);
      if (now.name !== e.name) {
        const c = hooks.container(el);
        if (c && RECYCLERS.has(c))
          return err("stale_ref", `${refStr} was "${e.name}", now "${now.name}"; call read_page`);
        return { ok: true, el, n: p.n, note: `[note: name changed: ${e.name} → ${now.name}]` };
      }
      return { ok: true, el, n: p.n };
    }

    return {
      assign,
      resolve,
      setFloor,
      purge,
      refOf: (el) => byEl.get(el)?.n ?? null,
      get next() {
        return next;
      },
      get docFloor() {
        return docFloor;
      },
    };
  }

  // Per tab: K ordinals for ref_fK_N. A new document in the same frame gets a new K, so its old refs fail cleanly.
  function createFrameTable() {
    const byKey = new Map();
    const byK = new Map();
    let next = 1;
    return {
      k(frameId, documentId) {
        const key = `${frameId}|${documentId}`;
        let k = byKey.get(key);
        if (!k) {
          k = next++;
          byKey.set(key, k);
          byK.set(k, { frameId, documentId });
        }
        return k;
      },
      lookup: (k) => byK.get(k) ?? null,
    };
  }

  // the frame behind K now shows another document (or is gone)
  const staleFrame = (ref) => err("stale_ref", `page changed since snapshot (${ref} is from a frame that has navigated or closed); call read_page`);

  ffa.refs = { parse, format, createRegistry, createFrameTable, staleFrame, RECYCLERS };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.refs;
