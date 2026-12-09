(() => {
  const ffa = (globalThis.__ffa ??= {});

  // items that need gillie mcp to do host-side work, or that pick a browser, never run inside a batch (DECISIONS)
  const SOLO = new Set(["file_upload", "list_connected_browsers", "select_browser", "switch_browser", "request_user_tab", "browser_batch"]);

  const label = (it) => (typeof it?.input?.action === "string" ? `${it.name}:${it.input.action}` : String(it?.name));

  // same rule as readonly() in src/mcp.rs; JS truthiness equals its truthy() on JSON values
  function ruleReadonly(rule, args) {
    if (typeof rule === "boolean") return rule;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return false;
    if (rule.action_in !== undefined && !(Array.isArray(rule.action_in) && typeof args.action === "string" && rule.action_in.includes(args.action)))
      return false;
    return !(Array.isArray(rule.unless) ? rule.unless : []).some((k) => typeof k === "string" && args[k]);
  }

  const solo = (name, input) =>
    SOLO.has(name) || (name === "computer" && !!input.save_to_disk) || (name === "gif_creator" && input.action === "export" && input.download !== true);

  // same checks as check_args() in src/mcp.rs: required keys present and not null, enum values allowed
  function checkArgs(schema, args) {
    const k = (schema?.required ?? []).find((k) => args[k] == null);
    if (k) return `missing required argument "${k}"`;
    for (const [key, v] of Object.entries(args)) {
      const allowed = schema?.properties?.[key]?.enum;
      if (allowed && !allowed.some((a) => JSON.stringify(a) === JSON.stringify(v))) return `${key} must be one of ${JSON.stringify(allowed)}; got ${JSON.stringify(v)}`;
    }
    return null;
  }

  // tools: Map name -> tools.json entry. Returns {ok:true, tabId} or a bad_args error naming the item; nothing has run yet.
  function validate(actions, tools) {
    const bad = (message) => ({ ok: false, error: { code: "bad_args", message: `${message}; nothing was executed` } });
    if (!Array.isArray(actions) || !actions.length) return bad("actions must be a non-empty array of {name, input}");
    let tabId = null;
    for (const [i, it] of actions.entries()) {
      if (!it || typeof it !== "object" || typeof it.name !== "string") return bad(`actions[${i}]: name must be a tool name`);
      const input = it.input ?? {};
      if (typeof input !== "object" || Array.isArray(input)) return bad(`actions[${i}] (${label(it)}): input must be an object`);
      if (solo(it.name, input)) return bad(`actions[${i}]: ${it.name} is not allowed in browser_batch; call it on its own`);
      const t = tools.get(it.name);
      if (!t) return bad(`actions[${i}]: unknown tool ${it.name}`);
      const m = checkArgs(t.inputSchema, input);
      if (m) return bad(`actions[${i}] (${label(it)}): ${m}`);
      if (!t.inputSchema?.properties?.tabId) continue;
      if (!Number.isInteger(input.tabId)) return bad(`actions[${i}] (${label(it)}): tabId is required inside browser_batch`);
      tabId ??= input.tabId;
      if (input.tabId !== tabId) return bad(`actions[${i}] (${label(it)}): all items must use the same tabId (${tabId})`);
    }
    return { ok: true, tabId };
  }

  const readonly = (actions, tools) => actions.every((it) => ruleReadonly(tools.get(it.name)?._meta?.["gillie/readonly"], it.input ?? {}));

  // TOOLS.md browser_batch error form: the failing item, its error, what completed, then the partial outputs
  function failure(actions, i, e, content) {
    const partial = content.filter((c) => c.type === "text").map((c) => c.text);
    // earlier items did run, so "not executed" would be false for the batch as a whole
    const code = i > 0 && e?.code === "not_started" ? "cancelled" : (e?.code ?? "internal");
    const message = `actions[${i}] (${label(actions[i])}) failed: ${e?.message ?? e} (${i} completed, ${actions.length - i - 1} remaining)`;
    return { ok: false, error: { code, message: [message, ...partial].join("\n\n") } };
  }

  // state.{i, content}: the running item and the outputs so far, for a failure built outside (an abort)
  async function run(actions, { exec, check = () => {}, state = {} }) {
    const content = [];
    state.content = content;
    for (const [i, it] of actions.entries()) {
      state.i = i;
      try {
        check();
        const r = await exec(it, i, i === actions.length - 1);
        const parts = r?.content ?? [];
        const texts = parts.filter((c) => c?.type === "text").map((c) => c.text);
        content.push({ type: "text", text: [`[${label(it)}]`, ...texts].join(" ") }, ...parts.filter((c) => c?.type !== "text"));
      } catch (e) {
        return { ...failure(actions, i, e, content), content };
      }
    }
    return { ok: true, content };
  }

  ffa.batch = { validate, readonly, run, failure, label, ruleReadonly, checkArgs, SOLO };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.batch;
