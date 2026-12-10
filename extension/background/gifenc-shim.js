(() => {
  const ffa = (globalThis.__ffa ??= {});
  // vendor/gifenc.js, loaded next, is gifenc's unmodified CommonJS build (no classic build upstream): run as a classic
  // script it fills the global `exports`, and this is that object
  ffa.gifenc = globalThis.exports = {};
})();
