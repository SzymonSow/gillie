(() => {
  const ffa = (globalThis.__ffa ??= {});
  const PROBE_MS = 1000;
  const queues = new Map();

  const get = (tabId) => {
    let q = queues.get(tabId);
    if (!q) queues.set(tabId, (q = { tail: Promise.resolve(), waiters: new Set(), unresponsive: false }));
    return q;
  };

  const unresponsiveErr = (tabId) =>
    ffa.dispatch.err(
      "tab_unresponsive",
      `tab ${tabId} is not responding (a script in the page may be stuck); the call was not executed. Ask the user to reload or discard the tab, or close it with tabs_close_mcp`,
    );

  function waitTurn(q, prev, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const settle = (f, v) => {
        q.waiters.delete(fail);
        signal.removeEventListener("abort", onAbort);
        f(v);
      };
      const fail = (e) => settle(reject, e);
      const onAbort = () => fail(signal.reason);
      q.waiters.add(fail);
      signal.addEventListener("abort", onAbort);
      prev.then(() => settle(resolve));
    });
  }

  // before: runs in the call's turn but before it counts as started (the policy decision, ARCHITECTURE §7.1)
  async function run(tabId, ctx, fn, before = null) {
    const q = get(tabId);
    if (q.unresponsive) throw unresponsiveErr(tabId);
    const prev = q.tail;
    let release;
    const mine = new Promise((r) => (release = r));
    q.tail = prev.then(() => mine);
    try {
      await waitTurn(q, prev, ctx.signal);
      ctx.check();
      if (before) await before();
    } catch (e) {
      release();
      throw e;
    }
    // the slot is freed on abort too, so a call wedged in executeScript cannot hold the tab forever
    ctx.signal.addEventListener("abort", release, { once: true });
    try {
      ctx.start();
      return await fn();
    } finally {
      ctx.signal.removeEventListener("abort", release);
      release();
    }
  }

  function markUnresponsive(tabId) {
    const q = get(tabId);
    if (q.unresponsive) return;
    q.unresponsive = true;
    for (const fail of [...q.waiters]) fail(unresponsiveErr(tabId));
    probe(tabId, q);
  }

  async function probe(tabId, q) {
    while (q.unresponsive && queues.get(tabId) === q) {
      await new Promise((r) => setTimeout(r, PROBE_MS));
      const answered = await Promise.race([
        browser.scripting.executeScript({ target: { tabId }, func: () => 1 }).then(
          () => true,
          (e) => (/invalid tab id|no tab with id/i.test(e?.message) ? forget(tabId) : true),
        ),
        new Promise((r) => setTimeout(() => r(false), PROBE_MS)),
      ]);
      if (answered) q.unresponsive = false;
    }
  }

  function forget(tabId) {
    queues.delete(tabId);
    return false;
  }

  ffa.queue = {
    run,
    markUnresponsive,
    forget,
    isUnresponsive: (tabId) => !!queues.get(tabId)?.unresponsive,
    unresponsiveErr,
  };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.queue;
