(() => {
  const ffa = (globalThis.__ffa ??= {});

  const NO_TEXT = "No text content found. Page may contain only images, videos, or canvas-based content.";
  const SELECTORS = [
    "article",
    "main",
    '[class*="articleBody"]',
    '[class*="article-body"]',
    '[class*="post-content"]',
    '[class*="entry-content"]',
    '[class*="content-body"]',
    '[role="main"]',
    ".content",
    "#content",
  ];
  const SKIP_TAGS = new Set(
    "script style template noscript head title meta link base iframe frame object embed svg canvas video audio img picture input textarea select option nav aside".split(" "),
  );
  const SKIP_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search"]);
  const SECTIONING = new Set(["article", "aside", "main", "nav", "section"]);
  const BLOCK = new Set(
    (
      "address article aside blockquote body center dd details dialog div dl dt fieldset figcaption figure footer form header " +
      "hgroup hr html legend main menu nav ol p section summary table thead tbody tfoot caption ul"
    ).split(" "),
  );

  const attr = (el, a) => el.getAttribute?.(a) ?? null;
  const shadowOf = (el) => el.openOrClosedShadowRoot ?? el.shadowRoot ?? null;

  function kidsOf(el) {
    if (el.localName === "slot") {
      const a = el.assignedNodes?.({ flatten: true }) ?? [];
      return a.length ? a : el.childNodes;
    }
    return (shadowOf(el) ?? el).childNodes ?? [];
  }

  function skip(el, sect) {
    const tag = el.localName;
    if (SKIP_TAGS.has(tag)) return true;
    if (el.hasAttribute?.("hidden") || attr(el, "aria-hidden") === "true") return true;
    if (tag === "dialog" && !el.hasAttribute?.("open")) return true;
    if ((tag === "header" || tag === "footer") && !sect) return true;
    return SKIP_ROLES.has((attr(el, "role") ?? "").trim().split(/\s+/)[0]);
  }

  const rawText = (n) => (n.nodeType === 3 ? n.nodeValue : n.nodeType === 1 ? [...(n.childNodes ?? [])].map(rawText).join("") : "");

  // style(el) -> {display, visibility} or null when the document has no layout (DOMParser output, unit tests)
  function render(root, style = () => null, sect = false) {
    const out = [];
    let cur = "";
    let prefix = "";
    let tight = false;

    function flush() {
      const s = cur.replace(/ {2,}/g, " ").replace(/ ?\n ?/g, "\n").trim();
      cur = "";
      if (!s) return;
      out.push({ s: prefix + s, tight });
      prefix = "";
      tight = false;
    }

    function visit(node, ctx) {
      if (node.nodeType === 3) {
        if (ctx.show) cur += node.nodeValue.replace(/\s+/g, " ");
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      const el = node;
      const tag = el.localName;
      if (node.nodeType === 1) {
        if (skip(el, ctx.sect)) return;
        const cs = style(el);
        if (cs?.display === "none") return;
        ctx = { sect: ctx.sect || SECTIONING.has(tag), show: cs ? cs.visibility === "visible" : ctx.show, list: ctx.list };
      }
      const walk = (c = ctx) => {
        for (const k of kidsOf(el)) visit(k, c);
      };
      if (tag === "br") {
        cur += "\n";
        return;
      }
      if (tag === "pre") {
        flush();
        const t = rawText(el).replace(/^\n+|\s+$/g, "");
        if (ctx.show && t) out.push({ s: t, tight: false });
        return;
      }
      const h = /^h([1-6])$/.exec(tag);
      if (h) {
        flush();
        prefix = "#".repeat(Number(h[1])) + " ";
        walk();
        flush();
        prefix = "";
        return;
      }
      if (tag === "li") {
        flush();
        prefix = "  ".repeat(Math.max(0, ctx.list - 1)) + "- ";
        tight = true;
        walk();
        flush();
        prefix = "";
        tight = false;
        return;
      }
      if (tag === "tr") {
        flush();
        const cells = [];
        for (const k of kidsOf(el)) {
          if (k.nodeType !== 1 || (k.localName !== "td" && k.localName !== "th") || skip(k, ctx.sect)) continue;
          const t = render(k, style, ctx.sect).replace(/\s*\n+\s*/g, " ").trim();
          if (t) cells.push(t);
        }
        if (cells.length) out.push({ s: cells.join(" | "), tight: true });
        return;
      }
      const block = BLOCK.has(tag) || tag === "td" || tag === "th";
      if (block) flush();
      walk(tag === "ul" || tag === "ol" ? { ...ctx, list: ctx.list + 1 } : ctx);
      if (block) flush();
    }

    visit(root, { sect, show: true, list: 0 });
    flush();
    let s = "";
    out.forEach((p, i) => (s += (i ? (p.tight && out[i - 1].tight ? "\n" : "\n\n") : "") + p.s));
    return s.replace(/\n{3,}/g, "\n\n").trim();
  }

  function inSection(el) {
    for (let p = el; p; p = p.parentNode ?? p.host) if (SECTIONING.has(p.localName)) return true;
    return false;
  }

  function describe(el) {
    const id = attr(el, "id");
    const cls = (attr(el, "class") ?? "").trim().split(/\s+/)[0];
    return el.localName + (id ? "#" + id : cls ? "." + cls : "");
  }

  function pick(doc) {
    let best = null;
    let bestLen = 0;
    for (const sel of SELECTORS)
      for (const el of doc.querySelectorAll(sel)) {
        const n = (el.innerText ?? "").trim().length;
        if (n > bestLen) {
          best = el;
          bestLen = n;
        }
      }
    return best ?? doc.body ?? doc.documentElement;
  }

  // page({title, url, source, body, offset, max_chars}) -> tool text (TOOLS.md get_page_text)
  function page({ title, url, source, body, offset = 0, max_chars = 50000 }) {
    const S = ffa.sanitize;
    const full = S.neutralize(String(body ?? "").trim());
    if (full.length < 10) return NO_TEXT;
    // page-made values (og:title, an element id) stay on their own line and out of the max_chars budget's way
    const h = (s, n) => S.neutralize(S.escapeTitleUrl(String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n)));
    const head = `Title: ${h(title, 300)}\nURL: ${h(url, 2000)}\nSource element: <${h(source, 80)}>\n---\n`;
    if (offset >= full.length) return head + `[offset ${offset} is past the end of the text (${full.length} characters)]`;
    let end = Math.min(full.length, offset + max_chars);
    if (end < full.length) {
      const nl = full.lastIndexOf("\n", end);
      if (nl > offset + max_chars / 2) end = nl;
    }
    let s = head + full.slice(offset, end).replace(/^\n+/, "");
    if (end < full.length)
      s += `\n\n[output truncated at ${end} of ${full.length} characters. Pass offset=${end} to continue, or a larger max_chars (default 50000).]`;
    return s;
  }

  function readability(doc) {
    const Readability = globalThis.__ffaVendor?.Readability ?? globalThis.Readability;
    if (!Readability) return null;
    try {
      const art = new Readability(doc.cloneNode(true), { charThreshold: 500 }).parse();
      if (!art?.content || (art.textContent ?? "").trim().length < 500) return null;
      const parsed = new DOMParser().parseFromString(art.content, "text/html");
      return { title: art.title || doc.title, body: render(parsed.body, undefined, true) };
    } catch {
      return null;
    }
  }

  // Readability clones and scores the whole document and cannot be interrupted (about 0.1 ms per element), so
  // larger pages take the selector path and stay well inside the tool timeout
  const READABILITY_MAX = 15000;

  function extract(doc, isArticle) {
    // a hidden tab is never painted, so Firefox never sets tab.isArticle there; the same readerable check decides instead
    let art = null;
    try {
      if (doc.getElementsByTagName("*").length <= READABILITY_MAX && (isArticle || globalThis.isProbablyReaderable?.(doc))) art = readability(doc);
    } catch {}
    if (art) return { title: art.title, source: "readability", body: art.body };
    const root = pick(doc);
    return { title: doc.title, source: describe(root), body: render(root, (el) => doc.defaultView.getComputedStyle(el), inSection(root.parentNode)) };
  }

  // offset calls page through one extraction; any DOM change since then extracts again
  let cache = null;
  let gen = 0;
  let observer = null;

  // cmd: {isArticle, offset, max_chars}; isArticle comes from tabs.Tab.isArticle in the background
  function get(cmd = {}) {
    const doc = document;
    const offset = Number.isInteger(cmd.offset) && cmd.offset > 0 ? cmd.offset : 0;
    const max_chars = Number.isInteger(cmd.max_chars) && cmd.max_chars > 0 ? cmd.max_chars : 50000;
    if (!observer) {
      observer = new MutationObserver(() => gen++);
      observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open", "aria-hidden"] });
    }
    const key = `${gen}|${!!cmd.isArticle}|${doc.URL}`;
    if (cache?.doc !== doc || cache.key !== key) cache = { doc, key, ...extract(doc, !!cmd.isArticle) };
    return { ok: true, text: page({ title: cache.title, url: doc.URL, source: cache.source, body: cache.body, offset, max_chars }) };
  }

  ffa.text = { get, render, page, NO_TEXT, READABILITY_MAX };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.text;
