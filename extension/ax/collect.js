(() => {
  const ffa = (globalThis.__ffa ??= {});

  // roles and names come from vendored Playwright roleUtils (vendor/pw-roleutils.js); fb* below is the fallback when it is absent
  const V = () => ffa.roleUtils ?? globalThis.__ffaVendor?.roleUtils ?? null;
  const vtext = (x) => (typeof x === "string" ? x : (x?.text ?? ""));

  const SKIP = new Set(["script", "style", "template", "noscript", "head", "meta", "link", "title", "base"]);
  const LEAF = new Set(["input", "textarea", "select", "img", "video", "audio", "canvas", "svg", "iframe", "frame", "object", "embed"]);
  const ROLES = new Set(
    (
      "alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox " +
      "complementary contentinfo definition deletion dialog document emphasis feed figure form generic grid gridcell group " +
      "heading img insertion link list listbox listitem log main mark marquee math menu menubar menuitem menuitemcheckbox " +
      "menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row " +
      "rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch " +
      "tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem"
    ).split(" "),
  );
  const WIDGETS = new Set(
    (
      "button checkbox combobox gridcell link listbox menuitem menuitemcheckbox menuitemradio option radio scrollbar " +
      "searchbox slider spinbutton switch tab textbox treeitem"
    ).split(" "),
  );
  const NAME_FROM_CONTENT = new Set(
    (
      "button cell checkbox columnheader gridcell heading link menuitem menuitemcheckbox menuitemradio option radio " +
      "row rowheader switch tab tooltip treeitem"
    ).split(" "),
  );
  // text-level roles carry no structure for an agent; they collapse like generic
  const TEXT_LEVEL = new Set(["strong", "emphasis", "code", "time", "deletion", "insertion", "subscript", "superscript", "mark", "term", "definition"]);
  const LANDMARK_SCOPE = new Set(["article", "aside", "main", "nav", "section"]);
  const SENSITIVE_AC = /\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp\S*)\b/i;
  const HINT_RE = /icon|close|search|menu|cart|user|settings|more|delete|edit/i;
  const RECYCLERS = new Set(["list", "listbox", "grid", "table", "treegrid", "tree", "feed", "rowgroup"]);
  const SET_CONTAINERS = new Set(["list", "listbox", "grid", "table", "treegrid", "tree", "feed", "menu", "tablist", "radiogroup"]);
  const ITEMS = new Set(["row", "listitem", "option", "treeitem", "article", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "radio"]);
  const LEVEL_ROLES = new Set(["heading", "listitem", "row", "treeitem"]);
  const VALUED = new Set(["slider", "spinbutton", "progressbar", "meter", "scrollbar"]);

  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const cap = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const attr = (el, a) => el.getAttribute?.(a) ?? null;
  const shadowOf = (el) => el.openOrClosedShadowRoot ?? el.shadowRoot ?? null;
  const inputType = (el) => (attr(el, "type") || "text").toLowerCase();

  function fbInputRole(el) {
    const t = inputType(el);
    if (t === "hidden") return null;
    if (["button", "submit", "reset", "image", "file"].includes(t)) return "button";
    if (t === "checkbox" || t === "radio") return t;
    if (t === "range") return "slider";
    if (t === "color") return "button";
    if (t === "number") return "spinbutton";
    if (el.hasAttribute("list")) return "combobox";
    if (t === "search") return "searchbox";
    return "textbox";
  }

  function fbImplicitRole(el) {
    const tag = el.localName;
    switch (tag) {
      case "a":
      case "area":
        return el.hasAttribute("href") ? "link" : "generic";
      case "button":
        return "button";
      case "input":
        return fbInputRole(el);
      case "select":
        return el.multiple || el.size > 1 ? "listbox" : "combobox";
      case "textarea":
        return "textbox";
      case "option":
        return "option";
      case "img":
        return attr(el, "alt") === "" && !attr(el, "aria-label") && !attr(el, "title") ? "presentation" : "img";
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return "heading";
      case "ul":
      case "ol":
      case "menu":
        return "list";
      case "li":
        return "listitem";
      case "nav":
        return "navigation";
      case "main":
        return "main";
      case "aside":
        return "complementary";
      case "header":
      case "footer": {
        for (let p = el.parentElement; p; p = p.parentElement) if (LANDMARK_SCOPE.has(p.localName)) return "generic";
        return tag === "header" ? "banner" : "contentinfo";
      }
      case "section":
        return attr(el, "aria-label") || attr(el, "aria-labelledby") ? "region" : "generic";
      case "form":
        return attr(el, "aria-label") || attr(el, "aria-labelledby") || attr(el, "name") ? "form" : "generic";
      case "search":
        return "search";
      case "article":
        return "article";
      case "table":
        return "table";
      case "thead":
      case "tbody":
      case "tfoot":
        return "rowgroup";
      case "tr":
        return "row";
      case "td":
        return "cell";
      case "th":
        return attr(el, "scope") === "row" ? "rowheader" : "columnheader";
      case "dialog":
        return "dialog";
      case "details":
      case "fieldset":
      case "optgroup":
        return "group";
      case "summary":
        return "button";
      case "figure":
        return "figure";
      case "p":
        return "paragraph";
      case "blockquote":
        return "blockquote";
      case "hr":
        return "separator";
      case "progress":
        return "progressbar";
      case "meter":
        return "meter";
      case "output":
        return "status";
      case "svg":
        return svgRole(el);
      case "video":
      case "audio":
        return el.controls ? "group" : "generic";
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "textbox";
    return "generic";
  }

  const svgRole = (el) => (attr(el, "aria-label") || el.querySelector?.(":scope > title") ? "img" : "none");

  const focusable = (el) =>
    el.matches?.("a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[contenteditable]:not([contenteditable=false]),audio[controls],video[controls]") ?? false;

  function fbRole(el) {
    const explicit = attr(el, "role");
    if (explicit) {
      for (const t of explicit.toLowerCase().split(/\s+/)) {
        if (!ROLES.has(t)) continue;
        if ((t === "none" || t === "presentation") && (focusable(el) || attr(el, "aria-label") || attr(el, "aria-labelledby"))) continue;
        return t;
      }
    }
    return fbImplicitRole(el);
  }

  function role(el) {
    const v = V();
    if (!v) return fbRole(el);
    // Gecko exposes the colour picker as a button; Playwright falls back to textbox for unknown input types
    if (el.localName === "input" && inputType(el) === "color") return "button";
    const r = v.getAriaRole(el);
    if (r) return r;
    if (el.localName === "svg") return svgRole(el);
    if (el.localName === "input" && inputType(el) === "hidden") return null;
    return "generic";
  }

  function hiddenForName(el) {
    if (attr(el, "aria-hidden") === "true") return true;
    return el.checkVisibility ? !el.checkVisibility({ checkVisibilityCSS: true }) : false;
  }

  // self: the element being named; an embedded control contributes only its value (AccName 2C)
  function textOf(node, depth = 0, self = null) {
    if (depth > 20) return "";
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1) return "";
    const el = node;
    if (el === self || SKIP.has(el.localName) || (depth > 0 && hiddenForName(el))) return "";
    if (depth > 0) {
      const l = attr(el, "aria-label");
      if (clean(l)) return " " + l + " ";
      const tag = el.localName;
      if (tag === "img") return " " + (attr(el, "alt") ?? "") + " ";
      if (tag === "svg") return " " + (el.querySelector(":scope > title")?.textContent ?? "") + " ";
      if (tag === "input") {
        const t = inputType(el);
        return ["checkbox", "radio", "hidden", "file", "image"].includes(t) || sensitive(el) ? " " : " " + (el.value ?? "") + " ";
      }
      if (tag === "textarea") return " " + (el.value ?? "") + " ";
      if (tag === "select") return " " + (el.selectedOptions?.[0]?.text ?? "") + " ";
    }
    let s = "";
    const root = shadowOf(el);
    const kids = el.localName === "slot" ? el.assignedNodes({ flatten: true }) : (root ?? el).childNodes;
    for (const k of kids) s += textOf(k, depth + 1, self);
    const block = depth > 0 && !/^(a|b|i|em|strong|span|code|small|sub|sup|label|abbr|mark|s|u|kbd|q|time)$/.test(el.localName);
    return block ? " " + s + " " : s;
  }

  function idRefs(el, a) {
    const ids = attr(el, a);
    if (!ids) return [];
    const root = el.getRootNode?.() ?? el.ownerDocument;
    return ids
      .split(/\s+/)
      .map((id) => root.getElementById?.(id) ?? el.ownerDocument.getElementById(id))
      .filter(Boolean);
  }

  function fbLabelledBy(el) {
    const parts = idRefs(el, "aria-labelledby").map((r) => clean(attr(r, "aria-label") || textOf(r)));
    if (parts.join("")) return parts.join(" ");
    return reflectedLabel(el);
  }

  // element reflection crosses shadow scopes, which id references cannot
  function reflectedLabel(el) {
    if (el.hasAttribute?.("aria-labelledby")) return "";
    const els = el.ariaLabelledByElements;
    return els?.length ? els.map((r) => clean(attr(r, "aria-label") || textOf(r))).join(" ") : "";
  }

  function fbName(el, r) {
    let n = fbLabelledBy(el) || clean(attr(el, "aria-label"));
    if (n) return n;
    const tag = el.localName;
    if (tag === "input" || tag === "textarea" || tag === "select" || tag === "meter" || tag === "progress" || tag === "output") {
      const t = inputType(el);
      if (tag === "input" && ["button", "submit", "reset"].includes(t))
        n = clean(attr(el, "value")) || (t === "submit" ? "Submit" : t === "reset" ? "Reset" : "");
      else if (tag === "input" && t === "image") n = clean(attr(el, "alt")) || "Submit";
      else if (el.labels?.length) n = clean([...el.labels].map((l) => textOf(l, 0, el)).join(" "));
    } else if (tag === "img" || tag === "area") n = clean(attr(el, "alt"));
    else if (tag === "fieldset") n = clean(el.querySelector(":scope > legend")?.textContent);
    else if (tag === "table") n = clean(el.caption?.textContent);
    else if (tag === "figure") n = clean(el.querySelector(":scope > figcaption")?.textContent);
    else if (tag === "svg") n = clean(el.querySelector(":scope > title")?.textContent);
    if (!n && NAME_FROM_CONTENT.has(r)) n = clean(textOf(el));
    if (!n) n = clean(attr(el, "title"));
    return n;
  }

  function name(el, r = role(el)) {
    const v = V();
    const vn = v && (v.getElementAccessibleNameText ? v.getElementAccessibleNameText(el, false) : vtext(v.getElementAccessibleName(el, false)));
    let n = v ? clean(vn) || clean(reflectedLabel(el)) : fbName(el, r);
    if (!n && (r === "textbox" || r === "searchbox" || r === "combobox")) n = clean(attr(el, "placeholder") || attr(el, "aria-placeholder"));
    return cap(n, 100);
  }

  function description(el) {
    const v = V();
    if (v?.getElementAccessibleDescription) return clean(vtext(v.getElementAccessibleDescription(el, false)));
    return clean(idRefs(el, "aria-describedby").map((r) => textOf(r)).join(" ") || attr(el, "aria-description"));
  }

  function sensitive(el) {
    if (el.localName !== "input" && el.localName !== "select" && el.localName !== "textarea") return false;
    const t = (attr(el, "type") || "").toLowerCase();
    return t === "password" || t === "hidden" || SENSITIVE_AC.test(attr(el, "autocomplete") || "");
  }

  function protectionClass(el) {
    if (!el || el.nodeType !== 1) return "none";
    const ac = (attr(el, "autocomplete") || "").toLowerCase();
    if ((attr(el, "type") || "").toLowerCase() === "password" || /current-password|new-password/.test(ac)) return "password";
    if (/one-time-code/.test(ac)) return "otp";
    if (/\bcc-/.test(ac)) return "cc";
    return "none";
  }

  function hint(el) {
    const svgTitle = el.querySelector?.("svg title")?.textContent;
    if (clean(svgTitle)) return cap(clean(svgTitle), 30);
    const use = el.querySelector?.("use")?.getAttribute("href") ?? el.querySelector?.("use")?.getAttribute("xlink:href");
    if (use?.includes("#")) return cap(clean(use.split("#").pop()), 30);
    const sources = [attr(el, "data-testid"), attr(el, "id"), attr(el, "name"), attr(el, "class")];
    for (const e of el.querySelectorAll?.("[class]") ?? []) {
      sources.push(attr(e, "class"));
      if (sources.length > 12) break;
    }
    for (const s of sources) {
      const m = s && s.match(HINT_RE);
      if (m) return m[0].toLowerCase();
    }
    return null;
  }

  function tokens(el) {
    const parts = [attr(el, "id"), attr(el, "name"), attr(el, "data-testid"), attr(el, "class"), attr(el, "title"), attr(el, "alt")];
    for (const a of el.attributes ?? []) if (a.name.startsWith("aria-") && !a.name.endsWith("by") && a.value.length < 60) parts.push(a.value);
    return cap(clean(parts.filter(Boolean).join(" ")), 160);
  }

  function interactivity(el, r, cs, parentCursor) {
    const tag = el.localName;
    if (tag === "a" && el.hasAttribute("href")) return 1;
    if (["button", "select", "textarea", "summary", "iframe"].includes(tag)) return 1;
    if (tag === "input" && inputType(el) !== "hidden") return 1;
    if ((tag === "video" || tag === "audio") && el.controls) return 1;
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 1;
    if (WIDGETS.has(r)) return 1;
    const ti = attr(el, "tabindex");
    if (ti !== null && Number(ti) >= 0) return 1;
    if (attr(el, "draggable") === "true") return 1;
    if (cs?.cursor === "pointer" && parentCursor !== "pointer") return 2;
    if (el.hasAttribute("onclick") || typeof el.onclick === "function") return 2;
    if (tag.includes("-") && ti !== null) return 2;
    return 0;
  }

  function fbChecked(el) {
    if (el.localName === "input" && (el.type === "checkbox" || el.type === "radio")) return el.indeterminate ? "mixed" : el.checked;
    const a = attr(el, "aria-checked");
    return a === "true" ? true : a === "mixed" ? "mixed" : false;
  }

  function fbExpanded(el) {
    const a = attr(el, "aria-expanded");
    return a === "true" ? true : a === "false" ? false : undefined;
  }

  // vendor functions report "not applicable" as false/undefined/0, which is what the flags need
  function states(el, r, ctxDisabled) {
    const v = V();
    const st = {};
    const a = (n) => attr(el, n);
    const tag = el.localName;
    const checked = v ? v.getAriaChecked(el) : fbChecked(el);
    if (checked === true || checked === "mixed") st.checked = checked;
    const pressed = v ? v.getAriaPressed(el) : a("aria-pressed") === "true" ? true : a("aria-pressed") === "mixed" ? "mixed" : false;
    if (pressed === true || pressed === "mixed") st.pressed = pressed;
    if (v ? v.getAriaSelected(el) : tag === "option" ? el.selected : a("aria-selected") === "true") st.selected = true;
    const expanded = tag === "summary" && el.parentElement?.localName === "details" ? el.parentElement.open : tag === "details" ? undefined : v ? v.getAriaExpanded(el) : fbExpanded(el);
    if (expanded === true || expanded === false) st.expanded = expanded;
    if (ctxDisabled || (v ? v.getAriaDisabled(el) : el.matches?.(":disabled") || a("aria-disabled") === "true")) st.disabled = true;
    if (el.required || a("aria-required") === "true") st.required = true;
    if (a("aria-invalid") && a("aria-invalid") !== "false") st.invalid = true;
    if (((tag === "input" || tag === "textarea") && el.readOnly) || a("aria-readonly") === "true") st.readonly = true;
    const al = Number(a("aria-level"));
    const level = Number.isInteger(al) && al > 0 && LEVEL_ROLES.has(r) ? al : v ? v.getAriaLevel(el) : Number(tag.match(/^h([1-6])$/)?.[1]) || 0;
    if (level > 0) st.level = level;
    else if (r === "heading") st.level = 2;
    if (a("aria-modal") === "true" || (tag === "dialog" && el.matches(":modal"))) st.modal = true;
    const hp = a("aria-haspopup");
    if (hp === "true") st.haspopup = "menu";
    else if (["menu", "listbox", "tree", "grid", "dialog"].includes(hp)) st.haspopup = hp;
    return st;
  }

  function deepActive(doc) {
    let a = doc.activeElement;
    while (a && shadowOf(a)?.activeElement) a = shadowOf(a).activeElement;
    return a;
  }

  function childrenOf(el) {
    if (el.localName === "slot") {
      const assigned = el.assignedNodes({ flatten: true });
      return assigned.length ? assigned : el.childNodes;
    }
    const root = shadowOf(el);
    return root ? root.childNodes : el.childNodes;
  }

  // rendered item count below a set container, not descending into items
  function itemStats(kids, acc = { count: 0, setsize: 0 }) {
    for (const k of kids) {
      if (k.k !== "el") continue;
      if (ITEMS.has(k.role)) {
        acc.count++;
        if (k.ss > acc.setsize) acc.setsize = k.ss;
      } else if (k.kids && !SET_CONTAINERS.has(k.role)) itemStats(k.kids, acc);
    }
    return acc;
  }

  // shortcut: aria-owns is read from the light DOM of the document only; owners inside shadow roots are ignored
  function ownership(doc) {
    const owns = new Map();
    const owned = new Set();
    for (const o of doc.querySelectorAll("[aria-owns]")) {
      const list = idRefs(o, "aria-owns").filter((e) => e !== o && !e.contains(o) && !owned.has(e));
      for (const e of list) owned.add(e);
      if (list.length) owns.set(o, list);
    }
    return { owns, owned };
  }

  // opts: {root?: Element, deadlineMs?: number, desc?: boolean (filter "all"), tokens?: boolean (find candidates)}
  function collect(registry, opts = {}) {
    const t0 = performance.now();
    const doc = opts.root?.ownerDocument ?? document;
    const win = doc.defaultView;
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const deadline = t0 + (opts.deadlineMs ?? 1500);
    const active = deepActive(doc);
    const v = V();
    let count = 0;
    let truncated = null;
    let focusedRef = null;
    let lateModal = null;
    const { owns, owned } = ownership(doc);
    const seen = new Set();

    // every showModal() dialog matches :modal and the lower ones are inert behind the top one, which the hit test at the
    // viewport centre finds through its ::backdrop, shadow roots included; document order is the fallback
    function topModal(fallback) {
      let hit = doc.elementFromPoint(vw / 2, vh / 2);
      for (let sr; hit && (sr = shadowOf(hit)); ) {
        const inner = sr.elementFromPoint(vw / 2, vh / 2);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      for (let p = hit; p; p = p.parentElement ?? p.getRootNode?.()?.host) if (p.localName === "dialog" && p.matches(":modal")) return p;
      return fallback;
    }
    const lightModals = opts.root ? [] : doc.querySelectorAll("dialog:modal");
    let modal = lightModals.length ? topModal(lightModals[lightModals.length - 1]) : null;

    function inertUp(el) {
      for (let p = el; p; p = p.parentElement ?? p.getRootNode?.()?.host) if (p.inert) return true;
      return false;
    }
    function inModal(el) {
      for (let p = el; p; p = p.parentElement ?? p.getRootNode?.()?.host) if (p === modal) return true;
      return false;
    }

    function inViewport(rc) {
      return rc.right > 0 && rc.bottom > 0 && rc.left < vw && rc.top < vh && (rc.width > 0 || rc.height > 0) ? 1 : 0;
    }

    // everything about the element except its children, so refs are issued in document order
    function describeNode(el, r, nm, cs, ctx, vp) {
      const tag = el.localName;
      const n = { k: "el", role: r };
      if (nm) n.name = nm;
      const ia = interactivity(el, r, cs, ctx.cursor);
      if (ia) n.ia = ia;
      n.vp = vp;
      const st = states(el, r, ctx.disabled);
      if (el === active) st.focused = true;
      if (Object.keys(st).length) n.st = st;
      if (opts.desc && r !== "generic") {
        const d = cap(description(el), 160);
        if (d && d !== nm) n.desc = d;
      }
      if (opts.tokens) {
        const t = tokens(el);
        if (t) n.at = t;
      }
      if (tag === "a" && el.hasAttribute("href")) n.href = el.href;
      const red = sensitive(el);
      if (red) n.red = 1;
      if (tag === "input") {
        const t = inputType(el);
        if (!["text", "checkbox", "radio", "submit", "button", "reset", "hidden", "range", "number", "search", "image"].includes(t)) n.type = t;
        if (!red && !["checkbox", "radio", "submit", "button", "reset", "image", "file"].includes(t)) n.val = cap(el.value ?? "", 80);
      } else if (tag === "textarea") {
        if (!red) n.val = cap(el.value ?? "", 80);
      } else if (tag === "select") {
        const sel = el.selectedOptions?.[0];
        if (!red && sel) n.val = cap(clean(sel.text), 80);
      } else if (VALUED.has(r)) {
        const val = attr(el, "aria-valuetext") ?? attr(el, "aria-valuenow") ?? (el.value != null ? String(el.value) : null);
        if (val !== null) n.val = cap(clean(val), 80);
      }
      const ph = attr(el, "placeholder");
      if (ph && (tag === "input" || tag === "textarea")) n.ph = cap(clean(ph), 80);
      if (ia && !nm) {
        const h = hint(el);
        if (h) n.hint = h;
      }
      if (/(auto|scroll)/.test(cs.overflowY + cs.overflowX) && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) n.scroll = 1;
      if (r === "generic" && !cs.display.startsWith("inline") && cs.display !== "contents") n.blk = 1;
      if (ITEMS.has(r)) {
        const ss = Number(attr(el, "aria-setsize"));
        if (ss > 0) n.ss = ss;
      }
      if (!ffa.shape?.isGeneric(n) && r !== "none" && r !== "presentation") {
        n.n = registry.assign(el, r, nm);
        if (st.focused) focusedRef = n.n;
      }
      return n;
    }

    function visit(node, ctx, viaOwner = false) {
      if (truncated) return [];
      if ((++count & 511) === 0 && performance.now() > deadline) {
        truncated = "time";
        return [];
      }
      if (node.nodeType === 3) {
        const text = clean(node.nodeValue);
        return text && ctx.rendered && (ctx.vp || !opts.viewport) ? [{ k: "text", text: cap(text, 400), vp: ctx.vp }] : [];
      }
      if (node.nodeType !== 1) return [];
      const el = node;
      const tag = el.localName;
      if (SKIP.has(tag)) return [];
      if (owned.has(el) && !viaOwner) return [];
      if (seen.has(el)) return [];
      if (viaOwner) seen.add(el);
      // an owned element is visited from its owner, so the inert ancestor or the modal boundary that prunes it is not on the path
      if (el.inert || (viaOwner && (inertUp(el) || (modal && !inModal(el))))) return [];
      const cs = win.getComputedStyle(el);
      if (!cs || cs.display === "none") return [];
      const contents = cs.display === "contents";
      // display:contents has no box, so checkVisibility() is false although its children render
      if (!contents && el.checkVisibility && !el.checkVisibility()) return [];
      const rc = el.getBoundingClientRect();
      const empty = rc.width === 0 && rc.height === 0;
      const ariaHidden = ctx.ariaHidden || attr(el, "aria-hidden") === "true";
      // aria-hidden content is kept only when a sighted user sees it, and not inside a named element whose name covers it
      if (ariaHidden && ((empty && !contents) || ctx.named)) return [];
      const rendered = cs.visibility === "visible";
      const vp = contents ? ctx.vp : inViewport(rc);
      if (!modal && tag === "dialog" && el.open && el.matches(":modal")) lateModal ??= el;

      if (tag === "iframe" || tag === "frame") {
        if (!el.clientWidth || !el.clientHeight || !rendered || (opts.viewport && !vp)) return [];
        let frameId = null;
        try {
          frameId = globalThis.browser?.runtime?.getFrameId(el) ?? null;
        } catch {}
        const nm = describe(el).name;
        const f = { k: "frame", role: "iframe", n: registry.assign(el, "iframe", nm), ia: 1, vp, frameId, fbox: [rc.left + el.clientLeft, rc.top + el.clientTop, el.clientWidth, el.clientHeight] };
        if (nm) f.name = nm;
        if (el === active) {
          f.st = { focused: true };
          focusedRef = f.n;
        }
        return [f];
      }

      let r = role(el);
      if (r === null) return [];
      if (TEXT_LEVEL.has(r)) r = "generic";
      // an unlabelled svg is decoration (Playwright maps every svg to img)
      if (tag === "svg" && r === "img" && svgRole(el) === "none" && !el.hasAttribute("aria-labelledby")) r = "none";
      // Playwright leaves summary without a role; for an agent it is the disclosure button
      const summary = tag === "summary" && r === "generic";
      if (summary) r = "button";
      const nameOf = () => {
        const nm = r === "generic" && !el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby") && !el.hasAttribute("title") ? "" : name(el, r);
        return summary && !nm ? cap(clean(textOf(el)), 100) : nm;
      };
      // viewport scope drops an off-screen element unless a descendant is on screen, so its name and states wait for that
      const lazy = opts.viewport && !vp && el !== active;
      const nm = lazy ? "" : nameOf();
      const disabled = ctx.disabled || (!v && attr(el, "aria-disabled") === "true");
      // content-visibility:hidden (also hidden=until-found) skips its contents, so its own text is not rendered either
      const kidCtx = { rendered: rendered && cs.contentVisibility !== "hidden", vp, ariaHidden, disabled, cursor: cs.cursor, named: ctx.named || (!!nm && NAME_FROM_CONTENT.has(r)) };
      let n = rendered && !lazy ? describeNode(el, r, nm, cs, ctx, vp) : null;
      let kids = [];
      // a closed details renders only its first summary; its other text children have no element for checkVisibility to prune
      const shown = tag === "details" && !el.open ? [...el.children].filter((c) => c.localName === "summary").slice(0, 1) : childrenOf(el);
      if (!LEAF.has(tag)) for (const c of shown) kids.push(...visit(c, kidCtx));
      for (const o of owns.get(el) ?? []) kids.push(...visit(o, kidCtx, true));
      if (lazy && rendered && kids.length) n = describeNode(el, r, nameOf(), cs, ctx, vp);
      if (!n) return kids;
      if (tag === "select") {
        n.opts = el.options.length;
        if (!n.red && el.options.length <= 10)
          kids = [...el.options].map((o) => {
            const on = { k: "el", role: "option", name: cap(clean(o.text), 100), inSelect: 1, ia: 1, vp };
            if (o.selected) on.st = { selected: true };
            if (o.hasAttribute("value")) on.val = o.value;
            return on;
          });
      }
      if (SET_CONTAINERS.has(r) || n.scroll) {
        const s = itemStats(kids);
        const total = Number(attr(el, "aria-rowcount")) > 0 ? Number(attr(el, "aria-rowcount")) : s.setsize;
        if (total > s.count) n.rows = total;
      }
      if (kids.length) n.kids = kids;
      return [n];
    }

    const ctx0 = { rendered: true, vp: 1, ariaHidden: false, disabled: false, cursor: null, named: false };
    function walk() {
      const start = opts.root ?? modal ?? doc.body ?? doc.documentElement;
      const list = opts.root || modal ? [start] : [...childrenOf(start)];
      const out = [];
      for (const c of list) out.push(...visit(c, ctx0));
      return out;
    }

    v?.beginAriaCaches?.();
    let nodes;
    try {
      nodes = walk();
      // a modal dialog inside a shadow root is invisible to querySelector; it is found during the walk instead
      if (lateModal && !truncated) {
        modal = topModal(lateModal);
        focusedRef = null;
        seen.clear();
        nodes = walk();
      }
    } finally {
      v?.endAriaCaches?.();
    }

    const crumbs = [];
    if (opts.root) {
      for (let p = opts.root.parentElement ?? opts.root.getRootNode()?.host; p && p !== doc.body; p = p.parentElement ?? p.getRootNode()?.host) {
        const r = role(p);
        if (ffa.shape?.CONTEXT.has(r) || r === "dialog") crumbs.unshift({ role: r, name: name(p, r) });
      }
    }

    const se = doc.scrollingElement ?? doc.documentElement;
    return {
      nodes,
      crumbs,
      page: {
        url: doc.URL,
        title: doc.title,
        vw,
        vh,
        sx: Math.round(win.scrollX),
        sy: Math.round(win.scrollY),
        sh: se?.scrollHeight ?? vh,
        focused: focusedRef,
        modal: !!modal,
      },
      meta: { ms: Math.round(performance.now() - t0), nodes: count, truncated },
    };
  }

  // what a ref records and is re-checked against; frames as the walker lists them
  function describe(el) {
    if (el.localName === "iframe" || el.localName === "frame") return { role: "iframe", name: name(el, "iframe") || cap(clean(attr(el, "name")), 100) };
    const r = role(el);
    return { role: r, name: name(el, r) };
  }

  function* deepElements(root) {
    for (const el of root.querySelectorAll("*")) {
      yield el;
      const sr = shadowOf(el);
      if (sr) yield* deepElements(sr);
    }
  }

  function findByRoleName(r, nm, doc = document) {
    const out = [];
    const v = V();
    v?.beginAriaCaches?.();
    try {
      for (const el of deepElements(doc)) {
        const fr = el.localName === "iframe" || el.localName === "frame";
        if (fr ? r === "iframe" && describe(el).name === nm : role(el) === r && name(el, r) === nm) {
          out.push(el);
          if (out.length > 1) break;
        }
      }
    } finally {
      v?.endAriaCaches?.();
    }
    return out;
  }

  function container(el) {
    for (let p = el.parentElement ?? el.getRootNode?.()?.host; p; p = p.parentElement ?? p.getRootNode?.()?.host) {
      const r = role(p);
      if (RECYCLERS.has(r)) return r;
    }
    return null;
  }

  // oracle probe (TEST-PLAN §4.4): raw role and name, without the text-level collapse read_page applies
  function probe(selector, doc = document) {
    const el = doc.querySelector(selector);
    if (!el) return null;
    const r = role(el);
    return { role: r, name: name(el, r) };
  }

  ffa.ax = { collect, role, name, describe, findByRoleName, container, deepActive, protectionClass, sensitive, shadowOf, probe };
})();
