(() => {
  const ffa = (globalThis.__ffa ??= {});

  const ELEMENT_CAP = 10000;
  const LANDMARKS = new Set(["banner", "main", "navigation", "contentinfo", "complementary", "region", "search", "form", "dialog"]);

  const S = () => ffa.sanitize;
  const R = () => ffa.refs;

  const q = (s, max = 200) => S().quote(s, max);

  function middle(s, max = 80) {
    if (s.length <= max) return s;
    const h = Math.floor((max - 1) / 2);
    return s.slice(0, h) + "…" + s.slice(s.length - (max - 1 - h));
  }

  function shortHref(href, pageUrl) {
    if (!href) return null;
    let u;
    try {
      u = new URL(href, pageUrl);
    } catch {
      return null;
    }
    if (u.protocol === "javascript:" || u.protocol === "data:") return null;
    let page = null;
    try {
      page = new URL(pageUrl);
    } catch {}
    if (page && u.origin === page.origin && u.pathname === page.pathname && u.search === page.search && (!u.hash || u.hash === "#"))
      return null;
    const s = page && u.origin === page.origin && u.origin !== "null" ? u.pathname + u.search + u.hash : u.href;
    return middle(s);
  }

  function flags(n) {
    const f = [];
    const st = n.st ?? {};
    if (st.checked === true) f.push("checked");
    else if (st.checked === "mixed") f.push("checked=mixed");
    if (st.pressed === true) f.push("pressed");
    else if (st.pressed === "mixed") f.push("pressed=mixed");
    if (st.selected) f.push("selected");
    if (st.expanded === true) f.push("expanded");
    else if (st.expanded === false) f.push("collapsed");
    for (const k of ["disabled", "required", "invalid", "readonly", "focused", "modal"]) if (st[k]) f.push(k);
    if (st.level) f.push(`level=${st.level}`);
    if (st.haspopup) f.push(`haspopup=${st.haspopup}`);
    if (n.hint) f.push(`hint=${q(n.hint, 30).slice(1, -1)}`);
    if (n.opts && !(n.kids ?? []).some((k) => k.role === "option")) f.push(`options=${n.opts}`);
    if (n.rows) f.push(`rows=${n.rows}`);
    if (n.scroll) f.push("scroll");
    if (n.red) f.push("value redacted");
    if (n.unavailable) f.push("unavailable");
    return f;
  }

  const countAll = (nodes) => nodes.reduce((a, n) => a + (n.k === "more" ? n.count : 1 + countAll(n.kids ?? [])), 0);

  function header(page, o) {
    const E = S().escapeTitleUrl;
    const scope =
      o.scope === "subtree"
        ? `subtree of ${o.refId}`
        : o.scope === "page"
          ? "page"
          : 'viewport; filter:"all" or scope:"page" for whole page';
    let h = `# ${E(page.url)} | "${E(String(page.title ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"'))}" | viewport ${page.vw}x${page.vh} @ ${page.sx},${page.sy} of ${page.sh} | scope: ${scope}`;
    if (page.focused) h += ` | focused ${R().format(page.focused, o.frame)}`;
    if (page.modal) h += " | modal: page behind dialog is inert";
    return h;
  }

  // opts: {page, scope:"viewport"|"page"|"subtree", refId, crumbs, depth, max_chars, frame}
  function format(nodes, opts) {
    const depth = opts.depth ?? 15;
    const maxChars = opts.max_chars ?? 50000;
    const pageUrl = opts.page.url;
    const ref = (node) => R().format(node.n, node.fk ?? opts.frame ?? null);
    const out = [header(opts.page, opts)];
    if (opts.crumbs?.length) out.push("# in: " + opts.crumbs.map((c) => c.role + (c.name ? " " + q(c.name, 100) : "")).join(" > "));
    let elements = 0;
    let capped = false;

    function line(n, level) {
      const pad = " ".repeat(level);
      if (n.k === "text") return pad + "text " + q(n.text);
      if (n.k === "more") {
        // expanding thousands of items runs into max_chars, so long runs also point at find
        const one = n.count > 100 ? "find to locate one" : "";
        const how = n.n ? `use ref_id=${ref(n)} to expand${one ? ", or " + one : ""}` : one && "use " + one;
        return `${pad}… ${n.count} more ${n.role}${how ? ` (${how})` : ""}`;
      }
      if (n.role === "option" && n.inSelect) {
        let l = pad + "option " + q(n.name ?? "", 100);
        if (n.st?.selected) l += " (selected)";
        if (n.val != null && n.val !== n.name) l += " value=" + q(n.val, 80);
        return l;
      }
      let l = pad + (n.k === "frame" ? "iframe" : n.role || "generic");
      if (n.name) l += " " + q(n.name, n.role === "row" ? 200 : 100);
      if (n.n) l += ` [${ref(n)}]`;
      const href = shortHref(n.href, pageUrl);
      if (href) l += " href=" + q(href, 200);
      if (n.type) l += " type=" + q(n.type);
      if (n.ph) l += " placeholder=" + q(n.ph, 80);
      if (n.val != null && n.val !== "" && !n.red) l += " value=" + q(n.val, 80);
      for (const f of flags(n)) l += ` [${f}]`;
      return l;
    }

    function walk(nodes, level) {
      for (const n of nodes) {
        if (capped) return;
        if (n.k !== "text" && n.k !== "more" && ++elements > ELEMENT_CAP) {
          capped = true;
          return;
        }
        let kids = n.kids ?? [];
        let l = line(n, level);
        if (n.k !== "text" && !n.name && kids.length === 1 && kids[0].k === "text") {
          l += " " + q(kids[0].text);
          kids = [];
        }
        out.push(l);
        if (!kids.length) continue;
        if (level + 1 >= depth) {
          const target = n.n ? `; use ref_id=${ref(n)}` : "";
          out.push(`${" ".repeat(level + 1)}… (${countAll(kids)} nodes deeper${target})`);
          continue;
        }
        walk(kids, level + 1);
      }
    }
    walk(nodes, 0);
    if (capped) out.push(`[truncated at ${ELEMENT_CAP} elements — page is very large; use a refId or smaller depth to focus]`);

    const full = out.join("\n");
    if (full.length <= maxChars) return { text: full, truncated: capped ? "elements" : null, elements: Math.min(elements, ELEMENT_CAP) };
    let cut = full.lastIndexOf("\n", maxChars);
    if (cut <= 0) cut = maxChars;
    let text =
      full.slice(0, cut) +
      `\n[output truncated at ${cut} of ${full.length} characters. Pass a larger max_chars (default 50000) to see more, or use ref_id or a smaller depth to focus.]`;
    const marks = nodes
      .filter((n) => LANDMARKS.has(n.role) && n.n)
      .slice(0, 8)
      .map((n) => `${n.role}${n.name ? " " + q(n.name, 40) : ""} [${ref(n)}]`);
    if (marks.length) text += `\n# narrow with ref_id on: ${marks.join("  ")}`;
    return { text, truncated: "chars", elements: Math.min(elements, ELEMENT_CAP) };
  }

  const scopeOf = (o) => (o.ref_id ? "subtree" : (o.scope ?? (o.filter === "all" ? "page" : "viewport")));
  // the shape() options a read_page call implies; an agent that pre-shapes its frame's nodes (raw.shaped) uses the same
  const shapeOpts = (o) => ({ filter: o.filter, viewport: scopeOf(o) === "viewport", compress: scopeOf(o) !== "subtree" });

  // One read_page result from a collect() result (frames already composed into raw.nodes by shape.compose).
  // o: {filter, scope, ref_id, depth, max_chars, frame}; scope defaults per AX-TREE.md §4.1
  function render(raw, o = {}) {
    const scope = scopeOf(o);
    const shaped = raw.shaped ? raw.nodes : ffa.shape.shape(raw.nodes, shapeOpts(o));
    const f = format(shaped, {
      page: raw.page,
      scope,
      refId: o.ref_id,
      crumbs: raw.crumbs,
      depth: o.depth,
      max_chars: o.max_chars,
      frame: o.frame ?? null,
    });
    let text = f.text;
    if (raw.meta?.truncated === "time") text += "\n[note: snapshot stopped early because the page is very large; use ref_id or filter to focus]";
    return { text, meta: { ...raw.meta, emitted: f.elements, truncated: f.truncated ?? raw.meta?.truncated ?? null } };
  }

  function tabContext(tabId, tabs) {
    const E = S().escapeTitleUrl;
    const list = tabs.map((t) => `  • tabId ${t.tabId}: "${E(t.title)}" ("${E(t.url)}")`).join("\n");
    return `\n\nTab Context:\n- Executed on tabId: ${tabId}\n- Available tabs:\n${list}`;
  }

  ffa.format = { format, render, header, shortHref, tabContext, shapeOpts, ELEMENT_CAP };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.format;
