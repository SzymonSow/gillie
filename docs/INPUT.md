# Input strategy

## 1. The constraint

Claude in Chrome gets trusted input (`isTrusted=true`) from `chrome.debugger` and CDP `Input.dispatch*`. Firefox has no `debugger` WebExtension API (bug 1316741, still open), and its CDP support is gone. Anything a content script dispatches is `isTrusted=false`.

Gillie therefore uses layers. **Every action goes through exactly one layer.** The same effect detection then reports the outcome, whichever layer acted.

| Layer | Status | Mechanism | Availability |
|---|---|---|---|
| **L0 synthetic** | default, M1–M3 | content agent: full event sequences, `execCommand`, emulated default actions | every Firefox build, AMO-safe, headless, background tabs |
| **L1a trusted (experiment)** | M5, earlier if spike S7 passes | WebExtension Experiment: a per-frame JSWindowActor calls Gecko's `EventUtils` | builds with `MOZ_REQUIRE_SIGNING=false` (FireDragon, Nightly, Dev Edition, unbranded) with `extensions.experiments.enabled=true`; never AMO |
| L1b WebDriver BiDi | **not planned** | `input.performActions` | needs a restart with `--remote-debugging-port` (see DECISIONS ADR-8) |
| L2 OS injection | **not planned** | uinput, XTest, SendInput, CGEvent | not feasible on Wayland; takes over the user's cursor |

Layer selection, per call:
1. `trusted:false`: use L0.
2. `trusted:true`: use L1a, or fail with `unsupported` if L1a is unavailable.
3. Auto (default): use L1a when `caps.trustedInput == "experiment"` and the Gecko version is within the tested range; otherwise L0.
4. `scroll` and `scroll_to` **always use L0** (instant scroll), in every mode.

Results carry `meta.input_mode`. `tabs_context_mcp` reports `inputMode`.

## 2. Targeting

- **By ref:** resolve the ref (AX-TREE.md §5.3), then instant scrollIntoView, then read the rect synchronously (`getBoundingClientRect()` forces layout; no rAF wait, because rAF does not fire in a hidden tab, ARCHITECTURE.md §2.7), then take the rect centre, then run the occlusion check.
- **Resolve before policy:** targeting is the read-only *resolve* phase of the policy check (ARCHITECTURE.md §7.1). It reports the frame origin and the target's protection class before anything is dispatched.
- **By coordinate:**
  1. Map screenshot-frame px to CSS px: `x·cssW/frameW`.
  2. `document.elementFromPoint`, descending into open and closed shadow roots.
  3. If the hit is an `<iframe>`, the background forwards the action to that frame's agent with local coordinates: subtract the iframe's content-box offset (border and padding), scaled by `rect.width / offsetWidth` when the iframe is transformed. This works for cross-origin frames too, because every frame has its own agent.
- **Focus target** for `type`/`key`: `document.activeElement`, resolved deeply through shadow roots and frames.

## 3. L0: synthetic DOM input

Events are built in the page compartment so page listeners see normal objects: `new win.wrappedJSObject.PointerEvent(type, cloneInto(init, win))`. The extension's own sandbox objects are never handed to the page.

### 3.1 Clicks

```
pointerout/pointerleave… → pointerover → pointerenter… → pointermove → mouseout/mouseleave… → mouseover → mouseenter… → mousemove
→ pointerdown(button, buttons, pointerType:"mouse", isPrimary) → mousedown(detail=n)
→ el.focus({preventScroll:true})            (if focusable and mousedown not defaultPrevented)
→ pointerup → mouseup(detail=n) → click(detail=n)
[pointerdown defaultPrevented: skip mousedown and mouseup; pointerup and click still fire;
 focus in this case matches a trusted BiDi click on the same fixture (M3, input_fidelity)]
[double: repeat with detail=2, then dblclick]
[right (Linux, macOS): contextmenu(buttons=2) right after mousedown, auxclick after mouseup; Windows: contextmenu after mouseup]
[triple: the double sequence (dblclick included, as real browsers fire it), then a third press with detail=3]
```

- **Boundary events** fire only when the hovered element changes, as for a real pointer: `out` on the old element and `over` on the new one with `relatedTarget` set to the other, `leave` on every ancestor left (innermost first) and `enter` on every ancestor entered (outermost first), up to the common ancestor. A hover menu listening on a wrapper opens, and React's enter/leave plugin sees an ordinary move between siblings (M3 review P1; matches a trusted BiDi move).
- **Disabled form controls** get only their pointer events, like a real click in Gecko: no mouse events, no click, no focus, no menu. The result says `[note: the element is disabled]` (P8).
- **The release is hit-tested again** when the press handler removed the pressed element: pointerup and mouseup go to whatever is under the point now, and no click is sent (P10, matches Gecko).
- **Every UI event carries `view`** (the page's window); `layerX/Y` stay 0, because only Gecko computes them, for trusted events.

- **Never also call `el.click()`.** That was the prior-art double-activation bug. A synthetic `click` still runs activation behaviour: it follows links and toggles checkboxes.
- The mousedown default places the caret where the click landed: in a contenteditable through `caretPositionFromPoint`, in a text input or textarea through `caretPositionFromPoint` (Gecko reports the field itself) and `setSelectionRange`, unless the page's focus handler changed the selection (select-on-focus fields keep it). Typing after a click therefore inserts at the click point (P3).
- double_click selects the word under the pointer (`Intl.Segmenter` word bounds) and triple_click the paragraph, or the field's text, with the Selection API, unless a mousedown was cancelled (P13).
- A click on an `<option>` of a listbox `<select>` (`size > 1` or `multiple`) selects it, with ctrl (toggle) and shift (range) for `multiple`, then fires `input` and `change`: Gecko selects options only on a trusted mousedown (P17).
- **Focus events in a hidden tab.** A document without system focus moves `activeElement` on `focus()`/`blur()` but fires no focus events (S16). Every L0 focus move (click, Tab, radio arrows, blur on an empty click) therefore checks whether the browser fired `focusin`/`focusout`; if not, it dispatches `blur`, `focusout`, `focus` and `focusin` with `relatedTarget`. Gecko itself then fires `change` on the synthetic blur of a text field whose value changed since the synthetic focus; for a field it did not track, the agent fires `change` (P12). Open-on-focus autocompletes, `onchange` and validate-on-blur forms run as for a user.
- `modifiers` set `ctrlKey`, `shiftKey`, `altKey` and `metaKey` on every event.
- Real coordinates are used: `clientX/Y`, `screenX/Y` derived from `mozInnerScreenX/Y`.
- This works for Radix and Headless UI pointerdown menus, which check `button===0 && !ctrlKey` and not `isTrusted` (S12).
- A cancelled `pointerdown` suppresses the compatibility mouse events, as real browsers do. S12 found that sending them anyway focuses a Radix trigger that a real click would not.

### 3.2 Typing

1. Focus the target. In a text field, place the caret at the end, unless the model clicked first.
2. Per character, for strings of 200 chars or fewer:
   - `keydown`;
   - `keypress`;
   - `document.execCommand('insertText', false, ch)`, called from the ISOLATED world (S4). The editor emits a trusted, cancelable `beforeinput` and then a **trusted** `input` event with `inputType=insertText`, which updates React-controlled inputs and keeps undo history. It works in a document without focus (S16). If the page cancels the `beforeinput`, the value stays unchanged and effect detection reports it.
   - `keyup`.
3. Strings over 200 chars, or pages with no key listeners, use `insertText` in chunks of 50 characters (one `executeScript` per chunk, so an abort lands between chunks).
   - Before every key event or `insertText` call, the agent re-checks the deep focused element. If it is now a protected field (password, OTP, cc) or in another frame, typing stops with `permission_denied` (ARCHITECTURE.md §7.1, two phases).
4. `\n` runs the Enter default (§3.3).
5. If `execCommand` returns false, fall back to the native value setter: a plain Xray `el.value = v` from ISOLATED, or `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set`, then bubbling `beforeinput`, `input` and `change`. **Never `el.wrappedJSObject.value = v`**: it goes through React's value tracker, which then swallows the change (S12). `form_input` uses the same plain Xray setter.
6. contenteditable:
   - `execCommand('insertText')` from ISOLATED emits a trusted `beforeinput` and `input` (S4, S12). From MAIN it emits `input` only, which is one more reason never to type from MAIN.
   - ProseMirror works, because it reads DOM mutations.
   - Editors driven only by `beforeinput` (parts of Lexical and Slate) therefore get their event. If the effect probe still shows the editor model did not change, dispatch a synthetic `beforeinput` (`inputType`, `data`) once, then re-probe.

### 3.3 Keys and emulated default actions

- **Key table:** pure and unit-tested.
  - xdotool-style names: `Return`/`Enter`, `Tab`, `BackSpace`, `Delete`, `Escape`, arrows, `Home`/`End`, `Page_Up`/`Page_Down`, F-keys, single characters.
  - `a+b` chords, a modifier mask, `repeat`.
  - On macOS, `cmd` editing commands map to their meaning.
- A synthetic keydown never types, moves focus or submits. Gillie emulates the default **only if the keydown was not `defaultPrevented`**:

| Key | Emulated default |
|---|---|
| Enter in a text input, checkbox or radio | `form.requestSubmit()` (or the default button's click sequence) |
| Enter in textarea/contenteditable | `execCommand('insertLineBreak' / 'insertParagraph')` |
| Tab / Shift+Tab | focus the next / previous tabbable element (sequential focus order, shadow-aware) |
| Backspace / Delete | `execCommand('delete' / 'forwardDelete')` |
| Ctrl/Cmd+A | `select()` in fields, `selectAllChildren(body)` elsewhere |
| Arrows, Home, End in text fields | caret move via `setSelectionRange` |
| Arrows in listbox/menu/grid | dispatch only; ARIA widgets handle them |
| Escape | close the topmost modal `<dialog>`: a cancelable `cancel`, then `close()` unless it was cancelled (as Firefox does) |
| Space on button/checkbox | one `click` (detail 0, no pointer events) on keyup, as a keyboard activation |
| Enter on a native button or link | one `click` (detail 0), as a keyboard activation |
| Space, arrows, Page_Up/Down, Home/End with nothing editable focused | scroll the page (instant) |
| Arrows, Page_Up/Down, Home/End with a button or checkbox focused | scroll the page (instant), focus stays; Space still activates the control |
| Arrows in a native `select` / radio group | move to the next enabled option / radio |
| Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl/Cmd+Y in an editable | `execCommand('undo' / 'redo')` |

- A `role=button` element that is not a native button gets **no** emulated Enter/Space click: its own key handler activates it, and an emulated click would activate it twice (M3, keys fixture).
- Enter in a form with no submit button submits only when the form has a single field that blocks implicit submission (the HTML rule).

- `ctrl/cmd+r` and `F5` call `tabs.reload` (shift = `bypassCache`).
- Page-zoom chords (ctrl/cmd + `=`, `-`, `0`) are rejected with `page_zoom_shortcut_unsupported`, as in CiC.

### 3.4 Scrolling

- `scrollBy({left, top, behavior:"instant"})` on the nearest scrollable ancestor under the point, or the document scroller. One tick is 100 px.
- The document scrolls only when the viewport's overflow (the root's, or body's when the root's is `visible`) is not `hidden`/`clip`: a modal's scroll lock holds, as for a real wheel (R2).
- A scroll over an iframe goes to that frame; what the frame cannot use scrolls the page around it, as a real wheel chains (P7). Shortcut: a nested frame chains straight to the top document.
- **Always pass `instant`.** CSS `scroll-behavior:smooth` otherwise animates, and the measured positions are wrong (a prior-art lesson).
- Read `scrollLeft/scrollTop` synchronously right after the instant `scrollBy` (an instant scroll updates them immediately; no rAF wait) and report the real movement. When nothing moved: `[note: reached end]`.
- Synthetic `wheel` events do not scroll. `scroll` events and `IntersectionObserver` callbacks are delivered by the refresh driver, which a hidden tab runs at about 1 Hz or not at all, so infinite lists and `loading=lazy` content may not load until the tab is visible. Spike S16 measures this; when nothing new appeared in a hidden tab the result adds the background-tab note.
- An automatic screenshot is attached, as in CiC.

### 3.5 Hover and drag

- **Hover:** the boundary events of §3.1 (`over`/`enter` on every entered ancestor, `out`/`leave` on every left one), then `pointermove`, `mousemove`. JS hover menus open; **CSS `:hover` does not** (documented).
- **Drag:**
  - `setPointerCapture` throws `NotFoundError` for a synthetic pointerId (S12), so widgets that call it unguarded (Radix Slider) break under L0. **M3 ships the shim** (decision): during an L0 click sequence and from drag start to drag end or abort, `set/release/hasPointerCapture` on the page's `Element.prototype` are overridden through `exportFunction` for the synthetic pointerId 1 only (other ids reach the originals); later moves and the up are retargeted to the capturing element with `gotpointercapture`/`lostpointercapture`; the originals are restored afterwards.
  - `pointerdown`/`mousedown`, then 5 interpolated `pointermove`/`mousemove` steps 16 ms apart, then `pointerup`/`mouseup`. That suits dnd-kit and react-beautiful-dnd pointer sensors. The 16 ms pacing is a background timer; each step is one short `executeScript`, because content timers in a hidden tab are clamped to ≥ 1 s.
  - When the source is draggable (the nearest element whose `draggable` is true, which includes `a[href]` and `img` by default) or the target is a drop zone, also send HTML5 `dragstart`, `dragenter`, `dragover`×n, `drop` and `dragend` with one shared `new DataTransfer()`. Draggability is read after pointerdown/mousedown are delivered, because SortableJS sets `draggable` in its pointerdown handler on Firefox (R1).

### 3.6 Files

- The bytes reach the frame as one base64 string `executeScript` arg, decoded with `Uint8Array.fromBase64` (S19: intact at 32 MB, 10 MB decodes in about 10 ms). `executeScript` args are JSON-only, so typed arrays are never passed.
- A `File` is put in a `DataTransfer`, then `input.files = dt.files`, followed by `input` and `change`.
- Drop zones get `dragenter`, `dragover` and `drop` with the same DataTransfer.
- The OS picker is never opened: untrusted clicks have no user activation.

### 3.7 What L0 cannot do (stated in tool descriptions)

- Anything gated on user activation:
  - `window.open` popups;
  - fullscreen;
  - clipboard;
  - `showPicker()` and file choosers;
  - autoplay with sound;
  - `navigator.share`;
  - the `beforeunload` prompt.
- reCAPTCHA, hCaptcha and Turnstile.
- Sites that check `event.isTrusted`.
- Canvas or hidden-iframe editors: Google Docs and Sheets, Figma, VS Code keybindings.
- CSS `:hover` and `:active`.
- Native context menus, `<select>` dropdown popups (listbox selects work, §3.1), native drag-selection.

What the model can use instead: `form_input`, `key "Enter"`, `javascript_tool`, or L1a on FireDragon.

## 4. Effect detection (after every click, type, key and drag)

Real sites are never quiet: clocks tick, carousels rotate, ads and analytics beacons fire, apps poll. Counting *any* mutation or request as an effect would make every action report `dom changed`, and `effect: none` (the main L0 safety signal, ADR-22) would mean nothing outside the fixture site. So only changes that the action plausibly caused are counted.

1. **Passive baseline** (no pre-action wait):
   - While the agent is attached to a document (agent tabs only), a body-wide `MutationObserver` keeps a cheap counter of mutation records in 100 ms buckets over the last 2 s.
   - It also keeps a `WeakMap` of node → last mutation time, updated only while no watcher is armed (M3). A mutation during the window on a node that was quiet for the previous 2 s counts as the weak `[effect: dom changed elsewhere (N mutations)]`; without it a working button that changes one sibling span on a noisy page reported `effect: none`. Weak keys keep nothing alive.
   - The background already records the tab's requests (TOOLS.md `read_network_requests`). URLs requested in the last 10 s form the request baseline, each as its path plus its query without volatile values (timestamps of 8+ digits, long hex ids, UUIDs, `_=`).
2. **Before the action**, take a cheap probe:
   - `document.activeElement`;
   - URL;
   - the target's value or text;
   - `aria-expanded|checked|selected|pressed`, `open`;
   - the count of `[role=dialog|menu|listbox|alert|alertdialog]`, `dialog[open]` and `aria-live` regions with content.
3. **Arm watchers:**
   - a `MutationObserver` on the target subtree;
   - the body-wide counter from step 1, plus a filter for newly attached nodes that are, or contain, `role=dialog|menu|listbox|alert|alertdialog|status`, `dialog[open]`, or text inside an `aria-live` region;
   - the background's `webNavigation.onBeforeNavigate`, `tabs.onCreated` (opener in group) and `webRequest` for the tab.
4. **What counts as an effect:**
   - a mutation inside the target subtree on a node that was quiet during the baseline, so a countdown label inside the button is not one (R5). The target is the clicked (or focused) element's closest focusable ancestor; `body` and `html` are never a target, and neither is a `tabindex=-1` structural wrapper (Gatsby, Reach Router), where the hit element is the target instead (P5);
   - a focus, value, URL or ARIA-state change from the probe. Focus moving to the clicked element itself is the click's own emulated default, not the page's reaction, so it does not count (otherwise every click on a button that ignores synthetic input would report a focus change, and `trusted-gate` could never be `effect: none`);
   - for `key`, `type`, `double_click` and `triple_click`: a selection or scroll-position change, since those are the emulated defaults' visible outcomes (`ctrl+a`, `Page_Down`);
   - a newly attached dialog/menu/listbox/alert/status node anywhere in the page, when its parent was quiet during the baseline or the number of visible overlays with that role went up: a widget that re-renders its status badge or feed with `innerHTML` is no new overlay (P6); live-region text on a quiet node;
   - a navigation or a new tab;
   - a native `alert`/`confirm`/`prompt` that the MAIN hook answered during the window, reported as `[effect: page dialog opened]` ahead of its `[dialog: …]` line (checked only when nothing else counted, so a declined confirm is never reported as ignored input);
   - a `fetch`/`xmlhttprequest`/`main_frame`/`sub_frame` request that is not in the request baseline, unless its path was already requested with two different queries there (a poll). "Next page" (`page=2` after `page=1`) and a new search count (R12). Requests of type `beacon`, `ping`, `image`, `media`, `font`, `stylesheet` and `csp_report` never count;
   - a body-wide mutation burst in the window above `max(3 × baseline rate, baseline + 20)` records, reported as the weaker `[effect: dom changed elsewhere (N mutations)]`.
5. **Resolve at the first counted change.** If nothing counts, resolve 250 ms after the action. The 250 ms window is a **background** timer (a hidden tab clamps content timers to ≥ 1 s, ARCHITECTURE.md §2.7); the background then asks the agent for its accumulated observations with one `executeScript`. Fast, working actions therefore return in about 20–50 ms.
6. **Report**, appended to the CiC output string:
   - `[effect: aria-expanded false→true]`, `[effect: navigation started → https://…]`, `[effect: new tab 57]`, `[effect: value changed]`, `[effect: dialog opened "Cookies"]`, `[effect: target changed (14 mutations)]`, `[effect: request POST /api/cart]`.
   - `[effect: none — the page may ignore synthetic input; try form_input, key "Enter", javascript_tool, or trusted:true]`. The last suggestion appears only when L1a is available. In a hidden tab the background-tab note is added.
   - `defaultPrevented` on the dispatched event is reported as `[note: page called preventDefault]`.
7. **Never auto-retry.** A click that worked but had no visible effect could double-submit.
8. In `browser_batch`, detection runs only on the last item.

The diff and classification logic (probe in, probe out, baseline, request list → summary) is a pure module (`shared/effect.js`) with node tests, including a "noisy page" case: a ticking clock and a polling fetch with no counted effect.

## 5. L1a: trusted input via WebExtension Experiment (FireDragon)

- **Why it works:**
  - `AddonSettings` enables experiments when `!MOZ_REQUIRE_SIGNING` and `extensions.experiments.enabled` is true.
  - FireDragon is built with `MOZ_REQUIRE_SIGNING=false`, and the user already runs unsigned add-ons.
- **Build:**
  - `extension-experiment/` overlays the manifest with `experiment_apis.ffTrusted`: `schema.json`, a parent script, and a JSWindowActor registered with `allFrames:true`.
  - `make xpi-trusted` produces a separate XPI that is never uploaded to AMO.
- **API**, background-only (calls from any other view are refused):
  - `browser.ffTrusted.status()` resolves to `""` when L1a can be used, otherwise to the reason (untested Gecko, actor not registered, installed from a directory). It is a function, not a property: schema properties are resolved in the child process and a parent-only experiment cannot serve them.
  - `mouse(tabId, frameId, {type: "click"|"move", x, y, clickCount 1–3, modifiers})`: left button only; right click and alt+click stay L0 (a trusted right click opens the browser's context menu, a trusted alt+click can save the link to disk).
  - `key(tabId, frameId, {key, modifiers})`: one chord; keydown/keypress/keyup come from EventUtils, so there is no `code` or `type`.
  - `text(tabId, frameId, string ≤ 10000)`: `sendChar` per character; `\n` is Enter and `\t` is Tab.
  - `drag(tabId, frameId, {path: [{x, y}] (2–21 points), modifiers})`: steps paced at 16 ms in the child.
  - `modifiers` is `{shift, ctrl, alt, meta}`. An error whose message starts with `unavailable:` means nothing was dispatched; only then may the background fall back to L0.
- **Gecko 161 requirements (S7):**
  - `ChromeUtils.registerWindowActor` needs `safeForUntrustedWebProcess: true`; without it `getActor` throws "doesn't match remote type 'webIsolated=…'" even with `remoteTypes` set. The child actor therefore runs in web content processes, and the parent-side validation below is what keeps it safe.
  - The child module is loaded from a `resource://` substitution pointing at `extension.rootURI` (a jar inside the XPI); this loads in sandboxed content processes. From an unpacked directory it does not (measured: every call hangs until its deadline), so `status()` refuses a non-jar install. The substitution has no content-access flag, so pages cannot load the module.
  - The parent maps a `webNavigation` frameId to a `BrowsingContext` through `top.getAllBrowsingContextsInSubtree()` of that tab, never a global `BrowsingContext.get`, so a frameId from another tab is refused.
  - Actor errors are rethrown as `ExtensionError` carrying the message; a plain throw reaches the background as "An unexpected error occurred".
  - Measured: trusted click, `:hover` and `sendString` in a hidden background tab and in an out-of-process cross-site iframe; the add-on survives a restart when installed non-temporary with `extensions.experiments.enabled=true`.
- **Child actor:**
  - Loads `chrome://remote/content/external/EventUtils.js`, the same machinery WebDriver BiDi uses.
  - Calls `synthesizeMouseAtPoint`, `synthesizeKey` and `sendChar` with **frame-local** coordinates.
  - Before every key and every character it re-reads focus in its own process and stops (`stopped`) if focus moved into another frame or onto a password, OTP or card field.
  - The result is `isTrusted=true`, with real `:hover`, native drag and drop and native key defaults (Tab, Enter, Backspace), out-of-process iframes included (one actor per frame).
  - No `navigator.webdriver`, no open port, no pref changes, no container isolation.
- **Version pinning:**
  - Internal paths and `windowUtils` signatures can change between Gecko versions.
  - The overlay declares a tested Gecko range (`GECKO_TESTED` in `parent.js`, now 161–161). Outside it, or when the call fails with `unavailable:` before any trusted event went out, the call falls back to L0 and notes `[input: L0 (trusted unavailable: …)]`. After a trusted event went out it never falls back (the action could run twice); it fails instead. `trusted:true` turns every fallback into `unsupported`.
- **Selection per call** (`background/trusted.js`, `ffa.trusted.choose`): L1a for left/double/triple click, hover, `left_click_drag`, `type` and `key` when available. Always L0: `scroll` and `scroll_to`; `right_click`; alt+click; `type`/`key` into a protected field the user approved (the per-key L0 check against the approved element, ARCHITECTURE §7.1); chords off the allowlist (with the chord note); the reload and zoom chords (their §3.3 mapping, no note); a drag whose source is HTML5-draggable (EventUtils never drops, so the native drag session would hang). The content op `trusted_prep` does the L0 op's targeting, protection check and effect arming without dispatching, then the background sends the trusted events at its frame-local point. `tabs_context_mcp` and each result's `meta.input_mode` report the layer.
- **Ping before every action:** the parent first sends the child a side-effect-free `ping` (5 s limit). Measured under heavy parallel load: without it about one stressed run in seven had a frame whose actor never answered any query (every action hung to its 15 s deadline); with it one in 134, and that one became `unavailable: the trusted input actor did not answer`, so the call fell back to L0 with the note instead of hanging. The cause in Gecko is not known.
- **Known headed-only risks** (not measurable headless): Tab at the end of a page's tab order may move focus into the browser UI of the user's window; a drag from an element that becomes draggable only during the press (SortableJS sets `draggable` in `pointerdown`) starts a native drag session; an action that hangs after its ping answered is cut off only by the call deadline.
- **Security:**
  - Trusted events make `isTrusted` useless for telling the agent from the user.
  - The policy scheme check (ARCHITECTURE.md §7.1 rule 3) keeps L1a away from `moz-extension:` and `about:` pages, including the approval window.
  - L1a calls go through the same `policy.check` and per-tab queue as L0.
  - **Browser shortcuts.** A trusted key event that content does not `preventDefault` is handed back to the parent process's shortcut handling, so an unrestricted L1a `key` could press Ctrl+W/T/N/L/Q, Ctrl+Shift+A/Del, F12, Alt+Home and so on, closing the user's tabs or opening privileged UI. L1a therefore sends only chords on a **strict allowlist**; anything else is dispatched as L0 (synthetic events never reach browser shortcuts), with `[note: chord sent as synthetic input]`:
    - printable characters with or without Shift;
    - Enter, Tab, Shift+Tab, Backspace, Delete, Escape, Space, the arrow keys, Home, End, Page_Up, Page_Down, each optionally with Shift;
    - Ctrl/Cmd + A, C, X, Z, Shift+Z, Y (editing in the focused field).
    Not allowed: every other Ctrl/Alt/Meta chord, all F-keys, and Ctrl/Cmd+V (it would paste the user's clipboard into the page). `ctrl/cmd+r` and `F5` keep their `tabs.reload` mapping (§3.3).
  - **Parent-side validation.** The experiment's parent script is privileged, so it trusts nothing from the background: it re-checks the chord against the same allowlist, validates every argument (types, finite coordinates inside the frame's viewport, `clickCount` 1–3, string length ≤ 10000, known `type` values), and refuses any browsing context whose document principal is not a content principal with an `http`, `https` or `file` URI. The API surface stays at the four methods above; it exposes no generic "dispatch" or "eval".
  - **Residual risk.** The host can be driven by any process of the same uid that reads the 0600 instance file. Such a process can already modify the profile directly, so this is accepted and documented, not mitigated further.
- **Activation:**
  - One-time `extensions.experiments.enabled=true`, set by the user in about:config.
  - `gillie doctor` reports whether it is set. It never writes the user's prefs. Whether L1a is in use is in the hello's `caps.trustedInput` (`experiment` or `none`, printed by `gillie doctor`) and in `tabs_context_mcp`'s `inputMode`; why it is not is in each action's `[input: L0 (trusted unavailable: …)]` note.

## 6. Spikes for this area

Results and evidence: docs/SPIKES.md.

| Spike | Question |
|---|---|
| S4 | Does `execCommand('insertText')` from the ISOLATED world give a trusted `input`? |
| S7 | Does an unsigned Experiment add-on load **permanently** on FireDragon, and does `EventUtils` in a JSWindowActor child produce `isTrusted=true` in background tabs and OOP iframes? |
| S8 | Does Firefox show the beforeunload prompt without sticky user activation? |
| S12 | In L0, do Radix-like, React-controlled and dnd-kit fixtures behave as expected? This becomes the regression matrix. |
| S16 | In a real **background** agent tab (hidden, no `focusmanager.testmode`): do rAF, `setTimeout(0/16/250)`, scroll events, `IntersectionObserver`, `img loading=lazy`, focus/blur events and `execCommand('insertText')` in a document without focus behave as ARCHITECTURE.md §2.7 assumes? Decides the visibility policy. |
