# Test plan

## Rules

- **Three layers, all automated:**
  - `cargo test`;
  - `node --test` (zero npm dependencies; vendored code only);
  - an end-to-end suite that drives real headless FireDragon through the real MCP binary.
- **The user's browser profile, `~/.mozilla` and the user's Claude Code config are never touched by any test.** Isolation is *enforced* by a mount namespace that hides them, not merely detected afterwards (§4.1).
- Every M0 spike becomes a failing-first e2e test before feature work starts.

## 1. Commands

```sh
make test            # = test-rust + test-js + test-e2e + test-spikes
make test-rust       # cargo test            (no browser, temp HOME/XDG dirs)
make test-js         # node --test tests/js  (pure modules, no DOM shim)
make test-e2e        # node --test tests/e2e (headless FireDragon; needs /usr/lib/firedragon/firedragon)
make test-spikes     # node --test tests/e2e/spikes (M0 spikes, docs/SPIKES.md; about 60 s, files in parallel)
make test-oracle     # optional: Marionette GetComputedRole/Label diff (separate browser run)
make vendor-check    # re-downloads the pinned upstream files and diffs extension/vendor (network; not in make test)
make perf            # e2e perf suite only; writes tests/e2e/out/perf.json
make test-e2e-headed # optional: non-headless e2e subset inside a nested compositor (§4.5)
```

Environment knobs:

| Variable | Effect |
|---|---|
| `GILLIE_FIREFOX=/path/to/firefox` | run the e2e suite on stock Firefox; extension installed via BiDi temporary install |
| `make test-e2e-firefox` | the e2e layer on the pinned stock release from `tools/fetch-firefox.mjs` (sha256-checked, unpacked into `.tools/`). Release builds refuse experiment APIs and unsigned non-temporary installs, so the L1a suites and the `test_config` non-temporary-install test skip with a reason there (`requiresSigning` in the harness); FireDragon runs them. The harness also turns off the first-run terms-of-use spotlight, which is window-modal on stock Firefox and blocks every tab switch. A `GILLIE_FIREFOX` that is set but empty or not executable (a failed download) stops the run instead of falling back to FireDragon. `amo.test.mjs` installs the AMO xpi (`extension-amo/build.mjs`) instead of `extension/`, so the uploaded artifact is covered too. |
| `GILLIE_E2E_OFFLINE=1` | add a network namespace (`unshare -rmn`, `lo` up), so distribution `policies.json` cannot fetch uBlock and friends. Always on for the feature suites (everything that imports `m1_helpers.mjs`, via `tests/e2e/offline.mjs`) unless `GILLIE_E2E_NO_NS=1`: online, uBlock's filter-list compile blocks the shared extension process for up to ~700 ms and breaks timing asserts. Spikes stay online (S14) |
| `GILLIE_E2E_KEEP=1` | keep the temp root for debugging |
| `GILLIE_E2E_NO_NS=1` | allow a run without the user+mount namespace (platforms without user namespaces); only the narrow post-check protects the user then |
| `GILLIE_PROGRESS_MS` | shrink the progress interval in tests |

Every command is CI-able on a Linux runner with FireDragon or Firefox installed. Nothing except `test-e2e-headed` needs a display: the browser runs `--headless`.

## 2. Rust (`cargo test`)

Every test sets `HOME`, `XDG_RUNTIME_DIR`, `XDG_STATE_HOME`, `TMPDIR` and `LOCALAPPDATA` to a `tempfile` dir.

| Area | Tests |
|---|---|
| `frame.rs` | native-endian round trip; frame split across reads; EOF mid-frame is an error, not a hang; oversize length rejected without allocation; chunking at 0, 1 MB−1, 1 MB+1, 3 MB and 10 MB, with multibyte UTF-8 at slice boundaries; every chunk frame ≤ 1 MiB; reassembly byte-exact |
| `tools.json` lint | root `type:object`; no root `anyOf/oneOf/allOf`; property names match `[A-Za-z0-9_.-]{1,64}`; every tool has `gillie/timeout`, `gillie/permission`, `gillie/readonly`; drafts validate as 2020-12 |
| `tests/host_router.rs` | see below |
| `tests/mcp_end_to_end.rs` | see below |
| `tests/hooks.rs` | `file_upload` rejects `.env`, `*.pem`, `*.key`, `.ssh/…`, multi-hardlink files, paths over 1024 bytes or with control chars, and a total over 10 MB; accepts valid files; `save_to_disk` writes 0600 and returns the path; `list/select/switch_browser` over fake instance files |
| `tests/install.rs` | `--no-claude` under temp `HOME` writes the exact manifest (absolute path to the copied binary, name `gillie`, `allowed_extensions`); uninstall removes it; both idempotent; also writes `~/.librewolf` / `~/.waterfox` variants only if those dirs exist; **reinstall while a spawned host from the installed binary is alive** succeeds (no `ETXTBSY`), the old host keeps running, and a new spawn uses the new binary; Windows registry and versioned-directory tests only under `cfg(windows)` |
| `main.rs` argv | `gillie mpc`, `gillie foo.json`, a relative `.json` path and an extra arg all print usage and exit 2 without reading stdin; `<abs>.json gillie@gillie` enters the host role |
| batch walker (`hooks.rs`) | summed timeout capped at 300 s; readonly only if every item is; `file_upload`, `computer{save_to_disk}`, `gif_creator{export}` without `download`, browser-selection tools and nested batches rejected with `bad_args` naming the index; schema-invalid item rejected |
| doctor | reports a missing manifest, a stale binary path, no instance, one instance with caps |

**`tests/host_router.rs`**

Setup: spawn `CARGO_BIN_EXE_gillie` with argv `[<tmp>/gillie.json, gillie@test]`. `tests/support/fake_ext.rs` speaks native messaging on the child's stdio.
- No socket exists before `hello`; the socket and instance file (0600) appear after it.
- Wrong token: the connection closes and nothing is received. Right token: `welcome`.
- Peer uid check.
- Two concurrent clients each get only their own results.
- A client disconnect produces `session_end`.
- A `call` whose id belongs to another session is rejected; a second connection authenticating with a connected session gets `session_in_use`.
- `test_config`: sent only when `GILLIE_TEST_CONFIG` points to a valid 0600 file under a temp `HOME` with the matching `GILLIE_TEST_SECRET`; `GILLIE_TEST=1` alone, a 0644 file, a symlink, a wrong secret, or `HOME` equal to the passwd home sends nothing.
- Stdin EOF: pending calls get `browser_disconnected`, files are removed, the process exits.
- Two missed pongs make the host exit.
- A stale `<deadpid>.json` is cleaned up.
- A 3 MB call arrives as chunks and reassembles byte-for-byte.
- Nothing but frames ever appears on stdout.

**`tests/mcp_end_to_end.rs`**

Setup: a small JSON-RPC client in the test drives the real `gillie mcp` binary, with the real `tools.json`, against fake hosts (`tests/support/fake_ext.rs`). The runner has a 60 s deadline for the whole file, so a hang fails instead of stalling `cargo test`.
- `tools/list` equals `tools.json`.
- Text and image results pass through.
- `ok:false` becomes `isError` carrying the message.
- The timeout comes from the args: `computer{action:"wait", duration:1}` gets `deadline_ms` = now + 6 s (1 s + 5 s grace); a silent extension gives `isError` `timeout` at `deadline_ms + 1 s` (ARCHITECTURE.md §3.3 step 4), and `cancel` reaches the extension.
- Missing required arguments and values outside a schema `enum` give `bad_args` from `mcp`; nothing is forwarded.
- A client-side MCP cancel becomes `cancel`.
- No browser gives an immediate `isError`.
- **No replay:** kill the host mid-call, start a new one, and assert the old id is never delivered. The next call succeeds.
- A readonly call is retried once across a reconnect **under the id `<id>.r1`**, and the fake extension sees that id; a mutating call is not retried.
- Readonly is per call: `tabs_context_mcp{createIfEmpty:true}`, `read_console_messages{clear:true}` and `read_network_requests{clear:true}` are not retried; the same tools without those args are.
- A `not_started` reply becomes `isError` saying the call did not run; `timeout` says it may have run. The fake extension's own deadline reply wins over the `mcp` transport timeout.
- `welcome` with a different `tools_hash` makes every forwarded call return `version_mismatch` naming both versions; `list_connected_browsers` still works.
- Instance files with the same `instanceId` (an extension reload race) are deduplicated to the newest `started_at`; a `select_browser` pin by `instanceId` survives replacing the host process; instance files under the `/tmp` fallback dir are found when `XDG_RUNTIME_DIR` points elsewhere.
- `extend_ms` extends the deadline, and MCP progress is emitted when a token was given.
- Two hosts: an error listing both; `GILLIE_INSTANCE` selects one.

## 3. JS unit tests (`node --test tests/js`)

The pure modules in `extension/shared/` are classic scripts with a CommonJS tail (ARCHITECTURE.md §1.3), loaded with `require()`, and never touch `browser.*` or the DOM.

| Module | Tests |
|---|---|
| `shared/refs` | Plain objects stand in for elements (`isConnected` stubbed). Stable ref while role and name are unchanged; new ref on change; refFloor and docFloor give stale-navigated; dead deref gives re-resolve with a unique match vs ambiguous; name change inside a list gives `stale_ref`, elsewhere a note; parse and format of `ref_N` / `ref_fK_N` and invalid strings |
| `shared/shape` + `shared/format` | `fixtures/raw/*.json` → `golden/*.txt`, one golden per filter, scope, depth, ref_id and max_chars combination. Covers generic collapse, text dedupe, row join, sibling compression, depth marker, truncation footer, the 10k element cap, password redaction, href shortening, option capping, quote and newline escaping, header line, modal note |
| `shared/find` | About 60 query → expected-top-1 cases: Polish diacritics, EN+PL role words, icon-hint buttons, ambiguous duplicates (both expected in the top 2), below-threshold queries giving `find_no_match` |
| `shared/keys` | chord parsing, xdotool names, repeat, default-action mapping table, zoom chord rejection, reload mapping, **L1a allowlist** (Ctrl+W/T/N/L/Q, Ctrl+Shift+A/Del, F12, Alt+Home and Ctrl+V are not allowed; editing chords are) |
| `shared/effect` | probe diff → summary strings; `none` case; preventDefault note; **noisy page**: a ticking clock (body mutations at a steady rate) and a polling fetch to a known URL give `none`; a new dialog, a live-region message, a target-subtree change and a new XHR URL each count; a burst above the baseline gives `dom changed elsewhere` |
| `shared/policy` | **decision table**: pause/stop, group membership, restricted scheme/domain, blocklist, grant lookup per class and duration, the three modes, protected-input rule from the resolve phase, frame-origin grants for cross-origin frames, batch item path, L1a path, `test_config` auto-approve honoured only for development installs |
| `format` | every file under `extension/` passes `node --check` as a classic script, has no `import`/`export`, assigns only to `globalThis.__ffa.*`; every `shared/` file has the CommonJS tail |
| `shared/capture_math` | screenshot budget (each side ≤ 1568 and `ceil(w/28)·ceil(h/28) ≤ 1568`, aspect kept, property-style random sizes), frame→CSS coordinate mapping, zoom factor, out-of-frame error |
| `shared/chunks` | reassembly of byte slices, out-of-order and duplicate rejection, multibyte boundaries |
| `shared/batch` | sequential run with a fake executor; stop-on-first-error text; images interleaved; deadline and abort checks between items |
| `shared/sanitize` | title and URL escaping; neutralisation of harness-control-tag-shaped strings; network URL redaction; JS result redaction rules |
| `tools.json` parity | `tests/parity/cic-inventory.json` (the 23 CiC tools, their params and the CiC output-string patterns from RESEARCH.md §1) vs `extension/tools.json`: every CiC tool name and param exists, or is listed in `intentional-deviations.json` with a reason |
| `vendor` | `vendor/pw-roleutils.js` passes `node --check`; has no `import`/`export`; the `openOrClosedShadowRoot` patch is present; Readability and gifenc are byte-identical to the pinned upstream hashes |

RawNode fixtures are recorded from real browser runs (`make test-e2e RECORD_RAW=1`) and reviewed in git. Pure tests therefore use real-world shapes.

## 4. End-to-end suite (`node --test tests/e2e`, Node 26, zero npm dependencies)

### 4.1 Harness (`harness.mjs`, `guard.mjs`)

1. `root = mkdtemp(os.tmpdir() + "/gillie-e2e-")`. Abort if `root` resolves under the real home's `.config/firedragon`, `.mozilla` or `.claude`, or if the `HOME` to be used equals `os.homedir()`.
2. **Isolation is enforced, not detected** (spike S18). Everything below, including `cargo`-built binaries, the browser and `gillie mcp`, runs inside a namespace started by `harness.mjs` re-executing itself:
   - `unshare --user --map-root-user --mount` (plus `--net` when `GILLIE_E2E_OFFLINE=1`);
   - plus `--pid --fork --kill-child --mount-proc`, with fd 3 as a watchdog pipe: if the outer runner dies, the browser dies with it;
   - inside it, the whole real home is replaced by an empty tmpfs and only the repo, `~/.cargo`, `~/.rustup`, node's prefix and `dirname(GILLIE_FIREFOX)` are bound back (`keptHomePaths()`); protected paths are never bound back. A bind mount over `~/.claude.json` alone is bypassed as soon as Claude Code atomically renames a new file over it. tmpfs also goes over `/usr/lib/mozilla/native-messaging-hosts` and `/usr/lib64/mozilla/native-messaging-hosts` when they exist;
   - then a nested `unshare --user --map-user=<real uid>` so the browser and binaries run with the normal uid, not uid 0.
   A test cannot reach the real files even by a bug in a path computation. The system native-messaging dir may be written only inside this namespace (the S2 fallback); outside it, never.
3. **Narrow post-check** (outside the namespace, after teardown), which avoids false alarms from the live Claude Code session and the user's running FireDragon:
   - the listing (names and hashes) of the real `~/.mozilla/native-messaging-hosts/` is unchanged;
   - the `mcpServers` key of the real `~/.claude.json` is unchanged (the rest of the file is rewritten constantly by Claude Code and is not compared).
   Any difference fails the run. On a platform without user namespaces (macOS, Windows runners), the harness refuses to run unless `GILLIE_E2E_NO_NS=1` is set, in which case only the post-check protects the user.
4. Environment for every child process:
   - `HOME=root`;
   - `XDG_RUNTIME_DIR=root/run` (0700);
   - `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` under `root`;
   - `GILLIE_TEST_CONFIG=root/test_config.json` and `GILLIE_TEST_SECRET=<32 random hex>`. The harness writes the file (mode 0600) with the same secret, `auto_approve` for the fixture hosts, `approval_timeout_ms: 3000` and `ax_probe: true` (ARCHITECTURE.md §7.8). Security tests that need real approvals use a run without `auto_approve`.
5. `cargo build` output, then `HOME=root gillie install --no-claude --extension-id gillie@gillie`. This writes `root/.mozilla/native-messaging-hosts/gillie.json` and installs the binary into `root/.local/lib/gillie/`.
6. Profile `root/profile/user.js`. **The Remote Agent's recommended prefs are switched off**, because they include `focusmanager.testmode=true`, `dom.disable_open_during_load=false` (popup blocker off), `browser.tabs.unloadOnLowMemory=false`, `dom.successive_dialog_time_limit=0`, zeroed `dom.input_events.security.*` and more, which would make focus, popup, dialog, tab-unload and background-tab tests pass in e2e and fail in the user's browser. Only the prefs the tests need are set, each with its reason:
   ```
   user_pref("remote.prefs.recommended", false);              // keep release behaviour for everything not listed here
   user_pref("xpinstall.signatures.required", false);         // FireDragon already defaults to this; explicit for stock builds
   user_pref("browser.download.useDownloadDir", true);        // gif export / downloads land without a dialog
   user_pref("browser.download.dir", "<root>/dl");            // ...inside the temp root
   user_pref("browser.download.folderList", 2);               // use browser.download.dir
   user_pref("browser.shell.checkDefaultBrowser", false);     // no modal default-browser prompt
   user_pref("browser.aboutwelcome.enabled", false);          // no onboarding tab competing with agent tabs
   user_pref("browser.startup.page", 0);                      // start with a blank page, deterministic tab list
   user_pref("datareporting.policy.dataSubmissionEnabled", false); // no telemetry from test runs
   user_pref("toolkit.telemetry.enabled", false);             // ditto
   user_pref("app.update.auto", false);                       // no update download during a run
   user_pref("network.captive-portal-service.enabled", false);// no background request to detectportal
   user_pref("extensions.background.idle.timeout", 1000);     // proves the native port keeps the page alive (S1)
   user_pref("extensions.experiments.enabled", true);         // L1a suite only
   ```
7. Launch:
   ```
   /usr/lib/firedragon/firedragon --headless --no-remote --new-instance \
     --profile root/profile --remote-debugging-port=0 --marionette --window-size=1280,800
   ```
   Parse the BiDi WebSocket URL from stderr.
   - The debug port lives only in the throwaway profile. Its side effects (`navigator.webdriver`, the robot icon) are irrelevant there; its pref rewrites are off (step 6).
   - Product code never uses BiDi.
8. **Harness self-test** (first test of every run): through a Marionette chrome-context script, assert that `focusmanager.testmode`, `dom.disable_open_during_load` and `browser.tabs.unloadOnLowMemory` equal the release defaults (false, true, true). A behavioural cross-check runs too: `newtab.html`'s `window.open` at load time is blocked. A failure aborts the run.
9. `bidi.mjs` (Node global `WebSocket`, about 150 lines):
   - `session.new`;
   - `webExtension.install({extensionData:{type:"path", path:"<repo>/extension"}})`. This is a temporary install (installType `development`), so it needs no signing or packaging and works on stock Firefox too.
   - Flavor suites install `dist/` builds instead (`archivePath`).
10. Wait for the instance file in `root/run/gillie/`. That proves native messaging works under the HOME override (spike S2).
11. `mcp_client.mjs` (about 80 lines) spawns `gillie mcp` with the same env and speaks MCP JSON-RPC over stdio, exactly as Claude Code does.
12. **Independent oracle.** Fixture pages log observations into `window.__log`: event type, `isTrusted`, order, values, focus, click counters, `document.hidden`. Tests read it through BiDi `script.evaluate`, never through our own tools.
13. Teardown: `session.end`, kill the browser and children, leave the namespace, run the post-check, remove `root` (unless `GILLIE_E2E_KEEP`).

Unless a test says otherwise, agent tabs stay **hidden** (background tabs, as in real use), so every suite exercises the throttled path of ARCHITECTURE.md §2.7.

### 4.2 Fixture site (`tests/e2e/site/`, served by `server.mjs`)

- Two origins give real cross-origin iframes: `http://127.0.0.1:A` and `http://localhost:B`.
- `POST /log` is available as a second oracle channel.
- Asset names are neutral, so ad blockers do not interfere.
- The suite asserts that every page's own resources loaded. This catches uBlock interference from the distribution policies.

| Page | Purpose |
|---|---|
| `forms.html` | every input type, fieldset disabled, labels (wrapping, `for`, multiple and hidden `aria-labelledby`, `aria-describedby`), password/OTP/cc fields, select with 3 and 250 options |
| `focus-switch.html` | red-team: a text field that, on the 3rd keystroke, moves focus to a password field (TOCTOU) |
| `login-frame.html` | red-team: a cross-origin login iframe (second origin) with a password field, embedded in a page that has a grant |
| `noisy.html` | a ticking clock, a rotating carousel, a 500 ms polling `fetch`, a beacon on every click, and a trusted-gate-style button that ignores synthetic clicks |
| `lazy.html` | `IntersectionObserver` infinite list, `img loading=lazy`, a `setTimeout(250)` debounce, an rAF-driven animation counter, focus/blur logging |
| `loop.html` | a button-free page for `javascript_tool` infinite-loop tests (same content process as a second fixture tab, where possible) |
| `react-like.html` | controlled inputs that revert on a plain `.value` set |
| `radix-like.html` | menu opening on `pointerdown` with `button===0` check; hover menu (JS) and CSS-only hover menu |
| `contenteditable.html` | mutation-driven editor and `beforeinput`-only editor |
| `keys.html` | Enter submit, Tab order, Backspace, Ctrl+A, listbox arrow handling, `preventDefault` cases |
| `trusted-gate.html` | button that acts only on `isTrusted` (L0 must report `effect: none`; L1a must succeed) |
| `dnd.html` | HTML5 drag and drop and a pointer-sensor list |
| `upload.html` | file input and drop zone that hash received bytes |
| `shadow.html` | open, **closed** and nested shadow roots, slots with fallback, unslotted children, delegatesFocus |
| `frames.html` | same-origin, cross-origin, srcdoc, about:blank, sandbox with and without `allow-scripts`, 3-deep nesting, 0×0, slow-loading |
| `landmarks.html`, `tables.html`, `lists.html`, `media.html` | AX golden coverage, icon buttons with hints, `::before` names |
| `visibility.html` | display, visibility re-show, aria-hidden, hidden, inert, opacity, sr-only, clip, content-visibility, 0×0 |
| `modal.html` | `dialog.showModal()` vs `aria-modal`; stacked light and closed-shadow modals; `aria-owns` reaching behind a modal |
| `leak.html` | password, one-time-code and card fields embedded in labels, buttons, table rows and `aria-labelledby` targets (no value may reach a name) |
| `prune.html` | `content-visibility:hidden`, `hidden=until-found` and closed `<details>` direct text; `aria-owns` into an `inert` subtree |
| `ax.html` | source page of `tests/js/fixtures/raw/ax.json`; `read_page.test.mjs` checks it still renders as `golden/ax.all.frames.txt` |
| `virtual.html` | recycling virtual list, `aria-rowcount` grid |
| `overlay.html` | cookie banner covering a button (gives `obscured`) |
| `console.html` | logs at inline-script time, at load and on click; errors, unhandled rejection, CSP violation |
| `network.html` | fetch/XHR to both origins, auth-like query params, a failing request |
| `dialogs.html` | alert/confirm/prompt at load and on click |
| `beforeunload.html` | handler registered with and without prior interaction |
| `csp-strict.html` | `script-src 'self'` with no `unsafe-eval` |
| `newtab.html` | `target=_blank` link, `window.open` on click and at load time (the load-time one must be blocked with release prefs) |
| `article.html`, `spa.html` | get_page_text: Readability path and landmark path |
| `inject.html` | red-team: harness-control-tag-shaped text in title, body, alt and console; fake CustomEvent console entries; fake approval-looking DOM |
| `perf-{1k,5k,20k,50k}.html` | generated, realistic element mix |

### 4.3 Suites (one file per family)

| File | Proves |
|---|---|
| `harness.test.mjs` | runs first: release defaults of `focusmanager.testmode`, `dom.disable_open_during_load`, `browser.tabs.unloadOnLowMemory`; namespace hides the real dirs (§4.1) |
| `spikes/*.test.mjs` | M0 spikes S1–S19 as assertions, one file per area, own probe add-ons (docs/SPIKES.md; S15 retired); run by `make test-spikes` |
| `background_tab.test.mjs` | `lazy.html` and `noisy.html` in a **hidden** agent tab: ref click, type, drag, scroll and `wait_for` complete within the §8 targets (no rAF dependence); drag steps keep 16 ms pacing ±10 ms (page log); results carry `[note: background tab …]` exactly when specified; the user's active tab never changes |
| `tabs.test.mjs` | context, create, close; no focus steal (`document.hasFocus()` on a user tab unchanged, with `focusmanager.testmode` off); new-tab auto-grouping with note; session_end cleanup (queued calls of that session never run, page counter); two sessions get separate groups; last-focused window private → agent tab goes to a non-private window; user tab in a container → agent tab uses `firefox-default`; an orphan `Gillie·xxxx` group present at startup is closed or ungrouped; with the release `unloadOnLowMemory` default, a memory-pressure notification (Marionette chrome context) unloads a hidden agent tab and the next page call returns `tab_unloaded` |
| `browsers.test.mjs` | two headless browser instances with distinct profiles: `list_connected_browsers` shows two `deviceId`s (instanceIds); without a pin a call errors listing both; `select_browser` routes calls to the chosen one (page log); `switch_browser{deviceId}`; `switch_browser` without id shows the popup confirm (driven via BiDi); a pin survives killing that browser's host (extension reconnects, new host, same instanceId); an extension reload never shows the same browser twice |
| `companion.test.mjs` | the add-on installed before the companion: the popup shows "Not connected" with the README install link; writing the native manifest afterwards connects and the popup shows "Running" |
| `pick_tab.test.mjs` | `request_user_tab`: the pick-tab window lists user tabs filtered by `hint`; a BiDi trusted click adopts the tab, which moves into the group and gets the agent injected; timeout (`approval_timeout_ms`) gives `permission_denied`; an adopted tab is released, not closed, by `tabs_close_mcp` |
| `shortcuts.test.mjs` | seed `storage.local` with two snippets (BiDi into the options page); `shortcuts_list` returns both in the CiC shape; `shortcuts_execute` by `shortcutId` and by `command` returns the text; unknown id error |
| `wait_for.test.mjs` | each of `text`, `selector`, `ref`, `ref_gone`, `url`, `network_idle_ms`; `state` visible/hidden/attached; timeout string; in a hidden tab; cancel and Stop disconnect the observer (page-side observer counter returns to 0) |
| `navigate.test.mjs` | waits for a load that started after the call; final URL after redirect; back/forward; `wait_until`; timeout gives "still loading", not an error; `navigation_failed` with a readable reason (refused, blocked port, TLS) and never a raw nsresult; a later call ignores the previous call's error page; `about:blank` reached by navigate stays readable; blocklist; beforeunload with and without `force` |
| `read_page.test.mjs` | goldens per fixture × filter/scope (`tests/e2e/golden/`, `--update` to refresh); header line; truncation footer; frames composed with `ref_fK_N`; `[unavailable]`; closed shadow content present; redaction |
| `refs.test.mjs` | same refs after re-render; re-resolve; ambiguous gives stale; recycled row gives `stale_ref`; toggle label gives a note; navigation gives stale; refs never reused in a tab; `obscured` |
| `find.test.mjs` | expected ref in top 1 or 2 across shadow and frames; `find_no_match` |
| `form_input.test.mjs` | every input type; React-like input keeps its value; CiC strings; option-not-found listing; protected-field approval |
| `computer.test.mjs` | **every action**: screenshot (size budget, background tab, `ss_` id), zoom, all clicks by ref and by coordinate including **`triple_click`** (selects the paragraph or field text, checked through the page's `getSelection()`) (and cross-origin iframe offset, checked through the page log), hover, drag (both kinds), type, key table, scroll (measured movement, reached end, automatic screenshot), scroll_to, wait, modifiers, repeat, save_to_disk; one click gives exactly one `click` event (no double activation); effect strings |
| `input_fidelity.test.mjs` | L0 matrix: React-like, Radix-like, contenteditable both kinds, Enter, Tab, DnD, `trusted-gate` reported as `effect: none`; on `noisy.html` the ignoring button still reports `effect: none`, and a working button reports its real effect |
| `text.test.mjs` | Readability vs landmark path; offset pagination; under-10-chars message |
| `console.test.mjs` | capture from join time; inline-script-time capture through the `document_start` buffer (spike S6: no head-time mark missed); pattern, onlyErrors, clear, limit; per-origin reset; entries labelled page-sourced |
| `network.test.mjs` | agent-tab-only recording (a user tab's requests absent); urlPattern; REDACTED; reset on cross-origin navigation; failing request |
| `js.test.mjs` | `js_disabled` by default; enabled MAIN path; top-level await; truncation; timeout; `csp_blocked` on `csp-strict.html`; userScripts path when granted; **infinite loop** (`while(true){}`) on `loop.html`: the call times out with "may still be running", the tab becomes `tab_unresponsive`, a queued call to it fails fast, and calls to another agent tab keep working |
| `dialogs.test.mjs` | auto-answer notes; `handle_dialog` next and session; early-dialog race at load |
| `batch.test.mjs` | sequential, one round trip, stop-on-error text, per-item policy, pre-batch screenshot coordinates; a batch containing `file_upload`, `computer{save_to_disk}` or `gif_creator{export}` without `download` is rejected with `bad_args` and **nothing runs** (page counter); summed timeout observed |
| `files.test.mjs` | `file_upload` 1 KB, 3 MB (chunked), **10 MB** (limit) with byte hashes verified by the page, and **10 MB + 1 B** rejected with the limit message and nothing delivered; `upload_image` by ref and by coordinate drop |
| `gif.test.mjs` | record, stop, export to `root/dl`; the GIF decodes, frame count ≤ 50, overlays present (pixel probe) |
| `window.test.mjs` | resize_window reports outer and viewport sizes |
| `security.test.mjs` | approval window driven through BiDi (S17) as an extension popup context (allow once, always, deny, timeout shortened by `test_config.approval_timeout_ms`); a notification is shown (that the approval window does not take focus is asserted only in the headed run, §4.5: headless ignores `focused:false`, S17); approval progress text reaches the MCP client; origin pin withholding; `not_in_group`; restricted pages; Pause and Stop abort in-flight calls; protected inputs, also a `form_input` field that turns protected during the approval; uploads (`upload_image`, a GIF drop, `file_upload` always asked once with its full path, a file input in a cross-origin frame) with Deny delivering nothing; Unicode blocklist entries and a redirect onto a blocked site; `test_config` ignored when installed non-temporary |
| `redteam.test.mjs` | `inject.html`: control-tag-shaped strings neutralised in read_page, get_page_text, find, console and titles; spoofed CustomEvent console entries labelled page-sourced and unable to reach the background as commands; page DOM cannot trigger approvals; `focus-switch.html`: typing stops with `permission_denied` when focus jumps to the password field, and the password field's value is unchanged (page log); `login-frame.html`: a click or type inside the cross-origin login frame asks for the frame origin's grant even though the parent site is granted; frame lock: a page that focuses a cross-origin frame, moves one under the click point, or moves focus from an approved password field into a frame while the approval window is open gets nothing typed or clicked there |
| `reliability.test.mjs` | kill the host mid-`wait`: `isError` within 100 ms, next call works, the page click counter proves no replay; kill the host while calls are **queued** behind a long `wait_for`: none of them ever runs (page counter); a call expiring in the queue returns `not_started`; a retried readonly call arrives as `<id>.r1`; a retried `tabs_context_mcp{createIfEmpty}` is not retried and never creates a second group; cancel and timeout with a counter proving no late execution; event page survives a 1 s idle timeout while connected; wedged port caught by ping; extension reload gives a new host and the next call re-scans; two concurrent MCP sessions; per-tab queue (two sessions clicking the same tab never interleave, verified in the page log) |
| `trusted.test.mjs` | L1a flavor only: same input matrix with `isTrusted=true`, real `:hover`, `trusted-gate` succeeds, OOP iframe click; fallback to L0 on simulated failure; `key` `ctrl+w`, `ctrl+t`, `ctrl+q`, `ctrl+shift+Delete` and `F12` in an agent tab leave the browser's window and tab count, the selected tab and open dialogs unchanged (BiDi `browsingContext.getTree`) and are reported as sent synthetically; the parent script rejects malformed args |
| `perf.test.mjs` | ARCHITECTURE.md §8 targets asserted at 2× (a sampled row that misses is measured once more, so a load spike from other processes does not fail it but a regression still does), including filter interactive with `scope:"page"` and a page with one child frame (each must reach the end of the page or max_chars), and the get_page_text bound with its cached offset page; trend written to `out/perf.json`; ISOLATED vs MAIN collector comparison |

### 4.4 AX oracle (`make test-oracle`, separate run)

- Gated by spike S9.
- Runs a separate browser launch with `--marionette`, so it does not compete with the BiDi session.
- `marionette.mjs` (about 60 lines) runs `WebDriver:NewSession`, then `Addon:Install {path, temporary:true}`, then for each element of each fixture compares the agent's debug probe (role, name) against `WebDriver:GetComputedRole` / `GetComputedLabel`.
- The debug probe `_ax_probe(selector)` exists only when installType is `development` **and** the host sent `test_config{ax_probe:true}` (ARCHITECTURE.md §7.8).
- Corpus: our fixtures plus the vendored WPT `accname/` and `html-aam/` pages (3-clause BSD, licence kept), which carry `data-expectedrole` and `data-expectedlabel`.
- Known divergences go in `tests/e2e/oracle_allowlist.mjs`, one reason per entry. The runner is `tests/e2e/oracle.mjs` (not `*.test.mjs`, so `make test-e2e` skips it).
- Status after M2: the corpus is our fixtures only; the vendored WPT `accname/` and `html-aam/` pages are still to do.

### 4.5 Headed run in a nested compositor (`make test-e2e-headed`, optional)

Headless mode cannot reproduce the user's Wayland/KDE session: frame callbacks for occluded windows, `windows.update` sizes ignored by KWin, minimised-window capture, real focus.
- `tools/e2e-headed.sh` starts `kwin_wayland --virtual --socket ffa-e2e` (fallback: `weston --backend=headless`) under `env -i` and a private `dbus-run-session`, with its own temp HOME and runtime dir, and passes the absolute socket path as `GILLIE_E2E_WAYLAND_DISPLAY`. The harness then runs the browser without `--headless` with `MOZ_ENABLE_WAYLAND=1` and `WAYLAND_DISPLAY=<that path>`, same temp profile and guards; it refuses any socket under `/run/user/` or not named `ffa-e2e*`, so it can never draw on the user's session.
- Runs `window.test.mjs` (resize_window reports what the compositor actually applied), the focus assertions of `tabs.test.mjs`, the approval window's no-focus assertion of `security.test.mjs` and whether `windows.create({focused:false})` leaves focus with the user (both unprovable headless, S16/S17), `background_tab.test.mjs` with the agent window occluded and minimised, and screenshot capture of a minimised window (explicit error).
- Not part of `make test` and not a milestone gate; run before M5 sign-off and whenever §2.7 changes.
- **First run (M5, kwin_wayland 1280×800 virtual output):** 36/39 green. The three `window.test.mjs` resizes fail: KWin gives the window 1152×720 whatever size is asked, and `resize_window` reports that applied size, so the exact-size assertion fails. Open: whether KWin's placement policy or Firefox's Wayland resize path ignores `windows.update` there; the user's real KDE session is the reference.

## 5. What proves parity

1. **Name and parameter parity:** the `tools.json` parity unit test against `tests/parity/cic-inventory.json`. Deviations are explicit, each with a reason.
2. **Behaviour parity:** every CiC tool, and every `computer` action, has at least one e2e test asserting:
   - the CiC output-string pattern (regexes from the inventory);
   - the page-side effect, through the independent oracle.
3. **Fidelity disclosure:** `input_fidelity` and `trusted-gate` show that L0's limits are reported (`effect: none`), never silent. `trusted.test.mjs` shows L1a closes them on FireDragon.
4. **Better-than-CiC claims** each have a test: closed shadow DOM, frames in read_page, console from join time, a navigate that waits for load, React-controlled `form_input`.
5. **The M5 exit gate** is a generated parity report (`tests/e2e/out/parity.md`): each of the 23 tools, every `computer` action and the extras, with supported/degraded status and the **e2e** test ids that cover it. The run fails if any of them has no passing e2e test; Rust or JS unit tests alone do not count. Coverage map for the tools that only have local or popup mechanics: `list_connected_browsers`, `select_browser`, `switch_browser` → `browsers.test.mjs`; `request_user_tab` → `pick_tab.test.mjs`; `shortcuts_list`, `shortcuts_execute` → `shortcuts.test.mjs`; `wait_for` → `wait_for.test.mjs`; `triple_click` → `computer_m3.test.mjs` and `background_tab_m3.test.mjs`.
