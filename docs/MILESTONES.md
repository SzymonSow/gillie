# Milestones

Every milestone ends with `make test` green on this machine (FireDragon 13.14, headless), plus the acceptance tests listed for it. Test file names refer to TEST-PLAN.md.

## M0: Toolchain, skeleton, spikes

**Scope**
- Install `rustup` stable.
- Crate skeleton with argv dispatch.
- Extension skeleton: manifest, port, `hello`.
- `Makefile`.
- E2E harness: user+mount namespace isolation (S18), narrow post-check, temp root, user.js with `remote.prefs.recommended=false`, harness self-test, `test_config` file, headless launch, BiDi temporary install, MCP client.
- Each spike below written as a **failing-first** test in `tests/e2e/spikes/*.test.mjs` (`make test-spikes`, part of `make test`), then made to pass or to document its fallback. **Done:** results in docs/SPIKES.md. Only S6 failed (its fallback is now the design); S5 and S19 were partial and the design follows the measured behaviour.

| Spike | Question | If it fails |
|---|---|---|
| S1 | Does an MV3 event page with an open native port survive `extensions.background.idle.timeout=1000`? | MV2 `persistent:true` background (ADR-2) |
| S2 | Is the NM manifest found under `HOME=<tmp>` for a BiDi-temporary add-on, and does `hello` arrive? | manifest in the system dir **only inside the harness mount namespace** (tmpfs over `/usr/lib/mozilla/native-messaging-hosts`, S18); never on the real system |
| S3 | Does `executeScript({func})` in ISOLATED share the sandbox of previously injected files (`globalThis.__ffa`)? | `tabs.sendMessage(tabId, cmd, {frameId})` |
| S4 | Does `execCommand('insertText')` from ISOLATED produce a trusted `input`? | run it via `executeScript({world:"MAIN"})` |
| S5 | `captureTab` headless on a **background** tab: does scale/zoom math hold, and is `tab.width` the CSS viewport? | ask the agent for `innerWidth/innerHeight` before capture |
| S6 | Commit-time MAIN-hook injection: how much early console output and how many early dialogs are missed? | buffer-only `registerContentScripts` for agent origins (ARCHITECTURE.md §2.4) |
| S7 | Does an unsigned Experiment add-on load permanently on FireDragon, and does `EventUtils` in a JSWindowActor give `isTrusted=true` in background tabs and OOP iframes? | L1a dropped; L0 only (documented) |
| S8 | Does the beforeunload prompt appear without sticky activation? Does the `force` neutraliser work? | `force` documented as best effort |
| S9 | Marionette `GetComputedRole`/`Label` headless in a temp profile? | oracle suite skipped; goldens only |
| S10 | `runtime.getFrameId` for cross-origin/sandboxed iframes; agents in `sandbox` frames without `allow-scripts`? | match frames by URL plus `getAllFrames` order |
| S11 | Do Xrays expose page-set IDL `onclick`? | attribute-only heuristic |
| S12 | L0 input matrix baseline (React-like, Radix-like, contenteditable, DnD) | input bugs filed against M3 |
| S13 | `tabs.group` / `tabGroups` in headless | tab ownership without groups (session tab list only) |
| S14 | `unshare -rn` offline launch works | run online, assert uBlock does not interfere |
| S15 | *(retired: the background is classic scripts and loads `tools.json` with `fetch`, ARCHITECTURE.md §1.3)* | |
| S16 | Background-tab throttling in a real hidden agent tab, run **without** `focusmanager.testmode`: rAF, `setTimeout(0/16/250)`, scroll events, `IntersectionObserver`, `img loading=lazy`, focus/blur, `execCommand` in an unfocused document (INPUT.md §6) | default switches to a dedicated unfocused agent window (ARCHITECTURE.md §2.7 item 4) |
| S17 | Can BiDi reach the `windows.create` popup extension pages (`approve.html`, `pick-tab.html`): `browsingContext.getTree`, `script.evaluate`, trusted `input.performActions`? | drive them through a development-only test hook in the page that requires the `test_config` gate; the trusted-click assertion becomes manual |
| S18 | Does the harness mount namespace work: `unshare -rm` with tmpfs over the real `~/.mozilla`, `~/.config/firedragon`, `~/.claude*`, then a nested user namespace mapping back to the real uid so Firefox does not run as uid 0? | run without namespaces, with the narrow post-check only, and refuse the system-dir fallback |
| S19 | Largest byte payload passed into a page through `executeScript` args / structured clone (10 MB `file_upload` ceiling) | pass bytes in 1 MB slices and assemble the `File` in the agent |

**Acceptance**
- `make test` runs all three layers, which are empty but green.
- Spike results are recorded as passing tests or as documented skips with the fallback wired.
- The guard test proves isolation: inside the harness namespace the real `~/.mozilla`, `~/.config/firedragon` and `~/.claude*` are empty tmpfs, and a write attempt there never reaches the real directory.
- The harness self-test proves the test browser runs with release defaults for `focusmanager.testmode`, `dom.disable_open_during_load` and `browser.tabs.unloadOnLowMemory` (`remote.prefs.recommended=false`).

## M1: Vertical slice

**Scope**
- Rust: `frame`, `proto`, `ipc` (both runtime dirs, `instanceId` dedupe), `host` (strict argv, router, auth, session binding, chunking, ping, session_end, `test_config` gate), `mcp` (tools.json, per-call readonly/timeout rules, deadlines, cancel, progress/extend, readonly retry under `.r1`, `version_mismatch`), `install`/`uninstall` (atomic upgrade), `doctor` (basic).
- Module format and `format` lint (ARCHITECTURE.md §1.3).
- Extension:
  - port, reconnect and alarms watchdog;
  - dispatch with deadline, AbortController and dedupe; extension-owned deadlines; `not_started` vs `timeout`; abort of in-flight and queued calls on `onDisconnect` and `session_end`; `__ffa.abort(id)`;
  - per-tab queue, with queue-expiry `not_started` and `tab_unresponsive` fast-fail;
  - persistent `instanceId`, `tools_hash` in `hello`;
  - dynamically registered listeners (`webRequest` per agent tab);
  - background-timed steps and synchronous layout reads (no rAF, ARCHITECTURE.md §2.7);
  - `policy.check` skeleton (group membership, restricted schemes, test auto-approve);
  - sessions and groups;
  - agent injection on commit, plus the buffer-only MAIN console script registered with `registerContentScripts` at `document_start` for agent-tab origins (S6, ARCHITECTURE.md §2.4);
  - group creation that survives a failure between `tabs.group` and `tabGroups.update` (S13).
- Tools:
  - `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`;
  - `navigate` (real load wait);
  - `computer`: `screenshot`, `left_click` by ref and by coordinate, `type`, `key` (basic table);
  - `form_input`;
  - basic `read_page` (Stage 1 without vendored roles, CiC lines, refs);
  - `__noop`.
- Tab Context suffix and sanitiser.

**Acceptance**
- All of `cargo test` §2: frame, lint, host_router, mcp_end_to_end (including no-replay, retry id, version mismatch), install (including reinstall while a host runs).
- `tabs.test.mjs`, `navigate.test.mjs` (core), and `computer.test.mjs` for screenshot, left_click and type/key.
- `form_input.test.mjs`.
- `reliability.test.mjs`: host-kill no-replay, queued calls dropped on disconnect, `not_started` from the queue, and 1 s idle survival.
- `background_tab.test.mjs` for the M1 tools (S16 decided).
- **Manual smoke:** a real Claude Code session on the user's FireDragon opens a tab, reads, clicks and fills a form on the fixture site. This is the one step that touches the real profile, and it is done by the user, deliberately.

## M2: Page model

**Scope**
- `tools/vendor.mjs` with Playwright roleUtils, Readability and gifenc, plus NOTICE.
- Full Stage 1 and Stage 2: visibility, modal, states, interactivity, hints, scroll and rows, sibling compression, budget, header.
- Ref lifecycle: floors, re-resolve, stale variants, occlusion.
- Closed shadow DOM.
- Frame composition with `ref_fK_N`.
- `find` (local scorer).
- `get_page_text` (Readability and landmarks).
- `read_page` params `scope` and `frames`.

**Acceptance**
- JS units: refs, shape/format goldens, find (about 60 cases), vendor.
- E2E: `read_page.test.mjs`, `refs.test.mjs`, `find.test.mjs`, `text.test.mjs`.
- Oracle suite green with an allowlist, if S9 passed.
- The 1k and 5k `read_page` rows of ARCHITECTURE.md §8 met at the 2× CI factor in `perf.test.mjs`.

## M3: Actions and observability

**Scope**
- The rest of `computer`: right, double and triple click; hover; drag (both kinds); scroll with measured movement; scroll_to; zoom; wait; modifiers; repeat; save_to_disk.
- Full key table with emulated defaults.
- Effect detection with first-change resolution, passive baseline and counted-change rules (INPUT.md §4).
- New-tab note.
- `wait_for`, `browser_batch`.
- `read_console_messages` (MAIN hook), `read_network_requests` (webRequest, agent tabs only).
- Dialog policy and `handle_dialog`; beforeunload tracking and `force` (the layered neutraliser from S8; `navigate_beforeunload_blocked` predicted from `navigator.userActivation.hasBeenActive`).
- `dialog_blocking`: detect and report a native dialog that opened before the per-tab hook landed (S6).
- L0 fixes from S12: no compatibility mouse events after a cancelled `pointerdown`; a decision on the `setPointerCapture` shim (INPUT.md §3.5).
- `resize_window`.
- `javascript_tool` (toggle; MAIN path; userScripts path).

**Acceptance**
- `computer.test.mjs` complete (every action).
- `input_fidelity.test.mjs` L0 matrix, with `trusted-gate` reported as `effect: none`, also on `noisy.html`.
- `wait_for.test.mjs`; `background_tab.test.mjs` for every M3 action.
- `batch`, `console`, `network`, `dialogs`, `js` (including `csp_blocked`) and `window` tests.
- JS units: keys, effect, batch, capture-math.

**Note:** if S7 passed, L1a work (M5) may start in parallel here. It is the only route to CiC-level trusted input on this browser without side effects.

## M4: Safety, sessions, files and media

**Scope**
- Permission engine:
  - classes, grants, the three modes, protected inputs with the two-phase check and per-key re-check;
  - frame-origin grants for cross-origin frames;
  - approval window with screenshot and click point;
  - origin pin and withheld results;
  - blocklist; restricted pages.
- Pause and Stop.
- Sanitisers complete (control-tag neutralisation, redaction).
- `request_user_tab` (pick-tab window), `list_connected_browsers`, `select_browser`, `switch_browser`.
- Approval window unfocused plus notification (the no-focus assertion runs headed only, S17), approval progress text; spike S20 (MCP elicitation for approvals, opt-in) evaluated and either wired or recorded as declined.
- Orphan-group cleanup on startup; incognito exclusion; default `cookieStoreId`.
- `file_upload` (Rust hook and chunking), `upload_image`, `gif_creator` (gifenc, overlays, download).
- `shortcuts_list` and `shortcuts_execute` stubs.
- `session_end` cleanup.
- `doctor` complete.

**Acceptance**
- `security.test.mjs`, `redteam.test.mjs`, `files.test.mjs` (3 MB chunked upload, 10 MB and 10 MB+1 boundaries), `gif.test.mjs`.
- `browsers.test.mjs`, `pick_tab.test.mjs`, `shortcuts.test.mjs`; `batch.test.mjs` hook-item rejection.
- `reliability.test.mjs` complete: wedged port, two sessions, per-tab queue.
- JS units: policy decision table, sanitize.
- Rust: hooks tests.

## M5: Parity and fidelity

**Scope**
- L1a: the `extension-experiment` flavor (JSWindowActor plus EventUtils), `trusted:true`, auto selection, version pinning, L0 fallback.
- Perf suite against every ARCHITECTURE.md §8 target.
- The parity report generator.
- Re-verify CiC defaults against a current CiC build. The research came from a third-party deobfuscation of about v1.0.102.

**Acceptance**
- `trusted.test.mjs`: `isTrusted=true`, real `:hover`, `trusted-gate` succeeds, OOP iframe.
- `perf.test.mjs`: every ARCHITECTURE.md §8 target at the 2× CI factor or better, with hidden agent tabs.
- Optional, not a gate: one green `make test-e2e-headed` run in a nested compositor (TEST-PLAN.md §4.5).
- `make amo-lint` works (container or vendored toolchain, ARCHITECTURE.md §7.9), so M6 starts with a working validator.
- `tests/e2e/out/parity.md`: all 23 CiC tools, every `computer` action (including `triple_click`) and the extras covered by passing **e2e** tests (17 supported, 6 degraded with reasons). Rust-only tests do not count for a tool.
- 20 consecutive green e2e runs, which is the flake gate.

## M6: Name and AMO (later, per the user: "na koniec")

**Scope**
- Final name without "Claude". Rename the host name, gecko id, MCP server name, group title and paths in one change.
- `amo` flavor:
  - `strict_min_version` 153 (current ESR);
  - no `userScripts`;
  - `javascript_tool` policy decided (opt-in or dropped);
  - `data_collection_permissions`.
- Reviewer notes, source submission (vendor script = build instructions), listing, and companion install docs per OS.
- macOS and Windows install paths.
- Flatpak and Snap notes.
- AMO listed submission through the Developer Hub form (owner's decision 2026-12-10; unlisted signing stays optional).

**Acceptance**
- The listed version passes AMO review.
- The e2e suite is green on stock Firefox release (`GILLIE_FIREFOX`).
- `cargo test` is green on macOS and Windows CI runners.

**Status (2026-12-13): done. Gillie 0.1.0 is accepted and public on addons.mozilla.org (https://addons.mozilla.org/firefox/addon/gillie/); tag `v0.1.0` and its GitHub Release are published; README and INSTALL point to the listing.**

Status before the listing (2026-12-10): code pushed, CI green on linux, macos, windows and amo; publishing waited for the owner.
- Done and checked:
  - name Gillie everywhere (`product.json` plus `tools/rename.mjs`; ADR-26);
  - `amo` flavor: 153 minimum (current ESR), no `userScripts`, `javascript_tool` opt-in and off by default, `data_collection_permissions`;
  - `make amo-lint-amo` 0 errors, every warning explained in docs/AMO.md;
  - reproducible xpi and source archive; reviewer notes within AMO's 3000 characters, listing (EN/PL), privacy policy, the submission form field by field;
  - docs/INSTALL.md per OS with Flatpak and Snap notes; macOS and Windows companion paths;
  - the e2e suite green on stock Firefox 162.0 (`make test-e2e-firefox`) and on FireDragon (`make test`);
  - agent guidance in `extension/tools.json`: server `instructions` (≤ 2048 characters, `tests/lint.rs`), tool descriptions checked against the code; `gillie mcp` leaves `__noop` and `_ax_probe` out of `tools/list`;
  - 1280×800 listing screenshots with EN/PL captions (`docs/screenshots/amo/`, docs/AMO.md section 7);
  - pushed to https://github.com/SzymonSow/gillie; CI (`.github/workflows/ci.yml`, pinned actions) green, including `cargo test` on macos-15 and windows-2025.
- Ready-made companion binaries: `.github/workflows/release.yml` builds static Linux (x86_64, aarch64), universal macOS and Windows x86_64 binaries, `SHA256SUMS` and provenance attestations, smoke-tests `install.sh` / `install.ps1` on each OS, and on a `v*` tag publishes them as a GitHub Release. `make test-install-script` is green locally on Linux; the build and smoke-test jobs run on GitHub on every main push that touches the companion or the scripts (green at 3307ec1); publishing has not run yet (no tag).
- Not verified: macOS and Windows end to end with Firefox; the Flatpak, Snap, Gatekeeper and MSIX notes; signing with real AMO keys.
- Left for the owner:
  - tag the submitted commit `v0.1.0` (must equal the `Cargo.toml` version) and push the tag; the tag publishes the release with the binaries, which must exist before the AMO submission because the listing points to the one-line installer;
  - confirm the gecko id `gillie@gillie` (permanent on AMO);
  - the AMO account (2FA, Developer Agreement) and the listed submission through the Developer Hub form (docs/AMO.md, "Submission form: field by field"); unlisted signing (`make sign-unlisted`) is optional and not used for it;
  - migrate the live codename install by hand (docs/INSTALL.md, the "Upgrading from the … codename build" section).
