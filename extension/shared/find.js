(() => {
  const ffa = (globalThis.__ffa ??= {});

  const THRESHOLD = 0.35;
  const COVER = 0.6;
  const W = { name: 3, ph: 2.5, val: 2.5, desc: 1.5, hint: 1.5, text: 1.5, ctx: 1, at: 1, role: 1 };
  const FIELD_LABEL = { name: "name", ph: "placeholder", val: "value", desc: "description", hint: "hint", text: "text", ctx: "context", at: "attribute", role: "role" };

  const TEXTY = ["textbox", "searchbox", "combobox"];
  const BUTTON = ["button"];
  const LINK = ["link"];
  const DROPDOWN = ["combobox", "listbox"];
  const IMG = ["img"];
  const ICON = ["img", "button", "link"];
  const ROLE_WORDS = {
    button: BUTTON, buttons: BUTTON, btn: BUTTON, przycisk: BUTTON, przycisku: BUTTON, przyciski: BUTTON, guzik: BUTTON,
    link: LINK, links: LINK, hyperlink: LINK, linku: LINK, odnosnik: LINK, odnosnika: LINK, lacze: LINK,
    field: TEXTY, input: TEXTY, box: TEXTY, textbox: ["textbox"], textarea: ["textbox"], searchbox: ["searchbox"],
    pole: TEXTY, pola: TEXTY, polu: TEXTY,
    dropdown: DROPDOWN, select: DROPDOWN, combobox: ["combobox"], listbox: ["listbox"], picker: DROPDOWN,
    lista: ["combobox", "listbox", "list"], liste: ["combobox", "listbox", "list"], listy: ["combobox", "listbox", "list"],
    list: ["list", "listbox"],
    checkbox: ["checkbox", "switch"], zaznacz: ["checkbox", "switch"], toggle: ["switch", "checkbox", "button"], switch: ["switch"],
    radio: ["radio"],
    tab: ["tab"], tabs: ["tab"], zakladka: ["tab"], zakladke: ["tab"], zakladki: ["tab"],
    menu: ["menu", "menubar", "menuitem"], menuitem: ["menuitem", "menuitemcheckbox", "menuitemradio"],
    image: IMG, img: IMG, picture: IMG, photo: IMG, obraz: IMG, obrazek: IMG, zdjecie: IMG,
    icon: ICON, ikona: ICON, ikone: ICON, ikonka: ICON, ikonke: ICON,
    heading: ["heading"],
    dialog: ["dialog", "alertdialog"], modal: ["dialog", "alertdialog"], popup: ["dialog", "alertdialog", "menu"],
    slider: ["slider"], suwak: ["slider"], option: ["option"], table: ["table", "grid"], tabela: ["table", "grid"],
  };

  // applied to folded text before tokenising, both to queries and to page strings
  const PHRASES = [
    [/\b(sign|log)[\s-]?(in|on|out|up)\b/g, "$1$2"],
    [/\be[\s-]mail\b/g, "email"],
    [/\bcheck[\s-]box\b/g, "checkbox"],
    [/\bdrop[\s-]?down\b/g, "dropdown"],
    [/\bmenu item\b/g, "menuitem"],
    [/\btext[\s-]?(box|field|input|area)\b/g, "textbox"],
    [/\bpole wyboru\b/g, "checkbox"],
    [/\blist[ay] rozwijan\w*/g, "dropdown"],
  ];

  const STOP = new Set(
    (
      "the a an of on in to for with at by and or is it its this that these me my your please click press tap hit choose " +
      "find locate where which one element elements item named called labeled labelled says saying text that's " +
      "w we na do z ze i oraz o dla po przy pod nad od ten ta to tym tego ktory ktora ktore kliknij nacisnij wcisnij " +
      "napis napisem nazwie nazwa tekstem etykieta etykieta tekstowe tekstowym tekstowego"
    ).split(" "),
  );

  const ORD_EN = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, last: -1 };
  const ORD_PL = { pierwsz: 1, drug: 2, trzec: 3, czwart: 4, piat: 5, szost: 6, siodm: 7, osm: 8, dziewiat: 9, dziesiat: 10, ostatn: -1 };
  const ORD_PL_RE = new RegExp(`^(${Object.keys(ORD_PL).join("|")})(y|a|e|i|ia|ie|ego|ej|ym|im|iego|iej|ich)$`);

  const SYNONYMS = [
    "login signin logon zaloguj logowanie",
    "signup register registration zarejestruj rejestracja",
    "logout signout wyloguj",
    "search find szukaj wyszukaj wyszukiwanie wyszukiwarka",
    "cart basket bag koszyk",
    "close dismiss zamknij",
    "delete remove trash usun",
    "edit modify edytuj zmien",
    "settings preferences ustawienia",
    "menu hamburger",
    "submit send wyslij zatwierdz",
    "next continue dalej nastepny nastepna",
    "previous prev back wstecz poprzedni poprzednia",
    "password haslo",
    "accept agree allow akceptuj zgadzam",
    "reject decline odrzuc",
    "buy purchase kup",
    "home start glowna",
    "help pomoc",
    "contact kontakt",
    "save zapisz",
    "cancel anuluj",
  ].map((g) => g.split(" "));

  const CTX_WORDS = {
    banner: "header banner naglowek",
    contentinfo: "footer stopka",
    navigation: "nav navigation nawigacja",
    main: "main",
    complementary: "sidebar aside",
    search: "search",
    dialog: "dialog modal popup okno",
    alertdialog: "dialog modal popup okno alert",
  };
  const CONTAINERS = new Set(["banner", "main", "navigation", "contentinfo", "complementary", "region", "search", "form", "dialog", "alertdialog", "group", "radiogroup", "toolbar", "tabpanel", "menu", "menubar"]);
  const KEEP_ROLES = new Set(["heading", "img", "banner", "main", "navigation", "contentinfo", "complementary", "region", "search", "form", "dialog", "alertdialog"]);

  const FOLD_MAP = { ł: "l", đ: "d", ø: "o", ß: "ss", æ: "ae", œ: "oe" };
  function fold(s) {
    let t = String(s ?? "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .replace(/[łđøßæœ]/g, (c) => FOLD_MAP[c]);
    for (const [re, to] of PHRASES) t = t.replace(re, to);
    return t;
  }
  const tokens = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const attrTokens = (s) => tokens(String(s ?? "").replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2"));

  const grams = new Map();
  function trigrams(t) {
    let g = grams.get(t);
    if (!g) {
      const p = ` ${t} `;
      g = [];
      for (let i = 0; i + 3 <= p.length; i++) g.push(p.slice(i, i + 3));
      if (grams.size > 5000) grams.clear();
      grams.set(t, g);
    }
    return g;
  }
  function dice(a, b) {
    const A = trigrams(a);
    const B = new Map();
    for (const g of trigrams(b)) B.set(g, (B.get(g) ?? 0) + 1);
    let hit = 0;
    for (const g of A) {
      const c = B.get(g);
      if (c) {
        hit++;
        B.set(g, c - 1);
      }
    }
    return (2 * hit) / (A.length + trigrams(b).length);
  }

  // shared prefix also covers Polish inflection (koszyk/koszyka, wyszukaj/wyszukiwania)
  function stemMatch(a, b) {
    const s = Math.min(a.length, b.length);
    if (s < 3) return false;
    if (a.startsWith(b) || b.startsWith(a)) return true;
    let p = 0;
    while (p < s && a[p] === b[p]) p++;
    return p >= 4 && p >= 0.75 * s;
  }

  function sim(a, b) {
    if (a === b) return 1;
    // a token with a digit is an id, price or date: a near number is a different thing
    if (/\d/.test(a) || /\d/.test(b)) return 0;
    if (stemMatch(a, b)) return 0.8;
    if (Math.min(a.length, b.length) >= 3 && dice(a, b) >= 0.6) return 0.5;
    return 0;
  }

  function synonyms(t) {
    const out = new Set();
    for (const g of SYNONYMS) if (g.some((m) => m === t || (t.length >= 5 && stemMatch(m, t)))) for (const m of g) if (m !== t) out.add(m);
    return [...out];
  }

  function ordinal(t) {
    if (t in ORD_EN) return ORD_EN[t];
    const m = /^(\d{1,2})(st|nd|rd|th)$/.exec(t) ?? ORD_PL_RE.exec(t);
    if (!m) return null;
    return m[1] in ORD_PL ? ORD_PL[m[1]] : Number(m[1]) || null;
  }

  function parseQuery(query) {
    const content = [];
    const roleWords = [];
    let ord = null;
    let ordWord = null;
    for (const t of tokens(query)) {
      const o = ordinal(t);
      if (o !== null && ord === null) {
        ord = o;
        ordWord = t;
        continue;
      }
      if (STOP.has(t)) continue;
      if (ROLE_WORDS[t]) {
        roleWords.push(t);
        continue;
      }
      content.push({ t, alts: synonyms(t) });
    }
    // "menu button": with only role words, one is the role and the rest describe it, so all are scored as text too
    if (!content.length && roleWords.length > 1) for (const t of roleWords) content.push({ t, alts: synonyms(t) });
    return { content, roleWords, ord, ordWord };
  }

  const textOf = (n) =>
    (n.kids ?? [])
      .filter((k) => k.k === "text")
      .map((k) => k.text)
      .join(" ")
      .slice(0, 200);

  function rowLabel(row) {
    const cell = (row.kids ?? []).find((k) => k.k === "el");
    return cell ? cell.name || textOf(cell) : "";
  }

  // nodes: RawNode tree of one frame (AX-TREE.md §2); frame: ref_fK ordinal or null for the top frame.
  // Optional n.at (attribute text: id, name, data-testid, aria-*, class, type) feeds the attribute field.
  // A composed frame node may carry fk; its kids then use ref_f<fk>_N.
  function candidates(nodes, { frame = null, start = 0 } = {}) {
    const out = [];
    let order = start;
    let heading = "";

    function visit(n, frameK, stack, row) {
      if (n.k === "text") return;
      const here = order++;
      const ctxRole = CONTAINERS.has(n.role) && (n.name || CTX_WORDS[n.role]) ? n : null;
      if (n.n) {
        const name = n.name ?? "";
        const keep = n.ia > 0 || KEEP_ROLES.has(n.role) || name;
        if (keep) {
          const inner = stack.at(-1);
          const ctxParts = [heading, row];
          for (const c of stack) ctxParts.push(c.name ?? "", CTX_WORDS[c.role] ?? "");
          const text = name ? "" : textOf(n);
          const fields = [
            ["name", tokens(name), name],
            ["ph", tokens(n.ph), n.ph],
            ["val", n.red ? [] : tokens(n.val), n.val],
            ["desc", tokens(n.desc), n.desc],
            ["hint", attrTokens(n.hint), n.hint, name ? W.hint : W.name],
            ["text", tokens(text), text],
            ["ctx", tokens(ctxParts.join(" ")), ctxParts.filter(Boolean).join(", ")],
            ["at", attrTokens(`${n.at ?? ""} ${n.type ?? ""} ${hrefPath(n.href)}`), n.at ?? n.type ?? n.href],
            ["role", attrTokens(n.role), n.role],
          ].filter((f) => f[1].length);
          out.push({
            ref: R().format(n.n, n.fk ?? frameK),
            order: here,
            role: n.role,
            name,
            type: n.type,
            hint: n.hint,
            ia: n.ia ?? 0,
            vp: n.vp ?? 0,
            disabled: !!n.st?.disabled,
            label: name ? tokens(name) : attrTokens(n.hint),
            fields,
            inRole: inner?.role ?? "",
            inName: inner?.name ?? "",
            heading: n.role === "heading" ? "" : heading,
            row,
          });
        }
      }
      if (n.role === "heading" && n.name) heading = n.name;
      const kidFrame = n.k === "frame" && n.fk ? n.fk : frameK;
      const kidStack = ctxRole ? [...stack, ctxRole] : stack;
      const kidRow = n.role === "row" ? rowLabel(n) : row;
      const modal = n.role === "dialog" || n.role === "alertdialog";
      const saved = heading;
      if (modal) heading = "";
      for (const k of n.kids ?? []) visit(k, kidFrame, kidStack, kidRow);
      if (modal) heading = saved;
    }
    for (const n of nodes) visit(n, frame, [], "");
    return out;
  }

  function hrefPath(href) {
    if (!href) return "";
    try {
      const u = new URL(href);
      return u.protocol === "javascript:" || u.protocol === "data:" ? "" : u.pathname + " " + u.hash;
    } catch {
      return "";
    }
  }

  function scoreOne(q, c, explicitRole) {
    let sum = 0;
    let best = null;
    let covered = 0;
    for (const { t, alts } of q.content) {
      let top = 0;
      let field = null;
      for (const f of c.fields) {
        const w = f[3] ?? W[f[0]];
        if (w <= top) continue;
        for (const u of f[1]) {
          let v = w * sim(t, u);
          if (v < w) for (const a of alts) v = Math.max(v, w * 0.9 * sim(a, u));
          if (v > top) {
            top = v;
            field = f;
            if (v === w) break;
          }
        }
      }
      sum += top;
      if (top > 0) covered++;
      if (field && (!best || top > best.v)) best = { v: top, f: field };
    }
    const roleHit =
      q.roleWords.some((w) => (ROLE_WORDS[w] === ICON ? c.hint || c.role === "img" : ROLE_WORDS[w].includes(c.role)) || c.label.includes(w)) ||
      (!!explicitRole && !q.content.length && !q.roleWords.length);
    const lexical = q.content.length ? sum / q.content.length : roleHit ? 1 : 0;
    let precision = 0;
    if (lexical > 0 && c.label.length && q.content.length) {
      const hit = c.label.filter((u) => q.content.some(({ t, alts }) => sim(t, u) >= 0.8 || alts.some((a) => sim(a, u) >= 0.8))).length;
      precision = (0.5 * hit) / c.label.length;
    }
    // every query word found somewhere (name, heading, card context) beats the viewport bonus of a partial name match
    const cover = q.content.length > 1 && covered === q.content.length ? COVER : 0;
    const bonus = (roleHit ? 2 : 0) + (c.ia > 0 ? 0.5 : 0) + (c.vp ? 0.3 : 0) + cover - (c.disabled ? 0.5 : 0);
    const score = lexical > 0 ? lexical + precision + bonus : Math.max(0, bonus) / 10;
    return { ...c, lexical, roleHit, score, matched: best?.f ?? null };
  }

  // cands: candidates() output, possibly concatenated across frames; opts: {role}
  function rank(query, cands, { role } = {}) {
    const q = parseQuery(query);
    const pool = role ? cands.filter((c) => c.role === role) : cands;
    const ranked = pool.map((c) => scoreOne(q, c, role)).sort((a, b) => b.score - a.score || a.order - b.order);
    return { q, ranked };
  }

  const R = () => ffa.refs;
  const quote = (s, max = 80) => ffa.sanitize.quote(s, max);

  function line(c) {
    let l = `- ${c.ref}: ${c.role}`;
    if (c.name) l += " " + quote(c.name, 100);
    if (c.type) l += ` (${quote(c.type, 20).slice(1, -1)})`;
    if (!c.name && c.hint) l += ` [hint=${quote(c.hint, 30).slice(1, -1)}]`;
    if (c.disabled) l += " [disabled]";
    if (c.matched && c.lexical > 0) l += ` - matched ${FIELD_LABEL[c.matched[0]]} ${quote(c.matched[2] ?? "", 60)}`;
    else if (c.roleHit) l += " - matched role";
    const where = [
      c.inRole && "in: " + c.inRole + (c.inName ? " " + quote(c.inName, 40) : ""),
      c.row && "row " + quote(c.row, 40),
      c.heading && "under heading " + quote(c.heading, 40),
    ].filter(Boolean);
    if (where.length) l += "; " + where.join(", ");
    return l;
  }

  const ORD_NAME = (o) => (o === -1 ? "last" : o + (o % 10 === 1 && o !== 11 ? "st" : o % 10 === 2 && o !== 12 ? "nd" : o % 10 === 3 && o !== 13 ? "rd" : "th"));

  const PARTIAL =
    "[note: the page is too large, so only its first part was searched and a better match may exist further down; scroll there or use read_page with ref_id to focus]";

  // returns {ok:true, text, matches} or {ok:false, error:{code:"find_no_match", message}}
  // truncated: the snapshot stopped early, so only a match on every word of the name counts as confident
  function find(query, cands, { role, limit = 20, truncated = false } = {}) {
    limit = Math.max(1, Math.min(20, Number.isInteger(limit) ? limit : 20));
    const { q, ranked } = rank(query, cands, { role });
    let matches = ranked.filter((c) => c.lexical >= THRESHOLD);
    if (!matches.length || (truncated && matches[0].lexical < W.name)) {
      const closest = ranked.slice(0, 5).map(line);
      let message = `No confident match for ${quote(query, 200)}; closest:\n` + (closest.length ? closest.join("\n") : "(no candidate elements on this page)");
      if (truncated) message += "\n" + PARTIAL;
      return { ok: false, error: { code: "find_no_match", message } };
    }
    const top = matches[0];
    const ties = matches.filter((c) => Math.abs(c.lexical - top.lexical) <= 0.05 * top.lexical && c.roleHit === top.roleHit);
    const notes = truncated ? [PARTIAL] : [];
    if (q.ord !== null) {
      const inOrder = [...ties].sort((a, b) => a.order - b.order);
      const pick = q.ord === -1 ? inOrder.at(-1) : inOrder[q.ord - 1];
      if (pick) {
        matches = [pick, ...matches.filter((c) => c !== pick)];
        notes.push(`[note: ordinal "${q.ordWord}" applied: ${ORD_NAME(q.ord)} of ${ties.length} equally matching elements in document order]`);
      } else notes.push(`[note: ordinal "${q.ordWord}" ignored: only ${ties.length} equally matching element${ties.length === 1 ? "" : "s"}]`);
    } else if (ties.length > 1) {
      notes.push(
        `[note: ${ties.length} elements match equally well (${ties.slice(0, 5).map((c) => c.ref).join(", ")}${ties.length > 5 ? ", …" : ""}); pick by the "in:" context or add an ordinal such as "second"]`,
      );
    }
    const shown = matches.slice(0, limit);
    let text = `Found ${matches.length} matching element${matches.length === 1 ? "" : "s"}`;
    if (matches.length > limit) text += ` (showing first ${limit}, use a more specific query to narrow results)`;
    text += "\n\n" + shown.map(line).join("\n");
    if (notes.length) text += "\n\n" + notes.join("\n");
    return { ok: true, text, matches: shown.map((c) => ({ ref: c.ref, score: Math.round(c.score * 1000) / 1000 })) };
  }

  ffa.find = { find, rank, candidates, parseQuery, tokens, fold, sim, THRESHOLD };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.find;
