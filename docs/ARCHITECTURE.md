# Gillie architecture

Status: **design, final for M0/M1**. Items marked **[verify]** are gated by an M0 spike (see MILESTONES.md); the design names the fallback for each.

This document synthesises the winning "hybrid-reliability" proposal with the grafts both judges asked for. Every rejected alternative is recorded in DECISIONS.md.

## 0. Principles

1. **Use the most robust mechanism Firefox really has, per capability.** Detect capabilities explicitly. Degrade loudly, never silently.
2. **No replay.** Every call carries an absolute deadline. **Mutating calls execute at most once; readonly calls may run twice** (one retry across a reconnect, §3.3). Whether a call is readonly is decided per call from its args (§3.4), not per tool. Nothing is ever queued for later delivery. If the outcome is unknown, the model is told so explicitly; if the call provably never started, it gets `not_started`.
3. **No footprint outside agent tabs.**
   - Scripts, hooks and capture run only in tabs that belong to an agent session group, or in tabs the user explicitly adopts.
   - The user's own browsing is never instrumented.
   - Event listeners are registered only while a session is active, and `webRequest` listeners are filtered by agent `tabId` (§2.4). **Stated deviation:** while at least one session is active, the `webNavigation` and `tabs.onCreated` listeners (which have no tabId filter) receive metadata events for every tab. Non-agent events are discarded in JS immediately and never stored or logged.
4. **CiC parity on the surface.**
   - Tool names, parameters, defaults and output strings follow Claude in Chrome.
   - Extras are additive.
5. **One enforcement point.** Every action, including batch items and trusted input, passes `policy.check()` in background dispatch before anything touches a page.
6. **Everything is testable headless against a throwaway profile.** The user's profile is never touched by tests.

## 1. Components

```
Claude Code ──stdio JSON-RPC (MCP)──> gillie mcp ─┐                 one per Claude Code session
                                                    │ unix socket / loopback TCP (Windows), len-prefixed JSON, token auth
Firefox ──spawns via connectNative──> Gillie (host) <┘               one per browser profile
     ^                                      │ stdio native messaging (u32 native-endian + UTF-8 JSON)
     └──── background event page (MV3) <────┘
              │ scripting.executeScript(files/func, explicit frameIds)  ──> content agent (ISOLATED, per frame)
              │ executeScript(world:"MAIN", injectImmediately) on commit ──> main hook (console, dialogs, beforeunload)
              │ tabs.captureTab · webRequest · webNavigation · tabs/tabGroups · windows · downloads · storage · alarms
              └ optional: experiment API browser.ffTrusted (FireDragon-only build, L1a trusted input)
```

| Component | Lang | Responsibilities | Explicitly NOT |
|---|---|---|---|
| `gillie mcp` | Rust, std threads, hand-written JSON-RPC (ADR-31) | MCP stdio server (see below) | page logic, image processing |
| `gillie` host role | Rust, std threads | Spawned by Firefox as `<manifest path> <extension id>`; entered **only** when argv has exactly that shape (an absolute path ending in `.json`, then an extension id such as `x@y` or `{uuid}`). Any other argv prints usage and exits 2, so a typo like `gillie mpc` never becomes a host blocking on stdin. Dumb router (see below) | timeouts, retries, interpreting calls |
| `gillie install / uninstall` | Rust | See below; idempotent | |
| `gillie doctor` | Rust | Reports manifest presence and path, whether the binary still exists, live instances and their caps, extension version, experiment availability (L1a), and the reason for each failure | |
| Background event page | JS, classic scripts (§1.3) | Native port lifecycle; dispatcher; sessions and tab groups; permission engine and approval windows; capture; network; GIF; batch; frame composition | DOM access |
| Content agent `content/*.js` + `ax/collect.js` + `shared/*.js` | JS, ISOLATED world | AX tree, ref registry, L0 input, effect detection, page text, form fill, file DataTransfer, console buffer reader, `wait_for` observers | talking to the native port |
| Main hook `content/main_hook.js` | JS, MAIN world | Console, error, unhandledrejection and securitypolicyviolation capture; dialog shims; beforeunload tracking | holding state the agent trusts (everything from it is page-spoofable and labelled so) |
| Extension pages | HTML/JS | Approval window, tab picker, options (see below) | |
| `extension/tools.json` | JSON | Single source of truth for tool schemas and per-tool metadata (see below) | |
| `extension-experiment/` | JS + schema | FireDragon-only overlay: `experiment_apis.ffTrusted`, a per-frame JSWindowActor that calls Gecko `EventUtils` (L1a, see INPUT.md) | AMO |

**`gillie mcp` responsibilities**
- `tools/list` is built from the embedded `extension/tools.json`.
- A generic `call_tool` forwarder handles deadlines, cancellation and progress.
- Server `instructions` and tool descriptions are **original text** written for Gillie. Only short functional output strings (result and error messages) follow CiC, for parity; no CiC prose is copied (DECISIONS ADR-28).
- Version check: compares the extension's `tools_hash` and `ext_version` from `welcome` with its own embedded `tools.json` hash (§3, `version_mismatch`).
- Six tool-specific hooks:
  - `file_upload`: read and validate local files.
  - `save_to_disk`.
  - `gif_creator` export: write the file.
  - `list_connected_browsers` / `select_browser` / `switch_browser`: answered locally from instance files.
  - `browser_batch` walker: validates every item against its tool schema, rejects items that need a host hook (TOOLS.md, `browser_batch`), computes the summed timeout and the batch's readonly flag.
  - A single retry for readonly calls across a reconnect, under a new id (§3.1).

**Host role responsibilities**
- Holds stdio to the extension.
- Listens on a socket only after `hello`.
- Binds each socket connection to the `session` it authenticated with. A `call` or `cancel` whose id does not start with that session is rejected, and a second connection claiming an already-connected session gets `error{code:"session_in_use"}`.
- Routes by `id`.
- Chunks host→browser frames over 1 MB.
- Answers ping/pong.
- Fails pending ids when a side disappears.
- Sends `session_end` when an MCP client disconnects.
- Sends one `test_config` frame after `hello`, only under the conditions of §7.8. It never interprets calls.

**`gillie install / uninstall` responsibilities**
- Installs the binary as `~/.local/lib/gillie/gillie`, so `cargo clean` cannot break the manifest. Upgrades must work while a host or `gillie mcp` runs from the old binary:
  - unix: copy to `gillie.new-<pid>` in the same directory, `fsync`, then `rename()` over the old name. Running processes keep the old inode, so there is no `ETXTBSY`.
  - Windows: a running `.exe` cannot be replaced or renamed over, so install into a versioned directory `%LOCALAPPDATA%\gillie\bin\<version>-<hash8>\gillie.exe`, then rewrite the NM manifest and the `claude mcp` entry to point at it. Older version directories are deleted when they are no longer locked.
- Writes the native-messaging manifest `gillie.json`.
- Runs `claude mcp add|remove --scope user gillie -- <exe> mcp`. With `--no-claude`, or when `claude` is not on PATH, it prints the command instead.
- Idempotent.

**Extension pages**
- `approve.html`: the approval window.
- `pick-tab.html`: `request_user_tab`.
- `popup.html`:
  - status, versions, caps, input mode;
  - Pause / Stop per session;
  - mode;
  - grants;
  - JS toggle;
  - shortcuts.

**`extension/tools.json`**
- Holds schemas plus `_meta`: `anthropic/maxResultSizeChars`, `gillie/timeout`, `gillie/readonly`, `gillie/permission`, `gillie/host_hook`. Every tool's values are in the TOOLS.md §0.1 metadata table.
- Rust embeds it with `include_str!` and also embeds its SHA-256 (`tools_hash`). The background loads it at startup with `fetch(browser.runtime.getURL("tools.json"))` and computes the same hash for `hello`. No JSON-module import is needed (the background is classic scripts, §1.3).

### 1.1 Identifiers

| Thing | Value | Constraint |
|---|---|---|
| Native host name | `gillie` | must match `^\w+(\.\w+)*$`, so a hyphen is illegal |
| Gecko add-on id | `gillie@gillie` | in the NM manifest `allowed_extensions` |
| MCP server name | `gillie` | tools appear as `mcp__gillie__<tool>` |
| Tab group title | `Gillie·<sid4>`, orange | |
| Runtime dir | `$XDG_RUNTIME_DIR/gillie/` (fallback `${TMPDIR:-/tmp}/gillie-$UID/`, so a test run with a temp `TMPDIR` never reaches a real host); macOS `$TMPDIR/gillie/`; Windows `%LOCALAPPDATA%\gillie\run\` | 0700, owner and mode verified on every open |
| Logs | `$XDG_STATE_HOME/gillie/logs`; macOS `~/Library/Logs/gillie`; Windows `%LOCALAPPDATA%\gillie\logs` (daily rolling, 7 files: `gillie.log` and `gillie.log.1`…`.6`, on every OS) | ids, tool names, sizes and timings only; never args or bodies |

`product.json` holds the identity; `node tools/rename.mjs --name <Name>` rewrites every literal in the tree at once (ADR-26).

### 1.2 Manifest baseline (MV3)

- `manifest_version: 3`, `background.scripts` as an ordered list of **classic** scripts (no `type: "module"`, §1.3). Firefox does not support `service_worker`.
- `browser_specific_settings.gecko`:
  - `id: "gillie@gillie"`.
  - `strict_min_version: "153.0"` in every flavor (153 is the current ESR). That gives `InjectionResult.documentId`, `target.documentIds` and `userScripts.execute` with no feature-detect branches. FireDragon is 161.
  - The `amo` flavor (`extension-amo/build.mjs`) sets it explicitly and drops `userScripts` (ADR-20).
- `permissions`: `nativeMessaging, scripting, tabs, tabGroups, webNavigation, webRequest, storage, alarms, downloads, notifications`.
- `optional_permissions`: `userScripts` (dev and trusted flavors only; the `amo` flavor removes it), `clipboardRead`.
- `host_permissions: ["<all_urls>"]`.
  - `captureTab` requires the literal `<all_urls>`.
  - Per-site consent is enforced by our own permission engine (§7), not by host grants.
- **No static `content_scripts`.** Everything is injected on demand into agent tabs (§2.4).
- `data_collection_permissions`: the `amo` flavor adds `required: ["websiteContent","browsingActivity","websiteActivity"]`; docs/AMO.md has the rationale. Data goes only to the local companion, never to a remote server.

### 1.3 Module format

One format for every JS file, so the same file runs in the background, in an injected frame and under `node --test`:
- **Classic scripts only.** No `import`/`export` anywhere in `extension/`. `executeScript({files})` requires classic scripts, and the background uses the same files through the ordered `background.scripts` list, so no ESM wrapper or build step is needed.
- Each file is an IIFE that assigns to one namespace: `globalThis.__ffa.<module> = {...}` (`__ffa ??= {}` first). Dependencies are read from `globalThis.__ffa` at call time, so load order matters only for top-level code.
- Pure modules (`shared/{keys,sanitize,refs,shape,format,find,effect,policy,capture_math,chunks,batch}.js`) end with a CommonJS tail: `if (typeof module === "object") module.exports = globalThis.__ffa.<module>;`. Node tests `require()` them.
- The `format` unit test lints this: every file passes `node --check` as a script, contains no `import`/`export` statement, assigns only to `globalThis.__ffa.*`, and every `shared/` file has the CommonJS tail.
- `tools.json` is data, loaded with `fetch` (§1 above).
- Vendored files use upstream's classic or UMD build. If upstream ships only ESM, `tools/vendor.mjs` wraps the pinned file in an IIFE and records that in `vendor/NOTICE`; the vendor test hashes the upstream file before wrapping.

## 2. Process model and IPC

### 2.1 Topology

The **host listens; MCP clients connect.**
- N Claude Code sessions can share one browser.
- N browsers or profiles each have their own host and socket.
- The reverse topology (the MCP server listens) breaks as soon as there are two Claude sessions.

Firefox spawns a new host process for every `connectNative`. That is why MCP↔host needs local IPC at all.

### 2.2 Instance discovery and auth

- **Instance identity.** On first run the extension generates a random 128-bit `instanceId` and keeps it in `storage.local`, so it is stable per browser profile across host respawns, extension reloads and browser restarts. It is sent in `hello`. `deviceId` (TOOLS.md) is this `instanceId`; the `label` (default: the profile directory name, editable in the popup) is for humans only.
- After the extension's `hello`, the host creates two files:
  - `<runtime>/<pid>.sock`. On Windows the host listens on `127.0.0.1:0` instead and writes the port into `<pid>.json` (std has no named pipes, and a synchronous pipe handle would serialise the host's concurrent reads and writes). `admit()` looks the client up in the system TCP table and refuses it unless its process runs as our user; Nagle is off on both ends. Weaker than unix: the port is visible to every local user (the user check and the token protect it), the runtime dir's privacy rests on the ACL `%LOCALAPPDATA%` passes down, the upload check cannot see hard links, and `browser_pid` is 0. The run dir persists across logoff and a crashed host leaves its `<pid>.json` behind, so another local user could bind a stale port after the host dies; `connect()` therefore looks the listener up in the TCP table too and refuses it (treated as a stale instance) unless it is the instance file's pid and runs as our user, before the token is sent.
  - `<pid>.json`, mode 0600, written to a temp file then renamed: `{proto, pid, socket, token(32 hex), instanceId, browser{name,version,gecko}, ext_version, tools_hash, label, caps, started_at}`.
- The client's first frame must be `auth` with the token. The host sends nothing before a valid token. On unix it also checks `peer_cred().uid() == getuid()`.
- **Scan.** `gillie mcp` scans both `$XDG_RUNTIME_DIR/gillie/` and the `${TMPDIR:-/tmp}/gillie-$UID/` fallback, so a browser started from a session with a different (or no) `XDG_RUNTIME_DIR` is still found. Live files are **deduplicated by `instanceId`**, keeping the newest `started_at`. This hides the old host that lingers for up to 3 s after an extension reload.
- `gillie mcp` picks an instance like this:
  1. One live instance: use it.
  2. Several: use `GILLIE_INSTANCE` (instanceId, or a label if unique), or the session's `select_browser` pin (an instanceId, so it survives host respawns). Otherwise return `isError` listing the instances.
- Stale cleanup: if `kill(pid,0)` fails or the connect is refused (ECONNREFUSED), delete both files.
- `gillie doctor` reports which directories it scanned, and flags an instance found only under the fallback path as an `XDG_RUNTIME_DIR` mismatch between Firefox and Claude Code.

### 2.3 Framing, stdout discipline, chunking

- Every link uses the same codec: `LengthDelimitedCodec`, a 4-byte **native-endian** length followed by UTF-8 JSON. `max_frame_length` is 64 MiB on read, so a corrupt length cannot allocate.
- **Host→browser frames are capped at 1 MiB by Firefox**; exceeding it tears the port down. Frames over 1,000,000 B are split into **600,000-byte raw slices**, each base64-encoded as a `chunk` frame. The extension concatenates the bytes, then runs `TextDecoder` and `JSON.parse`.
  - Never chunk JSON substrings: re-escaping them can grow them without bound.
  - Browser→host frames are never chunked (the cap is 4 GB).
- In both roles exactly one writer task (mpsc) owns stdout. Nothing else ever writes to stdout. stderr goes to the Browser Console or the log.
- The host never echoes a frame back to its sender.

### 2.4 Lifetimes

**Host**
- Exits on stdin EOF, on SIGTERM, or after 2 missed pongs (ping every 20 s).
- Before exiting it deletes its socket and instance file, then fails every pending id with `browser_disconnected` and shuts its client sockets. `gillie mcp` treats that result as the link breaking (§3.3 step 6), so a readonly call is retried on the next host.
- It then calls `process::exit` explicitly, so the blocked stdin reader thread cannot keep it alive. Exit code 0 for EOF or a signal, 1 for a torn frame or missed pongs.
- The ping interval can be overridden with `GILLIE_PING_MS` (tests).
- On disconnect Firefox closes stdin, waits 3 s, then kills the host.

**Event page**
- An open `connectNative` port exempts it from idle termination. This is source-verified: `hasActiveNativeAppPorts`, reset reason `"nativeapp"`.
- `onDisconnect` first **aborts every in-flight and queued call** (all sessions: their results have nowhere to go, and the model has already been told they failed). Queued calls are dropped unexecuted; in-flight ones are aborted between steps and their content-side work is stopped with `__ffa.abort(id)` (§2.5). Then it reconnects with backoff: 100 ms, 300 ms, 1 s, 2 s, 5 s, 10 s, then 30 s (cap). The backoff resets once a port stays up 5 s. A failing streak logs one warning, not one per attempt. While no port is up, `storage.session.ffaHost` holds the backoff step: the popup shows "Not connected" from it, and an event-page restart resumes the backoff instead of starting over.
- `session_end` does the same for the calls of that one session before the group cleanup in §4.
- An `alarms` watchdog (1 min) re-runs connect if the page woke without a port.
- Each backoff retry also sets a one-shot reconnect alarm, and `runtime.onSuspend` sets one too. The parent can see a killed host and suspend the idle page before a slow child's retry alarm reaches it; the parent awaits `onSuspend`, so that alarm always lands (measured: with the retry alarm removed and a 3 s backoff, only `onSuspend` brings the host back). The `onSuspend` alarm fires at the pending retry time, not sooner.
- `runtime.onStartup` and `onInstalled` both connect.
- State lives in `storage.session` so an event-page restart keeps it:
  - session→groupId and tab ownership;
  - refFloors and frame ordinals;
  - origin pins;
  - pause flags.

**Event listeners**
- Only the wake-up listeners (`runtime.onStartup`, `onInstalled`, `alarms.onAlarm`, `runtime.onSuspend`, `runtime.onMessage` for extension pages) are registered at top level.
- Observation listeners are registered **dynamically** when the first agent tab joins a session and removed when the last one leaves. A suspended or idle event page is therefore never woken by ordinary browsing.
  - `webRequest.onBeforeRequest` / `onCompleted` / `onErrorOccurred`: one registration per agent tab, with `filter:{urls:["<all_urls>"], tabId}`. They never see other tabs.
  - `webNavigation.onCommitted` / `onDOMContentLoaded` / `onCompleted` / `onErrorOccurred` / `onCreatedNavigationTarget` and `tabs.onCreated`: these APIs have no tabId filter, so they see every tab while a session is active and discard non-agent events in the first line of the handler (Principle 3's stated deviation).
- After an event-page restart the registrations are rebuilt from `storage.session`.

**`gillie mcp`**
- Connects lazily on the first call, caches the connection, and re-scans after an error.
- Only the connect step is retried, inside the call's deadline.

**Injection into agent tabs**
- When a tab joins a group, and on every `webNavigation.onCommitted` (per frame) of an agent tab, the background runs `executeScript` twice:
  - `{world:"MAIN", injectImmediately:true}` for `main_hook.js`;
  - ISOLATED for `shared/*.js`, `ax/collect.js` and `content/*.js` (all classic scripts, §1.3).
- Both target that exact `frameIds`.
- Restricted pages (about:, AMO and other restricted domains, reader, PDF viewer, view-source) are skipped and reported as `restricted_page`.
- **Early console capture (S6).** Commit-time injection lands after DOMContentLoaded on a reused tab and missed 7–9 of 9 head-time console marks in almost every load (docs/SPIKES.md). Console capture therefore uses a **buffer-only** MAIN script registered with `registerContentScripts({world:"MAIN", runAt:"document_start", allFrames:true})`, matching only the origins of currently open agent tabs and re-registered as they change (0 missed marks in 48/48 loads). It only buffers, into a bounded ring (same cap as the console log); `main_hook.js` adopts the buffer when it is injected. A user tab on the same origin also runs the buffer, but nothing ever reads it there.
- Dialog and beforeunload patching stay armed per tab via `executeScript`, because an origin-wide dialog shim would answer the user's own dialogs. A dialog opened by an inline script before the hook lands can still appear natively and block the tab (S6: 47/48 head-time dialogs on a reused tab, 4/96 on a fresh tab); M3 designs how `dialog_blocking` is detected and reported.

### 2.5 Calling into a frame

- The background calls `scripting.executeScript({target:{tabId, frameIds:[f]}, func:(cmd)=>globalThis.__ffa.run(cmd), args:[cmd]})`.
  - The result comes back directly.
  - `InjectionResult.documentId` reveals whether the document changed between calls (S3).
  - `args` are JSON-only, not structured clone: a `Uint8Array` fails and an `ArrayBuffer` silently arrives as `{}` (S19). Bytes cross as one base64 string decoded with `Uint8Array.fromBase64`; dispatch asserts that no typed array or ArrayBuffer is passed.
  - frameIds are large numbers (e.g. 10737418241, S10) and are carried as JSON numbers, never i32.
  - No broadcast is ever used. Lesson from the prior art: with `all_frames`, the first frame to answer wins.
- `executeScript` ISOLATED shares the sandbox of previously injected files (verified, S3), so no message listener is needed.
- If `__ffa` is missing (`NOT_LOADED`), the background injects the agent and retries once. A 50 ms ping (`typeof globalThis.__ffa`) decides this.
- **Content-side abort.** Long content-side work (a `wait_for` observer, long typing, drag steps) registers its call id in the agent. The background stops it with a separate `executeScript` into the same frame: `func:(id)=>globalThis.__ffa.abort(id)`. The agent disconnects observers, clears its timers and makes the pending step resolve with `cancelled`. Because step timing is driven from the background (§2.7), most work simply stops being scheduled.

### 2.6 Per-tab action queue

- Each tabId has a FIFO promise chain in the background. Every input or mutating step for that tab is serialised through it, so two Claude sessions, or batch items, never interleave input on one tab.
- Reads (read_page, find, get_page_text, console, network, `computer` `wait`) bypass the queue. `scroll_to` scrolls the page, so it waits like any other action.
- Different tabs run in parallel.
- A call whose deadline passes, or whose session is stopped or disconnected, **while it is still waiting in the queue** is removed and answered `not_started` (guaranteed not executed). Only a call that has left the queue can end as `timeout` ("may have run").
- If a call into a tab does not return within its deadline (for example `javascript_tool` running `while(true){}`, which cannot be terminated, TOOLS.md), the tab is marked `tab_unresponsive`. Every call queued behind it, and every new call to that tab, fails fast with `tab_unresponsive` until a probe `executeScript` answers again. Other tabs are unaffected unless they share the wedged content process. Recovery is explicit and user-driven: the popup lists the tab as unresponsive with **Reload** (`tabs.reload`) and **Discard** (`tabs.discard`) buttons, the error message tells the model to ask the user for that, and the model may close its own tab with `tabs_close_mcp`. Firefox's slow-script warning may also appear.

### 2.7 Background tabs and throttling

Agent tabs are usually hidden tabs (ADR-14). Firefox throttles hidden documents (measured in S16, docs/SPIKES.md):
- `requestAnimationFrame` fires about once per 2 s, so it is useless for pacing;
- page and content-script timers are clamped to about 1 s (`dom.min_background_timeout_value`) from the first fire, with no grace period;
- refresh-driver work stalls: `IntersectionObserver` and `loading=lazy` fire within about 1 s only in a tab younger than about 2 s, and not at all within 5 s once it is older; scroll events arrive early, late, merged, or only when the tab becomes visible;
- `document.hidden` is true; `focus()` moves `activeElement` but no focus/blur events fire, so L0 dispatches them itself when the browser did not (INPUT.md §3.1);
- `execCommand('insertText')` still works in a document without focus and its `input` is trusted.

MutationObserver callbacks (microtasks) and the background page's own timers are not throttled. The design therefore never depends on the hidden page's clock:
1. **No rAF waits, no scroll events.** Positions are read synchronously after an instant scroll: `scrollY` updates at once and `getBoundingClientRect()` forces a layout flush. Effect detection reads `scrollY` and `activeElement` instead of waiting for scroll or focus events.
2. **All step timing lives in the background.** The 250 ms effect window, the 16 ms drag steps and `wait_for` polling are timers in the (unthrottled) background page, which runs each step as a short `executeScript` into the frame. L0 typing needs no pacing: each chunk of up to 50 characters is typed synchronously in one `executeScript`, so an abort takes effect between chunks. The content agent never calls `setTimeout` or rAF for pacing.
3. **Page-side work is reported, not hidden.** Lazy loading, infinite scroll and page debounces may not run while the tab is hidden. When an action's outcome could depend on them (`effect: none`, `[note: reached end]`, a `wait_for` timeout) and the tab is hidden, the result carries `[note: background tab — the page may defer work until the tab is visible]`.
4. **Visibility policy.** S16 confirmed items 1–3 in a real background tab without `focusmanager.testmode`, so hidden tabs (ADR-14) stay the default. If `background_tab.test.mjs` shows the §8 targets cannot be met with hidden tabs, the default switches to a **dedicated agent window**, but only after a headed run (TEST-PLAN §4.5) shows that `windows.create({focused:false})` really leaves focus with the user: in headless it does not (S16, S17). The agent window is `windows.create({focused:false})` holding the group, where the active agent tab is not hidden and the user's window is untouched. The agent never activates a tab in the user's own window, because that would change what the user is looking at (DECISIONS, critique round 1).

## 3. Message protocol (proto = 1)

All frames are `#[serde(tag="type", rename_all="snake_case")]` JSON objects. The socket and stdio links use the same shapes.

```jsonc
// ── extension -> host ─────────────────────────────────────────────
{"type":"hello","proto":1,"ext_version":"0.1.0","tools_hash":"<sha256 of tools.json>",
 "instanceId":"<32hex, persistent in storage.local>","label":"default-release","flavor":"dev|amo|trusted",
 "browser":{"name":"FireDragon","version":"13.14","gecko":"161.0"},
 "caps":{"documentIds":true,"tabGroups":true,"mainWorld":true,
         "userScripts":"granted|available|absent","trustedInput":"experiment|none",
         "jsEnabled":false,"installType":"normal|development"}}
{"type":"result","id":"9f3a1c0b2e4d5a61:17","ok":true,
 "content":[{"type":"text","text":"Clicked on element ref_12 [effect: aria-expanded false→true]"},
            {"type":"image","data":"<b64>","mimeType":"image/jpeg"}],
 "meta":{"ms":42,"tabId":12,"url":"https://…","docChanged":false,"input_mode":"L0"},
 "host_hook":{"save_image":1}}                         // optional, consumed by gillie mcp
{"type":"result","id":"…:17","ok":false,
 "error":{"code":"no_such_element","message":"No element found with reference: \"ref_42\". The element may have been removed from the page."}}
{"type":"progress","id":"…:17","kind":"approval|loading|working","message":"waiting for user approval","extend_ms":120000}
{"type":"event","name":"stop","data":{"session":"9f3a1c0b2e4d5a61"}}   // user pressed Stop for a session
{"type":"pong","nonce":7}

// ── host -> extension (each frame ≤ 1 MiB; larger ones arrive as chunk frames) ──
{"type":"call","id":"9f3a1c0b2e4d5a61:17","session":"9f3a1c0b2e4d5a61","tool":"computer",
 "args":{"action":"left_click","ref":"ref_12","tabId":41},"deadline_ms":1765280012345}
{"type":"cancel","id":"…:17"}
{"type":"approval_answer","id":"…:17","decision":"once|always|deny"}  // from MCP elicitation; ignored unless opted in (§7.3)
{"type":"session_end","session":"9f3a1c0b2e4d5a61"}
{"type":"test_config","auto_approve":["127.0.0.1","localhost"],"approval_timeout_ms":3000,"ax_probe":true}
     // emitted by the host ONLY under §7.8; honoured by the extension ONLY if installType=development
{"type":"ping","nonce":7}
{"type":"chunk","cid":3,"seq":0,"total":2,"b64":"…"}

// ── mcp <-> host (socket) ─────────────────────────────────────────
{"type":"auth","proto":1,"token":"<32hex>","session":"9f3a1c0b2e4d5a61","client":"claude-code"}
{"type":"welcome","proto":1,"instanceId":"…","browser":{…},"caps":{…},"ext_version":"0.1.0","tools_hash":"…"}
{"type":"error","code":"auth|proto_mismatch|session_in_use"}
// then call/cancel go up; result/progress/event come down, forwarded verbatim.
```

**Version check.** On `welcome`, `gillie mcp` compares `tools_hash` with the hash of its embedded `tools.json`. On a mismatch every forwarded call returns `isError` `version_mismatch`: `gillie binary <v1> and extension <v2> disagree on the tool set; run "gillie install" from the matching release, or update the extension`. The browser-selection tools still work locally, and `gillie doctor` reports the same mismatch. This catches an AMO auto-update of the extension, or a rebuilt extension running against a stale `~/.local/lib` binary.

### 3.1 Ids

- An id is `<session>:<seq>`. `session` is 64 random bits per `gillie mcp` process. The host only accepts ids whose session part matches the connection's authenticated session (§1).
- A retry (§3.3 step 6) uses a **new id** derived from the original: `<session>:<seq>.r1`. It is a distinct call, so the extension's dedupe never refuses it, and the logs link it to the original.
- Ids are globally unique, so the host never rewrites them. It keeps a `HashMap<id, ConnTx>`.
- The extension keeps a dedupe set of the last 1024 ids. It lives in the event page and survives a host restart, so a re-sent id is refused with `not_started` ("duplicate id; not executed again").

### 3.2 Error codes

| Group | Codes |
|---|---|
| Transport | `no_browser`, `browser_disconnected`, `auth`, `proto_mismatch`, `session_in_use`, `version_mismatch`, `timeout`, `cancelled`, `not_started` |
| Arguments and policy | `bad_args`, `permission_denied`, `paused`, `blocked_site`, `restricted_page`, `not_in_group` |
| Targets | `no_such_tab`, `no_such_element`, `stale_ref`, `obscured`, `find_no_match`, `tab_unresponsive`, `tab_unloaded` |
| Navigation and page | `navigation_failed`, `navigate_beforeunload_blocked`, `navigated_during_action`, `origin_changed`, `dialog_blocking` |
| Scripts | `script_error`, `csp_blocked`, `js_disabled` |
| Other | `unsupported`, `page_zoom_shortcut_unsupported`, `internal` |

`effect: none` is a note on a successful result, not an error. The text of each message reuses CiC wording wherever CiC has one.

**What a failure says about execution:**
- `not_started`: guaranteed not executed (refused on arrival, expired or stopped while queued, duplicate id). Safe to retry.
- `timeout`, `browser_disconnected`, `cancelled`: the call may have run, partly or fully. The message says so and tells the model to check with `read_page` or a screenshot before retrying.

### 3.3 Call lifecycle: the no-replay guarantee

1. `gillie mcp` rejects a call with `bad_args` when a schema `required` key is missing or a value is outside its `enum` (the extension checks the rest). It computes `deadline = now + clamp(args[timeout.arg] + grace, timeout.default_ms, timeout.max_ms)` (rules per tool in TOOLS.md §0.1) and sends `call`. There are no fixed 30 s cascades.
2. The extension refuses the call with `not_started` if `deadline_ms < now`, or if the id was already seen.
3. Otherwise it runs the call with an `AbortController` wired to `cancel`, to the deadline timer, to the session's Stop flag, to `session_end` and to port `onDisconnect` (§2.4). `ctx.start()` itself throws once the signal is aborted and is called right before the first side effect, so a call answered `not_started` never runs. The signal is checked between steps: after the policy check, after the approval, after the target resolution, before dispatch, before each key event, and before each batch item. Aborting also sends `__ffa.abort(id)` into the frame (§2.5).
4. **The extension owns the deadline.** Its timer fires at `deadline_ms` and replies `not_started` (still queued) or `timeout` (started). `gillie mcp` waits until `deadline_ms + 1 s` so that this reply can arrive; only if it does not does `mcp` send `cancel` and return a transport `timeout`. On a client cancel (`notifications/cancelled`), `mcp` sends `cancel` and, as the MCP spec requires, sends no response for that request. A late result has an unknown id at the host, so it is dropped and logged.
5. `progress{extend_ms}` (approval, user tab pick) extends the deadline on both sides; the total extension is capped at 120 s beyond the call's `max_ms`. If the client supplied a progress token, `mcp` forwards MCP `notifications/progress` with the progress message (for approvals: `waiting for approval in the Firefox window "Gillie approval"`), which also resets Claude Code's 30-min idle timer.
6. If the connection breaks mid-call:
   - a **readonly call** (§3.4: decided from the tool *and its args*) is retried **once** on a fresh connection, within the same deadline, under the new id `<id>.r1` (§3.1);
   - any other call returns `browser_disconnected`: `browser disconnected; the action may or may not have run — check with read_page/screenshot before retrying`.
7. Nothing is ever queued for later delivery. On the extension side, `onDisconnect` and `session_end` drop queued calls and abort in-flight ones (§2.4), so nothing the model was told failed runs later.

### 3.4 tools.json entry

```json
{"name":"navigate","description":"…original Gillie text…",
 "inputSchema":{"type":"object","properties":{"url":{"type":"string"},"tabId":{"type":"integer"},
   "force":{"type":"boolean"},"wait_until":{"enum":["load","domcontentloaded","commit"]},
   "timeout_ms":{"type":"integer"}},"required":["url"]},
 "_meta":{"anthropic/maxResultSizeChars":20000,
          "gillie/timeout":{"default_ms":30000,"arg":"timeout_ms","max_ms":120000},
          "gillie/readonly":false,"gillie/permission":"navigate"}}
```

**Per-call metadata.** `readonly`, `permission` and `timeout` may depend on the args:
```jsonc
"gillie/readonly": true | false
"gillie/readonly": {"unless": ["createIfEmpty"]}          // readonly unless any listed arg is truthy
"gillie/readonly": {"action_in": ["screenshot","zoom","scroll_to","wait"], "unless": ["save_to_disk"]}
"gillie/permission": "read" | {"by_action": {"left_click":"click", "type":"type", …}}
"gillie/timeout": {"default_ms":…, "max_ms":…, "arg"?:…, "arg_scale_ms"?:…, "grace_ms"?:…, "per_char_ms"?:…, "by_action"?: {…}}
```
Timeout rule: `by_action[action]` is merged over the base rule. With `per_char_ms`, `arg` names a count (string length or number): `min(default_ms + per_char_ms × count, max_ms)`. Otherwise `arg` is a duration: `clamp(value × arg_scale_ms (default 1) + grace_ms (default 1000), default_ms, max_ms)`. A tool whose extension side defaults that duration when it is omitted sets `default_ms` to that default plus its grace, so omitting the arg and passing its default give the same deadline (`navigate` 35000, `wait_for` 12000). A missing or unknown readonly rule counts as mutating.
`browser_batch` is readonly only if every item is, and its timeout is the sum of the items' timeouts capped at 300 s; the Rust batch walker computes both. The full table for every tool and `computer` action is in TOOLS.md §0.1.

A Rust unit test lints the file against Claude Code's schema rules:
- root `type: object`, with no root `anyOf`/`oneOf`/`allOf`;
- property names match `[A-Za-z0-9_.-]{1,64}`;
- every tool has a timeout, a permission class and a readonly rule (values per TOOLS.md §0.1).

## 4. Sessions and tabs

- **Session** = one `gillie mcp` process (one Claude Code conversation). Session → `{groupId, windowId, ownedTabIds, adoptedTabIds, refFloors, paused}` is kept in `storage.session`.
- `tabs_context_mcp{createIfEmpty}`:
  - Window choice: the last-focused window of type `normal` that is **not incognito**. If every normal window is private, a new non-private window is created with `focused:false`. The user's private session is never touched (the extension may not even be allowed there).
  - `tabs.create({active:false, url:"about:blank"})` in that window, then `tabs.group()`, then `tabGroups.update({title, color:"orange"})`. Two calls are needed, because a group cannot be titled at creation. Without a `cookieStoreId`, `tabs.create` opens the tab in the default container whatever container the user's current tab uses (`tabs_m4.test.mjs`), so no `cookies` permission is needed; adopted tabs keep their own container.
  - No new window and no focus steal. The result is a deliberate deviation from CiC, which opens a new window; see DECISIONS ADR-14. This default is subject to the visibility policy in §2.7 item 4.
- Tabs opened by agent actions (`tabs.onCreated` with `openerTabId` in the group) are auto-grouped. The action result gets CiC's `[note: the link opened in a new tab (tab ID N); pass that tab ID to interact with it]`.
- `session_end` (the MCP client disconnected) first aborts the session's calls (§2.4), then gives tabs the user shared (`request_user_tab`) back by ungrouping them, then closes the group only if what is left holds nothing but empty `about:blank` tabs. Otherwise it leaves the agent's own tabs grouped. That matches CiC's resume/exit behaviour (ADR-34).
- `tabGroups.onRemoved` clears the mapping. The next `createIfEmpty` starts fresh.
- **Orphan groups.** Session restore brings back `Gillie·xxxx` groups while `storage.session` starts empty. On `runtime.onStartup` (and on first connect after an event-page restart), every group whose title starts with `Gillie·` and that no session maps to is cleaned up: closed if it holds only `about:blank` tabs, otherwise ungrouped (tabs kept). The same sweep runs when `tabs_context_mcp{createIfEmpty}` creates a group.
- **Gap: `/clear`.** CiC closes the session's tab group when the user runs `/clear` in Claude Code. An MCP server is not told about `/clear`: the `gillie mcp` process lives on. Gillie reacts only when that process exits (`session_end`). Documented in TOOLS.md §5.

## 5. Page model

The page model is defined in AX-TREE.md. In summary:
- Stage 1 runs in the content agent: one read-only DOM walk producing RawNode JSON.
  - Roles and names come from vendored Playwright `roleUtils`.
  - It walks closed shadow roots via `openOrClosedShadowRoot`.
  - Hidden and inert content is pruned; when a modal dialog is open, only that dialog is kept.
- Stage 2 is pure JS (prune, collapse, budget, format) and is node-tested.
- Output uses CiC lines (`role "name" [ref_N]`) plus bracketed state flags.
- Refs (`ref_N`, `ref_fK_N` in subframes) are stable while the element lives and never reused within a tab.
- Frames are composed by the background, using explicit frameIds.

## 6. Input

Input is defined in INPUT.md. In summary:
- **L0 synthetic** is the default everywhere:
  - one full pointer sequence, never followed by `el.click()`;
  - `execCommand('insertText')` for text;
  - emulated default actions;
  - instant scrolling.
- **L1a trusted** applies on FireDragon only: a WebExtension Experiment calling Gecko `EventUtils` per frame. It produces `isTrusted=true` events with no `navigator.webdriver` and no pref rewrites.
- Effect detection runs after every action. It resolves at the first *counted* change, or after 250 ms with nothing (background-timed, §2.7). Only target-subtree mutations, focus/value/ARIA/URL changes, new dialog/menu/listbox/live-region nodes and body-wide bursts above a passive baseline count, so ticking clocks, carousels and analytics beacons do not mask `effect: none` (INPUT.md §4).
- Every action result and `tabs_context_mcp` report `input_mode`.
- `scroll` is always instant L0, even with L1a. Trusted wheel goes through APZ smooth scrolling, which gives wrong measured positions.
- L1a keys are limited to a chord allowlist, so trusted events can never trigger browser-chrome shortcuts such as Ctrl+W (INPUT.md §5).

## 7. Security and approval model

### 7.1 Two layers (as in CiC)

1. **Claude Code layer.** Normal MCP tool permissions (`mcp__gillie__*`). We set nothing.
2. **Extension layer.** This is authoritative for the browser. One function, `policy.check(session, tool, permClass, tabId, origin, target)`, runs in background dispatch before **any** page interaction. That includes every `browser_batch` item and every L1a trusted action. It checks, in order:
   1. Session not paused or stopped, otherwise `paused`.
   2. The tab is owned or adopted by this session, otherwise `not_in_group`: "Must be a tab in the current group. Use tabs_context_mcp first".
   3. Scheme is `http`, `https`, `file` or `about:blank`, and the domain is not one of Firefox's restricted domains, otherwise `restricted_page`.
   4. The URL is not on the user blocklist, otherwise `blocked_site`. This is checked before navigate and before each batch item. Host names match without a trailing dot (`bank.example.` is `bank.example`; grant origins and restricted domains are compared the same way), and an entry typed in Unicode matches the punycode host name. Screenshots and zoom, which skip the scheme rule, are still checked against the tab's URL; only class-less calls (`tabs_close_mcp`, `resize_window`) and navigate back/forward may act on a tab that is on a blocked site. A link or redirect can still land a tab on a blocked site; Tab Context and `tabs_context_mcp` then show that tab only as blocked, without its title or address, and a navigate redirected there fails with `blocked_site` naming only the blocklist entry.
   5. A grant for (origin, permClass) exists, or the mode allows the action, otherwise an approval prompt. **Origin** is the origin of the frame the action lands in. For an action inside a cross-origin frame (a payment or login widget), the frame origin needs its own grant; the parent site's grant does not cover it, and the prompt names both ("`pay.example` inside `shop.example`").
   6. Protected inputs: `type`, `key` and `form_input` targeting password, OTP or credit-card fields (`type=password`, or `autocomplete` of `current-password|new-password|one-time-code|cc-*`) always need a fresh `once` approval, whatever the site grant. So does every `file_upload`, because it hands the page local files: an `upload_image` grant, a `*` grant or mode `skip` do not cover it, and the approval window shows the full canonical paths (`gillie mcp` adds them; the page never receives them).

   **Two phases, because rules 5 and 6 depend on page state:**
   - *Resolve* (read-only, in the content agent): resolve the target (ref, coordinate hit test, or the deep `activeElement` for `type`/`key`) and report `{frameId, frameOrigin, protectionClass: none|password|otp|cc}`. Nothing is dispatched.
   - *Decide* (background): `policy.check` with that `target`, including any approval.
   - *Act* (content agent): immediately before **every** key event, `insertText` call and value set, the agent re-checks the deep focused element. If it is no longer the resolved target and is protected (also across the chunks of a long `type`, and also when the other field has the approved protection class), if the target's own protection class rose above what was approved (a text field turned into `type=password`), or if focus moved to another frame, it stops with `permission_denied`: `focus moved to a protected field during the action; nothing more was typed`. This closes the window in which a page moves focus into a password field after approval.
   - *Frame lock:* the decide phase records the content agent's document id of the resolved target, and every act op carries it. Only that document may act; the documents above it only hand the op on towards it, and an op that would land in any other frame or document (focus moved, a frame was moved under the point, the page navigated) fails with `permission_denied` before anything is dispatched. The first chunk of a protected `type` must also start in the very element the resolve phase judged.

### 7.2 Grants and modes

- **Permission classes:** `navigate, read, click, type, upload_image, execute_javascript, read_console_messages, read_network_requests`.
- **Grant** = (origin, class, `once|always`, `allow|deny`). Grants live in `storage.local`. Session-scoped grants live in `storage.session`.
- **Modes:**
  - `ask` (default);
  - `allow_listed_only`;
  - `skip` (explicit opt-in, shown with a warning banner in the popup).

### 7.3 Approval UI

- `windows.create({type:"popup", focused:false, url:"approve.html?req=…"})` opens an **extension page, never page DOM**, titled "Gillie approval". It is not meant to take focus (headless ignores `focused:false`, S17, so this is checked only in the headed run); a `notifications.create` message ("Gillie needs approval: click on shop.example") draws attention, and clicking it focuses the approval window.
- It shows the tool, origin and action text. For clicks it also shows a screenshot thumbnail with the mapped click point.
- Buttons: Allow once / Always allow on this site / Deny.
- Every handler requires `event.isTrusted`.
- While waiting, the call sends `progress{kind:"approval", extend_ms, message:"waiting for approval in the Firefox window \"Gillie approval\""}`. `gillie mcp` forwards that text as MCP progress, so a user watching the terminal knows where to look.
- No answer within 120 s counts as deny. Denial returns `Permission denied by user. Do not attempt to work around this.`
- Under L1a the agent produces trusted events too. The scheme check (rule 3) is what stops it from ever reaching `moz-extension:` pages such as the approval window.
- **Approvals in Claude Code (evaluated in M4, spike S20).** If the MCP client declares the `elicitation` capability, `gillie mcp` can also ask the same question with `elicitation/create`; the first answer (Firefox window or Claude Code) wins and the other is withdrawn. The extension cannot verify that an elicitation answer came from a human rather than from the process holding the socket token, so this path is **off by default** and enabled per profile in the popup ("Accept approvals answered in Claude Code"). Protected-input approvals (rule 6) always require the Firefox window.

### 7.4 Origin pin

- The origin approved at check time is stored with the call.
- If the tab's top origin differs before dispatch, the call fails with `origin_changed`.
- If it differs when the result is ready (compared by documentId plus origin), read-class payloads are replaced with `this result was withheld, because the tab left the site that this call was checked on`.

### 7.5 Kill switch

- The toolbar popup offers Pause (global) and Stop (per session).
- Both abort in-flight calls through the AbortController (Pause aborts every call, also one of a session that has no record yet, such as a first `request_user_tab`). Afterwards:
  - Pause refuses everything until Resume;
  - Stop refuses calls of that session until its next `tabs_context_mcp`.
- The badge shows the state and the live session count.

### 7.6 Data hygiene

- `read_page` and `form_input`: password, hidden, OTP and cc values show as `[value redacted]` or `[redacted]`, and options of such selects are not listed.
- `read_network_requests`: auth-like query values show as `REDACTED`.
- `javascript_tool` results are redacted with CiC's sensitive-key and value rules: on by default, toggle in options.
- Titles and URLs: `< > U+2028 U+2029 U+0085` are escaped as `\uXXXX`.
- All page-derived text: strings shaped like harness control tags (`<system-reminder>`, `<function_calls>`, and similar) are neutralised as `<\tag` and the text is marked as page content.
- Console entries and anything from the MAIN hook are labelled page-sourced.
- Logs carry ids, tool names, sizes and timings only.

### 7.7 Local transport

- Runtime dir 0700 with owner check; instance file 0600.
- Per-instance random token; peer uid check.
- Only the `allowed_extensions` id can spawn the host.

### 7.8 Test-only controls

Extensions cannot read prefs, and an env flag alone could leak from a developer shell into the real browser, so test controls come from one host-emitted frame with two independent gates:
- **Host gate.** The host sends exactly one `test_config` frame after `hello` only if `GILLIE_TEST_CONFIG=<path>` is set **and** all of these hold for that file:
  - it lies under `$HOME`, and `$HOME` differs from the passwd home directory of the uid (the harness always runs with a temp `HOME`);
  - it is a regular file, owned by the uid, mode 0600, not a symlink;
  - it holds `{"run_secret":"<32 hex>", ...}`, written by the harness for this run only, and its `run_secret` matches `GILLIE_TEST_SECRET`.
  `GILLIE_TEST=1` by itself does nothing.
- **Extension gate.** The extension honours `test_config` only if `management.getSelf().installType === "development"` (temporary install). A normal install ignores it.
- **Schema** (anything else is rejected and logged):
  ```jsonc
  {"type":"test_config",
   "auto_approve": ["127.0.0.1","localhost"],   // hostnames only; grants (origin, any class, once)
   "approval_timeout_ms": 3000,                 // 1000..120000; replaces the 120 s approval/pick-tab timeout
   "ax_probe": true}                            // exposes the _ax_probe debug message (TEST-PLAN.md §4.4)
  ```
- Red-team e2e tests check that a normal install ignores the frame, and that a host with `GILLIE_TEST=1` but no valid file sends none.

### 7.9 AMO: no remote code

- All behaviour is packaged code driven by data.
- The only string-exec path is `javascript_tool`:
  - **off until enabled** in the popup (`js_disabled`);
  - the `userScripts` path only in the FireDragon / self-distribution flavor;
  - the `amo` flavor keeps the MAIN-world `executeScript` + `AsyncFunction` path as an opt-in that is off by default (user decision 2026-12-09, ADR-40). It is CSP-limited (`csp_blocked`), runs only in the agent's own tabs, and the reviewer notes in docs/AMO.md justify the two `DANGEROUS_EVAL` warnings it produces. The planned `--no-string-exec` build was never needed.
- Vendored libraries are unmodified upstream, regenerated by `tools/vendor.mjs`. No minification.
- `make amo-lint` (M5) runs `addons-linter` 10.17.0 without system npm: `tools/amo-lint.sh` downloads npm 12.2.3 (sha256-pinned) into the ignored `.tools/`, runs `npm ci --ignore-scripts` on the committed `tools/amo-lint/package-lock.json` (integrity of every package checked) with empty npm configs, and writes `dist/amo-lint.json`. `make amo-lint` lints `dist/gillie.xpi`; `make amo-lint-amo` lints the uploaded `dist/gillie-amo.xpi` and writes `dist/amo-lint-amo.json`. The trusted flavor is never linted: it is never uploaded.
- Result at M6 on `dist/gillie-amo.xpi`: **0 errors, 9 warnings**, each explained in docs/AMO.md §3: `DANGEROUS_EVAL` ×2 in `background/tools.js` (the opt-in `javascript_tool`); `UNSAFE_VAR_ASSIGNMENT` ×2 in `vendor/Readability.js` (`innerHTML` on its own detached document; upstream code); `INCOMPATIBLE_API` and `ANDROID_INCOMPATIBLE_API` ×2 each for `userScripts.execute` (feature-detected, unreachable without the permission); `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION` (the add-on is desktop-only).

## 8. Performance targets

**This is the only performance table.** The filter interactive rows are the default call, scoped to the viewport, whose output does not grow with the page. `filter:"interactive"` with `scope:"page"` walks and prints the whole page like filter all and is held to the filter all row of its size, and so is a page with a child frame (the frame composition path); `perf.test.mjs` asserts both at 1k/5k. AX-TREE.md, MILESTONES.md and TEST-PLAN.md reference it and do not restate numbers. CI asserts each target at 2× on the fixture site, with the agent tab **hidden** (a background tab, as in normal use, §2.7). All are targets. Since M5 `perf.test.mjs` measures every row (results in `tests/e2e/out/perf.json`); the screenshot row is measured on the harness's 1280×800 window. The `read_page` 50k row is wall time: the background gives the walk what is left of 1500 ms after the work before it, minus a 200 ms reserve for shaping, formatting and IPC.

| Path | p50 | p95 |
|---|---|---|
| IPC round trip: internal `__noop` through mcp → host → background → back | ≤ 3 ms | ≤ 15 ms |
| `computer screenshot` 1280×720 jpeg (captureTab, browser-side scaling) | ≤ 120 ms | ≤ 250 ms |
| `read_page` filter interactive (default viewport scope), 1k-element page | ≤ 15 ms | ≤ 30 ms |
| `read_page` filter all, 1k elements | ≤ 25 ms | ≤ 50 ms |
| `read_page` filter interactive, 5k-element page | ≤ 80 ms | ≤ 150 ms |
| `read_page` filter all, 5k elements | ≤ 120 ms | ≤ 200 ms |
| `read_page` filter interactive, 20k elements | ≤ 300 ms | ≤ 500 ms |
| `read_page` filter all, 20k elements | ≤ 450 ms | ≤ 800 ms |
| `read_page` filter all, 50k elements | hard deadline 1500 ms, then truncate with notice | |
| `get_page_text`, 20k and 50k elements (first page; an `offset` page reuses the extraction) | ≤ 2.5 s | |
| click by ref, effect observed (first-change resolution) | ≤ 60 ms | ≤ 150 ms |
| click by ref, no effect (250 ms cap) | ≤ 280 ms | ≤ 320 ms |
| type 50 chars (L0) | ≤ 100 ms | ≤ 200 ms |
| navigate overhead beyond the page's own load | ≤ 30 ms | ≤ 60 ms |
| first call after browser start (port up, agent injected) | ≤ 1 s | |
| host RSS | < 10 MB | |

Every result's `meta.ms` is logged so regressions show up in the e2e output (`tests/e2e/out/perf.json`).

## 9. Failure handling

| Failure | Behaviour |
|---|---|
| No browser or no instance file | Immediate `isError` `no_browser`: "Firefox not connected — is the Gillie extension installed and enabled? Run `gillie doctor`." No hang. |
| Several browsers | `isError` listing them; choose with `select_browser` or `GILLIE_INSTANCE`. The same browser seen twice during an extension reload is deduplicated by `instanceId`. |
| Binary and extension disagree on tools | `version_mismatch` naming both versions and the upgrade command; `doctor` reports it |
| Host dies mid-call | Readonly calls retry once within the deadline, under `<id>.r1`. Other calls get "may or may not have run". The extension aborts every in-flight and queued call on `onDisconnect`, reconnects, and a new host appears; the next call re-scans. |
| Call expired while queued behind a long call | `not_started` (safe to retry) |
| Tab's content process wedged (e.g. an infinite loop from `javascript_tool`) | `tab_unresponsive`; calls queued behind it fail fast; user-driven Reload/Discard in the popup |
| Port wedged (no EOF) | Ping every 20 s; after 2 misses the host exits and the extension reconnects to a fresh host |
| Browser restarted | Same as above. Session state lives in `storage.session`, so a new group is created on the next `tabs_context_mcp`. |
| Event page suspended | Cannot happen while the port is open. Otherwise `alarms` wakes it within 1 min; until then, `no_browser`. |
| Content agent missing | Inject and retry once. Restricted page: `restricted_page` with the URL (screenshots still work where captureTab allows). |
| Navigation during an action | documentId before ≠ after: `navigated_during_action` with the new URL. Nothing is retried. |
| Tab or frame closed | `no_such_tab`; a frame shows as `[unavailable]` in snapshots |
| Hidden agent tab unloaded by Firefox (low memory, `tab.discarded`) | page calls return `tab_unloaded`: `tab N was unloaded by Firefox to save memory; navigate it again to reload` (refs from before are stale). Nothing reloads it implicitly, because a reload is a navigation. |
| Stale or obscured ref | `stale_ref` / `obscured`, with a message naming the fix (AX-TREE.md §5) |
| Page dialog | Agent tabs: auto-answered by the MAIN hook per `handle_dialog` policy, with a note in the next result. A dialog that escaped the hook (race) and blocks: `dialog_blocking` "a page dialog may be blocking; ask the user to dismiss it" (extensions cannot dismiss tab-modal prompts). |
| beforeunload | `navigate_beforeunload_blocked` unless `force` (TOOLS.md, navigate) |
| Oversize frame | Host→browser frames are chunked. A browser→host length over 64 MiB is treated as corrupt and that link is dropped. |
| Stuck call | Extension deadline timer plus MCP timeout plus `cancel`. Late results are dropped. |
| Approval not answered | 120 s, then deny. Kept alive with `extend_ms`. |
| Synthetic input ignored | `[effect: none — …]` with a concrete next step (INPUT.md §4). Never a blind retry. |
| Panics | MCP role: caught per call and returned as `isError`. Host role: the process exits and the extension reconnects. A panic hook logs either way. |

## 10. Repository layout (target)

```
gillie/
  Cargo.toml                      single crate; release: lto="fat", codegen-units=1, strip, opt-level=3
  src/main.rs                     argv: mcp | install | uninstall | doctor | --version | host (only `<abs>.json <ext-id>`) | else usage
  src/frame.rs                    codec builder, chunk split/join
  src/proto.rs                    serde enums, PROTO=1, error codes
  src/ipc.rs                      runtime dir, listen/connect (cfg unix/windows), instance files, auth, stale scan
  src/host.rs                     stdio<->socket router, pending map, hello gating, ping/pong, session_end, EOF/SIGTERM
  src/mcp.rs                      JSON-RPC stdio server: tools.json, forwarder, deadlines, progress/extend, cancel, readonly retry
  src/hooks.rs                    file_upload, save_to_disk, gif export write, list/select/switch_browser, batch walker
  src/install.rs  src/doctor.rs  src/log.rs
  tests/support/fake_ext.rs       speaks native messaging on the child's stdio
  tests/{frame,host_router,mcp_end_to_end,hooks,install}.rs
  extension/
    manifest.json  tools.json
    shared/{keys,sanitize,refs,shape,format,find,effect,policy,capture_math,chunks,batch}.js   pure, CommonJS tail (§1.3)
    background/{main,port,dispatch,queue,sessions,listeners,frames,capture,network,dialogs,gif}.js
    content/{agent,actions,text,form,files,wait}.js   content/main_hook.js
    ax/collect.js
    vendor/{pw-roleutils.js,Readability.js,gifenc.js}  vendor/NOTICE
    pages/{approve,pick-tab,popup}.{html,js}
  extension-experiment/           L1a overlay: schema.json, parent.js, child actor, manifest patch
  tests/js/*.test.mjs  tests/js/fixtures/  tests/js/golden/
  tests/e2e/{harness,bidi,marionette,mcp_client,server,guard}.mjs  tests/e2e/site/  tests/e2e/*.test.mjs  tests/e2e/spikes/ (M0 spikes, docs/SPIKES.md)
  tools/vendor.mjs  tools/pack.sh
  Makefile
```

The pure JS modules live in `extension/shared/` and never touch `browser.*` or the DOM directly. That makes them node-testable without shims. They are:
- shape, format, find, refs, keys;
- the effect diff;
- the policy decision table;
- screenshot math;
- chunk reassembly;
- the batch runner (with an injected executor);
- sanitisers.

All of them are classic scripts with a CommonJS tail (§1.3); the same file is injected into frames, listed in `background.scripts`, and `require()`d by node tests.

## 11. Build and install

1. `rustup` stable, then `cargo build --release`. The binary is estimated at 3–5 MB.
2. `./target/release/gillie install [--extension-id gillie@gillie] [--no-claude]` writes the NM manifest:
   - Linux: `~/.mozilla/native-messaging-hosts/gillie.json` (FireDragon reads only `$HOME/.mozilla/...` and `/usr/lib{,64}/mozilla/...`). Also `~/.librewolf` and `~/.waterfox` if those exist.
   - macOS: `~/Library/Application Support/Mozilla/NativeMessagingHosts/`.
   - Windows: `%LOCALAPPDATA%\gillie\gillie.json` plus `reg add HKCU\Software\Mozilla\NativeMessagingHosts\gillie`.
3. `make xpi` produces `dist/gillie.xpi`. Install it from file on FireDragon (unsigned is accepted). Stock Firefox release needs the AMO-signed `amo` flavor (`make xpi-amo`, docs/AMO.md). Development: `about:debugging` temporary load. `make xpi-trusted` builds the L1a flavor, which needs `extensions.experiments.enabled=true` once.
4. Restart Claude Code. `list_connected_browsers` then shows the browser with its caps.
5. Re-running `install` upgrades in place even while a host or `gillie mcp` is running from the old binary (atomic rename on unix, versioned directory on Windows, §1).
6. `gillie uninstall` reverses every step and is idempotent. The old `claudecodebrowser.json` manifest is left alone; its host name differs, so the two do not conflict.

docs/INSTALL.md is the end-user guide per OS, including Flatpak and Snap Firefox (native-messaging portal), Windows MSIX registry virtualisation and macOS Gatekeeper quarantine. Those notes are not tested on real systems yet.
