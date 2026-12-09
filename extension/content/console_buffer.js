(() => {
  const ffa = (globalThis.__ffa ??= {});
  // MAIN world, document_start, agent-tab origins only (S6). Buffers only; content/main_hook.js adopts it by
  // reading __ffa.consoleBuffer.entries and setting .sink, after which entries go straight to the sink.
  if (ffa.consoleBuffer) return;
  const CAP = 1000;
  const buf = { entries: [], dropped: 0, sink: null };
  ffa.consoleBuffer = buf;

  const str = (v) => {
    try {
      if (typeof v === "string") return v;
      // Firefox's Error.stack has no message line
      if (v instanceof Error) return `${v.name}: ${v.message}\n${v.stack}`;
      const j = JSON.stringify(v);
      return j === undefined ? String(v) : j;
    } catch {
      try {
        return String(v);
      } catch {
        return "[unserializable]";
      }
    }
  };

  const push = (level, args) => {
    try {
      const e = { level, ts: Date.now(), text: args.map(str).join(" ").slice(0, 10000), source: "page" };
      if (buf.sink) return void buf.sink(e);
      if (buf.entries.push(e) > CAP) buf.entries.shift(), buf.dropped++;
    } catch {}
  };

  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    const wrapped = {
      [level](...args) {
        push(level, args);
        return orig.apply(this, args);
      },
    }[level];
    Object.defineProperty(wrapped, "toString", { value: () => Function.prototype.toString.call(orig), configurable: true });
    console[level] = wrapped;
  }
  addEventListener("error", (e) => e instanceof ErrorEvent && push("exception", [e.error ?? e.message]), true);
  addEventListener("unhandledrejection", (e) => push("exception", [e.reason]), true);
})();
