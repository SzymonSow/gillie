# Architecture decision records

Format: **Decision**, then **Rejected** alternatives with the reason for each, then **Consequences**. All ADRs have status *accepted (design phase)* unless noted. Three proposals were judged against each other: extension-first, bidi-first and hybrid-reliability. Two judges picked hybrid-reliability and asked for grafts from the other two; those grafts are folded in below.

---

### ADR-1: One Rust binary, extension does the browser work, host is a dumb router

**Decision**
- A single crate builds one binary, `gillie`. Its argv picks the role: `mcp` | `install` | `uninstall` | `doctor` | host (the default).
- Firefox launches the host with `<manifest path> <extension id>`, and a native manifest has no `args` field, so the host has to be the fallback role.
- The host routes frames by id. It holds no tool logic, no timeouts and no retries.
- All tool logic lives in the extension. Rust hooks exist only where the browser cannot help: reading and writing local files, browser selection, install.

**Rejected**
- **bidi-first's Rust daemon orchestrating every tool.** It doubles the code across two backends and the e2e matrix. It also needs BiDi for its best features (see ADR-8).
- **Several binaries.** More install surface, and no benefit.
- **Python or Node companion.** The user asked for Rust. Rust also gives a single static binary, startup in milliseconds, and no runtime on PATH.

**Consequences**
- Adding a tool means editing `tools.json` and JS. Rust changes only for transport concerns.

### ADR-2: MV3 event page (`background.scripts`), not MV2 persistent

**Decision**
- MV3 with an event page.
- An open `connectNative` port exempts the page from idle termination. This is source-verified in FireDragon 161 `ext-backgroundPage.js`: `hasActiveNativeAppPorts`, reset reason `"nativeapp"`, and measured by spike S1 (no restart in 6× the 1 s idle timeout; a control without a port restarts).
- `alarms`, `onStartup` and `onInstalled` reconnect if the port is down.
- State lives in `storage.session`.

**Rejected**
- **MV2 `persistent:true`.** It works and AMO still accepts it. But MV3 adds `userScripts.execute` and `documentId` (153), keeps blocking webRequest in Firefox, and is the forward-compatible AMO choice. S1 passed, so the MV2 fallback is not wired.
- **`service_worker`.** Not supported by Firefox.

**Consequences**
- The isolated world cannot `eval`. That is irrelevant, because string execution happens only in MAIN or USER_SCRIPT worlds.
- Host permissions are user-revocable, so we check `permissions.contains` and handle `onRemoved`.

### ADR-3: Transport is native messaging plus a local socket, and the host listens

**Decision**
- Claude Code talks MCP over stdio to `gillie mcp`.
- `gillie mcp` connects over a unix socket (loopback TCP on Windows, ADR-40) to the host, authenticating with a token and a peer user check.
- The host talks native messaging to the extension.
- The socket and instance file appear only after the extension's `hello`.

**Rejected**
- **HTTP server plus polling (the prior art).** About 0.5 s latency per hop, cascading fixed 30 s timeouts, and commands replayed after a timeout.
- **Extension to a localhost WebSocket with no native host.** No free auth: native messaging allows only listed extension ids to spawn the host. It also needs its own port management, and the user chose a native companion.
- **The MCP server listens and the host connects.** That breaks with two Claude sessions.
- **`interprocess` crate.** On Linux its namespaced names map to abstract sockets, which have no file permissions. Plain tokio is enough.

**Consequences**
- N Claude sessions per browser and N browsers are supported.
- The only per-call cost is one socket hop plus one stdio hop.

### ADR-4: One framing for every link, and byte-level chunking toward the browser

**Decision**
- A 4-byte native-endian length plus UTF-8 JSON (`LengthDelimitedCodec`), with a 64 MiB read cap.
- Host→browser frames over 1,000,000 B are split into 600,000-byte raw slices and base64-encoded.
- One stdout writer task. No echo.

**Rejected**
- **Chunking JSON substrings.** Re-escaping can grow them without bound.
- **Raising the Firefox pref `webextensions.native-messaging.max-input-message-bytes`.** It is test-only and not portable.

### ADR-5: No replay; absolute deadlines; only readonly calls retry

**Decision**
- **Mutating calls execute at most once; readonly calls may run twice.** Readonly is decided per call from the tool and its args (`tabs_context_mcp{createIfEmpty}` and `clear:true` reads are not readonly).
- Every call carries `deadline_ms`, and the extension owns it: it answers `not_started` (guaranteed not executed: refused, duplicate, expired or stopped while queued) or `timeout` (may have run) before `gillie mcp` gives up at `deadline + 1 s`.
- The extension refuses expired or duplicate ids, and aborts between steps on cancel, deadline, Stop, `session_end` or port disconnect. Queued calls are dropped on disconnect, so nothing the model was told failed runs later. Content-side work stops through `__ffa.abort(id)`.
- A broken connection fails non-readonly calls with "may or may not have run". Readonly calls retry once within the deadline under a new id `<id>.r1`, so the event page's dedupe set (which survives a host restart) does not refuse them.
- `extend_ms` progress covers approvals and the user tab pick.

**Rejected**
- **Fixed per-hop timeouts.** That was the prior art's 30 s cascade. Claude Code itself imposes no 30 s ceiling: the idle timeout is 30 min and is reset by progress.
- **Queue-and-deliver-later.** It caused late replays in the prior art.
- **Blind retries of input.** They can double-submit.

### ADR-6: `extension/tools.json` is the single source of truth, with a generic Rust forwarder

**Decision**
- Rust embeds the file with `include_str!` and implements `list_tools`/`call_tool` once, generically.
- Per-tool metadata (timeout rule, readonly, permission class, size limit) lives in `_meta`; readonly, permission and timeout may depend on the args (ARCHITECTURE.md §3.4, table in TOOLS.md §0.1).
- `tools.json`'s SHA-256 is exchanged in `hello`/`welcome`; a mismatch between binary and extension is a `version_mismatch` error, never silent schema drift.
- A unit test lints the file against Claude Code's schema rules.

**Rejected**
- **Per-tool `#[tool]` functions in rmcp.** They duplicate the schemas and drift.
- **`protocol/tools.json` outside the extension.** The XPI must contain the file, and keeping it inside avoids a copy step.

### ADR-7: Input is L0 synthetic by default, with L1a trusted on FireDragon via a WebExtension Experiment

**Decision**
- L0: content-agent event sequences, `execCommand('insertText')` (trusted `input`), emulated default actions, instant scrolling, and effect detection.
- L1a: a separate FireDragon-only flavor with a per-frame JSWindowActor calling Gecko `EventUtils`.
  - `isTrusted=true`, with no `navigator.webdriver`, no pref rewrites and no open port.
  - Enabled automatically when present and within the tested Gecko range.
  - `scroll` stays L0 instant in both modes.

**Rejected**
- **OS-level injection** (uinput, XTest, SendInput, CGEvent). On Wayland a window cannot learn its screen position. It takes over the user's cursor, needs the window focused and visible, and cannot run headless.
- **WebDriver BiDi trusted mode** (ADR-8).
- **L0 only.** It cannot pass `isTrusted` checks, activation-gated APIs or canvas editors, and the user wants everything CiC has.

**Consequences**
- On stock Firefox (AMO), input fidelity is below CiC. This is reported as `effect: none`, never hidden.
- L1a depends on internal Gecko paths, so it is pinned and falls back to L0.
- S7 passed on FireDragon 161: the unsigned Experiment add-on survives a restart, and `EventUtils` gives trusted events in hidden tabs and out-of-process iframes. The actor must be registered with `safeForUntrustedWebProcess: true` (INPUT.md §5).

### ADR-8: WebDriver BiDi only in tests, never in the product

**Decision**
- The e2e harness uses BiDi on a throwaway profile:
  - `webExtension.install` with a temporary add-on, so no signing is needed;
  - `script.evaluate` as an independent oracle.
- The product never needs `--remote-debugging-port`.

**Rejected: BiDi trusted mode on the user's daily profile**
- Measured on FireDragon 161:
  - it requires a restart with `--remote-debugging-port`;
  - it sets `navigator.webdriver=true`, which Google sign-in and Cloudflare react to;
  - it rewrites about 100 prefs (Safe Browsing and autofill off, and more) unless `remote.prefs.recommended=false` is set, and those prefs were observed to persist;
  - it shows the robot icon in the URL bar;
  - it gives any local process unauthenticated control, with only one session allowed, and leaves a race window at startup.
- The experimental "dynamic start" has no UI in 161, prompts with Deny as the default, and is moving to container isolation (bug 2096809). Container isolation would hide the user's logged-in tabs.
- Revisit only if users demand trusted input on stock Firefox.

### ADR-9: Page model is our own DOM walker with vendored Playwright roleUtils, in the ISOLATED world

**Decision**
- Stage 1 is one read-only walk that produces RawNode JSON. Roles and names come from Playwright `roleUtils`/`domUtils`/`cssTokenizer` (Apache-2.0), converted with Node's `stripTypeScriptTypes` and pinned to a tag.
- Stage 2 is pure and node-tested.
- The walk runs in the ISOLATED world, so pages cannot poison prototypes or read the ref map.
- It walks closed shadow roots through `openOrClosedShadowRoot`, which is Firefox-only.

**Rejected**
- **Writing accname from scratch.** Large and error-prone.
- **dom-accessibility-api.** Viable, but Playwright's code is what Playwright MCP is proven on, and it bundles visibility and caches.
- **Porting CiC's tree generator.** It is Anthropic's code, is simplistic (a tag map), and does not reach shadow DOM.
- **MAIN world by default.** Tamper risk. It is used only if the Xray cost misses the budget (B5).
- **Browser accessibility API.** No WebExtension exposes it.

### ADR-10: CiC's `ref_N` line format, not Playwright's `[ref=e12]`

**Decision**
- Lines are `role "name" [ref_N]` with a 1-space indent, CiC attributes (`href="…"`), and Playwright-style bracketed state flags.
- Subframe refs are `ref_fK_N`.

**Rejected**
- **Playwright's YAML-like `- role "name" [ref=e12]`.** Claude knows it, but CiC skills and prompts expect `ref_N`, and the token difference is negligible.

### ADR-11: `read_page` keeps CiC's viewport default, made explicit

**Decision**
- With `filter` omitted, the tree is scoped to the viewport, as in CiC.
- The header always says `scope: viewport` and how to widen it.
- ★`scope:"page"` lifts the scoping for omitted and `interactive`.
- Overflow truncates at a line boundary with CiC's footer and is never an error. The CiC inventory verified that CiC truncates too, which corrected a claim in the ax research.

**Rejected**
- **Whole page by default** (extension-first). It breaks parity, and on big pages it means a truncated wall of text.

### ADR-12: `find` uses a local lexical scorer

**Decision**
- Weighted fields, NFKD diacritic folding and EN+PL role words.
- CiC output format.
- Claude Code, the caller, makes the final pick from the candidates.

**Rejected**
- **An LLM call like CiC's Haiku.** An MCP server cannot call a model, and holding an API key is out of scope.
- **MCP `sampling/createMessage`.** Claude Code support is unverified. It may be added later behind a capability check.
- **`claude -p` subprocess.** Slow, costly, and surprising.

### ADR-13: Inject only into agent and adopted tabs

**Decision**
- No static `content_scripts` and no global MAIN-world registration.
- The background injects `agent.js` (ISOLATED) and `main_hook.js` (MAIN, `injectImmediately`) with explicit frameIds:
  - when a tab joins a session;
  - on every `webNavigation.onCommitted` of an agent tab.

**Rejected**
- **hybrid's `<all_urls>` MAIN hook gated by a "synchronous storage.session check".** No synchronous storage API exists in content scripts, so the gate cannot work. A global hook also instruments the user's own tabs, which is a privacy and AMO problem.
- **Static `all_frames` content scripts everywhere.** Same footprint issue.

**Consequences**
- The earliest inline-script console output and dialogs may be missed. Spike S6 measures it; the fallback is a buffer-only `registerContentScripts` limited to agent-tab origins.

### ADR-14: The agent group goes in the current window, as background tabs

**Status:** accepted. Spike S16 confirmed the hidden-tab design (ARCHITECTURE.md §2.7) and was rechecked after IO and lazy loading were found to stall in hidden tabs older than about 2 s; `background_tab.test.mjs` still has to prove the §8 targets, including a lazy-load page.

**Decision**
- `createIfEmpty` creates an `about:blank` background tab in the last-focused normal, **non-private** window and groups it, orange, titled `Gillie·<sid4>`. If all normal windows are private, a non-private window is created unfocused.
- Agent tabs open in the default container, whatever container the user's current tab uses (M6: `tabs.create` without a `cookieStoreId` already does that, so the `cookies` permission was dropped).
- On startup, orphaned `Gillie·*` groups restored by session restore are closed (if only `about:blank`) or ungrouped.
- The design does not depend on the hidden tab's clock (ARCHITECTURE.md §2.7). If `background_tab.test.mjs` shows hidden tabs miss the e2e or §8 targets, the default becomes a **dedicated unfocused agent window** holding the group, but only after a headed run confirms `focused:false` leaves focus with the user; headless ignores it (S16).

**Rejected**
- **A new window, as CiC does, by default.** It steals focus and clutters tiling WMs. It stays the fallback, created with `focused:false`.
- **Activating the agent tab in its window for each action** (`tabs.update({active:true})`). The group lives in the user's own window, so this would switch the tab the user is looking at on every click.

**Consequences**
- A small deviation from CiC, documented in TOOLS.md.
- Hidden agent tabs are throttled by Firefox; lazy-loading and debounced page work may lag, reported by the background-tab note.
- CiC closes the group on `/clear`; an MCP server is not told about `/clear`, so Gillie cleans up only on `session_end` (documented gap).

### ADR-15: One policy choke point in background dispatch; approval UI only in extension pages

**Decision**
- `policy.check(session, tool, class, tabId, origin, target)` runs before any page interaction, for every tool, batch item and L1a action. It is a pure decision table with unit tests.
- Page-state-dependent rules use two phases: the agent *resolves* the target (frame origin, protection class) read-only, the background *decides*, and the agent *re-checks* the focused element before every key event, aborting with `permission_denied` if it became protected (TOCTOU).
- The grant origin is the origin of the frame the action lands in, so a cross-origin payment or login frame never rides on the parent site's grant.
- Approvals appear in a `windows.create({type:"popup", focused:false})` extension page, with `isTrusted`-checked handlers, announced by a notification and by MCP progress text. Answering in Claude Code via MCP elicitation is evaluated in M4 (S20) and, if built, is opt-in and never used for protected inputs.
- Protected inputs (password, OTP, cc) always need a fresh approval.
- An origin pin withholds results if the tab changed site.

**Rejected**
- **Policy enforced in Rust** (bidi-first). That was needed only because BiDi bypasses the extension. With ADR-8 the extension sees every action.
- **In-page approval banners.** Spoofable. The prior-art lesson was to check `isTrusted`, and under L1a even that is useless.

### ADR-16: `javascript_tool` is opt-in; `userScripts` only in the FireDragon / self-distribution flavor

**Decision**
- Off until the user enables it in the popup (`js_disabled`).
- Path 1: `userScripts.execute` in the MAIN world, which bypasses CSP. It needs the optional permission.
- Path 2: MAIN-world `executeScript` plus `AsyncFunction`, which is CSP-limited and returns `csp_blocked`.
- CiC's result redaction is on by default.
- Neither path can terminate running code: a timeout abandons the call (documented degradation), and a wedged tab becomes `tab_unresponsive` with user-driven recovery.
- The `amo` flavor keeps path 2, off by default, and drops path 1 (ADR-40 supersedes the planned `--no-string-exec` build).

**Rejected**
- **Always on.** That is the main AMO "remote code" rejection risk.
- **`userScripts` in the AMO flavor.** AMO policy §5 restricts it to user-script managers.
- **Dropping the tool.** That breaks parity. The AMO policy is settled in ADR-40.

### ADR-17: GIF encoding in JS (vendored gifenc), not the Rust `gif` crate

**Decision**
- Frames and overlays live in the extension already, drawn with OffscreenCanvas.
- gifenc (MIT) quantises and encodes in the background.
- The bytes go browser→host, where there is no size cap, when Rust has to write the file.

**Rejected**
- **Rust `image` + `gif` crates.** They add image code and binary size to the host, which ADR-1 keeps as a router.
- **Font rendering for action labels in Rust.** Canvas text is free in JS.

### ADR-18: Screenshots via `tabs.captureTab` with browser-side scaling

**Decision**
- `captureTab(tabId,{format:"jpeg",quality:80,scale})`, with the scale solved for CiC's token budget (each side ≤ 1568 and `ceil(w/28)·ceil(h/28) ≤ 1568`).
- It works on background tabs without focus.
- `zoom` uses a document-relative `rect`.
- Output size is rect × scale × `devicePixelRatio`, and dpr includes page zoom. `tab.width` is the viewport in device px, not CSS px, once the page is zoomed (S5), so the agent reports `innerWidth`, `innerHeight` and `devicePixelRatio` before each capture and `capture_math` uses those.

**Rejected**
- **`captureVisibleTab`.** Active tab only.
- **Resize and encode in Rust.** Needless copies and code.
- **BiDi `captureScreenshot`.** ADR-8.

### ADR-19: E2E in Node 26 with BiDi; Marionette only for the AX oracle

**Decision**
- A zero-dependency harness in Node 26: global WebSocket for BiDi, `node --test`.
- One runtime for unit tests and e2e.
- No packaging step for tests (temporary install from the source directory).
- A separate Marionette run compares roles and names with Gecko (`GetComputedRole`/`GetComputedLabel`).
- The main e2e launch also passes `--marionette`, used only by the harness self-test to read prefs in chrome context (release defaults with `remote.prefs.recommended=false`).
- Isolation from the user's profile is enforced by a user+mount namespace with tmpfs over the real browser and Claude Code dirs, not by hashing files afterwards (spike S18).

**Rejected**
- **A Python stdlib Marionette harness for everything** (extension-first and the ax research). It adds a second runtime for little gain.
- **Proxy-file sideloading into the profile.** Unverified, and not portable to stock Firefox.
- **Selenium or geckodriver.** Dependencies.

### ADR-20: `strict_min_version` 153 for dev and trusted, 140 for the `amo` flavor

**Decision**
- 153 gives `documentId`, `target.documentIds` and `userScripts.execute` with no branches. FireDragon is 161.
- The `amo` flavor sets 140 (ESR 140, which has `data_collection_permissions`). A probe over 140–162 showed MV3 `tabs.captureTab` first in 152, so on 140–151 screenshots, zoom and GIF recording return `unsupported` (feature-detected) and the rest works. Known on 140: `navigate` reports `about:blank` as the landing URL although the tab loaded the page.

**Rejected**
- **153 forever.** That drops ESR 140 users. The claim in one proposal that "ESR 153 is current" is unsupported.
- **Below 128.** No MAIN world. Below 138/139 there are no tab groups.

### ADR-21: No in-page agent overlay

**Decision**
- Visibility comes from the tab-group colour and title, the toolbar badge, and the popup with Pause and Stop.

**Rejected**
- **CiC's orange glow.** It is page DOM, so it is spoofable and removable, and it must be hidden around every capture.

### ADR-22: Effect detection resolves on the first change, capped at 250 ms; never auto-retry

**Decision**
- Resolve at the first *counted* change: target-subtree mutation, focus, value, ARIA, URL, navigation, new tab, newly attached dialog/menu/listbox/alert/live-region content, a non-baseline fetch/XHR, or a body-wide burst above a passive baseline. Beacons, pings and already-polled URLs never count. With nothing, resolve after 250 ms, timed by the background page (hidden tabs clamp content timers).
- The result says `[effect: …]` or `[effect: none — …]` with next steps.

**Rejected**
- **Waiting for 100 ms of quiet, up to 400 ms** (hybrid). Slower for no gain.
- **A fixed 300 ms probe** (bidi-first). Same problem.
- **Automatic retry, or escalation to another layer.** A double action risks a double submit.

### ADR-23: Dialogs are auto-answered in agent tabs, with an explicit `handle_dialog`

**Decision**
- The MAIN hook answers alert → ok, confirm → false, prompt → null, and notes `[dialog: …]` in the next result.
- The hook is armed per tab with `executeScript`, never origin-wide, so it cannot answer the user's own dialogs. Spike S6 showed it lands after inline head scripts, so an early dialog can still appear natively and block the tab; M3 detects and reports that (`dialog_blocking`).
- ★`handle_dialog` sets the answer for the next dialog, or for the whole session.

**Rejected**
- **Letting native dialogs block.** Extensions cannot dismiss tab-modal prompts, so the tab would hang.
- **A fixed policy only.** The model sometimes must accept, for example to confirm a delete.

### ADR-24: Network log is non-blocking `webRequest`, agent tabs only; no bodies in v1

**Decision**
- Non-blocking listeners registered dynamically per agent tab with a `tabId` filter, removed when the tab leaves; they record into per-tab ring buffers. They never observe the user's tabs and never wake the event page during ordinary browsing.
- `webNavigation` and `tabs.onCreated` have no tabId filter; they are registered only while a session is active and discard non-agent events immediately (stated deviation from Principle 3).
- Auth-like values are redacted.

**Rejected**
- **`filterResponseData` by default.** Adds latency, needs blocking permissions, and keeps the page alive. It is possible later as an on-demand per-tab feature.
- **Page-level fetch/XHR hooks.** Spoofable, and miss requests the page doesn't make through them.

### ADR-25: `install` copies the binary to `~/.local/lib/gillie/`

**Decision**
- The NM manifest and the `claude mcp add` entry point at the copy.
- Upgrades work while the old binary runs: write a temp file and `rename()` it into place on unix; on Windows install into a versioned directory and rewrite the manifest and the `claude mcp` entry.

**Rejected**
- **Pointing at `target/release`.** `cargo clean` would break the browser connection silently.

### ADR-26: Native host name `gillie`; gecko id `gillie@gillie`

**Decision**
- Host names must match `^\w+(\.\w+)*$`, so a hyphen is illegal.
- The product name is Gillie (user decision 2026-12-09); it does not contain "Claude". `product.json` is the single identity source and `tools/rename.mjs` rewrites every literal (display name, id, gecko id, host name, MCP server name, group title, binary, paths, env prefix) in one change, refusing names with "Claude".
- The codename was ff-agent: host `ff_agent`, gecko id `ff-agent@codename`, MCP server `ff-agent`, env prefix `FF_AGENT_`. <!-- rename:keep -->
- The gecko id is permanent on AMO; it is fixed before the first signing.

### ADR-27: Shortcuts are kept as stubs

**Decision**
- `shortcuts_list` returns user-stored snippets. `shortcuts_execute` returns the snippet text for Claude to follow.

**Rejected**
- **Dropping them.** CiC skills would hit unknown-tool errors.
- **Implementing an in-browser agent.** Out of scope.

### ADR-28: Original tool descriptions and server instructions

**Decision**
- Tool descriptions and MCP server `instructions` are written from scratch for Gillie.
- Only tool names, parameter names and short functional output strings (results and error messages) match CiC, because skills and model habits depend on them.

**Rejected**
- **"CiC text adapted."** The CiC prose comes from a proprietary Claude Code bundle; copying it is a licensing risk and an AMO listing risk.

### ADR-29: One module format: classic scripts with a CommonJS tail

**Decision**
- Every JS file in `extension/` is a classic script assigning to `globalThis.__ffa.<module>`. Pure modules in `extension/shared/` end with `if (typeof module === "object") module.exports = …`.
- The background is an ordered `background.scripts` list of the same classic files; `tools.json` is loaded with `fetch`.
- A `format` unit test lints this.

**Rejected**
- **ES modules in the background plus a generated ESM wrapper** (suggested in critique round 1). It needs a generation step, and a temporary install from the source directory would then depend on generated files. Nothing in the background needs ESM.
- **JSON module import of `tools.json`.** Unnecessary with `fetch`; spike S15 is retired.

### ADR-30: Persistent instance identity

**Decision**
- The extension keeps a random `instanceId` in `storage.local` and sends it in `hello`. `deviceId` = `instanceId`; the label is for humans.
- `gillie mcp` scans both the XDG runtime dir and the `/tmp` fallback and deduplicates instance files by `instanceId`, keeping the newest `started_at`.

**Rejected**
- **Label or pid as `deviceId`.** The pid changes on every host respawn, so pins silently broke, and every browser's default label was `default`.

### ADR-31: Hand-written JSON-RPC instead of rmcp; std threads instead of tokio

**Decision**
- `gillie mcp` implements the MCP subset it needs by hand: `initialize`, `tools/list`, `tools/call`, `ping`, `notifications/cancelled`, and outgoing `notifications/progress` (about 150 lines).
- Host and mcp are synchronous std code with threads; no async runtime.

**Rejected**
- **rmcp + tokio** (RESEARCH.md). The forwarder is generic (ADR-6), so rmcp's per-tool layer is unused, and adopting it would mean an async rewrite of `frame` and `host` for no feature gain.

### ADR-32: M2 page-model deviations from the design text

**Decision**
- **Readerable check instead of `tab.isArticle` alone.** Firefox sets `isArticle` only after a paint, and a hidden agent tab is never painted (measured: false while hidden, true right after activation). get_page_text therefore takes the Readability path when `isArticle` **or** Mozilla's `isProbablyReaderable(document)` says so. `Readability-readerable.js` is vendored byte-identical from the same 0.6.0 tag. Both Readability files (94 KB) are injected only by get_page_text, not into every frame.
- **Closed-root slots in roleUtils.** Firefox exposes no `openOrClosedAssignedSlot` to content scripts (probed on 161), so a node slotted into a closed shadow root reports `assignedSlot === null`, and Playwright treats it as unslotted and hidden. `tools/vendor.mjs` replaces each of the three `.assignedSlot` reads with a one-line helper that also finds the slot through the host's `openOrClosedShadowRoot`.
- **Frame ordinals keyed by an agent document id.** K is assigned per (frameId, document). The document is identified by a random id that the content agent creates once per document and returns with every answer. `InjectionResult.documentId` is not used. Actions on `ref_fK_N` send the expected id along, and the agent refuses with `stale_ref` if it belongs to another document. That check and the action run in the same synchronous call, so a frame that navigated cannot receive the click.
- **Viewport scope defers off-screen work.** In viewport scope, Stage 1 skips name, states and ref for an element outside the viewport, and computes them only if one of its descendants is on screen. It also drops off-screen text. Shaping would drop these nodes anyway, so the output is unchanged. Measured in a hidden tab: collect for 1k elements went from 28 to 9 ms, and for 5k from 128 to 41 ms. A container that lies off screen but has an on-screen descendant gets its ref after its children.
- **The agent renders when no frames need composing.** `read_page` asks the top frame for `raw: "frames"`. The agent returns the Stage 1 JSON only when the page has child frames. Otherwise it renders the text itself, so frame-less pages skip the JSON round trip.
- **`_ax_probe` is an MCP tool**, listed in `tools.json` like `__noop`. It refuses unless the install is temporary (`development`) and the host sent `test_config{ax_probe:true}`. Its result has no Tab Context suffix, because the oracle parses it as JSON.
- **`find_no_match`** joins the error codes (ARCHITECTURE.md §3.2), as TOOLS.md already named it.

**Rejected**
- **Always trying Readability and keeping its result above 500 chars.** On app pages Readability often returns the main panel with its chrome, which is worse than the landmark path.
- **Pinning frame refs with `executeScript({target:{documentIds}})`.** The agent id does the same job on every Gecko version this project supports, without a second lookup before each action.
- **Injecting Readability with the agent.** It would parse 94 KB in every frame on every navigation, for one tool.

### ADR-33: M3 actions-and-observability deviations from the design text

**Decision**
- **Effect detection** (INPUT.md §4, updated there): the passive baseline also keeps a weak node → last-mutation map; `body`/`html` are never the target; focus moving to the clicked element itself does not count; selection and scroll changes count for `key`, `type` and `triple_click`. Without these, a working button on `noisy.html` read `effect: none` while `trusted-gate` read as a focus change.
- **The `setPointerCapture` shim ships** (INPUT.md §3.5): pointerId 1 only, installed for one L0 click sequence or one drag, restored afterwards.
- **Keyboard activation follows browsers** (INPUT.md §3.3): one detail-0 `click`, Space on keyup, no emulated activation of `role=button` non-buttons.
- **`resize_window` on a hidden tab reports the page's real viewport**, with a note. Measured on FireDragon 161 headless: a hidden tab's page keeps its old `innerWidth`/`innerHeight` until the tab is shown (`tabs.warmup` does not change that), so reporting the shown tab's new size would promise a viewport that screenshots and coordinates do not have. A shown agent tab gets the new viewport as designed.
- **A tab opened by an agent tab does not keep the selection.** Firefox selects a `window.open` tab even when its opener is hidden; the listener puts the previously selected tab back (`tabs.onActivated.previousTabId`), so the user's view never changes (ADR-14).
- **`dialog_blocking` is checked before every page tool**, `wait_for` on the DOM and `javascript_tool`: one MAIN-world `executeScript({injectImmediately:true})` in all frames (measured: it still runs while a native modal is open; without `injectImmediately` it is held about 2 s). A paused page task shows as `document.currentScript`, or a started but unfinished DOMContentLoaded/load event. Without the check, every op on such a tab waited out its deadline. Not detected: a dialog opened from a timer before the hook lands.
- **Console and dialog hooks are per frame**: `content/console_buffer.js` (registered `document_start` copy, or injected first) and `content/main_hook.js` run in the MAIN world with each agent injection. The background drains the buffer with one MAIN `executeScript` per read and on each top-frame `onBeforeNavigate` of an agent tab, instead of a CustomEvent channel and a `pagehide` flush (a hidden tab's `pagehide` work is not reliable, and a drain needs no message channel the page could spoof).
- **Console, network and dialog state lives in background memory**: an event-page suspension loses it. The open native port keeps the page alive in practice.
- **`save_to_disk`** is the Rust hook (`src/hooks.rs`): the extension returns the image as usual, the host writes it 0600 under `$XDG_RUNTIME_DIR/gillie/shots/` named by the screenshot's `ss_` id (a new id for `zoom`, which is saved as `.png`) and replaces the image with `Screenshot saved to: <path>`.
- **The batch walker exists twice**: `src/hooks.rs` (timeout = sum of item timeouts capped at 300 s, readonly only if every item is, host-hook items and schema errors refused) and `extension/shared/batch.js` (the same refusals plus the shared-tabId rule). Both refuse before anything runs.
- **`wait_for`**: a nameless text match (a paragraph) appends the matched text to its line; `ref_gone` is met when the element is detached or no longer visible; a timeout is a normal result (`Timeout after N ms: … not met`), not an error.
- **`javascript_tool` on the userScripts path** tries the candidate bodies in order and moves on only on a compile error, which is the only error that reaches the script level (the page-side wrapper catches everything the code throws), so the code never runs twice.

**Rejected**
- **Showing a hidden agent tab to apply a resize.** It changes the user's view (ADR-14).
- **Reporting the shown tab's size for a hidden tab.** It was what M3 first did; screenshots of the hidden tab then disagreed with the reported viewport.

### ADR-34: M4 safety, sessions, files and media deviations from the design text

**Decision**
- **Which calls run the resolve phase** (ARCHITECTURE §7.1): the clicks, `left_click_drag` (its start point), `type`, `key`, `form_input`, `file_upload`, `upload_image` and a `gif_creator` export onto a `coordinate`. Read tools (`read_page`, `find`, `get_page_text`, screenshots, `wait_for`) are decided on the top origin, also when they compose cross-origin frames. The top frame's origin comes from its URL, because a `file:` page reports `"null"`. An opaque-origin (sandboxed) frame can only be allowed once.
- **The resolve phase and the approval run in the call's turn of the per-tab queue, before the call counts as started** (`queue.run(…, before)`): an action is decided on the page that the actions queued before it left behind, a wedged or dialog-blocked tab fails its queued calls fast as before (`tab_unresponsive`, `dialog_blocking`), and an abort during the approval still answers `not_started`. An open approval window holds that tab's later actions; reads skip the queue as before. After an approval the origin pin is checked again, and the content agent re-checks the focused field before every key. An explicit `approved` class is now required by `type`, `key` and `form_input`; the M3 shortcut that took the class at start as approved is gone.
- **Grants are per (origin, class)** in `storage.local`; deny beats allow. "Once" covers the one call and is never stored. The session-scoped grants of §7.2 are not built: nothing would create them.
- **Pause lives in `storage.local`**, so it survives a browser restart; Stop is per session in `storage.session` and is cleared by that session's next `tabs_context_mcp`.
- **`auto_approve` (test only) also clears protected inputs.** It stands in for the user answering "once", which is what rule 6 asks for; it exists only on development installs behind both test gates (§7.8). The M4 security suites run protected-input cases on `127.0.0.N` origins that are not auto-approved.
- **Frame lock (review fix):** the act phase is pinned to the content agent's document id the resolve phase reported; documents above it only hand the op on, anything else fails `permission_denied`. Re-running `policy.check` for a new frame at act time was rejected: it would need a second approval in the middle of an action.
- **`file_upload` is always a fresh once (review fix):** it reads local files the page could never reach, so like a protected input no grant, `*` or `skip` covers it; the window names the canonical paths, which `gillie mcp` puts next to the bytes and the background never forwards to the page. Upload roots (only `~/Downloads` and so on) were not chosen: the user hands over files from anywhere, and the prompt plus the widened credential deny list is the gate.
- **Copied profiles (review fix):** instance files carry the browser's pid; only entries of one browser process collapse to the newest host, so two browsers that share a copied `instanceId` are both listed, an ambiguous `deviceId` is refused by `select_browser`, and a session pinned to it stops instead of silently going to the other copy.
- **The host writes to the browser on its own thread (review fix):** a browser that stops reading blocks that writer, never the router, so the ping still ends a wedged host.
- **A withheld result also drops `host_hook`**, so a GIF export of a tab that left the site is not written to disk. `origin_changed` reads `the tab left the site this call was checked on (<origin>, now <origin>); nothing was done`.
- **`session_end` gives shared tabs back**: tabs adopted through `request_user_tab` are ungrouped; the agent's own tabs stay grouped unless all are `about:blank` (ARCHITECTURE §4 updated).
- **Orphan groups** (`Gillie·*` with no session) are swept on every background start, again 5 s after `runtime.onStartup` (session restore can bring groups back late) and after each `createIfEmpty`. An all-`about:blank` group is closed; any other is ungrouped and kept. An untitled group left by a failed title update (S13) is not recognised as an orphan.
- **Default container**: the manifest asked for `cookies`, which `tabs.create({cookieStoreId:"firefox-default"})` needs. Superseded in M6: without a `cookieStoreId` the tab already opens in the default container (`tabs_m4.test.mjs`, FireDragon and stock Firefox), so the permission is gone (AMO asks for necessary permissions only).
- **`switch_browser` without a `deviceId` asks every browser**: `gillie mcp` sends it to all connected browsers, the first confirmation in a popup wins (TOOLS.md updated). The toolbar badge shows `?` while waiting; the group colour does not flash. `list_connected_browsers` also returns `browser` and `pid`; `name` defaults to `"default"`, because an extension cannot read its profile directory name.
- **GIF export without `download`** is written by `gillie mcp` to `$XDG_RUNTIME_DIR/gillie/gifs/` (0600 in a 0700 directory) rather than a per-session tmp dir. Recordings live in background memory, like the console and network rings (ADR-33). A click by `ref` gets a label but no click ring, because the agent does not report the point it clicked.
- **Approvals extend the call's deadline** by the approval timeout through progress `extend_ms`; the dispatcher caps all extensions of one call at 120 s.
- **S20** is wired and opt-in (SPIKES.md S20).

**Rejected**
- **Resolving and approving before the per-tab queue.** Tried first: the resolve op then ran into a tab wedged by an earlier call or paused by a native dialog and waited out the deadline (`not_started`) instead of failing fast, and a later action could be decided, and run, before an earlier one waiting for approval.
- **Asking for protected inputs in test runs.** Every existing suite that types into a password field on the harness origins would need a scripted approval, without testing anything the M4 security suites do not.

### ADR-35: M5 L1a deviations from the design text

**Decision**
- **The experiment API is `status()` plus four methods** (INPUT.md §5 updated): `status()` is a function because schema properties of a parent-only experiment are resolved in the child process and throw "Not implemented". `mouse` has no `button` (left only: a trusted right click opens the browser's context menu, a trusted alt+click can save the link to disk), `key` has no `code` or `type` (EventUtils derives both), `drag` takes `{path, modifiers}`.
- **`background/trusted.js` ships in every flavor**; without `browser.ffTrusted` it always picks L0, and `trusted:true` gives `unsupported` as before. The layer is chosen per call after `policy.check`, inside the call's turn of the per-tab queue, so every L1a action passes the same decide phase, frame lock and pin check as L0 (ARCHITECTURE §7). The new content op `trusted_prep` does the L0 op's targeting, protection check and effect arming without dispatching.
- **Fallback only before the first trusted event**: a parent error starting `unavailable:` means nothing went out, so L0 may run; after that the call fails, because the action could otherwise run twice.
- **Protected fields, HTML5-draggable drag sources, reload/zoom chords, right click and scroll stay L0.**
- **A `ping` to the actor precedes every action**, with a 5 s limit: under load a fresh actor sometimes never answered (measured about 1 in 7 stressed runs, 1 in 134 with the ping); a ping that fails or times out is `unavailable:`, so nothing was sent and L0 may run. Re-registering the actor and the `resource:` substitution on a timeout was tried but never exercised in 72 stressed runs, so it was left out.
- **The trusted flavor refuses an unpacked-directory install** (measured: content processes cannot load the actor module from a directory, every call would hang to its deadline). The harness installs the `.xpi`.

- **Perf (ARCHITECTURE §8):** every row is measured and met at the 2× CI factor. The `read_page` 50k deadline is now wall time (the background passes the walk what is left of 1500 ms minus a 200 ms reserve; it measured 1569–1655 ms before, 1399 ms after). The filter-all and `scope:"page"` rows at 1k/5k/20k stay between 1× and 2× (5k all p50 ≈ 155 ms against 120 ms): the same walk is 2.8–3× faster in the page's MAIN world, the cost is the Xray wrappers of the ISOLATED world, and accessible-name computation in the vendored roleUtils is about 40% of it (measured by stubbing it out: 151 → 91 ms at 5k).

**Rejected**
- **Moving the collector to the MAIN world** to meet 1×: the page could then tamper with what the agent reads (ADR-9).
- **Caching computed style and rects in Maps**: measured slower through Xray.
- **A timeout on the action query itself.** Once the ping answered, the action may already have dispatched events, so a timeout could not fall back safely; the call deadline ends it.

### ADR-36: `javascript_tool` timeout 40 s, as CiC 1.0.111

**Decision** Raise the `javascript_tool` budget from 30 s to 40 s (`tools.json` `_meta`, TOOLS.md §0.1) and word the error `Execution timeout: Code exceeded 40-second limit; …` like CiC, keeping Gillie's "may still be running" suffix. CiC 1.0.111 passes `timeout: 40000` to `Runtime.evaluate`; code that finishes in 30–40 s works there and failed here.

**Consequence** A wedged tab now blocks its queue 10 s longer before calls fail fast with `tab_unresponsive`.

### ADR-37: Screenshot JPEG quality 75 and the scale suffix, as CiC 1.0.111

**Decision** `computer screenshot` captures at JPEG quality 75 (was 80). With `scale` < 1 the text ends `— {scale}-scale view; coordinate frame: WxH.`, which tells the model that coordinates refer to the scaled image.

**Rejected** CiC's step-down loop (quality −5 until the base64 is ≤ 1398100 chars): Gillie's captures are capped at 1568 px per side by the token budget, and a 1568×1568 JPEG at 75 is far below that size, so the loop would never run.

### ADR-38: CiC 1.0.111 output texts, applied where they inform the model

**Decision**
- **Applied:** zoom `region (x0,y0) to (x1,y1)`; hover by ref `Hovered over element ref_N`; `tabs_close_mcp` on an adopted tab says `Tab N is the user's own tab, so it stays open. It is no longer shared, and you can no longer use it.` (it used to say "Closed tab N", which was false).
- **Declined:** `file_upload` (`Uploaded N file(s) to ref_N: a (size), …`) and `gif_creator` stop/clear texts keep Gillie's wording: they name the target ref and per-file sizes, which CiC's `to file input: … (K KB total)` drops, and nothing in the model's tool use depends on the exact string.

### ADR-39: `file_upload` `files: [{data, name, mimeType}]` is not adopted in M5

**Decision** Gillie keeps `paths` (required). CiC 1.0.111 makes base64 `files` the primary input and marks `paths` deprecated.

**Why** Accepting bytes needs its own size accounting in `gillie mcp` (the 10 MB limit today applies to files it reads), a different approval text (no canonical path to show) and a tools.json schema change that Claude Code's own `fileDigests` handling would have to be checked against. That is new work, not a default, so it waits for a later milestone; TOOLS.md §5 lists it as a parity gap.

### ADR-40: M6 name, AMO and cross-platform decisions

**Decision**
- Free and open source under MIT. Donations only through the quiet buycoffee.to link in the popup, the README and `.github/FUNDING.yml`; the AMO contribution URL stays unset because AMO does not accept buycoffee.to.
- `javascript_tool` stays in the `amo` build as an opt-in that is off by default (user decision): only the MAIN-world `executeScript` + `AsyncFunction` path, CSP-limited, agent tabs only, documented in the listing and the reviewer notes. `userScripts` is removed from the `amo` manifest.
- `unlimitedStorage` is dropped: the add-on stores only small settings and session maps.
- The hello frame reports `flavor: "amo"` when the manifest has no optional `userScripts`.
- Windows IPC is loopback TCP with a same-user check through the TCP table, not a named pipe: std has no named pipes, and a synchronous pipe handle serialises the host's concurrent reads and writes. The weaker points are listed in ARCHITECTURE §2.2.
- Unlisted signing first (`make sign-unlisted`, `.github/workflows/amo-sign.yml`, manual dispatch only), listed later. The `amo` xpi and its source archive are reproducible.
- Stock Firefox release runs the same e2e suite (`make test-e2e-firefox`, pinned 162.0 tarball). Two groups are skipped there with a reason because release builds refuse them by design: the L1a experiment flavor and the unsigned non-temporary install; FireDragon still runs both.

**Rejected**
- **Dropping `javascript_tool` from AMO.** It breaks parity, and the opt-in is reviewable.
- **Raising the `amo` minimum to 152.** It drops ESR 140 users for three capture tools.
- **Overlapped-I/O named pipes.** Much more unsafe code for the same token and user checks.

---

## Critique round 1: items declined or applied differently

All other items of critique round 1 were applied as proposed in ARCHITECTURE, TOOLS, INPUT, AX-TREE, TEST-PLAN and MILESTONES.

| Item | What was proposed | What we did and why |
|---|---|---|
| Background-tab throttling: visibility policy | Either activate the agent tab in its group window for each action (`tabs.update({active:true})`) or move to a dedicated agent window | **Declined the activation option.** The group lives in the user's own window (ADR-14), so activating it would switch the tab the user is looking at on every action, which is worse than a focus steal. The design instead removes the dependence on the page clock (synchronous layout reads, background-timed steps), and S16 decides whether the default becomes a dedicated unfocused agent window. |
| Effect detection baseline | Measure mutation and request rates in a short pre-action window | **Applied differently: passive baseline.** A pre-action window adds its length to every action, against the §8 click targets. The agent tab already has a cheap mutation counter (counts only) and the background already records the tab's requests, so the baseline is available at no latency. |
| Host hooks inside `browser_batch` | Either run hooks per item in Rust, or reject hook-requiring items | **Chose rejection** (matches CiC's "file_upload not allowed in batch"). Running file reads and writes per item would put tool logic into the batch path for no model benefit; the model can call those tools on their own. The Rust walker still validates items and computes the summed timeout and readonly flag. |
| Module format | Classic scripts plus a generated ESM wrapper for the background | **Applied differently:** no ESM anywhere, so no wrapper (ADR-29). |
| Logs carry full ids (which contain the session id) | Implied: stop logging them | **Declined.** Full ids are needed to correlate mcp, host and extension logs. With the host binding each session to its authenticated connection and rejecting foreign or duplicate session ids, a session id seen in a log grants nothing. Logs still never carry args or bodies. |
| Approvals answered in Claude Code (MCP elicitation) | Evaluate elicitation with a capability check | **Applied, restricted:** evaluated as spike S20 in M4; if built it is **off by default**, because the extension cannot tell an elicitation answer from any process holding the socket token, and protected-input approvals always require the Firefox window. |
| L1a fed by a host any same-uid process can drive | Keep the experiment minimal | **Applied (allowlist, parent-side validation, four-method API); residual risk accepted.** A same-uid process can already rewrite the profile, so further isolation of the host from same-uid processes is out of scope. |
| Profile isolation on platforms without user namespaces | Enforce isolation with `unshare -rm` | **Partial on macOS/Windows:** no equivalent there; the harness refuses to run unless `GILLIE_E2E_NO_NS=1`, and then only the narrow post-check protects the user. Linux (this machine, CI) always runs in the namespace. |
| Cloud URL safety categorisation (missing parity) | — | **Declined (gap kept).** It depends on Anthropic's cloud service; Gillie has no equivalent data source. The local blocklist and Firefox's restricted domains remain, and the parity table now calls this a gap rather than a replacement. |
| `/clear` closing the tab group (missing parity) | Document the gap | Applied as documentation only: an MCP server is not notified of `/clear`, so there is nothing to hook. |
