(() => {
  const ffa = (globalThis.__ffa ??= {});

  const A = () => ffa.agent;
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const show = (s) => {
    const t = String(s);
    return t.length > 200 ? t.slice(0, 199) + "…" : t;
  };

  const TYPED = {
    number: (v) => Number.isFinite(Number(v)) && String(v).trim() !== "",
    range: (v) => Number.isFinite(Number(v)) && String(v).trim() !== "",
    date: (v) => /^\d{4,}-\d{2}-\d{2}$/.test(v),
    time: (v) => /^\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(v),
    "datetime-local": (v) => /^\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(v),
    month: (v) => /^\d{4,}-\d{2}$/.test(v),
    week: (v) => /^\d{4,}-W\d{2}$/.test(v),
    color: (v) => /^#[0-9a-fA-F]{6}$/.test(v),
  };

  const changed = (el) => {
    A().fire(el, "Event", "input", { cancelable: false });
    A().fire(el, "Event", "change", { cancelable: false });
  };

  // a click runs the browser's own toggle, which React's click-based onChange for checkboxes and radios sees
  function toggle(el, want) {
    if (el.checked !== want) {
      const r = el.getBoundingClientRect();
      ffa.actions.sequence(el, r.left + r.width / 2, r.top + r.height / 2);
    }
    if (el.checked !== want) {
      el.checked = want;
      changed(el);
    }
  }

  function setText(el, want) {
    const doc = el.ownerDocument;
    el.focus({ preventScroll: true });
    if (el.isContentEditable && el.localName !== "input" && el.localName !== "textarea") {
      doc.getSelection().selectAllChildren(el);
      doc.execCommand(want === "" ? "delete" : "insertText", false, want);
      if (el.textContent !== want) {
        el.textContent = want;
        A().fire(el, "InputEvent", "input", { inputType: "insertReplacementText", data: want, cancelable: false });
      }
      return;
    }
    try {
      el.select();
    } catch {}
    doc.execCommand(want === "" ? "delete" : "insertText", false, want);
    const fit = el.maxLength >= 0 ? want.slice(0, el.maxLength) : want;
    if (el.value !== fit) {
      el.value = fit;
      A().fire(el, "InputEvent", "input", { inputType: "insertReplacementText", data: fit, cancelable: false });
    }
    A().fire(el, "Event", "change", { cancelable: false });
  }

  // cmd: {ref, value, approved}
  function input(cmd) {
    const { fail } = A();
    if (!cmd.ref) return fail("bad_args", "ref is required");
    const r = A().resolveRef(cmd.ref);
    if (!r.ok) return r;
    const el = r.el;
    const note = r.note ? " " + r.note : "";
    const value = cmd.value;
    if (value === undefined || value === null) return fail("bad_args", "value is required");
    const prot = ffa.ax.protectionClass(el);
    if (prot !== "none" && cmd.approved !== prot)
      return fail("permission_denied", `${cmd.ref} is a protected field (${prot}); approval is required`);
    const red = ffa.ax.sensitive(el);
    const q = (v) => (red ? '"[redacted]"' : `"${show(v)}"`);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const tag = el.localName;
    const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;

    if (el.matches(":disabled")) return fail("bad_args", `${cmd.ref} is disabled`);
    if ((tag === "textarea" || (tag === "input" && type !== "checkbox" && type !== "radio")) && el.readOnly)
      return fail("bad_args", `${cmd.ref} is read-only`);

    if (tag === "select") {
      const want = String(value);
      const opts = [...el.options];
      const match =
        opts.find((o) => o.value === want) ??
        opts.find((o) => clean(o.text) === clean(want)) ??
        opts.find((o) => clean(o.text).toLowerCase() === clean(want).toLowerCase());
      if (!match) {
        const list = red ? "[redacted]" : opts.map((o) => `"${clean(o.text)}" (value: "${o.value}")`).join(", ");
        return fail("bad_args", `Option "${show(want)}" not found. Available options: ${list}`);
      }
      const prev = clean(el.selectedOptions[0]?.text ?? "");
      el.focus({ preventScroll: true });
      match.selected = true;
      changed(el);
      return { ok: true, text: `Selected option ${q(clean(match.text))} in dropdown (previous: ${q(prev)})${note}` };
    }

    if (type === "checkbox") {
      if (typeof value !== "boolean") return fail("bad_args", `Checkbox ${cmd.ref} needs a boolean value (true or false)`);
      const prev = el.checked;
      toggle(el, value);
      return { ok: true, text: `Checkbox ${el.checked ? "checked" : "unchecked"} (previous: ${prev})${note}` };
    }

    if (type === "radio") {
      const want = value !== false && value !== "false";
      const prev = el.checked;
      if (want) toggle(el, true);
      else if (prev) {
        el.checked = false;
        changed(el);
      }
      return { ok: true, text: `Radio button ${el.checked ? "selected" : "unselected"} (previous: ${prev})${note}` };
    }

    if (type === "file") return fail("bad_args", `${cmd.ref} is a file input; use file_upload`);
    if (["button", "submit", "reset", "image", "hidden"].includes(type))
      return fail("bad_args", `${cmd.ref} is a ${type} input, not a field that holds a value`);

    if (type && TYPED[type]) {
      const want = String(value).trim();
      if (!TYPED[type](want)) return fail("bad_args", `Value "${show(want)}" is not a valid ${type} value`);
      const prev = el.value;
      el.focus({ preventScroll: true });
      el.value = want;
      const numeric = type === "number" || type === "range";
      if (numeric ? Number(el.value) !== Number(want) : el.value.toLowerCase() !== want.toLowerCase()) {
        const got = el.value;
        el.value = prev;
        return fail("bad_args", `Value "${show(want)}" was rejected by the ${type} input (it became "${got}"); check min, max and step`);
      }
      changed(el);
      return { ok: true, text: `Set ${type} value to ${q(want)} (previous: ${q(prev)})${note}` };
    }

    const textual = tag === "textarea" || tag === "input" || el.isContentEditable;
    if (!textual) return fail("bad_args", `${cmd.ref} (${tag}) is not a form field; use computer to interact with it`);
    const want = String(value);
    const current = () => (tag === "input" || tag === "textarea" ? el.value : el.textContent);
    const prev = current();
    setText(el, want);
    const now = current();
    const kept = now === want ? "" : ` [note: the field holds ${q(now)}${el.maxLength >= 0 ? `; it takes at most ${el.maxLength} characters` : ""}]`;
    return { ok: true, text: `Set text value to ${q(want)} (previous: ${q(prev)})${kept}${note}` };
  }

  ffa.form = { input };
})();
