(() => {
  const ffa = (globalThis.__ffa ??= {});

  const NAMED = {};
  const def = (names, key, code, keyCode) => {
    for (const n of names) NAMED[n.toLowerCase()] = { key, code, keyCode };
  };
  def(["Return", "Enter", "KP_Enter"], "Enter", "Enter", 13);
  def(["Tab"], "Tab", "Tab", 9);
  def(["BackSpace", "Backspace"], "Backspace", "Backspace", 8);
  def(["Delete", "Del"], "Delete", "Delete", 46);
  def(["Escape", "Esc"], "Escape", "Escape", 27);
  def(["space", "Space"], " ", "Space", 32);
  def(["Up", "ArrowUp"], "ArrowUp", "ArrowUp", 38);
  def(["Down", "ArrowDown"], "ArrowDown", "ArrowDown", 40);
  def(["Left", "ArrowLeft"], "ArrowLeft", "ArrowLeft", 37);
  def(["Right", "ArrowRight"], "ArrowRight", "ArrowRight", 39);
  def(["Home"], "Home", "Home", 36);
  def(["End"], "End", "End", 35);
  def(["Page_Up", "PageUp", "Prior"], "PageUp", "PageUp", 33);
  def(["Page_Down", "PageDown", "Next"], "PageDown", "PageDown", 34);
  def(["Insert"], "Insert", "Insert", 45);
  for (let i = 1; i <= 12; i++) def([`F${i}`], `F${i}`, `F${i}`, 111 + i);

  // Gecko keyCodes for US-layout punctuation
  const PUNCT = {
    "-": ["Minus", 173],
    "=": ["Equal", 61],
    "+": ["Equal", 61],
    ",": ["Comma", 188],
    ".": ["Period", 190],
    "/": ["Slash", 191],
    ";": ["Semicolon", 59],
    "'": ["Quote", 222],
    "`": ["Backquote", 192],
    "[": ["BracketLeft", 219],
    "]": ["BracketRight", 221],
    "\\": ["Backslash", 220],
  };
  const PUNCT_NAMES = {
    minus: "-",
    equal: "=",
    plus: "+",
    comma: ",",
    period: ".",
    slash: "/",
    semicolon: ";",
    apostrophe: "'",
    grave: "`",
    bracketleft: "[",
    bracketright: "]",
    backslash: "\\",
  };

  const MODS = {
    ctrl: "ctrl",
    control: "ctrl",
    shift: "shift",
    alt: "alt",
    option: "alt",
    meta: "meta",
    super: "meta",
    win: "meta",
    windows: "meta",
    cmd: "cmd",
    command: "cmd",
  };

  function charKey(ch) {
    if (/^[a-z]$/i.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0) };
    if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0) };
    const p = PUNCT[ch];
    if (p) return { key: ch, code: p[0], keyCode: p[1] };
    return { key: ch, code: "", keyCode: 0 };
  }

  const MOD_KEYS = {
    ctrl: { key: "Control", code: "ControlLeft", keyCode: 17 },
    shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
    alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
    meta: { key: "Meta", code: "MetaLeft", keyCode: 224 },
  };

  // cmd is the platform accelerator: Meta on macOS, Ctrl elsewhere
  function parseModifiers(str, { mac = false } = {}) {
    const mods = { ctrl: false, shift: false, alt: false, meta: false };
    if (!str) return mods;
    for (const raw of String(str).split("+")) {
      const m = MODS[raw.trim().toLowerCase()];
      if (!m) throw new Error(`Unknown modifier "${raw}"`);
      mods[m === "cmd" ? (mac ? "meta" : "ctrl") : m] = true;
    }
    return mods;
  }

  function parseChord(chord, opts = {}) {
    if (!chord) throw new Error("Empty key");
    const parts = chord === "+" ? ["+"] : chord.endsWith("++") ? [...chord.slice(0, -2).split("+"), "+"] : chord.split("+");
    const keyName = parts.pop();
    const mods = parseModifiers(parts.join("+"), opts);
    if (!keyName) throw new Error(`Invalid key "${chord}"`);
    const lower = keyName.toLowerCase();
    let k;
    if (NAMED[lower]) k = NAMED[lower];
    else if (MODS[lower] && parts.length === 0) {
      const m = MODS[lower] === "cmd" ? (opts.mac ? "meta" : "ctrl") : MODS[lower];
      return { chord, ...MOD_KEYS[m], mods: { ...mods, [m]: true }, char: null, modifierOnly: m };
    } else if ([...keyName].length === 1) k = charKey(keyName);
    else if (PUNCT_NAMES[lower]) k = charKey(PUNCT_NAMES[lower]);
    else throw new Error(`Unknown key "${keyName}"`);
    let key = k.key;
    if (key.length === 1 && /[a-z]/i.test(key) && mods.shift) key = key.toUpperCase();
    const plain = !mods.ctrl && !mods.alt && !mods.meta;
    const char = key.length === 1 && plain ? key : null;
    return { chord, key, code: k.code, keyCode: k.keyCode, mods, char };
  }

  function parseSequence(text, opts = {}) {
    const chords = String(text ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!chords.length) throw new Error("No keys given");
    return chords.map((c) => parseChord(c, opts));
  }

  const accel = (c) => c.mods.ctrl || c.mods.meta;

  function special(c) {
    const k = c.key.toLowerCase();
    if (accel(c) && !c.mods.alt && ["=", "+", "-", "0"].includes(c.key)) return { zoom: true };
    if ((accel(c) && !c.mods.alt && k === "r") || c.key === "F5") return { reload: true, bypassCache: c.mods.shift || (c.key === "F5" && c.mods.ctrl) };
    return null;
  }

  const ARROWS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
  const NAV = new Set([...ARROWS, "Home", "End"]);

  // ctx.kind: "text" (input), "textarea", "editable", "button", "link", "checkbox", "radio", "select", "listwidget", "other"
  function defaultAction(c, ctx = {}) {
    const kind = ctx.kind ?? "other";
    const textish = kind === "text" || kind === "textarea" || kind === "editable";
    // Firefox scrolls the page for these keys with focus on a button or checkbox too (R11)
    const pageScrolls = kind === "other" || kind === "link" || kind === "button" || kind === "checkbox";
    const { alt, shift } = c.mods;
    if (alt) return null;
    if (accel(c)) {
      const k = c.key.toLowerCase();
      if (k === "a" && !shift) return "selectAll";
      if (!textish) return null;
      if (k === "z") return shift ? "redo" : "undo";
      if (k === "y" && !shift) return "redo";
      return NAV.has(c.key) ? "caret" : null;
    }
    switch (c.key) {
      case "Enter":
        // Gecko also submits from a focused checkbox or radio (HTMLInputElement::PostHandleEvent)
        if (kind === "text" || kind === "checkbox" || kind === "radio") return "submit";
        if (kind === "textarea") return "insertLineBreak";
        if (kind === "editable") return shift ? "insertLineBreak" : "insertParagraph";
        if (kind === "button" || kind === "link") return "click";
        return null;
      case "Tab":
        return shift ? "focusPrev" : "focusNext";
      case "Backspace":
        return textish ? "delete" : null;
      case "Delete":
        return textish ? "forwardDelete" : null;
      case " ":
        if (kind === "button" || kind === "checkbox" || kind === "radio") return "click";
        if (textish) return "insert";
        return kind === "other" || kind === "link" ? "scroll" : null;
      case "PageUp":
      case "PageDown":
        return pageScrolls ? "scroll" : null;
      case "Escape":
        return "cancelDialog";
    }
    if (NAV.has(c.key)) {
      if (textish) return "caret";
      if (kind === "select") return "selectMove";
      if (kind === "radio") return ARROWS.has(c.key) ? "radioMove" : null;
      return pageScrolls ? "scroll" : null;
    }
    if (c.char !== null) return textish ? "insert" : null;
    return null;
  }

  const WORD = /[\p{L}\p{N}_]/u;
  function wordLeft(v, p) {
    while (p > 0 && !WORD.test(v[p - 1])) p--;
    while (p > 0 && WORD.test(v[p - 1])) p--;
    return p;
  }
  function wordRight(v, p) {
    while (p < v.length && !WORD.test(v[p])) p++;
    while (p < v.length && WORD.test(v[p])) p++;
    return p;
  }

  // caret/selection after an arrow, Home or End in a text field; dir is selectionDirection; null when the key does not move
  function caretMove(value, start, end, dir, c, multiline = false) {
    const len = value.length;
    const anchor = dir === "backward" ? end : start;
    let p = dir === "backward" ? start : end;
    const word = accel(c);
    const shift = c.mods.shift;
    const k = c.key;
    const lineStart = (i) => value.lastIndexOf("\n", i - 1) + 1;
    const lineEnd = (i) => {
      const n = value.indexOf("\n", i);
      return n < 0 ? len : n;
    };
    if (!shift && !word && start !== end && (k === "ArrowLeft" || k === "ArrowRight")) {
      const q = k === "ArrowLeft" ? start : end;
      return { start: q, end: q, direction: "none" };
    }
    if (k === "ArrowLeft") p = word ? wordLeft(value, p) : Math.max(0, p - 1);
    else if (k === "ArrowRight") p = word ? wordRight(value, p) : Math.min(len, p + 1);
    else if (k === "Home") p = word || !multiline ? 0 : lineStart(p);
    else if (k === "End") p = word || !multiline ? len : lineEnd(p);
    else if (k === "ArrowUp" || k === "ArrowDown") {
      if (!multiline) p = k === "ArrowUp" ? 0 : len;
      else {
        const ls = lineStart(p);
        const col = p - ls;
        if (k === "ArrowUp") {
          const ps = ls === 0 ? -1 : lineStart(ls - 1);
          p = ps < 0 ? 0 : ps + Math.min(col, ls - 1 - ps);
        } else {
          const le = lineEnd(p);
          p = le === len ? len : le + 1 + Math.min(col, lineEnd(le + 1) - le - 1);
        }
      }
    } else return null;
    if (!shift || p === anchor) return { start: p, end: p, direction: "none" };
    return p < anchor ? { start: p, end: anchor, direction: "backward" } : { start: anchor, end: p, direction: "forward" };
  }

  // page scroll for a key with no focused widget: {top} | {left} deltas in px, or {to: "start"|"end"}
  function scrollFor(c, viewportH, viewportW) {
    const page = Math.round(viewportH * 0.9);
    const line = 48;
    switch (c.key) {
      case " ":
        return { top: c.mods.shift ? -page : page };
      case "PageDown":
        return { top: page };
      case "PageUp":
        return { top: -page };
      case "ArrowDown":
        return { top: line };
      case "ArrowUp":
        return { top: -line };
      case "ArrowRight":
        return { left: Math.min(line, viewportW) };
      case "ArrowLeft":
        return { left: -Math.min(line, viewportW) };
      case "Home":
        return { to: "start" };
      case "End":
        return { to: "end" };
    }
    return null;
  }

  const L1A_NAV = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
  const L1A_EDIT = new Set(["a", "c", "x", "z", "y"]);

  function l1aAllowed(c) {
    const { ctrl, alt, meta, shift } = c.mods;
    if (c.modifierOnly) return true;
    if (alt) return false;
    if (ctrl || meta) {
      if (ctrl && meta) return false;
      const k = c.key.toLowerCase();
      return L1A_EDIT.has(k) && (!shift || k === "z");
    }
    if (c.key.length === 1) return true;
    return L1A_NAV.has(c.key);
  }

  function describe(text, repeat = 1) {
    const n = String(text).trim().split(/\s+/).filter(Boolean).length;
    return `Pressed ${n} key${n === 1 ? "" : "s"}: ${String(text).trim()}${repeat > 1 ? ` (repeated ${repeat} times)` : ""}`;
  }

  ffa.keys = { parseChord, parseSequence, parseModifiers, special, defaultAction, caretMove, scrollFor, l1aAllowed, describe };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.keys;
