(() => {
  const ffa = (globalThis.__ffa ??= {});
  const BACKOFF_MS = [100, 300, 1000, 2000, 5000, 10000, 30000];
  const STABLE_MS = 5000;

  function createPort({ connect, hello, onFrame, onDown = () => {}, onRetry = () => {}, onUp = () => {}, log = console }) {
    let port = null;
    let attempt = 0;
    let timer = null;
    // a missing companion fails every attempt; warn once per outage, not per retry
    let outage = false;
    const assembler = ffa.chunks.createAssembler();

    // from: the backoff step an earlier event-page life reached, so a restart neither resets the backoff nor warns again
    function start(from = 0) {
      if (from > 0) outage = true;
      attempt = Math.max(attempt, from);
      if (port || timer !== null) return;
      open();
    }

    function open() {
      timer = null;
      let p;
      try {
        p = connect();
      } catch (e) {
        log.error("Gillie: connectNative threw", e);
        return retry();
      }
      port = p;
      // prior art reset the backoff on connect, so a host that dies right after start was respawned in a tight loop
      setTimeout(() => {
        if (port !== p) return;
        attempt = 0;
        outage = false;
        onUp();
      }, STABLE_MS);
      p.onDisconnect.addListener(() => down(p));
      p.onMessage.addListener((m) => receive(p, m));
      Promise.resolve()
        .then(hello)
        .then(
          (msg) => port === p && send(msg),
          (e) => {
            log.error("Gillie: building hello failed", e);
            if (port !== p) return;
            p.disconnect();
            down(p);
          },
        );
    }

    function down(p) {
      if (port !== p) return;
      port = null;
      assembler.clear();
      onDown(p.error);
      if (!outage) log.warn("Gillie: native companion not connected, retrying with backoff:", p.error?.message ?? "disconnected");
      outage = true;
      retry();
    }

    function retry() {
      const delay = BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)];
      timer = setTimeout(open, delay);
      onRetry(delay, attempt);
    }

    function receive(p, m) {
      if (port !== p) return;
      if (m?.type === "chunk") {
        try {
          const bytes = assembler.push(m);
          if (!bytes) return;
          m = ffa.chunks.decode(bytes);
        } catch (e) {
          log.error("Gillie: dropped chunked frame:", e.message);
          return;
        }
      }
      if (m?.type === "ping") {
        send({ type: "pong", nonce: m.nonce });
        return;
      }
      onFrame(m);
    }

    function send(msg) {
      if (!port) return false;
      try {
        port.postMessage(msg);
        return true;
      } catch (e) {
        log.error("Gillie: postMessage failed", e);
        return false;
      }
    }

    return { start, send, get connected() { return port !== null; } };
  }

  ffa.port = { createPort, BACKOFF_MS, STABLE_MS };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.port;
