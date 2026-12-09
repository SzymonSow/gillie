// Imported (via m1_helpers.mjs) before the harness, so the feature suites run offline: online, FireDragon's distribution
// policies.json installs uBlock and two more add-ons from AMO, and uBlock's filter-list compile then blocks the shared
// extension process for up to ~700 ms, which broke timing asserts (perf p95, ref-click latency). Spikes stay online (S14).
if (process.env.GILLIE_E2E_NO_NS !== '1') process.env.GILLIE_E2E_OFFLINE = '1';
