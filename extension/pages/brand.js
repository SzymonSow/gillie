(() => {
  const ffa = (globalThis.__ffa ??= {});
  // the visible product name (product.json "name")
  ffa.NAME = "Gillie";
  ffa.brand = (root = document) => {
    for (const n of root.querySelectorAll("[data-name]")) n.textContent = ffa.NAME;
  };
  ffa.brand();
})();
