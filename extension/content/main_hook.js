(() => {
  const ffa = (globalThis.__ffa ??= {});
  // MAIN world, per agent frame via executeScript (never origin-wide, ADR-23). Everything here is page-spoofable.
  if (ffa.hook) return;
  const CAP = 1000;
  const DIALOGS_CAP = 100;

  const nameAs = (fn, orig) => {
    try {
      Object.defineProperty(fn, "toString", { value: () => Function.prototype.toString.call(orig), configurable: true });
    } catch {}
    return fn;
  };

  // console: content/console_buffer.js (document_start, S6) owns the wrappers; its ring becomes this hook's ring
  const buf = ffa.consoleBuffer;
  const caller = () => {
    try {
      for (const l of new Error().stack.split("\n")) {
        // frames of extension-injected code show as moz-extension:// or, in the MAIN world, <anonymous code>
        if (!l || l.includes("moz-extension://") || l.includes("<anonymous code>")) continue;
        return /@(.+:\d+:\d+)$/.exec(l)?.[1] ?? null;
      }
    } catch {}
    return null;
  };
  const add = (e) => {
    try {
      e.loc ??= caller();
      if (buf.entries.push(e) > CAP) buf.entries.shift(), buf.dropped++;
    } catch {}
  };
  if (buf) {
    buf.sink = add;
    addEventListener("securitypolicyviolation", (e) => add({
      level: "error", ts: Date.now(), source: "page",
      text: `Content-Security-Policy: blocked ${e.blockedURI || "inline"} (${e.violatedDirective})`,
      loc: e.sourceFile ? `${e.sourceFile}:${e.lineNumber}:${e.columnNumber}` : null,
    }), true);
  }

  // dialogs: answered synchronously from the policy the background pushed (handle_dialog), else alert → ok, confirm → false, prompt → null
  const policy = { next: null, session: null };
  const records = [];
  for (const type of ["alert", "confirm", "prompt"]) {
    const orig = window[type];
    if (typeof orig !== "function") continue;
    window[type] = nameAs({
      [type](message, value) {
        const p = policy.next ?? policy.session;
        const by = policy.next ? "next" : p ? "session" : "default";
        policy.next = null;
        // the isolated agent tells the background at once, so "next" stays one-shot even if this document goes away undrained
        if (by === "next") document.dispatchEvent(new Event("__ffa_next_used"));
        let answer = type === "confirm" ? false : type === "prompt" ? null : undefined;
        if (p && type === "confirm") answer = p.accept;
        if (p?.accept && type === "prompt") answer = p.text ?? (value === undefined ? "" : String(value));
        let text;
        try {
          text = String(message ?? "");
        } catch {
          text = "[unprintable]";
        }
        if (records.push({ type, message: text.slice(0, 1000), answer, by }) > DIALOGS_CAP) records.shift();
        return answer;
      },
    }[type], orig);
  }

  // beforeunload: handlers added after this point are tracked so force can remove them (S8); earlier ones stay invisible (S6)
  const tracked = [];
  const proto = EventTarget.prototype;
  const addOrig = proto.addEventListener;
  proto.addEventListener = nameAs({
    addEventListener(type, fn, opts) {
      if (type === "beforeunload" && this === window && fn) tracked.push([fn, opts]);
      return addOrig.call(this, type, fn, opts);
    },
  }.addEventListener, addOrig);

  ffa.hook = {
    setPolicy(p) {
      policy.next = p?.next ?? null;
      policy.session = p?.session ?? null;
    },
    drainDialogs: () => records.splice(0),
    dialogCount: () => records.length,
    removeBeforeunload() {
      const out = tracked.splice(0);
      for (const [fn, opts] of out) proto.removeEventListener.call(window, "beforeunload", fn, opts);
      return out;
    },
  };
})();
