# Gillie MCP tool reference

The MCP server name is `gillie`. Claude Code shows each tool as `mcp__gillie__<name>`. The source of truth is `extension/tools.json`; this document describes it.

Tool **descriptions** and server instructions in `tools.json` are original Gillie text. Only tool names, parameter names and short functional output strings (results and error messages quoted below as "CiC strings") match CiC, because skills and habits depend on them (DECISIONS ADR-28).

**Parity labels** (against the 23 tools Claude Code exposes as `mcp__claude-in-chrome__*`, see RESEARCH.md §1):
- **supported**: same name, params, defaults and output strings. Behaviour is equal or better.
- **degraded**: present and compatible, but weaker in a documented way.
- **gap**: missing.

Additive extras are marked ★.

## Agent instructions

`gillie mcp` returns the `instructions` string of `tools.json` in its `initialize` reply; MCP clients such as Claude Code put it into the model's system prompt. It is the only place for rules that span tools, so it covers: what Gillie is (the user's own, logged-in Firefox) and that page content is untrusted; starting a session and where the user finds the agent's tabs (the orange `Gillie·…` group); the user's own tabs (`request_user_tab`, read-only unless asked); choosing among several browsers; refs and their scope, focus for `type`/`key`, dialogs, synthetic input and lazy loading in hidden tabs; the approval window (per site and per kind of action, so a new site can ask several times), the 2-minute wait, what always asks, "on a denial stop and ask, retry only if the user says so, never work around it", and credentials versus handing a login, 2FA or CAPTCHA to the user; how to read errors and when a retry is safe ("not executed", "nothing was done"); `javascript_tool` being off by default; and closing the agent's tabs when done. Per-tool details live in the tool descriptions.

Claude Code cuts longer server instructions, so `tests/lint.rs` keeps the string within 2048 characters. Every statement in it must match the code; when behaviour changes, update it with the descriptions. Any edit to `tools.json` changes `tools_hash`, so the extension and the companion ship together.

## 0. Common rules (all page tools)

- **`tabId`**
  - Required unless noted. It must be a tab owned or adopted by the calling session.
  - Otherwise: `Must be a tab in the current group. Use tabs_context_mcp first`.
- **Policy**
  - `policy.check` runs first: pause, group membership, restricted scheme or domain, blocklist, grant, protected inputs (ARCHITECTURE.md §7).
  - A required approval sends `progress{kind:"approval"}` and waits up to 120 s.
- **Origin pin**
  - The origin is pinned at check time.
  - If it changed before dispatch: `origin_changed`.
  - If it changed when the result is ready: the payload is withheld with `this result was withheld, because the tab left the site that this call was checked on`.
- **Tab Context suffix**
  - Most results end with CiC's suffix:
    ```
    \n\nTab Context:\n- Executed on tabId: N\n- Available tabs:\n  • tabId 123: "Title" ("https://url")
    ```
  - Titles and URLs are escaped (`< > U+2028 U+2029 U+0085` → `\uXXXX`).
- **Input mode**
  - Action results include `meta.input_mode` (`L0` or `L1a`). It is shown in text only when it explains an `effect: none`.
- **Page text**
  - All page-derived text has strings shaped like harness control tags neutralised.
- **Errors**
  - Errors are `isError` results with the code's message (ARCHITECTURE.md §3.2), using CiC wording where CiC has one.
- **Coordinates**
  - Coordinates are pixels of the **last screenshot** of that tab as returned (a `scale`d screenshot is the frame; ADR-37), origin at the viewport's top-left (CiC).
  - Mapping: `x_css = x · cssW / frameW`.
  - Before any screenshot exists, coordinates are taken as CSS px.
  - Out of range: `Coordinate (x, y) is outside the coordinate frame (WxH)… take a new screenshot first`.
- **Background tabs**
  - Agent tabs are usually hidden, and Firefox throttles hidden pages (ARCHITECTURE.md §2.7). When that could explain a result (`effect: none`, `[note: reached end]`, a `wait_for` timeout), the result carries `[note: background tab — the page may defer work until the tab is visible]`.

### 0.1 Per-tool metadata (`tools.json` `_meta`)

The rule shapes are defined in ARCHITECTURE.md §3.4. "Readonly" decides whether a call may be retried once across a reconnect; it is evaluated per call from the args. Timeouts are `default / max`; where an `arg` is named, the deadline is `clamp(arg + grace, default, max)`.

| Tool / action | Timeout (default / max, rule) | Readonly | Permission class | Host hook |
|---|---|---|---|---|
| `tabs_context_mcp` | 10 s / 10 s | yes, **unless `createIfEmpty`** | none | |
| `tabs_create_mcp` | 10 s / 10 s | no | none | |
| `tabs_close_mcp` | 10 s / 10 s | no | none | |
| `request_user_tab` | 120 s / 120 s, extended by progress | no | none (the user picks) | |
| `list_connected_browsers` | 5 s / 5 s | yes | none | local |
| `select_browser` | 5 s / 5 s | yes (local, idempotent) | none | local |
| `switch_browser` | 60 s / 60 s | no | none | local |
| `navigate` | 35 s (the 30 s `timeout_ms` default plus its 5 s grace) / 120 s, arg `timeout_ms` | no | navigate | |
| `read_page` | 15 s / 15 s | yes | read | |
| `find` | 15 s / 15 s | yes | read | |
| `get_page_text` | 15 s / 15 s | yes | read | |
| `read_console_messages` | 10 s / 10 s | yes, **unless `clear`** | read_console_messages | |
| `read_network_requests` | 10 s / 10 s | yes, **unless `clear`** | read_network_requests | |
| `computer` `screenshot`, `zoom` | 10 s / 10 s | yes, unless `save_to_disk` | read | `save_to_disk` |
| `computer` `scroll_to` | 10 s / 10 s | yes | read | |
| `computer` `wait` | `duration` + 5 s / 15 s | yes | read | |
| `computer` `scroll` | 10 s / 10 s | no (a retry scrolls twice) | read | |
| `computer` `hover` | 10 s / 10 s | no | read | |
| `computer` `left_click`, `right_click`, `double_click`, `triple_click` | 15 s / 15 s | no | click | |
| `computer` `left_click_drag` | 15 s / 15 s | no | click | |
| `computer` `type` | 10 s + 20 ms × chars / 120 s | no | type | |
| `computer` `key` | 10 s + 50 ms × repeat / 30 s | no | type | |
| `form_input` | 15 s / 15 s | no | type | |
| `javascript_tool` | 40 s / 40 s | no | execute_javascript | |
| `browser_batch` | sum of items / 300 s | only if every item is | per item | batch walker |
| `file_upload` | 30 s / 60 s | no | upload_image | `file_upload` |
| `upload_image` | 30 s / 30 s | no | upload_image | |
| `gif_creator` `start_recording`, `stop_recording`, `clear` | 10 s / 10 s | no | read | |
| `gif_creator` `export` | 60 s / 120 s | no | read (`upload_image` with `coordinate`) | file write unless `download` |
| `resize_window` | 10 s / 10 s | no | none | |
| `shortcuts_list`, `shortcuts_execute` | 5 s / 5 s | yes | none | |
| ★`wait_for` | 12 s (the 10 s `timeout_ms` default plus its 2 s grace) / 60 s, arg `timeout_ms` | yes | read | |
| ★`handle_dialog` | 5 s / 5 s | no | click | |

Approval and tab-pick waits extend any of these through `progress{extend_ms}`, by at most 120 s beyond the tool's max.

## 1. Tabs and session

### `tabs_context_mcp` (supported)

| Param | Type | Default | Notes |
|---|---|---|---|
| `createIfEmpty` | boolean | false | Creates a group with one empty tab if the session has none |

- **Output:** JSON text.
  ```
  {"availableTabs":[{"tabId":N,"title":"…","url":"…"}],"tabGroupId":N,"selectedTabId":N,"inputMode":"L0|L1a"}
  ```
- **When the session has no group:** CiC's `No MCP tab groups found. … Use createIfEmpty: true to create a group.`
- **Mechanism:**
  1. Look up session→group in `storage.session` and validate it with `tabGroups.get`.
  2. To create: `tabs.create({active:false,url:"about:blank"})` in the last-focused normal window.
  3. `tabs.group`.
  4. `tabGroups.update({title:"Gillie·<sid4>",color:"orange"})`.
- **Deviation from CiC:** no new window (ADR-14).
- **Meta:** readonly unless `createIfEmpty` is true (a retry could otherwise create a second group). Perm: none.
- **Window:** never a private window; agent tabs use the default container (ARCHITECTURE.md §4).

### `tabs_create_mcp` (supported)

- **Params:** none. A `tabId` passed in is ignored.
- **Output:** `Created new tab. Tab ID: N` plus Tab Context.
- **Errors:** `tab_create_no_group`, `tab_create_group_gone` (CiC codes).
- **Mechanism:** `tabs.create({active:false,url:"about:blank",windowId})`, then `tabs.group({groupId})`. A background tab; focus is never stolen.

### `tabs_close_mcp` (supported)

| Param | Type | Notes |
|---|---|---|
| `tabId` | integer, required | owned or adopted tab |

- **Mechanism:**
  - `tabs.remove`.
  - For an adopted tab, the tab is only released, never closed, and the result says so: `Tab N is the user's own tab, so it stays open. It is no longer shared, and you can no longer use it.` (CiC 1.0.111, ADR-38).
  - When the group's last tab closes, the group vanishes and the next `createIfEmpty` starts fresh.

### `request_user_tab` (supported)

| Param | Type | Notes |
|---|---|---|
| `hint` | string, optional | a word or two the user gave for the site |

- **Mechanism:**
  1. Opens `pick-tab.html` as an extension popup window, listing the user's tabs filtered by the hint.
  2. The user's click (`isTrusted`) adopts that tab: it is recorded as adopted and moved into the session group.
  3. The MAIN hook and agent are injected only after adoption.
- **Timeout:** 120 s, with `extend_ms` progress. Timeout gives `permission_denied`.
- **Output:** `Tab N shared by the user: "Title" (url)` plus Tab Context.

### `list_connected_browsers` (supported)

- **Params:** none.
- **Output:** JSON list.
  ```
  [{deviceId, name, browser, version, os, isLocal:true, onThisComputer:true, inUse, pid, caps}]
  ```
- **Mechanism:** Rust-local. It scans the instance files in both runtime dirs (ARCHITECTURE.md §2.2) and deduplicates them by `instanceId`. `deviceId` is the persistent `instanceId` the extension keeps in `storage.local`, so it survives host respawns, extension reloads and browser restarts. `name` shows the human label (`storage.local.label`, default `"default"`: an extension cannot read its profile directory name).
- **Gap:** CiC's remote multi-device bridge (`wss://bridge.claudeusercontent.com`) is out of scope. Only local browsers are listed.

### `select_browser` (supported)

| Param | Type | Notes |
|---|---|---|
| `deviceId` | string, required | from `list_connected_browsers` |

- **Mechanism:** Rust-local. It pins the `instanceId` for this session and reconnects. The pin survives a host restart: the next call finds the new host of the same browser by `instanceId`.

### `switch_browser` (degraded)

- **Params:** `deviceId` (string, optional).
- **Mechanism:**
  - CiC broadcasts a "Connect" confirmation to every connected extension.
  - Gillie: with a `deviceId` it is an alias of `select_browser`. Without one, `gillie mcp` asks every connected browser at once: each shows `?` on its toolbar badge, and the first browser where the user presses "Use this browser" in the popup within 60 s wins; the session is pinned to it and the others are cancelled. If no browser confirms, the error is returned and the current browser stays.
- **Degraded because** there is no remote bridge.

## 2. Navigation and reading

### `navigate` (supported, improved)

| Param | Type | Default | Notes |
|---|---|---|---|
| `url` | string, required | | URL, `"back"` or `"forward"`; a URL with no scheme gets `https://` (`localhost:3000` is host:port, not a scheme) |
| `tabId` | integer | optional when standalone | without it: CiC/Claude Code auto-context (`createIfEmpty`, first group tab). Required inside a batch and for back/forward |
| `force` | boolean | false | navigate even if the page has a `beforeunload` handler |
| ★`wait_until` | `"load"`\|`"domcontentloaded"`\|`"commit"` | `"load"` | |
| ★`timeout_ms` | integer | 30000 (max 120000) | |

- **Output:** `Navigated to <final url>`, `Navigated back to <url>` or `Navigated forward to <url>`, plus Tab Context. On timeout this is **not** an error: `Navigation still loading after Ns; current URL <url>`.
- **Errors:** `navigate_blocked_domain`, `navigate_permission_denied`, `navigate_beforeunload_blocked`, `navigation_failed` (from `webNavigation.onErrorOccurred` or an `about:neterror` page whose `u` is the target URL). The message names the reason (`connection refused`, `server not found`, `port blocked by the browser`, `secure connection failed` with a hint to pass `http://`), never a raw nsresult. `back`/`forward` with no history entry: `navigation_failed` `No previous page in this tab's history` (no navigation starts within 1.5 s).
- **`about:blank`:** loaded by the page itself (`location.assign` in the MAIN world), so the new document inherits the page's origin and stays scriptable. An extension-initiated `about:blank` inherits the extension's principal, which `scripting` cannot reach; that is only the fallback when the current page cannot run a script (error or restricted page), and later page tools then give `restricted_page` saying to navigate to a web page.
- **Mechanism:**
  1. Policy and blocklist checks.
  2. Record `t0`.
  3. `tabs.update({url})`, or `tabs.goBack` / `tabs.goForward`.
  4. Wait for the matching `webNavigation` event (`onCommitted` / `onDOMContentLoaded` / `onCompleted`) with this tabId, frameId 0 and `timeStamp > t0`.
  5. Report the final `tab.url`. Lesson from the prior art: report the URL of a load that started after the call.
- **CiC difference:** CiC does not wait for load (it polls for 3 s in batches). Gillie really waits.
- **beforeunload:**
  - Firefox shows the prompt only if the page has sticky user activation (verified, S8). L0 synthetic input gives no activation, so in L0 the prompt can only follow the user's own interaction.
  - The MAIN hook tracks registered `beforeunload` handlers (it wraps `addEventListener` and the `onbeforeunload` setter), but handlers registered before the hook lands are invisible to it (S6), so activation is what decides:
    - without `force`, if the page has activation (`navigator.userActivation.hasBeenActive`) and may have handlers, the call fails with `navigate_beforeunload_blocked`;
    - with `force`, the hook neutralises the handlers before navigating: it removes the tracked ones, adds a capture-phase `stopImmediatePropagation` on window and shadows `BeforeUnloadEvent.prototype.preventDefault`/`returnValue` (all five registration styles suppressed in S8; best effort).
  - If nothing commits (for example `forward` with no forward entry), the neutraliser is undone, so the page keeps its protection.
  - If a native prompt still appears (from earlier user activation), or a dialog that escaped the hook pauses the new document, the tool returns `dialog_blocking` within about a second of the commit instead of waiting for its timeout.

### `read_page` (supported, improved)

| Param | Type | Default | Notes |
|---|---|---|---|
| `tabId` | integer, required | | |
| `filter` | `"interactive"`\|`"all"` | omitted | CiC semantics: omitted = visible pruned tree in the viewport; `interactive` = interactive elements plus context; `all` = whole document |
| `depth` | integer | 15 | emitted levels after collapsing |
| `ref_id` | string | | subtree root (`ref_N` / `ref_fK_N`); disables viewport scoping |
| `max_chars` | integer | 50000 (hard max 200000) | |
| ★`scope` | `"viewport"`\|`"page"` | `viewport`, unless filter=`all` or `ref_id` is set | lets `interactive` cover the whole page |
| ★`frames` | boolean | true | compose child frames |

- **Output:**
  - A header line, then CiC-style lines (AX-TREE.md §4).
  - Overflow is truncated at a line boundary with CiC's footer `[output truncated at X of Y characters. Pass a larger max_chars (default 50000) to see more, or use ref_id or a smaller depth to focus.]`. Overflow is never an error.
  - Element cap: CiC's `[truncated at 10000 elements — …]`.
  - Viewport size is in the header.
- **Mechanism:**
  - Content-agent Stage 1 plus pure Stage 2.
  - The background composes frames with explicit frameIds.
  - `maxResultSizeChars` 200000.
- **Improvements over CiC:**
  - closed shadow DOM;
  - iframes inlined with frame refs;
  - richer states (`[checked]`, `[expanded]`, `[disabled]`, …);
  - icon hints;
  - modal scoping.
- **Meta:** readonly. Perm: read.

### `find` (degraded)

| Param | Type | Default | Notes |
|---|---|---|---|
| `query` | string, required | | natural language |
| `tabId` | integer, required | | |
| ★`role` | string | | restrict to an ARIA role |
| ★`limit` | integer | 20 (max 20) | |

- **Output** (CiC format):
  ```
  Found N matching elements[ (showing first k, use a more specific query to narrow results)]

  - ref_12: button "Search" (submit) - matched name "Search"; in: banner
  ```
- **No confident match** (top score < 0.35): `find_no_match` `No confident match for "…"; closest:` followed by the top 5.
- **Partial snapshot:** when the snapshot hit its time limit on a very large page, the result carries `[note: the page is too large, so only its first part was searched …]`, and only a match on every word of the name counts as confident; anything weaker is `find_no_match` with the closest candidates and the same note.
- Words with a digit (ids, prices, dates) match only exactly. A candidate whose fields (name, heading, card context) cover every query word gets a bonus above the in-viewport one.
- **Mechanism:**
  - Candidates come from an `all` snapshot across frames.
  - A local lexical scorer (AX-TREE.md §7) ranks them by weighted fields, NFKD diacritic folding and EN+PL role words.
- **Degraded because** CiC ranks with an LLM (Haiku) server-side. An MCP server cannot call a model itself, so the calling model does the final pick from our candidates. MCP sampling may be added later if Claude Code supports it.

### `get_page_text` (supported)

| Param | Type | Default |
|---|---|---|
| `tabId` | integer, required | |
| `max_chars` | integer | 50000 |
| ★`offset` | integer | 0 (pagination) |

- **Output:** `Title: …\nURL: …\nSource element: <article|main|…|readability>\n---\n<text>`. The angle brackets are literal; elements show as `tag`, `tag#id` or `tag.class`.
- **Pagination:** a page ends at a line break in the second half of the `max_chars` window when there is one, and the note names where the next page starts: `[output truncated at E of T characters. Pass offset=E to continue, or a larger max_chars (default 50000).]`.
- **Under 10 chars:** `No text content found. Page may contain only images, videos, or canvas-based content.`
- **Mechanism:**
  - If `tab.isArticle` or the vendored `isProbablyReaderable(document)` (a hidden tab never gets `isArticle`, ADR-32), and the page has at most 15000 elements: vendored Readability on `document.cloneNode(true)`. Readability cannot be interrupted and costs about 0.1 ms per element, so larger pages take the selector path below.
  - The extracted text is cached per document until the DOM changes, so `offset` calls only slice it.
  - The header values are page-made: each is whitespace-collapsed to one line and capped (title 300, source 80 characters).
  - Otherwise CiC's candidate list (`article, main, [class*=articleBody], …, #content`), taking the largest innerText and falling back to `body`.
  - nav, header, footer, aside and aria-hidden content is removed. Rendered-text semantics. Whitespace runs collapsed, at most 2 newlines.

### `read_console_messages` (supported, improved)

| Param | Type | Default |
|---|---|---|
| `tabId` | integer, required | |
| `pattern` | string (regex) | |
| `onlyErrors` | boolean | false |
| `clear` | boolean | false |
| `limit` | integer | 100 |

- **Output** (CiC):
  ```
  Found N console messages[ (showing first L of N)]:

  [1] [10:31:02] [ERROR] (https://x/app.js:12:5)
    | text
    Stack trace:
    | …
  ```
  Entries are labelled page-sourced. Every line of page text is fenced with `  | `, so a message cannot forge an entry header; the location goes through the network log's redaction. The empty case uses CiC's text, adapted: "tracking starts when the tab joins the agent group".
- **Mechanism:**
  - The MAIN hook wraps `console.*`. It calls the original with the same `this`, never throws, and preserves `name` and `toString` (prior-art bug b6aaa60).
  - It also listens for `error`, `unhandledrejection` and `securitypolicyviolation`.
  - The buffer is registered origin-wide, so a user tab that joins the group already has one: entries logged before the tab joined are dropped on the first drain and never shown.
  - Entries stay in a page-world ring (1000 per document). The background drains it with one MAIN-world `executeScript` across frames on each read and before each top-frame navigation of the tab, and keeps a per-tab history of 1000 (same-origin navigations keep it; a top-origin change resets it) (DECISIONS ADR-33).
- **Improvement:** CiC starts tracking only at the first call; Gillie starts when the tab joins the group.
- **Limit:** no worker or browser-level messages.
- **Meta:** readonly unless `clear` (clearing destroys data, so such a call is never retried).

### `read_network_requests` (supported)

| Param | Type | Default |
|---|---|---|
| `tabId` | integer, required | |
| `urlPattern` | string (substring) | |
| `clear` | boolean | false |
| `limit` | integer | 100 |

- **Output** (CiC):
  ```
  Found N network requests[ (filtered by URL pattern: "…")]:

  1. url: …
     method: GET
     statusCode: 200|pending|failed (NS_…)
     type: xmlhttprequest
     duration: 12 ms
  ```
  Auth-like query values (token, secret, password, `pwd`, `pass`, `key`, auth, session, `sig`, `code`, jwt, otp, ticket, nonce, …) show as `REDACTED`, in the query and in `key=value` pairs of the fragment (OAuth implicit flow).
- **Mechanism:**
  - Non-blocking `webRequest` listeners (`onBeforeRequest`, `onCompleted`, `onErrorOccurred`), registered per agent tab with a `tabId` filter while the tab is in a group (ARCHITECTURE.md §2.4), record into per-tab ring buffers of 2000. Other tabs are never observed.
  - Buffers are cleared on a cross-origin top-level navigation.
- **Improvement:** recording starts when the tab joins the group.
- **Not in v1:** headers and bodies (`filterResponseData` is possible later).
- **Meta:** readonly unless `clear`.

## 3. Acting

### `computer` (degraded on stock Firefox; supported with L1a)

| Param | Type | Default | Used by |
|---|---|---|---|
| `action` | enum, required: `left_click, right_click, double_click, triple_click, type, key, screenshot, wait, scroll, scroll_to, left_click_drag, zoom, hover` | | |
| `tabId` | integer, required | | all |
| `coordinate` | [x,y] | | clicks, hover, scroll |
| `ref` | string | | clicks, hover, scroll_to (required) |
| `start_coordinate` | [x,y] | | left_click_drag |
| `text` | string | | type, key |
| `modifiers` | string, `+`-joined from ctrl\|shift\|alt\|cmd\|meta\|win | | clicks |
| `repeat` | integer 1–100 | 1 | key |
| `scroll_direction` | up\|down\|left\|right | | scroll |
| `scroll_amount` | integer 1–10 | 3 (1 tick = 100 px) | scroll |
| `duration` | number 0–10 (s) | | wait |
| `region` | [x0,y0,x1,y1] | | zoom |
| `scale` | number 0.1–1 | 1 | screenshot, zoom |
| `save_to_disk` | boolean | false | screenshot, zoom (Rust hook) |
| ★`trusted` | boolean | auto | force L1a (error `unsupported` if unavailable) or force L0 (`false`) |

**Outputs and mechanisms by action** (input details in INPUT.md):

| Action | Output (CiC strings) | Firefox mechanism | Perm |
|---|---|---|---|
| `screenshot` | `Successfully captured screenshot (WxH, jpeg) - ID: ss_xxxxxxxx` + image; with `scale` < 1 it ends `— {scale}-scale view; coordinate frame: WxH.` (ADR-37) | `tabs.captureTab(tabId,{format:"jpeg",quality:75,scale})`. Works on background tabs and never steals focus. Scale is chosen so each side is ≤ 1568 and `ceil(W/28)·ceil(H/28) ≤ 1568`. The browser does the downscaling. Stored in the `ss_` cache (20 entries, 10 min). A minimised window gives an explicit error. | read |
| `zoom` | `Successfully captured zoomed screenshot of region (x0,y0) to (x1,y1) - WxH pixels` + PNG | `captureTab` with `rect` = region mapped to document CSS px (+scrollX/Y), budget-fitting scale | read |
| `left_click` / `right_click` / `double_click` / `triple_click` | `Clicked at (x, y)` / `Double-clicked on element ref_5` …, plus `[effect: …]` and, when relevant, the new-tab note and `[dialog: …]` | L0 single pointer sequence or L1a `EventUtils.synthesizeMouseAtPoint`. A ref click is preceded by the two-phase target resolution (ARCHITECTURE.md §7.1), instant scroll, a synchronous `getBoundingClientRect()` read (no rAF wait, which a hidden tab would stall) and an occlusion check (`obscured`). | click |
| `hover` | `Hovered at (x, y)` / `Hovered over element ref_N` | L0 pointer/mouse over, enter and move (no CSS `:hover`), or L1a (real `:hover`) | read |
| `left_click_drag` | `Dragged from (x0, y0) to (x1, y1)` | down, 5 interpolated moves at 16 ms paced by a background timer (one short `executeScript` per step, ARCHITECTURE.md §2.7), up. Plus the HTML5 DnD sequence with a shared DataTransfer when the source is draggable or a drop zone. L1a: native drag and drop. | click |
| `type` | `Typed "…"` + effect | L0 per char: keydown, keypress, `execCommand('insertText')` (trusted `input`), keyup. `\n` becomes Enter. L1a: `sendString`. | type |
| `key` | `Pressed N keys: … (repeated k times)` + effect | Key table (xdotool names, chords) with emulated default actions in L0, native defaults in L1a. `ctrl/cmd+r` and `F5` call `tabs.reload` (shift = bypass cache). Zoom chords give `page_zoom_shortcut_unsupported`. L1a sends only chords on its allowlist (INPUT.md §5); other chords are dispatched as L0 and can never reach browser shortcuts. The protected-field re-check runs before every key. | type |
| `scroll` | `Scrolled down by 3 ticks at (x, y)` + `[note: reached end]` when nothing moved + automatic screenshot | Always L0: `scrollBy({behavior:"instant"})` on the nearest scrollable ancestor under the point, reporting the measured movement | read |
| `scroll_to` | `Scrolled to element ref_5` | instant `scrollIntoView({block:"center",inline:"center"})` | read |
| `wait` | `Waited for N seconds` | abortable sleep, at most 10 s | read |

With `save_to_disk`, Rust writes `$XDG_RUNTIME_DIR/gillie/shots/<id>.jpg` (0600; `zoom` writes a `.png` under a new `ss_` id) and returns `Screenshot saved to: <path>` instead of the image.

**Why degraded:**
- On stock Firefox, events are `isTrusted=false`.
- These fail and are reported as `effect: none`:
  - user-activation-gated APIs (popups, clipboard, fullscreen, file picker);
  - CAPTCHAs;
  - canvas editors (Google Docs, Figma);
  - explicit `isTrusted` checks;
  - CSS `:hover`.
- On FireDragon with the L1a experiment build, parity with CiC's CDP input is expected.

### `form_input` (supported, improved)

| Param | Type | Notes |
|---|---|---|
| `ref` | string, required | |
| `value` | string \| boolean \| number, required | |
| `tabId` | integer, required | |

**Outputs (CiC)**
- `Set text value to "x" (previous: "y")`
- `Selected option "x" in dropdown (previous: "y")`
- `Checkbox checked (previous: false)`
- Sensitive fields show `[redacted]`.
- Missing option: `Option "x" not found. Available options: "Text" (value: "v"), …`

**Mechanism**
- Instant scroll into view.
- `select`: match an option by value or text.
- `checkbox`: boolean only.
- `radio`: set checked.
- `date`, `time`, `number`, `range` and similar: typed validation.
- `text` and `textarea`: `focus()`, `select()`, then `execCommand('insertText')`. Fallback: native value setter through `wrappedJSObject`, then `input` and `change`.
- Protected inputs need a fresh approval each time.

**Improvement:** React-controlled inputs register. CiC's plain `.value` set may not.

### `javascript_tool` (degraded)

| Param | Type | Notes |
|---|---|---|
| `action` | `"javascript_exec"`, required | |
| `text` | string, required | code; top-level `await` allowed |
| `tabId` | integer, required | |

- **Output:**
  - The last expression's value as pretty JSON (2-space indent), with `undefined`, functions and DOM nodes described.
  - Capped at 51200 chars, then `[OUTPUT TRUNCATED: Exceeded 50KB limit]`.
  - Errors: `JavaScript execution error: …` and `Execution timeout: Code exceeded N-second limit` (40 s, ADR-36).
- **Timeout semantics (differs from CiC):** CiC's `Runtime.evaluate` timeout terminates the code. Neither MAIN-world `executeScript` nor `userScripts.execute` can terminate running code. On timeout Gillie **abandons** the call and returns the CiC timeout string plus `the code may still be running in the page`. If the tab does not answer a probe afterwards (a synchronous loop such as `while(true){}` wedges the tab's content process), the tab is marked `tab_unresponsive`: calls queued behind it fail fast, and recovery is the user's Reload/Discard in the popup or `tabs_close_mcp` (ARCHITECTURE.md §2.6). Other tabs keep working unless they share that content process.
- **Gating:** off until enabled in the popup. Until then: `js_disabled` "JavaScript execution is disabled in Gillie settings; ask the user to enable it."
- **Mechanism, two paths:**
  1. If the optional `userScripts` permission is granted (FireDragon / self-distribution flavor): `userScripts.execute({js:[{code}], world:"MAIN", target:{tabId, frameIds:[0]}})`. This bypasses page CSP.
  2. Otherwise: MAIN-world `executeScript(func, args:[text])`. The func builds `new AsyncFunction(text)` and applies CiC's retry-as-async-wrapper semantics. A strict CSP gives `csp_blocked`; its message asks for `userScripts` where the build can request it, otherwise it points to `read_page`, `find` and `computer`.
- **Result redaction:** CiC's sensitive-key and value rules, on by default.
- **Degraded because:**
  - it is opt-in;
  - it is CSP-limited without `userScripts`;
  - a timeout cannot stop the code (see above);
  - AMO builds ship without path 1; they keep path 2, off by default (ARCHITECTURE.md §7.9, ADR-40).
- **Not ported:** CiC's "a session that ran page JS can't combine with certain tools" rule lives in Claude Code, not the extension. Not applicable.

### `browser_batch` (supported)

| Param | Type | Notes |
|---|---|---|
| `actions` | `[{name, input}]`, minItems 1 | `input` has the standalone shape of tool `name`; no nesting |

- **Output:** text blocks `[name:action] output`, interleaved with images.
- **Errors:** `actions[i] (name:action) failed: … (k completed, m remaining)` plus the partial outputs, also when the batch hits its deadline or is cancelled.
- **Mechanism:**
  - Runs sequentially **inside the extension**, in one round trip.
  - Every item runs `policy.check` and the deadline/abort check, and goes through the per-tab queue.
  - Coordinates refer to the screenshot taken before the batch.
  - Effect detection is skipped for all items but the last.
  - The timeout is the sum of the items' timeouts (TOOLS §0.1), capped at 300 s, computed by the Rust batch walker.
  - All items must use the same `tabId`, as Claude Code requires.
- **Items that need host-side work are rejected** before anything runs, by the Rust batch walker, with `bad_args` `actions[i]: <tool> is not allowed in browser_batch; call it on its own` (as CiC does for `file_upload`):
  - `file_upload`;
  - `computer` with `save_to_disk:true`;
  - `gif_creator` `export` without `download:true`;
  - `list_connected_browsers`, `select_browser`, `switch_browser`, `request_user_tab` and nested `browser_batch`.
  The walker also validates every item against that tool's schema, so a bad item fails the whole batch with `bad_args` before anything is executed.
- **Note:** the batching nudge that CiC injects into results is not reproduced. It is model guidance, not tool behaviour.

### `file_upload` (supported)

| Param | Type | Notes |
|---|---|---|
| `paths` | string[], required | absolute paths |
| `ref` | string, required | an `<input type=file>` or a drop zone |
| `tabId` | integer, required | |

- **Output:** `Uploaded N file(s) to ref_X: a.pdf (123 KB), …`
- **Mechanism:**
  - **Rust hook:**
    - canonicalise the paths;
    - reject credential-like paths (keys such as `*.pem`, `*.key`, `id_*`, `*.p12`, `*.kdbx`; `.env`/`*.env`/`.envrc`, `.netrc`, `.git-credentials`, `.claude.json`; anything under `.ssh`, `.gnupg`, `.mozilla`, `.librewolf`, `.thunderbird`, `.aws`, `.claude`, `.docker`, `.kube`, `.password-store`, `keyrings`, `.config/{firedragon,gh,gcloud,…}`), checked on the given and the canonical path; multi-hardlink files, paths over 1024 bytes or containing control characters, and a total over 10 MB;
    - read and base64 the files; the host chunks the frames.
  - **Extension:** `new File([bytes], name, {type})`, put into a `DataTransfer`, then `input.files = dt.files`, `input` and `change`.
  - A non-file input is an error. The native picker is never opened.
- **Perm:** upload_image, but every call needs a fresh `once` approval that names the full canonical paths; grants and mode `skip` do not cover it (ARCHITECTURE §7.1 rule 6).

### `upload_image` (supported)

| Param | Type | Notes |
|---|---|---|
| `imageId` | string, required | `ss_…` from a recent `computer screenshot` |
| `ref` \| `coordinate` | string \| [x,y] | file input, or drop target in screenshot-frame px |
| `tabId` | integer, required | |
| `filename` | string | `"image.png"` |

- **Mechanism:**
  - Look up the image in the background `ss_` cache.
  - With `ref`: same path as `file_upload`.
  - With `coordinate`: synthesise `dragenter`, `dragover`×3 and `drop` with a shared DataTransfer at the mapped point.
- **Unknown or expired id:** `Image ss_… not found or expired; take a new screenshot`.

### `gif_creator` (supported)

| Param | Type | Default |
|---|---|---|
| `action` | `start_recording`\|`stop_recording`\|`export`\|`clear`, required | |
| `tabId` | integer, required (scopes to the group) | |
| `download` | boolean | false |
| `coordinate` | [x,y] | drop the GIF onto a page element |
| `filename` | string | `recording-<timestamp>.gif` |
| `options` | `{showClickIndicators, showDragPaths, showActionLabels, showProgressBar, showWatermark: boolean (all true), quality: 1–30 (10)}` | |

- **Output:**
  - `Started recording` / `Stopped recording (N frames)`.
  - Export: `Exported GIF (N frames, WxH, K KB) to <absolute path>`.
- **Mechanism:**
  - While recording, every `computer` and `navigate` call appends a frame: a captureTab jpeg, at most 800 px wide.
  - Click frames reuse the last screenshot with overlays drawn on an `OffscreenCanvas`: click circle, drag path, label, progress bar, watermark.
  - At most 50 frames per group.
  - Encoding uses vendored `gifenc` in the background.
  - With `download`: `downloads.download` to `Downloads/gillie/…`, returning the absolute path once `state:"complete"`. Without it, the bytes go browser→host and Rust writes them 0600 to `$XDG_RUNTIME_DIR/gillie/gifs/<filename>` (directory 0700).
  - `coordinate`: drop the GIF like `upload_image`.

### `resize_window` (supported)

| Param | Type | Notes |
|---|---|---|
| `width`, `height` | integer, required, max 7680×4320 | outer window size (CiC) |
| `tabId` | integer, required | |

- **Output:** `Successfully resized window containing tab N to WxH pixels (viewport: w×h)`.
- **Mechanism:** `windows.update(windowId,{state:"normal",width,height})`, then the agent reads `innerWidth` and `innerHeight` back. Wayland or tiling WMs may ignore the size, which shows in the reported viewport.
- **Hidden tab:** Firefox resizes a hidden tab's page only when the tab is shown, so the reported viewport is the one the page still has, followed by `[note: the tab is in the background; Firefox resizes its page only when it is shown, so until then it keeps this viewport, while the shown tab now has w×h]` (DECISIONS ADR-33).

### `shortcuts_list` / `shortcuts_execute` (degraded)

- **`shortcuts_list`:**
  - No params.
  - Returns the user-saved prompt snippets from the popup as `[{id, command, description, isWorkflow:false}]`.
- **`shortcuts_execute`:**
  - Params: `shortcutId?`, `command?` (without the leading "/").
  - Returns the snippet text for Claude Code to follow.
- **Degraded because** there is no in-browser side-panel agent, so nothing runs in the browser. About 40 lines of code, kept so CiC skills never hit unknown-tool errors.

## 4. Extras (★, not in CiC)

### ★ `wait_for`

| Param | Type | Default |
|---|---|---|
| `tabId` | integer, required | |
| exactly one of `text`, `selector`, `ref`, `ref_gone`, `url` (substring or `/regex/`), `network_idle_ms` | | |
| `state` | `visible`\|`hidden`\|`attached` | `visible` |
| `timeout_ms` | integer | 10000 (max 60000) |

- **Output:** `Condition met after 412 ms: <matching node line>` (a nameless text match appends the matched text: `paragraph [ref_3] "Ready now"`), or the non-error `Timeout after N ms: <condition> not met`. `ref_gone` is met when the element is detached or no longer visible.
- **Mechanism:** a MutationObserver in the agent (microtask-delivered, so it works in hidden tabs) plus a check every 100 ms driven by a **background** timer through a short `executeScript` (no rAF or page timers, which a hidden tab throttles; ARCHITECTURE.md §2.7); webNavigation for `url`; the webRequest buffer for network idle. Progress messages every 5 s. Cancel, Stop or disconnect stop the observer with `__ffa.abort(id)`.
- A timeout in a hidden tab carries the background-tab note (§0).
- **Why:** it replaces CiC's screenshot polling loops.

### ★ `handle_dialog`

| Param | Type | Default |
|---|---|---|
| `tabId` | integer, required | |
| `accept` | boolean, required | |
| `text` | string | answer for `prompt()` |
| `scope` | `next`\|`session` | `next` |

- **Mechanism:**
  - Sets the MAIN hook's answer policy for the next dialog, or for all dialogs in the session.
  - The default policy is alert → ok, confirm → **false**, prompt → null.
  - `next` answers one dialog of the top document, and only of the document that is open when it is used: it is dropped the moment a dialog uses it, and its record is collected when the document is left. `session` also answers dialogs of same-origin frames. A cross-origin frame always gets the default policy, so `text` never reaches it.
  - Every intercepted dialog is appended to the next result: `[dialog: confirm "Delete item?" → auto-answered false; change with handle_dialog]`.
  - A native dialog that opened before the hook landed pauses the page; every page tool then fails fast with `dialog_blocking` "a page dialog may be blocking; ask the user to dismiss it" (DECISIONS ADR-33).
- **Output:** `Next dialog will be answered: accept=true`.

### Internal tools

`__noop` is a latency probe, available only in development installs. `_ax_probe` (`{tabId, selectors}` → JSON array of `{selector, role, name}` or `{selector, error}`, no Tab Context suffix) feeds the AX oracle; with `waits: true` it returns `{waits: N}`, the wait_for observers armed in the top frame, for `wait_for.test.mjs`; it works only in a development install that received `test_config{ax_probe:true}` (ARCHITECTURE.md §7.8). Both are in `tools.json` (so `tools_hash` covers them and the extension checks their arguments), but `gillie mcp` leaves every tool whose name starts with `_` out of its `tools/list` reply. They stay callable by name, which is how the test harness uses them, and outside a development install they return `unsupported`.

## 5. Parity summary

| # | CiC tool | Gillie | Parity | Gap handling |
|---|---|---|---|---|
| 1 | tabs_context_mcp | same | supported | same group/new-window semantics, except the group goes in the current window (ADR-14) |
| 2 | tabs_create_mcp | same | supported | |
| 3 | tabs_close_mcp | same | supported | |
| 4 | navigate | same + `wait_until`, `timeout_ms` | supported (better) | really waits for load |
| 5 | read_page | same + `scope`, `frames` | supported (better) | shadow DOM, frames, states |
| 6 | find | same + `role`, `limit` | **degraded** | local lexical scorer instead of an LLM; Claude makes the final pick |
| 7 | form_input | same | supported (better) | execCommand path works with React |
| 8 | computer | same + `trusted` | **degraded** (stock FF) / supported (L1a) | effect detection reports ignored input; L1a on FireDragon; hidden agent tabs are throttled (background-tab note, ARCHITECTURE.md §2.7) |
| 9 | get_page_text | same + `offset` | supported | Readability path when `isArticle` |
| 10 | javascript_tool | same | **degraded** | opt-in; CSP-limited without `userScripts`; timeout abandons but cannot stop the code (`tab_unresponsive`) |
| 11 | read_console_messages | same | supported (better) | tracking starts when the tab joins the group |
| 12 | read_network_requests | same | supported | |
| 13 | browser_batch | same | supported | host-hook items (file_upload, save_to_disk, gif export to disk) rejected inside a batch, as CiC rejects file_upload |
| 14 | file_upload | same | supported | `paths` only; CiC 1.0.111's base64 `files` input is not accepted yet (ADR-39) |
| 15 | upload_image | same | supported | |
| 16 | gif_creator | same | supported | |
| 17 | resize_window | same | supported | |
| 18 | shortcuts_list | stub over stored snippets | **degraded** | no in-browser agent |
| 19 | shortcuts_execute | returns snippet text | **degraded** | no in-browser agent |
| 20 | list_connected_browsers | Rust-local | supported | local browsers only |
| 21 | select_browser | Rust-local | supported | |
| 22 | switch_browser | alias + popup confirm | **degraded** | no remote bridge |
| 23 | request_user_tab | pick-tab window | supported | |

**Totals:** 17 supported, 6 degraded, 0 gaps among the 23 tools. Extras: `wait_for`, `handle_dialog`.

**Non-tool CiC features not reproduced:**

| CiC feature | Gillie handling |
|---|---|
| Remote `wss://` bridge and multi-device pairing | out of scope |
| Cloud URL safety categorisation | **gap**: no category lookup exists; only a local user blocklist plus Firefox restricted domains |
| Permission prompts relayed into Claude Code (permission_request/response, auto-mode classifier) | **degraded**: approvals appear in a Firefox window; progress text tells the terminal user where to look; MCP elicitation is evaluated in M4 (S20), opt-in, never for protected inputs (ARCHITECTURE.md §7.3) |
| Closing the session's tab group on `/clear` | **gap**: an MCP server is not told about `/clear`; Gillie cleans up only when the MCP process exits (`session_end`) |
| Visible agent tabs drawn and driven by CDP | **degraded**: Gillie's agent tabs are usually hidden and throttled by Firefox; mitigated by background-timed steps and synchronous layout reads, measured by S16, with a dedicated agent window as fallback (ARCHITECTURE.md §2.7) |
| `javascript_tool` timeout terminating the code | **degraded**: the call is abandoned, the code keeps running (see `javascript_tool`) |
| Side-panel tools (`update_plan`, `turn_answer_start`, non-MCP `tabs_*`) and scheduling | not exposed to Claude Code; not needed |
| In-page orange glow overlay | replaced by group colour/title, badge and popup; nothing is drawn in page DOM |
| Trusted input on stock Firefox | gap, by platform limitation; handled by effect detection and L1a on FireDragon (DECISIONS ADR-7) |
