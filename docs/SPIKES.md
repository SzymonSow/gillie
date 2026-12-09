# M0 spike results

Measured on FireDragon 13.14 (Gecko 161), headless, inside the e2e harness namespace (temp HOME, temp profile, `--no-remote`), December 2026. Every spike is a test in `tests/e2e/spikes/*.test.mjs`, written failing-first, and runs with `make test-spikes` (part of `make test`). Probe add-ons live in `tests/e2e/spikes/fixtures/`, fixture pages in `tests/e2e/site/spikes/`.

| Spike | Result | Design change |
|---|---|---|
| S1 event page survives idle | pass | none (ADR-2 stands) |
| S2 NM manifest under temp HOME | pass | none |
| S3 ISOLATED sandbox shared | pass | none (§2.5 stands) |
| S4 trusted `insertText` from ISOLATED | pass | INPUT.md: ISOLATED also fires a trusted `beforeinput` |
| S5 `captureTab` on background tab | partial | fallback adopted: CSS viewport and dpr come from the agent |
| S6 commit-time MAIN hook | **fail** | fallback adopted: `registerContentScripts` console buffer |
| S7 L1a Experiment | pass | INPUT.md §5: `safeForUntrustedWebProcess`, subtree lookup |
| S8 beforeunload | pass | `force` = layered neutraliser |
| S9 Marionette AX oracle | pass | none |
| S10 `getFrameId` | pass | frameIds are not i32 |
| S11 Xray IDL `onclick` | pass | none |
| S12 L0 matrix | pass (3 findings) | INPUT.md §3.1, §3.2, §3.7 corrected |
| S13 tab groups headless | pass | none |
| S14 offline launch | pass | none |
| S15 | retired | |
| S16 hidden-tab throttling | pass (docs wrong in details) | §2.7 wording; IO/lazy stall in hidden tabs; hidden tabs stay default |
| S17 BiDi on popup pages | pass | `focused:false` is ignored headless; focus check moves to the headed run |
| S18 harness namespace | pass | none |
| S19 bytes into a page | partial | no 1 MB slicing; one base64 string arg |
| S20 MCP elicitation for approvals | wired, opt-in | off by default; never for protected inputs or unknown origins |

## S1: MV3 event page with an open native port vs `extensions.background.idle.timeout=1000`

- **Result:** pass.
- **Evidence:** real `extension/`: 6 s after `hello` the same host pid is alive, one instance file, one `host start` in the log (3/3). Probe add-on with a port open: 1 boot, 2 alarm ticks, no `port-down` in 8 s. Control without a port, same window: 3 boots, so the page really is suspended about 1 s after each alarm and the test can fail.
- **Decision:** MV3 event page (ADR-2). The MV2 `persistent:true` fallback is not wired. Event-page restart handling (`storage.session`, alarm watchdog) matters only while no port is open.

## S2: NM manifest found under the temp HOME for a BiDi-temporary add-on

- **Result:** pass.
- **Evidence:** `hello` arrives while the system NM dirs inside the namespace (`/usr/lib/mozilla/native-messaging-hosts`, tmpfs) are empty, so the manifest came from `$HOME/.mozilla/native-messaging-hosts/gillie.json`.
- **Decision:** primary path; no system-dir fallback. Follow-up (M1): the harness switches to `gillie install --no-claude` once install writes the manifest.

## S3: `executeScript({func})` in ISOLATED shares the sandbox of injected files

- **Result:** pass.
- **Evidence:** a marker set by `files:['agent.js']` is read by the next `func`; `globalThis.__ffa.global === globalThis`; state persists across func calls and from func to a later file. MAIN and `window.wrappedJSObject` see `__ffa` as `undefined`. All calls return the same `documentId`.
- **Decision:** ARCHITECTURE.md §2.5 as designed (`func:(cmd)=>globalThis.__ffa.run(cmd)`); no `tabs.sendMessage` for calls. `documentId` detects a document change; the NOT_LOADED probe is `typeof globalThis.__ffa`.

## S4: `execCommand('insertText')` from ISOLATED gives a trusted `input`

- **Result:** pass, plus a finding.
- **Evidence:** ISOLATED, on `<input>` and contenteditable: returns `true`, value `abc`, events `beforeinput` then `input`, both `isTrusted:true`, `inputType:insertText`. From MAIN: one trusted `input` and **no** `beforeinput` (MAIN ran first, so not an ordering artefact).
- **Decision:** L0 `insertText` runs from ISOLATED; the MAIN fallback is not needed. INPUT.md §3.2 corrected: the trusted `beforeinput` is cancelable, so a page that calls `preventDefault` leaves the value unchanged and effect detection must report that.

## S5: `captureTab` on a background tab: scale/zoom math and `tab.width`

- **Result:** partial. Capture and the scale math work; `tab.width` is the CSS viewport only at zoom 1.
- **Evidence:** viewport 1014×652, dpr 1, `document.hidden` true. Full png 1014×652 with correct pixels; scale 0.5 gives 507×326; a 100×100 `rect` is document-relative (captures off-screen content after scrolling). At `setZoom(1.5)`: `tab.width/height` stay 1014×652, `innerWidth/innerHeight` become 676×435, dpr 1.5; full capture stays 1014×652; `rect` 100×100 gives 150×150 (75×75 at scale 0.5). Capture never activates the tab.
- **Decision:** the documented fallback. Output size = rect × scale × `devicePixelRatio` (dpr already includes page zoom); without a rect the frame is the viewport in device px. The agent reports `innerWidth/innerHeight/devicePixelRatio` before capture, and `shared/capture_math` maps frame px to CSS px by dividing by that dpr. Unit case: zoom 1.5, 1014 device px → 676 CSS px.
- **Correction (M1 review):** S5 ran at screen dpr 1 only. Firefox draws `rect × scale × zoom` and uses the screen dpr only when no `scale` is passed, so capture passes `scale = plan.scale × devicePixelRatio / zoom`; `tests/e2e/hidpi.test.mjs` runs with `layout.css.devPixelsPerPx=2`.

## S6: commit-time MAIN-hook injection: missed early console output and dialogs

- **Result:** **fail** (the gap is real); the fallback passes.
- **Evidence:** 85 KB loopback page with 9 console marks. Counts are summed over 3 runs of the test (8 loads per cell per run). Reused agent tab: foreground 24/24 loads missed 7–9 marks, background 23/24. The hook lands at 11–20 ms, after DOMContentLoaded (7–16 ms). A head-time dialog would escape in 47/48 loads. Fresh tab, first load: a native dialog escaped in 4/96 loads. Fallback `registerContentScripts({world:"MAIN", runAt:"document_start"})`: accepted by Gecko 161, listed by `getRegisteredContentScripts`, **0 missed marks in 48/48 loads** (reused tab; the test now also asserts zero misses for the fresh-tab dialog loads).
- **Decision:** the console hook is a buffer-only MAIN script registered at `document_start` for the origins of open agent tabs (ARCHITECTURE.md §2.4). Dialog and beforeunload shims stay armed per tab by `executeScript`, because an origin-wide dialog shim would also answer dialogs in the user's own tabs of that origin. Early dialogs can therefore still escape and block the tab; M3 designs `dialog_blocking` detection (BiDi still evaluates during a native modal; whether `executeScript` does is unmeasured).

## S7: unsigned Experiment add-on on FireDragon; `EventUtils` in a JSWindowActor

- **Result:** pass (all three parts).
- **Evidence:**
  - Load: MV3 XPI with `experiment_apis` installed with `temporary:false` (`xpinstall.signatures.required=false`, `extensions.experiments.enabled=true`): `signedState:0`, `isActive:true`, `browser.ffaSpike` present, and still present after a clean quit and relaunch on the same profile.
  - Hidden background tab (`visibilityState=hidden`, `hasFocus=false`): `synthesizeMouseAtPoint` gives trusted pointerdown/mousedown/mouseup/click and real `:hover`; `sendString("hi")` gives trusted keydown/input and value "hi". About 150 ms per call including the test's HTTP relay.
  - Out-of-process cross-site iframe (different `osPid`, `webIsolated=` remote type): frame-local coordinates give trusted events on the frame's button. `webNavigation` frameId maps to `BrowsingContext.id` through `top.getAllBrowsingContextsInSubtree()`; a live frameId of another tab is refused (and accepted with its own tabId).
- **Decision:** L1a stays; M5 may start in parallel after M1. Gecko 161 lessons recorded in INPUT.md §5: `registerWindowActor` needs `safeForUntrustedWebProcess: true` (else `getActor` throws "doesn't match remote type"); the child module loads from a `resource://` substitution of `extension.rootURI`; the parent resolves frames through the tab's subtree, not a global `BrowsingContext.get`; actor errors are rethrown as `ExtensionError` with the message.

## S8: beforeunload prompt without sticky activation; `force` neutraliser

- **Result:** pass.
- **Evidence:** five registration variants (`listener`, `capture`, `property`, `attribute`, `late`), navigation by `tabs.update`. No interaction or an L0 synthetic click: `hasBeenActive=false`, no prompt (5/5 each). Trusted BiDi click: `hasBeenActive=true`, prompt (5/5). Neutraliser after real activation: removal only (tracked listeners plus `onbeforeunload=null`) leaves `listener` and `capture` prompting; layered (removal, a capture-phase `stopImmediatePropagation` on window, no-op `BeforeUnloadEvent.prototype.preventDefault`/`returnValue`) gives 5/5 no prompt.
- **Decision:** in L0 a prompt can only follow the user's own interaction. `navigate_beforeunload_blocked` is predicted from `navigator.userActivation.hasBeenActive`, not from counting tracked handlers (early handlers are invisible, S6). `force` = the layered neutraliser, still best effort (a page holding its own `Event.prototype.preventDefault` reference is untested). Reference code: `tests/e2e/spikes/fixtures/page-hooks-and-dialogs/addon/dialog_hook.js`.

## S9: Marionette `GetComputedRole`/`GetComputedLabel` headless in a temp profile

- **Result:** pass.
- **Evidence:** about 130 ms per element; 13 cases match (button, aria-label, link, heading, label-for, aria-labelledby, wrapping label, img → `image`, nav → `navigation`, tab, list, generic). Quirk: a broken `<img alt>` gives role `generic` and keeps its alt as label.
- **Decision:** `make test-oracle` stays. Compare with role `image`, not `img`. The broken-img case is the first `tests/ax/allowlist.json` entry. Promote the FindElement helpers into `marionette.mjs`.

## S10: `runtime.getFrameId` for cross-origin and sandboxed frames

- **Result:** pass.
- **Evidence:** same-origin, cross-origin (out-of-process), `sandbox="allow-scripts"`, `sandbox=""`, `srcdoc`: `getFrameId(window)` in the frame equals `InjectionResult.frameId`; in the parent `getFrameId(iframeEl)` and `getFrameId(contentWindow)` give the child's id; `getFrameId(window.parent)` is 0. `allFrames` reached 6/6 frames of `getAllFrames`. Content scripts **run** in `sandbox=""` frames. Child frameIds are large (e.g. 10737418241).
- **Decision:** use `getFrameId` directly. frameIds are carried as JSON numbers (u64/f64 in Rust, never i32). Sandboxed frames without `allow-scripts` get the agent and are ordinary frames for policy.

## S11: Xrays expose page-set IDL `onclick`

- **Result:** pass.
- **Evidence:** `el.onclick = fn` (no attribute): through the Xray `typeof el.onclick === 'function'`, `hasAttribute('onclick')` false, calling it runs the page handler. `addEventListener` alone gives `null`.
- **Decision:** IDL-aware clickable heuristic (`typeof el.onclick === 'function'`) plus the role/cursor heuristics for `addEventListener`.

## S12: L0 input matrix baseline

- **Result:** pass, with three fidelity findings.
- **Evidence:** run from a real ISOLATED content script with page-compartment constructors.
  - React-like (value tracker, root-delegated input): typing works (trusted `input`, 3 onChange). Xray `el.value=` from ISOLATED works; `el.wrappedJSObject.value=` is swallowed by the tracker; the native prototype setter works.
  - Radix-like: ctrl-click guard, pointerdown open, pointermove highlight, item select, outside dismiss, JS hover menu all work; CSS `:hover` does not; an `isTrusted` gate counts 0 trusted.
  - contenteditable (mutation-driven editor) works. HTML5 drag with a shared `DataTransfer` delivers the payload; a dnd-kit-like pointer sortable reorders.
- **Findings, applied to INPUT.md (M3 work):**
  1. After `pointerdown.preventDefault()` L0 still sent mousedown/mouseup and focused the trigger; browsers suppress the compatibility mouse events. §3.1 now skips them.
  2. `setPointerCapture` throws `NotFoundError` for synthetic pointerIds. §3.7 lists it; M3 decides between a shim and the documented limit.
  3. `execCommand('insertText')` from ISOLATED fires `beforeinput` (also S4); §3.2 item 6 corrected, the synthetic `beforeinput` fallback stays behind the effect probe.
- **Decision:** matrix recorded as the `input_fidelity.test.mjs` baseline. `form_input` uses a plain Xray `el.value=` plus `input`/`change`, never `wrappedJSObject.value=`.

## S13: `tabs.group` / `tabGroups` headless

- **Result:** pass.
- **Evidence:** grouping hidden `about:blank` tabs works (new group: title `""`, blue); `tabGroups.update({title, color})`, joining by `groupId`, `tabs.query({groupId})`, `tabGroups.query({title})`, ungroup and `tabGroups.onRemoved` work; the active tab is unchanged.
- **Decision:** ARCHITECTURE.md §4 group flow stands. Group creation is two calls (group, then update), so a failure between them leaves an untitled group; M1 handles it and the orphan sweep (M4) also matches untitled groups holding agent tabs.

## S14: `unshare -rn` offline launch

- **Result:** pass.
- **Evidence:** a nested run with `GILLIE_E2E_OFFLINE=1`: only `lo`; fixtures load on `127.0.0.1` and `localhost`; a page `fetch('http://1.1.1.1/')` fails; `hello` arrives; uBlock absent from `extensions.json`. Online, the same profile installed policy add-ons from AMO within about 20 s.
- **Decision:** offline works. Follow-up (M1): online e2e runs install uBlock into test profiles, so either OFFLINE becomes the default for e2e or the page-resource checks become mandatory. A top-level `GILLIE_E2E_OFFLINE=1 make test-e2e` was not run.
- **Resolved (M2):** OFFLINE is the default for the feature suites (`tests/e2e/offline.mjs`, imported by `m1_helpers.mjs`). Measured cause: online, uBlock's filter-list compile ~30–45 s after launch blocked the extension process event loop for 400–710 ms (background `setInterval` lag), stalling read_page and ref clicks; offline, 360 read_page calls showed no stall.

## S15: retired

The background is classic scripts and loads `tools.json` with `fetch` (ARCHITECTURE.md §1.3).

## S16: background-tab throttling without `focusmanager.testmode`

- **Result:** pass; the design holds, but several §2.7 assumptions were wrong in detail.
- **Evidence:** each tab is measured on its own, starting at tab age 3 s (the first version measured both tabs at once at uncontrolled ages and was flaky). Hidden tab (`hidden` true, `hasFocus` false):
  - rAF fired once in 2 s (not never).
  - `setTimeout` 0/16/250: chained steps 999–1002 ms apart; first fire 0–1001 ms; no 30 s grace.
  - `scrollY` updates at once; `getBoundingClientRect` is synchronous.
  - Scroll events: none within 1.5 s in 6/6 runs at age 3 s; an earlier review run saw one at 64 ms (age 2.4 s, loaded machine), and exploration saw them 0.9–2.9 s late, merged, or only on becoming visible. They can arrive early, late or not at all.
  - `IntersectionObserver` and `loading=lazy`: **never fired within 5 s** in 6/6 runs at age 3 s (two runs in parallel, three rounds). Young tabs (age about 0.4 s) saw IO after 396–701 ms and lazy after 402–1027 ms, so they run only in the first moments of a hidden tab and then stall.
  - Scroll-event, IO and lazy timings are recorded as diagnostics, not asserted.
  - `focus()` moves `activeElement` but fires no focus events.
  - `execCommand('insertText')` returns true with `hasFocus()` false (ISOLATED and MAIN); `input` is trusted.
  - Control, active tab of a `windows.create({focused:false})` window: not hidden, rAF ~120/2 s, timers on time, scroll 3–15 ms, IO 6–15 ms, lazy 17–36 ms, one focus event, **but headless ignores `focused:false`**: the new window takes focus.
- **Decision:** §2.7 items 1–3 hold (no rAF waits, synchronous layout reads, background-timed steps). ADR-14 hidden tabs stay the default until `background_tab.test.mjs` proves the §8 targets; the agent-window fallback is only chosen after a headed re-check of `focused:false` (TEST-PLAN §4.5). Effect detection never counts on scroll events in a hidden tab (it reads `scrollY`), and fixture logs record `activeElement` because focus events do not fire. ADR-14 rechecked against the stall: the design already assumes lazy loading and infinite scroll may not run while hidden (§2.7 item 3, the background-tab note), so the default stands; the stall makes that note the normal case for lazy pages, and `background_tab.test.mjs` must include a lazy-load page when it decides between hidden tabs and the agent window.

## S17: BiDi on `windows.create` popup extension pages

- **Result:** pass.
- **Evidence:** `browsingContext.getTree` lists `moz-extension://<uuid>/approve.html` as a top-level context with its own `clientWindow`; `script.evaluate` works there; a BiDi pointer move/down/up gives exactly one `isTrusted` click. Same for an extension page in a tab. In headless the popup takes focus despite `focused:false`.
- **Decision:** drive `approve.html` / `pick-tab.html` through BiDi; no test hook; the trusted-click assertion stays automatic. The "approval window does not take focus" assertion moves to the headed run (TEST-PLAN §4.5); headless cannot prove it. Tests pin the extension UUID with `extensions.webextensions.uuids`.

## S18: harness mount namespace, Firefox not uid 0

- **Result:** pass.
- **Evidence:** guard test: home is an empty tmpfs, protected paths absent, the probe write never reaches the real files. Browser and host pids have `Uid` equal to the real uid (1000) in `/proc/<pid>/status`. Nested user and network namespaces work inside it (S14).
- **Decision:** namespaces stay on; the no-namespace fallback is not used by default.

## S19: largest byte payload into a page (10 MB `file_upload` ceiling)

- **Result:** partial. `executeScript` args are JSON-only, not structured clone; the byte routes that remain work far past 10 MB.
- **Evidence:** a `Uint8Array` arg fails (`Unserializable arguments`); an `ArrayBuffer` arg silently arrives as `{}`. A base64 string arg turned into a `File` is intact at 1–32 MB (64 MB and a plain 128 MB string also passed in one-off manual exploration; the suite stops at 32 MB); at 10 MB, `Uint8Array.fromBase64` plus `new File` takes 8–11 ms. `tabs.sendMessage(tabId, Uint8Array, {frameId})` arrives as a real `Uint8Array`, intact up to 32 MB in the suite (64 MB in manual exploration only; 23–50 ms at 10 MB).
- **Decision:** no 1 MB slicing in the page. `file_upload` bytes go to the frame as **one base64 string arg**, decoded in the agent with `Uint8Array.fromBase64` (no listener needed). Typed arrays and ArrayBuffers are never passed as `executeScript` args; dispatch asserts it. Host→extension native frames are still capped at 1 MiB, so chunking stays on that hop only (ADR-4).

## S20: approvals answered in Claude Code (MCP elicitation, M4)

- **Result:** wired, opt-in. Evaluated in M4 rather than measured in M0: it needs the approval engine.
- **Mechanism:** two gates in `gillie mcp` (`src/mcp.rs`): the client declared `capabilities.elicitation` at initialize, and the extension's approval progress frame carries `elicit: {message, protected}`. The extension adds `elicit` only while the popup option "Accept approvals answered in Claude Code" (`storage.local.acceptMcpApprovals`) is on. `gillie mcp` then sends `elicitation/create` with a required `decision` of `once|always|deny`; accept forwards `approval_answer{id, decision}`, decline forwards `deny`, cancel leaves the decision to the Firefox window. Whichever answer comes first settles the call; when the call finishes or the progress moves on, the question is withdrawn with `notifications/cancelled`.
- **Evidence:** `tests/mcp_end_to_end.rs` drives the real binary against the fake extension (capability declared, question sent, answer forwarded, withdrawn on finish); `tests/js/policy_flow.test.mjs` checks that the progress carries `elicit` only when opted in, and that `approval.answer()` is ignored with the option off and for protected-input prompts even with it on (unknown-origin prompts take the same `fresh` path). Not checked against a real Claude Code client, and there is no browser e2e: the e2e MCP client answers server requests with -32601.
- **Decision:** keep it opt-in (ARCHITECTURE.md §7.3): the extension cannot tell an elicitation answer from any process holding the socket token.
