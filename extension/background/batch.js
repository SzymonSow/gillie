(() => {
  const ffa = (globalThis.__ffa ??= {});
  const err = (...a) => ffa.dispatch.err(...a);
  const SUFFIX = "\n\nTab Context:";

  let toolsP = null;
  const tools = () =>
    (toolsP ??= fetch(browser.runtime.getURL("tools.json"))
      .then((r) => r.json())
      .then((j) => new Map(j.tools.map((t) => [t.name, t]))));

  // each item keeps its standalone path (policy, queue, deadline); one Tab Context suffix closes the whole batch
  const bare = (r) => ({
    ...r,
    content: (r?.content ?? []).map((c) => {
      const i = c?.type === "text" ? c.text.lastIndexOf(SUFFIX) : -1;
      return i < 0 ? c : { ...c, text: c.text.slice(0, i) };
    }),
  });

  async function browserBatch(ctx) {
    const { actions } = ctx.args;
    const v = ffa.batch.validate(actions, await tools());
    if (!v.ok) throw err(v.error.code, v.error.message);
    // TOOLS.md browser_batch: coordinates refer to the screenshot taken before the batch
    const frame = v.tabId == null ? null : ffa.capture.frameOf(v.tabId);
    // the dispatcher answers an abort (batch deadline, cancel, disconnect) at once; it still names the item and what completed
    const state = {};
    ctx.onAbort((f) => (state.i == null ? f : ffa.batch.failure(actions, state.i, f.error, state.content)));
    const r = await ffa.batch.run(actions, {
      state,
      check: () => ctx.check(),
      exec: async (it, i, last) => {
        // INPUT.md §4 item 8: effect detection only on the last item
        const sub = Object.create(ctx, {
          tool: { value: it.name },
          args: { value: it.input ?? {} },
          effect: { value: last },
          frame: { value: frame },
          t0: { value: performance.now() },
        });
        return bare(await (ffa.handlers[it.name] ?? ffa.handlers.__page)(sub));
      },
    });
    if (!r.ok) throw err(r.error.code, r.error.message);
    const out = { content: r.content };
    return v.tabId == null ? out : ffa.sessions.withContext(ctx.session, v.tabId, out);
  }

  ffa.handlers = Object.assign(ffa.handlers ?? {}, { browser_batch: browserBatch });
})();
