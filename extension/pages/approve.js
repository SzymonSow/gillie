(() => {
  const ffa = (globalThis.__ffa ??= {});
  const $ = (id) => document.getElementById(id);
  const req = new URLSearchParams(location.search).get("req");

  function gone() {
    $("req").hidden = true;
    $("gone").hidden = false;
    setTimeout(() => window.close(), 1500);
  }

  function render(r) {
    $("title").textContent = r.heading;
    $("action").textContent = r.action;
    $("tool").textContent = r.tool;
    $("perm").textContent = r.permClass;
    if (r.origin) {
      $("origin").textContent = r.origin;
      $("site").hidden = false;
    }
    if (r.protection !== "none") {
      $("protected").hidden = false;
      $("protected").textContent = `This goes into a ${r.protection} field. It needs your approval every time.`;
      $("kind").textContent = `Protected ${r.protection} field`;
      document.body.classList.add("protected");
    } else if (r.fresh) {
      $("protected").hidden = false;
      $("protected").textContent = "The site's origin could not be identified, so this can only be allowed once.";
    }
    if (r.parent) {
      $("frame").textContent = `This is a frame inside ${r.parent}; a grant for ${r.parent} does not cover it.`;
      $("frame").hidden = false;
    }
    $("always").hidden = !r.options.includes("always");
    if (r.shot) {
      $("img").src = r.shot;
      $("shot").hidden = false;
      const p = r.point;
      if (p?.vw > 0 && p?.vh > 0) Object.assign($("mark").style, { left: `${(100 * p.x) / p.vw}%`, top: `${(100 * p.y) / p.vh}%` });
      else $("mark").hidden = true;
    }
    for (const b of document.querySelectorAll("button[data-d]"))
      // only the user's own click counts as consent
      b.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        browser.runtime.sendMessage({ type: "ffa_approval_answer", req, decision: b.dataset.d }).finally(() => window.close());
      });
    const tick = () => {
      const s = Math.max(0, Math.round((r.until - Date.now()) / 1000));
      $("left").textContent = `No answer in ${s} s counts as Deny.`;
      if (s === 0) clearInterval(timer);
    };
    const timer = setInterval(tick, 1000);
    tick();
    $("req").hidden = false;
  }

  async function init() {
    const r = await browser.runtime.sendMessage({ type: "ffa_approval_get", req }).catch(() => null);
    if (!r) return gone();
    render(r);
  }

  ffa.approve = init();
})();
