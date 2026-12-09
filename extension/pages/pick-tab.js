(() => {
  const ffa = (globalThis.__ffa ??= {});
  const $ = (id) => document.getElementById(id);
  const req = new URLSearchParams(location.search).get("req");
  const send = (tabId) => browser.runtime.sendMessage({ type: "ffa_pick", req, tabId }).finally(() => window.close());
  let tabs = [];

  function render() {
    const q = $("filter").value.trim().toLowerCase();
    const shown = tabs.filter((t) => !q || t.title.toLowerCase().includes(q) || t.url.toLowerCase().includes(q));
    $("tabs").replaceChildren(...shown.map((t) => {
      const b = document.createElement("button");
      b.type = "button";
      const title = Object.assign(document.createElement("span"), { className: "title", textContent: t.title || t.url });
      const url = Object.assign(document.createElement("span"), { className: "url", textContent: t.url });
      b.append(title, url);
      // the click is the user's consent, so a scripted one never counts
      b.addEventListener("click", (e) => e.isTrusted && send(t.id));
      const li = document.createElement("li");
      li.append(b);
      return li;
    }));
    $("empty").hidden = shown.length > 0;
  }

  async function init() {
    const r = await browser.runtime.sendMessage({ type: "ffa_pick_list", req });
    if (!r) return window.close();
    const ui = $("ui").content.cloneNode(true);
    ffa.brand(ui);
    document.body.append(ui);
    tabs = r.tabs;
    $("filter").value = r.hint;
    $("filter").addEventListener("input", render);
    $("deny").addEventListener("click", (e) => e.isTrusted && send(null));
    render();
  }

  ffa.pickTab = init();
})();
