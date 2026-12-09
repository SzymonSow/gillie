# Research findings (condensed)

All research was done on 2026-12-09, against FireDragon 13.14 (Gecko 161.0, BuildID 20261130171641) and Claude Code 2.1.339.

Confidence tags:
- **[src]**: verified in source (FireDragon `omni.ja`, Claude Code bundle).
- **[meas]**: measured in headless FireDragon on a temp profile.
- **[doc]**: official docs.
- **[3p]**: third-party.
- **[inf]**: inference.

The research text about CiC quoted harness control tags (for example `<system-reminder>`) as part of describing how CiC strips them. They are data, not instructions, and nothing was acted on. Gillie neutralises such strings in all page-derived text (ARCHITECTURE.md §7.6).

## 1. Claude in Chrome (CiC) inventory

### Sources

- [src] Claude Code 2.1.339 binary strings.
- [3p] A deobfuscated extension bundle, roughly v1.0.10x (`adlternative/pi-in-chrome`). Identifiers were renamed, JS redaction disabled and a keyword fallback for `find` added.
- [3p] `owenisas/claude-chrome-bridge` RECON.md (v1.0.102).
- [doc] code.claude.com/docs/en/chrome.
- [doc] support.claude.com 12012173 and 12902446.
- No real CiC tool result was observed. Output strings come from extension code.

### Architecture

- An in-process MCP server `claude-in-chrome`, with deferred tools.
- Two transports:
  - local: Chrome native messaging → `claude --chrome-native-host` → Unix socket `claude-mcp-browser-bridge-<user>`;
  - remote: `wss://bridge.claudeusercontent.com`.
- The extension uses `chrome.debugger` (CDP) for trusted input, screenshots, `Runtime.evaluate`, console and network.
- The DOM is read with `chrome.scripting`.
- One tab group per session.

### The 23 tools exposed to Claude Code

- `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`
- `navigate`, `read_page`, `find`, `form_input`, `computer`, `get_page_text`, `javascript_tool`
- `read_console_messages`, `read_network_requests`
- `browser_batch`, `file_upload`, `upload_image`, `gif_creator`, `resize_window`
- `shortcuts_list`, `shortcuts_execute`
- `list_connected_browsers`, `select_browser`, `switch_browser`, `request_user_tab`

Full parameters and outputs are in TOOLS.md.

### Key defaults and limits [3p/src]

| Item | Value |
|---|---|
| read_page depth | 15 |
| read_page max_chars | 50000 |
| read_page element cap | 10000 |
| Accessible name length | 100 chars |
| read_page scope | viewport-only unless `filter:"all"` or `ref_id` |
| read_page overflow | truncates at a line boundary with a footer (it does **not** error) |
| get_page_text | 50000 chars |
| JS output | 51200 chars |
| find | ≤ 20 results; LLM-ranked (Haiku, maxTokens 800) |
| wait | ≤ 10 s |
| Scroll | ticks 1–10, 100 px each |
| key repeat | ≤ 100 |
| Screenshot budget | each side ≤ 1568 px, `ceil(w/28)·ceil(h/28) ≤ 1568` |
| GIF | ≤ 50 frames; quality 1–30 (default 10) |
| Upload | ≤ 10 MB |
| resize_window | ≤ 7680×4320 |
| console/network limit | 100 |
| Relay keepalive | 20 s |

Notes:
- `navigate` does **not** wait for load. The batch helper polls for 3 s.
- `form_input` sets `.value` directly and dispatches `input` and `change`. React-controlled inputs may not register [inf].
- Console and network tracking start at the first call.

### Re-verification against CiC 1.0.111 (M5) [src]

- **Build:** Claude in Chrome **1.0.111** (git hash `1be26e3d`), the current public Chrome Web Store package, fetched on 2026-12-09 from Chrome's own update endpoint (`clients2.google.com/service/update2/crx`, extension id `fcoeoabgfenejglbffodgkkbkcdhcgfn`, the id Claude Code 2.1.340 links to). CRX sha256 `6d916f9fa76df0012dbe661161cbafbf0c97d5c00675d54e54279be2fb5269e9`. Only the minified bundle was read: schema literals were parsed as data (never executed), and constants were read from the code around them. Nothing was installed or run. Claude Code on this machine is now **2.1.340**.
- **Scope:** 22 tool schemas are in the extension (`assets/ShortcutExecutionService-*.js`, read_page in `assets/accessibility-tree.js-*.js`). `browser_batch`, `list_connected_browsers`, `select_browser`, `switch_browser` and `request_user_tab` live in Claude Code. Its Bun binary keeps only string fragments, so their schemas were not re-verified, only their error strings.

**Unchanged** (the §1 table holds): read_page depth 15, `max_chars` 50000, 10000-element cap, 100-char names, viewport-only unless `filter:"all"` or `ref_id` (the CiC `filter` description now says "default: all elements", but the code still prunes to the viewport), truncation with a footer at a line boundary. get_page_text 50000. JS output 51200 with sensitive-key/value redaction **on**, unlike the 3p bundle. find ≤ 20 results, `small_fast` model, `maxTokens` 800. wait ≤ 10 s. scroll 1–10 ticks, default 3. key repeat 1–100. Screenshot budget `pxPerToken` 28, `maxTargetPx` 1568, `maxTargetTokens` 1568. GIF ≤ 50 frames, quality default 10, every overlay on by default. Upload 10485760 bytes. resize_window ≤ 7680×4320. console/network `limit` 100. The `computer` schema is identical apart from Gillie's `trusted` and `save_to_disk`. `form_input`, `shortcuts_list`, `tabs_close_mcp`, `tabs_context_mcp` and `tabs_create_mcp` schemas are identical. Number vs integer types are ignored.

**Differences found** (CiC 1.0.111 vs Gillie now):

| Item | CiC 1.0.111 | Gillie before M5 | Decision |
|---|---|---|---|
| `javascript_tool` timeout | `Runtime.evaluate` `timeout` 40 s (+5 s CDP grace) | 30 s (TOOLS.md §0.1) | applied: 40 s (ADR-36) |
| JS timeout string | `Execution timeout: Code exceeded 40-second limit` | `Execution timeout: Code exceeded 30s limit; …` | applied (ADR-36) |
| Screenshot JPEG quality | starts at 75, steps down by 5 (to a floor of 10) until base64 ≤ 1398100 chars | fixed 80 | applied: 75; no step-down, captures are ≤ 1568 px a side (ADR-37) |
| Screenshot text with `scale` < 1 | appends ` — {scale}-scale view; coordinate frame: WxH.` | no suffix | applied (ADR-37) |
| zoom text | `region (x0,y0) to (x1,y1)` (no space after the comma) | `region (x0, y0) to (x1, y1)` | applied (ADR-38) |
| hover by ref text | `Hovered over element ref_N` | `Hovered on element ref_N` | applied (ADR-38) |
| `file_upload` params | `files: [{data (base64), name, mimeType?}]` is primary; `paths` is "DEPRECATED"; required only `ref`, `tabId`. Claude Code adds `fileDigests` | `paths` required, no `files` | not in M5: new input path, own size and approval rules (ADR-39) |
| `file_upload` text | `Uploaded N file(s) to file input: a, b (K KB total)` | `Uploaded N file(s) to ref_N: a (size), …` | kept: names the ref and per-file sizes (ADR-38) |
| `gif_creator` texts | `Stopped recording for this tab group. Captured N frame(s). Use 'export' to generate GIF or 'clear' to discard.` / `Cleared N frame(s) for this tab group. Recording stopped.` | `Stopped recording (N frames)` / `Cleared N frames` | kept (ADR-38) |
| `tabs_close_mcp` on an adopted tab | `Tab N is the user's own tab, so it stays open. It is no longer shared, and you can no longer use it.` | released the tab but said `Closed tab N` | applied (ADR-38) |
| read_page time budget | 1.5 s collection budget (3 s for metadata), and a `Some web components weren't read …` note | none | not needed: Gillie's perf targets cover this |
| `find` ranking | a local mode (`chrome_ext_find_local` flag) and a model mode; through Claude Code the model call is relayed to the client (`inferenceRelayed`, `notification:inference_request`) | local scorer, Claude does the final pick | no change; whether Claude Code would serve MCP `sampling/createMessage` for Gillie is unverified [inf] |
| `navigate` | `tabId` required; `force` present | `tabId` optional (DECISIONS), `force` present | no change (intentional) |
| Limits on params | CiC schemas set no `minimum`/`maximum` on `max_chars`, `limit`, `depth`, resize width/height, and no `minItems`/`maxItems` on gif/upload coordinates | Gillie declares them | no change: stricter schemas reject what CiC would reject at run time anyway |

### Refs

- Refs are `ref_${++counter}`, held as WeakRefs in a page-global map.
- A ref is stable while its element lives, and is reset on navigation.
- Unknown ref: `No element found with reference: "ref_X". The element may have been removed from the page.`

### Safety

- Two layers: the Claude Code permission prompt, and the extension's per-site permission manager. Permission types: navigate, read_page_content, click, type, upload_image, execute_javascript, read_console_messages, read_network_requests, domain_transition, plan_approval, remote_mcp.
- An origin re-check withholds results when the tab changed site.
- Cloud URL categorisation.
- Redaction of passwords, cards and sensitive JS keys.
- Title and URL escaping.
- Control-tag stripping.

## 2. Firefox 161 WebExtension capabilities

Sources: [src] FireDragon `omni.ja`, MDN browser-compat-data, Extension Workshop.

### Background and lifetime

- MV3 `background.scripts` event page. `service_worker` is not supported.
- An open `connectNative` port exempts the page from idle termination [src: `ext-backgroundPage.js`, `hasActiveNativeAppPorts`, reason `"nativeapp"`].
- The idle pref `extensions.background.idle.timeout` defaults to 30 s, clamped to 100 ms–5 min.
- `alarms` are not clamped [src].

### Native messaging [src: `NativeMessaging.sys.mjs`, `NativeManifests.sys.mjs`]

| Aspect | Finding |
|---|---|
| Size limits | host→browser max **1 MiB**: a larger message kills the port. browser→host max 4 GB. |
| Process model | each `connectNative` spawns a new process |
| Launch | `argv=[manifestPath, extensionId]`, cwd = the binary's directory |
| Shutdown | stdin closed, 3 s grace, then kill |
| Linux manifests | read only from `$HOME/.mozilla/native-messaging-hosts` and `/usr/lib{,64}/mozilla/native-messaging-hosts`; no XDG path (bug 2005167, 2012310) |
| Test isolation lever | `HOME=<tmp>` |
| Host name | must match `^\w+(\.\w+)*$` |
| Flatpak/Snap | needs the native-messaging portal |

### Page access and capture

- **`scripting.executeScript`:**
  - `world:"MAIN"` (128): MAIN-world functions are compiled via `ChromeUtils.compileScript(data:)`, so the page CSP does not block the injected function itself [src]. An `eval` inside it is still CSP-bound.
  - `documentId` (153), `injectImmediately` (102).
- **`userScripts.execute` (153):** optional-only permission. AMO policy §5 restricts it to user-script managers.
- **`tabs.captureTab(tabId,{rect,scale,format,quality})`:**
  - Renders through `drawSnapshot`, so it works on **background tabs** without focus [src].
  - `rect` is in document CSS px.
  - Output size = rect × scale × zoom.
  - Default format is png in code; jpeg quality defaults to 92.
  - Requires literal `<all_urls>`.
  - "Cannot capture invisible tab" on zero-size browsers.
- **`webRequest`:**
  - Non-blocking listeners give method, url, type, tab/frame, status, headers and timing.
  - `filterResponseData` needs blocking permissions plus `webRequestFilterResponse` in MV3.
- **No `debugger` namespace.** Console capture therefore needs a MAIN-world hook.
- **`element.openOrClosedShadowRoot`** (63, content scripts) reaches closed shadow DOM. Chrome has no equivalent.

### Other APIs

| API | Since | Notes |
|---|---|---|
| `tabs.group` / `tabGroups` | 138/139 | No title at creation; `tabGroups` permission has no prompt |
| `windows.update` | | sizes are outer sizes; Wayland and tiling WMs may ignore them [inf] |
| `downloads` | | relative filenames only; set `browser.download.useDownloadDir=true` in the test profile |
| `DataTransfer()` | 62 | `File` into `input.files` works; untrusted clicks never open the OS picker |

### Distribution `policies.json` on FireDragon

- It force-installs uBlock Origin and two other add-ons into **every** profile, including test profiles.
- It enables HTTPS-Only and LocalNetworkAccess prompting.
- `browser.policies.alternatePath` cannot override it on release builds [src].
- Mitigations: run e2e offline (`unshare -rn`), or assert the test pages are not blocked.

### AMO

- §4: no remote code; string exec is the main risk.
- §6: built-in data consent is mandatory for new add-ons since 2025-11-03, declared in `data_collection_permissions` (FF ≥ 140).
- §3.1: source submission is needed for bundled code.
- Restricted domains (addons.mozilla.org, accounts.firefox.com and others) are never injectable.
- Quarantined domains are enabled.

## 3. Trusted input [src/meas]

### Remote Agent

- CDP is gone from Gecko 161. Only WebDriver BiDi and Marionette remain.
- `--remote-debugging-port` is read only at startup.

### Measured with `--remote-debugging-port` (headless, temp profile)

- `session.new` takes about 0.9 s.
- A BiDi click takes 25–38 ms and produces `isTrusted=true`. Typing "hi" takes 7–11 ms and produces trusted key and input events.
- `navigator.webdriver` is **true**.
- About 100 "recommended" prefs were written into `prefs.js` and persisted: Safe Browsing off, autofill off, extension updates off, and more. Avoiding this needs `remote.prefs.recommended=false`.
- Only one BiDi session per browser. No authentication; any local process can connect.

### Dynamic start

- `RemoteAgent.startAtRuntime` exists in 161, built for Mozilla's firefox-devtools-mcp.
- It has no UI trigger and shows a prompt with Deny as the default.
- Container isolation is planned (bug 2096809), which would hide the user's logged-in tabs.

### Other measurements

- `document.execCommand('insertText')` emits a **trusted** `input` event. From page script there is no `beforeinput`; from the ISOLATED world a trusted `beforeinput` comes first (S4).
- A synthetic `dispatchEvent` or `el.click()` gives `isTrusted=false`.

### WebExtension Experiments

- They are enabled when `!MOZ_REQUIRE_SIGNING` and `extensions.experiments.enabled=true` (`AddonSettings.sys.mjs`).
- FireDragon qualifies. The pref defaults to false, so the user sets it once.
- A JSWindowActor can call `chrome://remote/content/external/EventUtils.js`, the same machinery BiDi `Actions.sys.mjs` uses. That gives trusted input with no port.

### Machine facts

- KDE Plasma on Wayland. FireDragon runs as a native Wayland client.
- `xdotool` cannot reach native Wayland windows, and a Wayland window cannot learn its own screen position.
- `/dev/uinput` is writable here through uaccess, but not on a generic machine.

## 4. Rust companion and MCP [doc]

- **rmcp 3.12.1** (official SDK, MSRV 1.88, MCP 2026-07-28). Features: `server, macros, base64, transport-io`.
- Handler API, from docs.rs:
  - `ServerHandler::list_tools` / `call_tool` / `get_info` / `on_cancelled`;
  - `RequestContext{ct, meta, peer}`;
  - `peer.notify_progress`.
- To check at implementation time:
  - the `CallToolResponse` conversion;
  - the `ProgressNotificationParam` constructor;
  - `ContentBlock` deserialisation of the blocks the extension provides.
- **Other crates:** tokio 1.54, tokio-util 0.7.20 (codec), futures, serde/serde_json, base64 0.23, getrandom 0.4, tracing (+ appender), anyhow, libc. Dev: tempfile, rmcp client.
- **Skipped crates:** clap, dirs, winreg, interprocess, nix.
- **Claude Code MCP facts:**
  - Timeouts:
    - default per-call wall clock (`MCP_TOOL_TIMEOUT`) is about 28 h;
    - stdio idle timeout is 30 min and is reset by progress;
    - so there is no 30 s ceiling.
  - Output size:
    - text over 50k chars (or 25k tokens) is persisted to a file;
    - `_meta["anthropic/maxResultSizeChars"]` raises it to 500k;
    - images always count against `MAX_MCP_OUTPUT_TOKENS`.
  - Error results (`isError`) are truncated around 11k chars.
  - Schemas: no root combinators; property names must match `[A-Za-z0-9_.-]{1,64}`.
  - Registration: `claude mcp add --scope user <name> -- <cmd>`.

## 5. Accessibility tree [doc/src]

- Specs: AccName 1.2 WD (2026-11-04), HTML-AAM 1.0 WD (2026-12-04), WAI-ARIA 1.2 REC.
- Playwright `roleUtils.ts` (1418 lines), `domUtils.ts` (255) and `isomorphic/cssTokenizer.ts` (968) are Apache-2.0. They convert cleanly with Node 26 `stripTypeScriptTypes`: no enums or namespaces, tested on main. Latest release when checked: v1.65.2.
- The Playwright MCP snapshot format (`[ref=e12]`, `f2e7`) is documented at playwright.dev/mcp/snapshots.
- FireDragon's Marionette implements `WebDriver:GetComputedRole`/`GetComputedLabel` and `Addon:Install{temporary:true}` [src: `driver.sys.mjs`]. Headless operation works (spike S9).
- mozilla/readability is Apache-2.0, a single file. Firefox computes `tab.isArticle` for free.
- There is no extension API for Gecko's accessibility tree, and `ElementInternals` roles are invisible from outside.

## 6. Prior-art lessons (ClaudeCodeBrowser, commits 90874db and b6aaa60, tests/live/sweep.py)

| Lesson | Where it lands in Gillie |
|---|---|
| `all_frames` content scripts all answer `tabs.sendMessage`, and the first answer wins | always explicit frameIds (ARCHITECTURE.md §2.5) |
| Xray wrappers: overriding page globals from the isolated world does nothing for page code | MAIN-world hook; events built via `wrappedJSObject` + `cloneInto` |
| Console hook broke page scripts (b6aaa60) | hook calls the original with the same `this`, never throws, preserves name/toString |
| `captureTab` renders background tabs without focus | screenshot path |
| 1 MB host→browser cap; never echo; serialise stdout | chunking, single writer task |
| Cascading fixed 30 s timeouts, HTTP polling latency, late replay | deadlines, persistent socket, no replay |
| Synthetic click plus `element.click()` double-activated | one event sequence, never `el.click()` |
| Smooth scrolling broke measurements; navigation must wait for a load that started after the call | instant scrolling; webNavigation `timeStamp > t0` |
| Approval banners in page DOM must check `isTrusted` | approval only in extension pages |

## 7. Not verified (gated by M0 spikes)

All of S1–S20 have since been measured or evaluated; results in docs/SPIKES.md.

| Spike | Unverified item |
|---|---|
| S1 | event page survival with an open port in practice |
| S2 | NM manifest under the HOME override for a BiDi-temporary add-on |
| S3 | ISOLATED `executeScript` sandbox sharing |
| S4 | `execCommand` trusted-ness from ISOLATED |
| S5 | headless background `captureTab` and `tab.width` semantics |
| S6 | commit-time injection gap |
| S7 | permanent load of an unsigned Experiment, and EventUtils trusted-ness |
| S8 | beforeunload prompt behaviour without activation |
| S9 | Marionette oracle headless |
| S10 | `getFrameId` on cross-origin and sandboxed frames |
| S11 | Xray `onclick` |
| S13 | tab groups headless |
| S14 | `unshare -rn` launch |
| S15 | retired (classic scripts, `tools.json` via `fetch`) |
| S16 | background-tab throttling (rAF, timers, scroll events, IntersectionObserver, lazy images, focus, execCommand) |
| S17 | BiDi access to popup extension pages (approval, pick-tab) |
| S18 | harness user+mount namespace with tmpfs over the real profile dirs |
| S19 | executeScript args ceiling for 10 MB uploads |
| S20 | MCP elicitation for approvals in Claude Code (M4) |

Further unverified items:
- The `data_collection_permissions` categories for native messaging (inference).
- CiC's `shortcuts_list` format. (Its JPEG quality is now known: 75, from 1.0.111.)
- CiC defaults, which are a moving target: re-verified against 1.0.111 in M5 (above); re-verify before M6.

## Sources

- **Local:** `/usr/lib/firedragon/omni.ja` and `browser/omni.ja`. Files read:
  - `schemas/*.json`, `NativeMessaging.sys.mjs`, `NativeManifests.sys.mjs`;
  - `ext-backgroundPage.js`, `ExtensionContent.sys.mjs`, `ext-tabs*.js`, `ext-webRequest.js`, `ext-alarms.js`;
  - `AddonSettings.sys.mjs`;
  - `remote/content/{components,webdriver-bidi,marionette,shared}`;
  - `moz-src/browser/components/remotecontrol/RemoteControlServers.sys.mjs`;
  - `greprefs.js`, `firefox.js`, `distribution/policies.json`.
- **Local:** `/opt/claude-code/bin/claude` 2.1.339 (strings).
- **Local:** the earlier ClaudeCodeBrowser prototype (git log 90874db, b6aaa60; `tests/live/sweep.py`).
- **CiC:**
  - https://code.claude.com/docs/en/chrome
  - https://support.claude.com/en/articles/12012173
  - https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide
  - https://github.com/adlternative/pi-in-chrome
  - https://github.com/owenisas/claude-chrome-bridge
  - https://gist.github.com/sshh12/e352c053627ccbe1636781f73d6d715b
- **MCP and Claude Code:**
  - https://code.claude.com/docs/en/mcp
  - https://docs.rs/rmcp/latest/rmcp/
  - https://github.com/modelcontextprotocol/rust-sdk
  - https://crates.io/api/v1/crates/rmcp
- **MDN:**
  - https://github.com/mdn/browser-compat-data
  - https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging
  - https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_manifests
  - https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/scripting/executeScript
  - https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/userScripts
  - https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabGroups
  - https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Chrome_incompatibilities
  - https://developer.mozilla.org/en-US/docs/Web/WebDriver/Reference/BiDi/Modules/input/performActions
- **AMO:**
  - https://extensionworkshop.com/documentation/publish/add-on-policies/
  - https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/
- **Remote Agent:**
  - https://firefox-source-docs.mozilla.org/remote/Security.html
  - https://firefox-source-docs.mozilla.org/remote/Prefs.html
  - https://source.firefox.dev/docs/remote/webdriver-bidi/Extensions.html
  - https://firefox-source-docs.mozilla.org/ai-agent-tools/firefox-devtools-mcp.html
- **Bugzilla:** 1316741 (chrome.debugger), 1867810 (BiDi OOP iframes), 2081129 and 2096809 (dynamic start containers), 1719505 and 1696425 (navigator.webdriver), 2005167 and 2012310 (NM XDG), 1934551 and 1958723 (BiDi webExtension).
- **Specs:**
  - https://www.w3.org/TR/accname-1.2/
  - https://www.w3.org/TR/html-aam-1.0/
- **Libraries:**
  - https://github.com/microsoft/playwright/tree/main/packages/injected/src
  - https://playwright.dev/mcp/snapshots
  - https://github.com/mozilla/readability
- **Input on Linux:**
  - https://github.com/ReimuNotMoe/ydotool
  - https://bugs.archlinux.org/task/79391
