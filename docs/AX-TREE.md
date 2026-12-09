# Accessibility tree, output format and refs

This spec covers `read_page`, `find`, `get_page_text` and ref resolution for every ref-based action.

## 0. Decisions

1. **Role and name computation is vendored, not written from scratch.** We use Playwright's `packages/injected/src/roleUtils.ts`, `domUtils.ts` and `packages/isomorphic/cssTokenizer.ts`:
   - Apache-2.0, about 2.6k LOC.
   - Implements HTML-AAM roles, AccName 1.2 and states, with caches.
   - `tools/vendor.mjs` (about 40 lines, Node 26, no npm) does the conversion:
     1. pins a release tag and fetches the files;
     2. strips types with `require('node:module').stripTypeScriptTypes`;
     3. drops `import`/`export` and concatenates into one IIFE;
     4. patches `.shadowRoot` to `(e.openOrClosedShadowRoot ?? e.shadowRoot)` and `.assignedSlot` to a helper that also finds slots in closed roots (ADR-32), and makes the AccName 2C embedded-control step return an empty string for a field `ffa.ax.sensitive()` redacts, so a password, one-time-code or card value never reaches the name of a label, button, row or `aria-labelledby` target (§3.6);
     5. writes `vendor/pw-roleutils.js` plus the NOTICE entry.
   - The script doubles as the AMO "source plus build instructions".
2. **Own walker, ref registry and formatter.** Playwright's `ariaSnapshot` pulls in YAML and distiller code, and we need different pruning, refs and frames.
3. **DOM-dependent and pure stages are split.**
   - Stage 1 runs in the content agent and produces RawNode JSON.
   - Stage 2 is pure JS, tested under `node --test` with JSON fixtures recorded from real runs.
   - There is no DOM shim.
4. **The walker runs in the ISOLATED world.** Pages cannot poison prototypes such as `getAttribute` to fake the tree (a prompt-injection vector), and they cannot read the ref map. The cost is Xray overhead, measured in perf test B5. MAIN world is used only as a fallback if the budget is missed.
5. **Snapshots never mutate the DOM.** No `data-ref` attributes: they would trigger MutationObservers and break React hydration.
6. **Output keeps CiC's line format** (`role "name" [ref_N]`), so CiC skills transfer. Gecko's own accessibility engine is the test oracle (TEST-PLAN.md §4.4).

## 1. Platform facts (Firefox 161)

| Capability | Since | Use |
|---|---|---|
| `Element.openOrClosedShadowRoot` (content scripts only) | 63 | Walk **closed** shadow roots. CiC cannot read shadow DOM. |
| `runtime.getFrameId(iframeEl)` (content script) | 96 | Map an `<iframe>` element to its frameId |
| `checkVisibility({checkOpacity, checkVisibilityCSS})` | 106 | Cheap visibility test |
| `ariaLabelledByElements` (element reflection) | 136 | Labels that cross shadow scopes |
| `scripting.executeScript` `world:"MAIN"`, `documentId` | 128 / 153 | MAIN-world injection; stale-document detection |
| `:modal` | 103 | Inertness behind a modal dialog |
| `tab.isArticle` | 58 | Choose the get_page_text path |

There is **no** extension API for Gecko's accessibility tree, and `ElementInternals` roles are invisible from outside. That gap cannot be fixed; heuristics cover it (§3.6).

## 2. RawNode (Stage 1 output)

```js
{ k:"el"|"text"|"frame",
  role, name, desc,                 // computed; name ≤ 100 chars, desc ≤ 160
  n,                                // ref number (see §5), absent for text
  st:{checked,pressed,selected,expanded,disabled,required,invalid,readonly,level,focused,modal,haspopup},
  val, ph, href, type, hint, opts,  // value, placeholder, link url, input type, icon hint, option count
  ia:0|1|2,                         // interactivity: none / native-or-ARIA / heuristic
  vp:0|1,                           // intersects viewport
  scroll:0|1, rows,                 // scroll container; aria-rowcount/setsize when > rendered
  frameId, fbox:[x,y,w,h],          // k:"frame": iframe content-box rect
  kids:[...] }
```

Every response carries `meta:{ms, nodes, emitted, truncated?}`. It is logged, not shown to the model.

## 3. Stage 1: collect (content agent, one synchronous read-only pass)

The pass runs between `beginAriaCaches()` and `endAriaCaches()`. Nothing is written during it, so it costs one style/layout flush. **It never yields to the event loop mid-walk**, because that would produce an inconsistent tree. A time check runs every 512 nodes; past the deadline (default 1500 ms) the walk stops and sets `truncated:"time"`.

### 3.1 Traversal (flat tree, the order assistive technology sees)

```
visit(node, ctx):
  text node     -> emit if parent rendered and trimmed text != ""
  SKIP tags     -> script, style, template, noscript, head, meta, link, title
  inert / outside open dialog:modal -> prune
  not visible (§3.2) -> prune subtree
  role = getAriaRole(el)                         // vendored
  children:
    <slot>        -> assignedNodes({flatten:true}) or fallback content
    shadow host   -> (openOrClosedShadowRoot ?? shadowRoot).childNodes   // unslotted light children are not rendered
    <iframe>/<frame> -> k:"frame", frameId = runtime.getFrameId(el), fbox; no descent
    leaf (input, textarea, select non-listbox, img, video, audio, canvas, svg) -> no descent (svg: <title>/aria-label only)
    otherwise     -> childNodes
  aria-owns -> re-parent owned elements under the owner; a visited set prevents duplicates
```

### 3.2 Visibility

An element is included when it is **aria-visible OR visually visible**:

- **aria-visible** means `!isElementHiddenForAria(el)` (vendored). That covers:
  - `display:none` up the flat tree;
  - `visibility:hidden|collapse`, checked per element because a child can re-show itself;
  - `aria-hidden="true"` on the element or an ancestor;
  - the `hidden` attribute;
  - unslotted children;
  - closed `<details>` content (except `<summary>`). The walker visits only the first `<summary>` of a closed `<details>`, so its direct text children go too.
- **visually visible** means `checkVisibility({checkVisibilityCSS:true})` and a non-empty rect. This keeps content that a site wrongly marked aria-hidden; a sighted agent still needs it.

Other cases:
- **Kept:** `opacity:0`, `clip:rect(0 0 0 0)`, off-screen and sr-only content. These are in the AT tree and often carry names. Note: hidden-text prompt injection survives here, just as it does for screen readers. Sanitising (ARCHITECTURE.md §7.6) still applies.
- **Kept:** content under `content-visibility:auto`.
- **Dropped:** content under `content-visibility:hidden` and `hidden="until-found"`, direct text children included (checkVisibility prunes only elements).
- **Dropped:** iframes that are 0×0 or `display:none` (tracking pixels).

### 3.3 Modal and inert

- If `dialog:modal` exists (including in shadow roots), only the topmost modal dialog's subtree is emitted, and the header says `modal: page behind dialog is inert`. Every dialog opened with `showModal()` matches `:modal`, so the topmost one is the dialog hit at the viewport centre (its `::backdrop` covers the page), falling back to the last one in document order.
- An element moved by `aria-owns` is still dropped when an ancestor is `inert` or, with a modal open, when it lies outside that modal.
- `aria-modal="true"` without a native modal gets the `[modal]` flag, but the whole page is kept.

### 3.4 Role

- Uses the vendored `getAriaRole`.
- Explicit roles: the first valid non-abstract token wins. `none`/`presentation` is ignored on focusable elements and on elements with global ARIA attributes.
- Implicit roles per HTML-AAM. Examples:
  - `a[href]`→link
  - `header`/`footer` → banner/contentinfo only at top scope
  - `section`/`aside`/`form` get a role only when named
  - `img alt=""`→presentation
  - `input` maps by type: range→slider, number→spinbutton, with `list`→combobox, search→searchbox
  - `select[multiple|size>1]`→listbox, otherwise combobox
- ARIA tokens are used (`img`, not CiC's `image`). This matches Gecko and WebDriver at no cost.

### 3.5 Name and description (AccName 1.2)

- Vendored `getElementAccessibleName` / `getElementAccessibleDescription` implement steps 2A–2I:
  - aria-labelledby, including hidden referenced nodes;
  - embedded controls in labels;
  - aria-label;
  - `<label for>` and wrapping labels;
  - alt, caption, legend, figcaption, button `value`, title;
  - name from content, including CSS `::before`/`::after`;
  - tooltip and placeholder as a last resort.
- Added on top:
  - `ariaLabelledByElements` when the attribute is absent;
  - whitespace collapsed;
  - `"` escaped;
  - name truncated at 100 chars with `…` (CiC limit).
- `desc` is emitted only with `filter:"all"`, and only when it differs from the name.

### 3.6 States, values, interactivity

**States**
- `checked` (true or mixed), `pressed`, `selected`.
- `expanded` / `collapsed`. Absent means the element is not expandable.
- `disabled`: native, fieldset-inherited (except the first legend), optgroup, or an aria-disabled chain.
- `required`, `invalid`, `readonly`.
- `level=N`.
- `focused`: the deepest `activeElement` across shadow roots; a frame reports its own.
- `modal`.
- `haspopup=X`.

**Values**
- textbox/searchbox: `.value`, truncated at 80.
- `<select>`: the selected option text.
- slider, spinbutton, progressbar, meter: `aria-valuetext` ?? `valuenow`.
- **Never emitted:** the value of `type=password`, `type=hidden`, or fields whose `autocomplete` is `current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp*`. These show `[value redacted]`, and the options of such selects are not listed.

**Interactivity**
- `ia=1`:
  - native: `a[href]`, `button`, `input` (not hidden), `select`, `textarea`, `summary`, contenteditable, media with controls, iframe;
  - ARIA widget roles;
  - `tabindex>=0`, or `tabindex=-1` combined with a widget role;
  - `draggable=true`.
- `ia=2` (heuristic):
  - `cursor:pointer` at its origin, i.e. the parent is not pointer. cursor is inherited, so this avoids flagging every child of a link.
  - an `onclick` attribute, or IDL `onclick !== null`. Whether the Xray sees page-set IDL handlers needs spike S11.
  - a custom element (tag contains `-`) with tabindex or pointer cursor. This covers the ElementInternals gap.

**Hint for unnamed interactive elements**
- Taken from the svg `<title>`, a `<use href="#icon-x">` fragment, or `data-testid`/`id`/`name`/class tokens matching `/icon|close|search|menu|cart|user|settings|more|delete|edit/`.
- Output example: `button [ref_7] [hint=close]`.
- Unnamed icon buttons are the main read_page failure mode, which is why the hint exists.

### 3.7 Scroll containers and virtualisation

- `scroll=1` when overflow is auto or scroll and the scroll size exceeds the client size by more than 1 px.
- `rows` comes from `aria-rowcount` / `aria-setsize` when it is larger than the rendered count. Output: `grid "Orders" [ref_40] [rows=5000] [scroll]`.

### 3.8 Frames

- The background lists frames with `webNavigation.getAllFrames` and snapshots each one **with an explicit frameId**, in parallel, with a 1000 ms timeout each.
- Each child is spliced under its `frame` node, and children share the remaining `max_chars` budget.
- A frame that fails (sandboxed, privileged, still loading) renders as `iframe "title" [ref_N] [unavailable]`.
- Same-origin frames take the same per-frame path. The walker never reaches into `contentDocument`.
- Click coordinates for frame refs are the frame-local centre plus the sum of ancestor `fbox` offsets. Known limitation: CSS transforms on iframes.

## 4. Stage 2: shape and format (pure)

### 4.1 Scope

| `filter` | Scope (`scope` default) | Content |
|---|---|---|
| omitted | viewport | everything that survives pruning and intersects the viewport (or has a descendant that does) |
| `interactive` | viewport | `ia>0` nodes plus context ancestors (landmarks, dialog, form, named group, list/table/row, feed/article) plus all headings; text lines dropped. A list item stays only when it groups several controls or carries a name or state |
| `all` | page | everything that survives pruning, whole document |
| any, with `ref_id` | subtree | that subtree only; the first line is a breadcrumb `# in: main > region "Checkout" > form "Payment"` |

The ★`scope:"page"` parameter lifts viewport scoping for omitted and `interactive`. The header always states the scope and how to widen it, so CiC's viewport-only default no longer surprises anyone.

### 4.2 Shaping rules (in order)

1. Drop `none`/`presentation` nodes; their children move up.
2. **Collapse generics.** A generic with `ia=0`, no name, `scroll=0` and no frame is replaced by its children. Most div soup disappears here.
3. Drop a single text child that equals its parent's name.
4. **Rows.** A row with no interactive descendant becomes `row "c1 | c2 | c3"` (each cell at most 40 chars). Otherwise the row line is emitted plus only its interactive descendants.
5. **Sibling compression.** More than 50 consecutive same-role siblings: emit the first 30, then `… 412 more listitem (use ref_id=ref_40 to expand, or find to locate one)`; the find hint is added above 100 hidden items, where an expanded read runs into `max_chars`.
6. Text lines are truncated at 200 chars.
7. `depth` counts emitted levels. Deeper content becomes `… (N nodes deeper; use ref_id=ref_X)`.
8. **Budget.** Emit in document order. At `max_chars`, cut at a line boundary and append CiC's footer. When useful, also add `# narrow with ref_id on: main [ref_3]  navigation "Primary" [ref_2] …`.
9. Element cap of 10000: CiC's `[truncated at 10000 elements — page is very large; use a refId or smaller depth to focus]`.

Refinements made in M2 (all in `shared/shape.js`, covered by the goldens):
- Adjacent text merges, but not across a collapsed block element.
- Text next to the control it names is dropped, also when it is only part of that name (4+ characters, e.g. "I agree to the" beside checkbox "I agree to the terms").
- Under a named parent, text or a non-interactive subtree that repeats the parent's name is dropped (a heading repeating its region, a caption repeating its table), and so is symbol-only text such as icon glyphs (`×`, `☰`, `⋯`).
- An unnamed `rowgroup` collapses, and text-level roles (strong, code, time, …) collapse like generic. In Stage 1, an unlabelled svg is `none` and `summary` (no role in Playwright) is a `button`.
- Sibling compression is off inside a `ref_id` subtree, so the expand hint works.
- With `filter:"interactive"`, an unnamed clickable shows its inner text.
- The description (`desc`) is collected for `filter:"all"` and used by `find`, but not printed: the §4.3 grammar has no slot for it.
- `input type=color` is a `button` (as in Gecko; Playwright falls back to textbox) with `type="color"`.
- Every quoted value (names, text, hrefs, hints) is one line, capped, with `\` and `"` escaped, so a page string cannot close its own quotes or add refs or flags (`shared/sanitize.js` `quote`).
- When the page has child frames, each agent shapes its own frame's nodes (`cmd.shape`) and the background only composes and formats them, so only what read_page prints is cloned across, as one JSON string (much faster to clone than thousands of node objects).

### 4.3 Line grammar

```
header := "# " url " | \"" title "\" | viewport " W "x" H " @ " sx "," sy " of " scrollH " | scope: " scope ["; " widen-hint] [" | focused " ref] [" | modal: page behind dialog is inert"]
line   := indent role [ ' "' name '"' ] [ " [" ref "]" ] { " " kv } { " [" flag "]" } [ ' "' text '"' ]
indent := 1 space per level                       (CiC)
ref    := "ref_" N | "ref_f" K "_" N
kv     := href="…" | type="…" | placeholder="…" | value="…"     (CiC attribute style; value never for sensitive fields)
flag   := checked | checked=mixed | pressed | selected | expanded | collapsed | disabled | required | invalid
        | readonly | focused | modal | level=N | haspopup=X | hint=X | options=N | rows=N | scroll
        | value redacted | unavailable
option := indent+1 'option "' text '"' [" (selected)"] [' value="' v '"']    (children of <select> with ≤10 options; else [options=N])
```

- `href`: same-origin links show path plus query; cross-origin links show the full URL. Values over 80 chars are middle-truncated. `javascript:`, bare `#` and `data:` are omitted.
- Text nodes appear as `text "…"` lines, and only when they are not already folded into a name.

### 4.4 Example

```
# https://shop.example/p/42 | "Runner X – Shop" | viewport 1280x720 @ 0,0 of 3900 | scope: viewport; filter:"all" or scope:"page" for whole page
banner [ref_1]
 link "Shop home" [ref_2] href="/"
 searchbox "Search products" [ref_3] placeholder="Search…"
 button [ref_4] [hint=cart]
main [ref_5]
 heading "Runner X" [ref_6] [level=1]
 radiogroup "Size" [ref_7]
  radio "42" [ref_8] [checked]
  radio "43" [ref_9] [disabled]
 combobox "Colour" [ref_10] value="Black"
  option "Black" (selected) value="blk"
  option "White" value="wht"
 button "Add to cart" [ref_11]
 iframe "Reviews" [ref_12]
  list [ref_f1_1]
   listitem [ref_f1_2] "Great shoe…"
```

## 5. Refs

### 5.1 Format

- Top frame: `ref_N`. Subframes: `ref_fK_N`.
- `K` is a small per-tab ordinal that the background assigns per (frameId, document). The document is identified by a random id the content agent creates once per document (ADR-32). A new document in the same frame gets a new K, so old frame refs fail cleanly with `stale_ref`.
- Firefox frameIds are large integers and are never exposed.

### 5.2 Registry (per document, in the content agent)

```js
const byEl = new WeakMap();   // Element -> {n, role, name}
const byN  = new Map();       // n -> WeakRef<Element>   (dead entries purged each snapshot)
let next, docFloor;           // next = max(next, req.refFloor); docFloor = first n issued in this document
function assign(el, role, name) {
  let r = byEl.get(el);
  if (!r || r.role !== role || r.name !== name) {
    r = { n: next++, role, name }; byEl.set(el, r); byN.set(r.n, new WeakRef(el));
  }
  return r.n;
}
```

- The same element with the same role and name keeps the same ref across snapshots and re-renders.
- A change of role or name issues a new ref. This guards against recycled virtual-list rows.
- **Never reused within a tab:**
  - The background keeps a per-tab monotonic `refFloor` (max n seen + 1) in `storage.session` and passes it with every request.
  - Ref numbers therefore never repeat in a tab, even across navigations.
- Every emitted element gets a ref, including containers, so they can be targets for `ref_id`, `scroll_to` and zoom. Text lines get none.
- The registry is pure logic over objects (WeakMap and WeakRef accept any object), which makes it node-testable.

### 5.3 Resolution at action time

| Situation | Result |
|---|---|
| `n < docFloor` | `stale_ref`: "page changed since snapshot (ref_X is from a previous page); call read_page" |
| Unknown | CiC: `No element found with reference: "ref_X". The element may have been removed from the page.` |
| `deref()` null or `!isConnected` | Re-scan for elements with the same role and name. Exactly one gives a new ref and `[note: ref_X re-resolved to ref_Y]`; none or several gives `stale_ref` |
| Connected, but the name changed, inside a list/listbox/grid/table/tree/feed | `stale_ref`: "ref_X was "A", now "B"". These containers recycle rows, so a misclick there is costly. |
| Connected, but the name changed elsewhere | Proceed, with `[note: name changed: A → B]` (Play/Pause and Copy/Copied toggles) |

### 5.4 Before acting on a ref

1. `scrollIntoView({block:"center", inline:"center", behavior:"instant"})`. Smooth scrolling broke positions in the prior art.
2. Read `getBoundingClientRect()` synchronously (it forces layout) and take the centre. There is no `requestAnimationFrame` wait: rAF does not fire in a hidden agent tab (ARCHITECTURE.md §2.7).
3. **Occlusion check:** `elementFromPoint` at the centre, descending through `openOrClosedShadowRoot.elementFromPoint`. If the hit is neither the target nor a descendant, return `obscured`: `ref_5 is covered by dialog "Cookies" [ref_9]`. This catches cookie banners and overlays.

## 6. get_page_text

1. If `tab.isArticle` or `isProbablyReaderable(document)` (ADR-32): `new Readability(document.cloneNode(true), {charThreshold:500}).parse()`. Parse `article.content` with an inert `DOMParser` and serialise it. Source shows as `readability`.
2. Otherwise, or when the result is null or under 500 chars: CiC's selector list, taking the largest innerText. Remove `nav, header, footer, aside, [role=navigation|banner|contentinfo|complementary|search], [aria-hidden=true], dialog:not([open])`.
3. Pure serialiser:
   - headings become `#`×level;
   - `li` becomes `- `;
   - block boundaries become a blank line;
   - table rows become cells joined with ` | `;
   - `pre` is kept verbatim;
   - rendered-text semantics (§3.2 visibility);
   - no URLs.
4. `max_chars` and `offset` paginate. Frames: top frame only by default.

## 7. find: local scorer

- **Candidates:** a Stage 1 run in `all` mode across frames. Keep elements with `ia>0`, or a heading/landmark/img role, or a non-empty name.
- **Field weights:**

  | Field | Weight |
  |---|---|
  | name | 3 |
  | label, placeholder, value | 2.5 |
  | description, title, alt | 1.5 |
  | context: nearest preceding heading, enclosing landmark/form/fieldset/dialog name, row header | 1 |
  | attribute tokens: id, name, data-testid, aria-*, class split on camel/kebab/snake | 1 |

- **Normalisation:** lowercase, NFKD with diacritics stripped (`zaloguj` matches `Zaloguj się`), tokenised.
- **Role words:** a synonym table maps them to role sets, and they are removed from the content tokens.
  - EN: button; link; field, input, box (textbox/searchbox/combobox); dropdown, select; checkbox; tab; menu; image, icon.
  - PL: przycisk, pole, lista, zaznacz, odnośnik, link.
- **Score:** Σ weight × {exact 1.0, prefix 0.8, trigram-Dice ≥ 0.6 → 0.5}, normalised by the number of query tokens.
  - A role word that matches: +2.
  - An explicit `role` param that does not match: the candidate is excluded.
  - `ia>0`: +0.5. In viewport: +0.3. Disabled: −0.5.
- **Output:** CiC format, best first, at most `limit` lines. If the top score is under 0.35: `find_no_match` with the 5 closest.
- **Cost:** one snapshot. The output is at most 20 lines instead of the whole tree.

## 8. Performance budget

The targets (1k, 5k, 20k and 50k elements, `filter:"all"` and `interactive`) are in the single table in ARCHITECTURE.md §8; they are not restated here.

Techniques:
- Inherited flags are passed down the walk, with no per-node `closest()`.
- `getComputedStyle` is called only on visited elements.
- `getBoundingClientRect` is called only for the viewport filter, the aria-hidden visual fallback and the zero-size check.
- Names are computed only for emitted nodes and candidates.

`perf.test.mjs` measures them, including the ISOLATED vs MAIN Xray cost (B5), with the agent tab hidden.

## 9. Open spikes

- **S9:** does Marionette `GetComputedRole`/`GetComputedLabel` work headless in a temp profile? It gates the oracle suite.
- **S10:** does `runtime.getFrameId` work for cross-origin and sandboxed iframes? Do agents run in `sandbox` frames without `allow-scripts`?
- **S11:** do Xrays expose page-set IDL `onclick` handlers?
- **Re-vendoring drift:** caught by `vendor.test.js` plus the oracle suite.
