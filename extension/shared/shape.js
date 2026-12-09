(() => {
  const ffa = (globalThis.__ffa ??= {});

  const CONTEXT = new Set([
    "banner",
    "main",
    "navigation",
    "contentinfo",
    "complementary",
    "region",
    "search",
    "form",
    "dialog",
    "alertdialog",
    "group",
    "radiogroup",
    "list",
    "listitem",
    "table",
    "grid",
    "treegrid",
    "row",
    "menu",
    "menubar",
    "tablist",
    "toolbar",
    "tree",
    "feed",
    "article",
  ]);
  const NEEDS_NAME = new Set(["group", "region", "form"]);
  const CELLS = new Set(["cell", "gridcell", "columnheader", "rowheader"]);
  const COMPRESS_OVER = 50;
  const COMPRESS_KEEP = 30;
  const CELL_MAX = 40;
  const BRK = { k: "brk" };
  const real = (kids) => (kids.some((k) => k !== BRK) ? kids : []);

  const isGeneric = (n) => (!n.role || n.role === "generic") && !n.ia && !n.name && !n.scroll && n.k === "el";
  const sameText = (a, b) => a.replace(/\s+/g, " ").trim() === b;
  const label = (n) => (n.k === "text" ? n.text : !n.ia && !n.kids?.length ? n.name : null);
  const clip = (s, max) => (s.length > max ? s.slice(0, max - 1) + "…" : s);
  const hasInteractive = (kids) => kids.some((k) => k.ia > 0 || (k.kids && hasInteractive(k.kids)));
  const textIn = (n) => (n.k === "text" ? n.text : n.name || (n.kids ?? []).map(textIn).filter(Boolean).join(" "));

  function cells(kids, out = []) {
    for (const k of kids) {
      if (k.k !== "el") continue;
      if (CELLS.has(k.role)) out.push(clip(textIn(k).replace(/\s+/g, " ").trim(), CELL_MAX));
      else if (k.kids) cells(k.kids, out);
    }
    return out;
  }

  function interactiveOf(kids, out = []) {
    for (const k of kids) {
      if (k.ia > 0 || k.k === "frame") out.push(k);
      else if (k.kids) interactiveOf(k.kids, out);
    }
    return out;
  }

  // more than COMPRESS_OVER consecutive same-role siblings: keep COMPRESS_KEEP and a marker pointing at the parent
  function compress(list, parent) {
    if (list.length <= COMPRESS_OVER) return list;
    const key = (n) => (n.k === "text" ? "text" : n.k === "more" ? null : n.role);
    const out = [];
    for (let i = 0; i < list.length; ) {
      const role = key(list[i]);
      let j = i + 1;
      while (role && j < list.length && key(list[j]) === role) j++;
      if (j - i > COMPRESS_OVER) {
        out.push(...list.slice(i, i + COMPRESS_KEEP), { k: "more", role, count: j - i - COMPRESS_KEEP, n: parent?.n, fk: parent?.fk });
      } else out.push(...list.slice(i, j));
      i = j;
    }
    return out;
  }

  // Adjacent text merges (inline markup collapsed away). Under a named parent, text or a non-interactive subtree repeating the
  // name goes (a caption repeating its table), and so do icon glyphs; label text that the next control's name contains goes too.
  function tidy(kids, parentName) {
    const merged = [];
    let cut = false;
    for (const k of kids) {
      if (k.k === "brk") {
        cut = true;
        continue;
      }
      const last = merged.at(-1);
      if (k.k === "text" && last?.k === "text" && !cut) merged[merged.length - 1] = { ...last, text: `${last.text} ${k.text}`, vp: last.vp || k.vp };
      else merged.push(k);
      cut = false;
    }
    return merged.filter((k, i) => {
      if (parentName && k.k === "el" && !k.ia && !hasInteractive(k.kids ?? []) && sameText(textIn(k), parentName)) return false;
      const t = label(k);
      if (t == null) return true;
      if (parentName && (sameText(t, parentName) || (k.k === "text" && !/[\p{L}\p{N}]/u.test(t)))) return false;
      if (k.k !== "text") return true;
      const nt = t.replace(/\s+/g, " ").trim();
      const near = [merged[i - 1], merged[i + 1]].filter((x) => x && x.k !== "text" && x.name);
      return !near.some((x) => x.name === nt || (nt.length >= 4 && x.name.includes(nt)));
    });
  }

  // opts: {filter: undefined|"interactive"|"all", viewport: boolean, compress: boolean (off for ref_id subtrees)}
  function shape(nodes, { filter, viewport = false, compress: squeeze = true } = {}) {
    const interactive = filter === "interactive";
    const done = (kids, parent) => (squeeze ? compress(kids, parent) : kids);

    function rec(node) {
      if (node.k === "text") return interactive || (viewport && !node.vp) ? [] : [node];
      if (node.k === "frame") {
        if (viewport && !node.vp) return [];
        return [{ ...node, kids: done(tidy((node.kids ?? []).flatMap(rec), null), node) }];
      }
      let kids = real((node.kids ?? []).flatMap(rec));
      if (node.role === "none" || node.role === "presentation" || (node.role === "rowgroup" && !node.name && !node.ia)) return kids;
      if (viewport && !node.vp && !kids.length) return [];
      if (node.role === "row") {
        const joined = cells(node.kids ?? []);
        const name = joined.length ? joined.join(" | ") : node.name;
        if (!hasInteractive(kids)) return interactive ? [] : [{ ...node, name, kids: [] }];
        return [{ ...node, name, kids: done(interactiveOf(kids), node) }];
      }
      if (interactive && node.ia && !node.name) {
        const t = textIn(node).replace(/\s+/g, " ").trim();
        if (t) kids = [{ k: "text", text: t, vp: node.vp }, ...kids];
      }
      if (interactive && !node.ia && node.role !== "heading") {
        const ctx = CONTEXT.has(node.role) && (!NEEDS_NAME.has(node.role) || node.name);
        if (!ctx || !kids.length) return kids;
        // a bare list item around a single control only doubles the lines; one with several controls keeps them grouped
        if (node.role === "listitem" && !node.name && !node.st && kids.filter((k) => k !== BRK).length === 1) return kids;
      }
      // a collapsed block element still separates text, so brk sentinels stop tidy() merging across it
      if (isGeneric(node)) return node.blk ? [BRK, ...kids, BRK] : kids;
      kids = tidy(kids, node.name);
      if (node.name && kids.length && kids.every((k) => k.k === "text") && sameText(kids.map((k) => k.text).join(" "), node.name)) kids = [];
      return [{ ...node, kids: done(kids, node) }];
    }

    return done(tidy(nodes.flatMap(rec), null), null);
  }

  // Splices child-frame snapshots under their frame nodes. frames: Map frameId -> {nodes, k} | {unavailable: true}.
  // Every node of a child frame is stamped with fk = K so its ref formats as ref_fK_N.
  function compose(nodes, frames, k = null) {
    return nodes.map((n) => {
      const out = k ? { ...n, fk: k } : { ...n };
      if (n.k === "frame") {
        const f = frames.get(n.frameId);
        if (f?.nodes) out.kids = compose(f.nodes, frames, f.k);
        else if (f) out.unavailable = 1;
      } else if (n.kids) out.kids = compose(n.kids, frames, k);
      return out;
    });
  }

  // frame nodes in document order, nested frames included once composed
  function frameNodes(nodes, out = []) {
    for (const n of nodes) {
      if (n.k === "frame") out.push(n);
      if (n.kids) frameNodes(n.kids, out);
    }
    return out;
  }

  ffa.shape = { shape, compose, frameNodes, isGeneric, CONTEXT };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.shape;
