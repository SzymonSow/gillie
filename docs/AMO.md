# Gillie on addons.mozilla.org

Everything needed to submit the `amo` flavor: the build, the source archive, the reviewer notes, the permission and data-collection rationale, the listing text in English and Polish, and signing.

## 1. The amo flavor

| | |
|---|---|
| Build | `make xpi-amo` → `dist/gillie-amo.xpi` (the file name is the `id` in `product.json`) |
| Lint | `make amo-lint-amo` → addons-linter 10.17.0, full report in `dist/amo-lint-amo.json` |
| Source archive | `make source-zip` → `dist/gillie-amo-source.zip` |
| Reproducibility check | `make amo-repro`: rebuilds the xpi from the unpacked source archive and compares sha256 |
| Unlisted signing | `make sign-unlisted` (section 8) |
| Script | `extension-amo/build.mjs`; signing `extension-amo/sign.sh` with web-ext pinned in `extension-amo/sign/` |

The xpi holds the files of `extension/` that git tracks or would track (`git ls-files -co --exclude-standard`, the same list the source archive takes, so an ignored editor or OS file never ships), byte for byte, except `manifest.json`, where the build changes three things:
- `browser_specific_settings.gecko.strict_min_version` becomes `"140.0"` (ESR 140); `extension/` itself stays at 153 for FireDragon and development.
- `browser_specific_settings.gecko.data_collection_permissions` is set to `{"required": ["websiteContent", "browsingActivity", "websiteActivity"]}` (section 5).
- `userScripts` is removed from `optional_permissions` (AMO policy reserves it for user-script managers). The key goes away when nothing else is left in it.

The build refuses a manifest with `experiment_apis`; the trusted flavor (`make xpi-trusted`) is never uploaded.

**Reproducible.** Files are zipped in sorted order with no directory entries, no extra fields, mode 0644 (0755 if executable) and a fixed mtime of 2026-01-01 00:00 UTC (`SOURCE_DATE_EPOCH` overrides it). Two builds of the same tree give the same sha256, and so does a build from the unpacked source archive. `make amo-repro` checks the second claim (unpack into a temp dir under `dist/`, rebuild there, compare); `make sign-unlisted` and the CI `amo` job run it before anything is uploaded.

**Feature detection down to 140.** `userScripts.execute` is reached only after `browser.userScripts?.execute` and `permissions.contains` both pass, so in this flavor it is dead code. JS built-ins used are all available in 133 or earlier. Measured on stock Firefox with the amo xpi (section 9): on 140–151 MV3 extensions have no `tabs.captureTab` at all, even with `<all_urls>` granted; it first appears in 152. `background/capture.js` checks for it: on 140–151 `computer` `screenshot`/`zoom` and `gif_creator` return `unsupported` with that reason, and the click-approval window shows no thumbnail. Everything else works.

## 2. Source submission (build instructions)

AMO asks for sources when a file is generated. Here only `extension/vendor/pw-roleutils.js` is generated (see below); nothing is minified, bundled or transpiled. Upload `dist/gillie-amo-source.zip` with every version. It holds `extension/`, `extension-amo/`, `tools/vendor.mjs`, `tools/amo-lint.sh`, `tools/amo-lint/`, `Makefile`, `product.json`, `LICENSE`, `README.md` and this file, and the native companion's source too (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `src/`, and `tests/mcp_end_to_end.rs`, which `Cargo.toml` names), so the reviewer can build the native app the add-on talks to without anything else.

Requirements: Linux or macOS, Node.js 26 (any version with `node:module` `stripTypeScriptTypes`), Info-ZIP `zip`, GNU make. No npm packages are needed for the build. For the companion: rustup (it installs Rust 1.100.1 from `rust-toolchain.toml`).

```sh
unzip gillie-amo-source.zip -d gillie && cd gillie
node tools/vendor.mjs --check   # downloads the pinned upstream files, checks their sha256, regenerates extension/vendor/ in memory and compares it with the files in the archive
make xpi-amo                    # writes dist/gillie-amo.xpi
sha256sum dist/gillie-amo.xpi   # equals the sha256 of the uploaded file
make amo-lint-amo               # optional: the same linter run as ours (downloads a sha256-pinned npm into .tools/)
cargo build --release --locked  # the companion: target/release/gillie (section 3, "Testing")
```

`tools/vendor.mjs` is the vendoring script; its header lists every route, and `extension/vendor/NOTICE` lists every upstream URL, its sha256, and each modification:
- `pw-roleutils.js` is **first-party code derived from Playwright**, not a library copy, and is submitted for review as our own code (policy 4.8 on unmodified library releases does not apply to it). Source: Playwright v1.65.2 (Apache-2.0) `packages/injected/src/roleUtils.ts`, `packages/injected/src/domUtils.ts` and `packages/isomorphic/cssTokenizer.ts`, from `https://raw.githubusercontent.com/microsoft/playwright/v1.65.2/…`. Transformations, all done by `tools/vendor.mjs`: TypeScript types erased (`node:module` `stripTypeScriptTypes`); ES imports and exports replaced by one scoped IIFE per module in a single classic script; every `.shadowRoot` read replaced by `(e.openOrClosedShadowRoot ?? e.shadowRoot)` and every `.assignedSlot` read by a one-line `__assignedSlot(e)` helper, so closed shadow roots are walked; in the AccName embedded-control step a field that `ffa.ax.sensitive()` redacts contributes an empty string.
- `Readability.js`, `Readability-readerable.js`: Mozilla Readability 0.6.0 (Apache-2.0) release files, byte-identical. These are the only files that qualify as an unmodified third-party library.
- `gifenc.js`: gifenc 1.0.3 (MIT), `https://raw.githubusercontent.com/mattdesl/gifenc/v1.0.3/dist/gifenc.js`, byte-identical between two marker lines; only an IIFE header (`(() => { const exports = {};`) and footer (`globalThis.__ffa.gifenc = exports`) are added, because upstream ships no classic-script build.

## 3. Notes to reviewer (paste into the submission form)

> Gillie lets a local AI coding agent (Claude Code, through the Model Context Protocol) use this browser the way a person would: open tabs, read a page's accessibility tree, click, type, fill forms, take screenshots, read the console and network log of its own tabs, and record GIFs of what it did.
>
> **How it works.** The extension talks only to a native companion, the `gillie` binary, through native messaging (host name `gillie`). The companion is open source (Rust, MIT): its full source is in the attached source archive (`src/`, `Cargo.toml`, `Cargo.lock`) and in https://github.com/SzymonSow/gillie at the tag of this version. The user installs it with `gillie install`; it connects the extension to the MCP client on the same machine over a 0700 local socket (loopback TCP on Windows) with a per-instance token. The extension makes no network requests of its own, loads no remote code, has no analytics and no telemetry.
>
> **Agent tabs only.** The agent works in tabs it opened itself, kept in a tab group titled "Gillie·xxxx". It never reads or controls the user's other tabs unless the user explicitly shares one in the tab picker that `request_user_tab` opens ("Don't share a tab" is the other button). The manifest declares no content scripts; the page agent is injected on demand into agent tabs only. One script runs beyond them: while an agent tab is open on a site, a small console buffer (`content/console_buffer.js`) is registered with `scripting.registerContentScripts` for that site (`https://host/*`, or `file:///*` for local files), MAIN world, `document_start`, all frames, so console output from the first moment of a page load is not lost. Registration works per origin, not per tab, so while that agent tab is open the buffer also runs in the user's own tabs and in iframes of that host: it wraps `console.log/info/warn/error/debug` (pass-through, original `toString`) and keeps up to 1000 entries in a page-visible `window.__ffa` object. Nothing is ever read from those tabs: entries are drained only from agent tabs, by tab id, and only those logged after the tab joined the agent group; the registration is removed when no agent tab is left on that origin. Network capture is filtered by the agent tab's id.
>
> **Consent.** Before the agent acts on a new site, an approval window asks the user (allow once / always for this site / deny). Password, one-time-code and payment-card fields (`type=password`, `autocomplete` `*-password`, `one-time-code`, `cc-*`) and every file upload always ask. The toolbar badge shows when an agent is active, and the popup has Pause and Stop for every session.
>
> **javascript_tool (string execution).** One tool, `javascript_tool`, runs a JavaScript string that the agent sends in an agent tab's page context (`scripting.executeScript` with `world: "MAIN"`; the injected function compiles the string with `Function`/`AsyncFunction`). It is **off by default** and stays off until the user ticks the JavaScript checkbox in the toolbar popup ("Off by default. Used by the javascript_tool in agent tabs only."); until then the call is refused with `js_disabled` before anything is injected. It only targets agent tabs that already passed the site approval, runs in the page's world (not the extension's), and its results are redacted for tokens and secrets by default. The two `DANGEROUS_EVAL` linter warnings point at this code (`background/tools.js`). Where the strings come from: they are written by the AI model the user chose (for example Anthropic's Claude) and relayed by the user's local MCP client through the companion; page content the model has read can influence what it writes. The extension itself fetches nothing and its own code never changes. The safeguards are the ones above: off by default and enabled by the user, approved agent tabs only, the page's world without extension privileges, the page CSP respected, results redacted, no `userScripts`. If you prefer the tool out of the listed build, tell us and we remove it there.
>
> **Linter warnings** (0 errors; the list is pinned in `tools/amo-lint/expected-amo.txt` and `make amo-lint-amo` fails on any other): `DANGEROUS_EVAL` ×2 (above); `UNSAFE_VAR_ASSIGNMENT` ×2 in `vendor/Readability.js` (Mozilla's own Readability, unmodified; it sets `innerHTML` on a detached document it created itself); `INCOMPATIBLE_API`/`ANDROID_INCOMPATIBLE_API` ×4 for `userScripts.execute` (feature-detected and unreachable here: this build does not request the `userScripts` permission); `KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION` (`data_collection_permissions` on Android needs 142; the add-on is desktop-only, because native messaging to a local companion does not exist on Android).
>
> **Sources.** Nothing is minified, bundled or transpiled. `vendor/pw-roleutils.js` is our own code derived from Playwright v1.65.2 source (Apache-2.0), please review it as first-party code: types erased, modules wrapped in IIFEs, `shadowRoot`/`assignedSlot` reads rewritten so closed shadow roots are walked, redacted fields kept out of accessible names; `tools/vendor.mjs` regenerates it from the pinned upstream files (URLs and sha256 in `vendor/NOTICE`). `vendor/Readability.js` and `vendor/Readability-readerable.js` are the Mozilla Readability 0.6.0 release files, unmodified. `vendor/gifenc.js` is gifenc 1.0.3 `dist/gifenc.js` (https://raw.githubusercontent.com/mattdesl/gifenc/v1.0.3/dist/gifenc.js), unmodified between two marker lines, with only an IIFE header and footer added. The attached source archive rebuilds the identical xpi with `make xpi-amo`, and `node tools/vendor.mjs --check` verifies every vendored file against its pinned upstream sha256.
>
> **Testing without an AI agent.** Build the companion from the attached source archive (`cargo build --release --locked`; rustup picks Rust 1.100.1 from `rust-toolchain.toml`), run `target/release/gillie install --no-claude`, install the xpi, then drive it with any MCP client: `gillie mcp` speaks MCP on stdio (for example the MCP Inspector: `npx @modelcontextprotocol/inspector target/release/gillie mcp`). Call `tabs_context_mcp` with `{"createIfEmpty": true}`, then `navigate`, `read_page` and `computer` with `{"action": "screenshot"}`.

## 4. Permissions

| Permission | Why |
|---|---|
| `nativeMessaging` | The only channel to the local `gillie` companion, which relays the MCP client's tool calls. Without it the add-on does nothing. The companion's native-messaging manifest allows only this add-on's id. |
| `<all_urls>` (host) | `tabs.captureTab` requires the literal `<all_urls>`, and the agent works on whatever site the user asks for. Per-site consent is our own approval window, not a host grant. |
| `scripting` | Injects the page agent (accessibility tree, input, forms) into agent tabs on demand, and the opt-in `javascript_tool`. One MAIN-world console buffer (`document_start`, all frames) is registered for the origins of currently open agent tabs; it also runs in the user's tabs of those origins, where it only buffers and is never read (section 3, "Agent tabs only"). |
| `tabs` | Creates, navigates and closes agent tabs, reads their URL and title for each result, and captures screenshots of background agent tabs (`captureTab`). |
| `tabGroups` | Keeps agent tabs in a visible "Gillie·xxxx" group, so the user can see which tabs the agent controls. |
| `webNavigation` | Notices navigations and frames in agent tabs, so stale element references are refused instead of clicking the wrong thing. |
| `webRequest` | `read_network_requests`: non-blocking observation, one listener per agent tab filtered by its tab id; other tabs are never observed. Auth-like query values are redacted. |
| `storage` | Settings, site grants and session state (`storage.local` / `storage.session`). |
| `alarms` | Wakes the background to reconnect to the companion after it restarts. |
| `notifications` | Tells the user that an approval window is waiting. |
| `downloads` | `gif_creator` saves recordings into the user's Downloads folder. |

Optional: none in this flavor (`userScripts` is removed, section 1).

## 5. Data collection and privacy

`data_collection_permissions.required`: `websiteContent`, `browsingActivity`, `websiteActivity`.

Firefox counts data as collected when it leaves the extension for something other than the browser. Gillie sends data to the user's own local companion, which hands it to the user's MCP client, which in turn sends it to the AI model provider the user chose. The user cannot use the add-on without that flow, so the categories are **required**, not optional:
- `websiteContent`: page text, the accessibility tree, form values (values of password, one-time-code and card-number/CVC/expiry fields left out), screenshots, console messages, and `javascript_tool` results of agent tabs.
- `browsingActivity`: URLs and titles of agent tabs, and navigations in them.
- `websiteActivity`: actions on pages (clicks, typing, form input, scrolling) and the network requests of agent tabs.

Not collected: no telemetry, analytics, crash reports or identifiers; nothing from tabs the agent did not open or was not handed; no data sent to the developer. `personallyIdentifyingInfo`, `authenticationInfo` and `financialAndPaymentInfo` are not declared because Gillie has no feature that collects them as such: it never reads saved passwords, cookies, autofill entries or payment details from the browser. What reaches the companion is website content, and a page may show a name, an email address, a username or a bank statement; Mozilla's `websiteContent` ("anything visible on a website") covers that. Field values are left out only for password, one-time-code and card-number/CVC/expiry fields, and only in page text, the accessibility tree and form readouts; screenshots and GIF recordings show the page as rendered. If the review asks for these categories, they go into `DATA_COLLECTION.required` in `extension-amo/build.mjs`.

**Privacy policy (listing text).**
> Gillie does not send any data to its developer and contains no analytics or telemetry. When you use it, the content of the tabs the AI agent opens or you hand over (page text, screenshots, URLs, console and network logs, and, only if you enable it, JavaScript results) goes to the Gillie companion program on your computer and from there to the AI agent you run, such as Claude Code, which may send it to its model provider under that provider's terms. That content includes whatever personal details the page shows. Values of password, one-time-code and payment-card fields are left out of page text and form readouts; screenshots and GIF recordings show the page as you see it. Nothing is read from your own tabs unless you share one; while an agent tab is open on a site, a console recorder also runs in your other tabs of that site, and its contents are never read. Settings and site permissions stay in your browser's extension storage.

## 6. javascript_tool in the AMO build

Decision (2026-12-09): the AMO build **keeps** `javascript_tool`, opt-in and off by default.
- Off until the user ticks it in the popup (`jsEnabled` in `storage.local`; absent means off). The call returns `js_disabled` before anything is injected.
- Only agent tabs that passed the site approval (`execute_javascript` permission class); the user's own tabs are out of reach.
- Runs in the page's world through `scripting.executeScript({world: "MAIN"})`, so a strict page CSP blocks it (`csp_blocked`); the extension's own privileges are never exposed to the string.
- Results are redacted (sensitive keys and token-shaped values) by default; the user can turn redaction off.
- The strings are written by the AI model the user chose and relayed by the user's local MCP client over native messaging; page content the model read can steer them. The extension fetches nothing and its own code never changes, but a reviewer may still treat this as remotely generated code: if asked, remove the tool from the listed build (`extension-amo/build.mjs`) and keep it in the unlisted and FireDragon builds.
- No `userScripts` path in this flavor, so the CSP bypass that FireDragon builds can offer is absent.

## 7. Listing text

Same in both languages: category "Developer Tools" (secondary "Other"); tags `automation`, `ai`, `mcp`, `accessibility`; license MIT; homepage and support site https://github.com/SzymonSow/gillie, support via GitHub issues; contributions URL unset (AMO accepts only its own list of donation platforms; donations go through the popup link and the README); platforms: Firefox desktop only.

### English

**Name:** Gillie

**Summary (≤ 250 characters):** Let your AI coding agent use your real Firefox: open tabs, read pages, click, type, fill forms and take screenshots, in its own tab group, with your approval for every new site. Needs the free Gillie companion app.

**Description:**
> Gillie connects Firefox to an AI agent running on your computer, such as Claude Code, through the Model Context Protocol (MCP). The agent can then do in the browser what you would: open pages, read them, click, type, fill in forms, upload files you approve, take screenshots, read the console and network log, and record a GIF of what it did.
>
> **It works in your real browser.** You stay logged in to your sites; the agent works in its own tab group in the background and never steals focus.
>
> **You stay in control.**
> - The agent only works in tabs it opened, or a tab you choose to share when it asks.
> - Every new site asks first: allow once, always, or deny. Password and payment fields and file uploads always ask.
> - Pause or stop any session from the toolbar.
> - Running JavaScript strings is off unless you turn it on.
>
> **Private by design.** No account, no analytics, no telemetry. Page content goes only to the companion app on your computer and to the agent you run.
>
> **Requirements.** The free, open-source Gillie companion for Linux (macOS and Windows builds are experimental and not yet tested), which you install with the Rust toolchain (cargo), and an MCP client such as Claude Code. Setup: https://github.com/SzymonSow/gillie. Screenshots, zoom and GIF recording need Firefox 152 or later.
>
> Gillie is an independent open-source project, not affiliated with Anthropic or Mozilla. Claude is a trademark of Anthropic.

### Polski

**Nazwa:** Gillie

**Podsumowanie (≤ 250 znaków):** Pozwól swojemu agentowi AI korzystać z prawdziwego Firefoksa: otwierać karty, czytać strony, klikać, pisać, wypełniać formularze i robić zrzuty ekranu we własnej grupie kart, za Twoją zgodą dla każdej nowej strony. Wymaga darmowej aplikacji Gillie.

**Opis:**
> Gillie łączy Firefoksa z agentem AI działającym na Twoim komputerze, na przykład z Claude Code, przez Model Context Protocol (MCP). Agent może wtedy robić w przeglądarce to, co Ty: otwierać i czytać strony, klikać, pisać, wypełniać formularze, wysyłać zatwierdzone przez Ciebie pliki, robić zrzuty ekranu, czytać konsolę i ruch sieciowy oraz nagrać GIF z tego, co zrobił.
>
> **Działa w Twojej prawdziwej przeglądarce.** Zostajesz zalogowany na swoich stronach; agent pracuje we własnej grupie kart w tle i nie zabiera Ci fokusu.
>
> **Ty decydujesz.**
> - Agent działa tylko w kartach, które sam otworzył, albo w karcie, którą sam mu udostępnisz, gdy o to poprosi.
> - Każda nowa strona najpierw pyta: zezwól raz, zawsze albo odmów. Pola haseł i płatności oraz wysyłanie plików pytają zawsze.
> - Każdą sesję możesz wstrzymać lub zatrzymać z paska narzędzi.
> - Uruchamianie kodu JavaScript jest wyłączone, dopóki sam go nie włączysz.
>
> **Prywatność od początku.** Bez konta, bez analityki, bez telemetrii. Treść stron trafia tylko do aplikacji towarzyszącej na Twoim komputerze i do agenta, którego uruchamiasz.
>
> **Wymagania.** Darmowa aplikacja towarzysząca Gillie o otwartym kodzie dla Linuksa (wersje na macOS i Windows są eksperymentalne i jeszcze nieprzetestowane), instalowana narzędziami Rusta (cargo), oraz klient MCP, np. Claude Code. Instalacja: https://github.com/SzymonSow/gillie. Zrzuty ekranu, powiększenie i nagrywanie GIF wymagają Firefoksa 152 lub nowszego.
>
> Gillie to niezależny projekt open source, niezwiązany z Anthropic ani Mozillą. Claude jest znakiem towarowym Anthropic.

**Polityka prywatności:**
> Gillie nie wysyła żadnych danych do autora i nie zawiera analityki ani telemetrii. Podczas pracy treść kart, które otworzył agent AI albo które mu przekazałeś (tekst strony, zrzuty ekranu, adresy, logi konsoli i sieci oraz, tylko jeśli to włączysz, wyniki JavaScriptu), trafia do programu Gillie na Twoim komputerze, a stamtąd do uruchomionego przez Ciebie agenta AI, np. Claude Code, który może ją przesłać do swojego dostawcy modelu na jego zasadach. Obejmuje to wszystkie dane osobowe widoczne na stronie. Wartości pól haseł, kodów jednorazowych i kart płatniczych są pomijane w tekście strony i odczytach formularzy; zrzuty ekranu i nagrania GIF pokazują stronę tak, jak ją widzisz. Z Twoich własnych kart nic nie jest odczytywane, chyba że którąś udostępnisz; gdy karta agenta jest otwarta na danej stronie, w Twoich pozostałych kartach tej strony działa też rejestrator konsoli, ale jego zawartość nigdy nie jest odczytywana. Ustawienia i zgody dla stron zostają w pamięci rozszerzenia w Twojej przeglądarce.

## 8. Signing

Unlisted first (MILESTONES M6), listed later through the Developer Hub with the text above.

```sh
export AMO_JWT_ISSUER=user:12345:67   # AMO > Developer Hub > Manage API Keys
export AMO_JWT_SECRET=...
make sign-unlisted
```

- `extension-amo/sign.sh --check-env` runs first and exits 2 when either variable is missing, before any build, download or upload.
- It then builds `dist/gillie-amo.xpi` and `dist/gillie-amo-source.zip`, installs web-ext 10.9.0 from the committed `extension-amo/sign/package-lock.json` (npm 12.2.3, sha256-pinned, `npm ci --ignore-scripts`, empty npm configs, everything under the ignored `.tools/`), unpacks the xpi into a temp dir under `dist/`, and runs `web-ext sign --channel unlisted --upload-source-code dist/gillie-amo-source.zip`. The signed xpi lands in `dist/signed/`.
- The keys reach web-ext as `WEB_EXT_API_KEY` / `WEB_EXT_API_SECRET` in its environment, never on a command line.
- Bump `version` in `extension/manifest.json` before each upload; AMO rejects a version it has seen.
- `make sign-unlisted` runs `make amo-repro` first, so a source archive that does not rebuild the xpi is never uploaded.

**Signing from CI** (`.github/workflows/amo-sign.yml`, manual `workflow_dispatch`). Before the first run, in the GitHub repo settings:
- create the environment `amo`, add yourself as a required reviewer, and limit its deployment branches to `main`;
- add `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` as **environment secrets of `amo`**, never as repository secrets: a repository secret can be read by any workflow on any branch a collaborator pushes. Without this setup GitHub creates an unprotected `amo` environment on first use.

## 9. Checked so far

- `make xpi-amo` twice: same sha256. `make amo-repro`: the build from the unpacked source archive gives the same sha256; an ignored `extension/.notes.swp` and `.DS_Store` stay out of the xpi; a tampered xpi fails the check. `cargo check --locked --offline --release` passes in the unpacked archive.
- `make amo-lint-amo`: 0 errors, 9 warnings, 0 notices, all explained in section 3 and pinned in `tools/amo-lint/expected-amo.txt`; with one entry removed from that list the run exits 1.
- `tests/e2e/amo.test.mjs` (part of `make test-e2e` and `make test-e2e-firefox`) installs the built amo xpi itself: flavor `amo`, `userScripts` absent, `read_page`, `js_disabled` by default, and `computer screenshot` returns an image on 152+ or `unsupported` naming `captureTab` before that. Green on FireDragon, stock 162.0 and, run by hand with `GILLIE_FIREFOX`, 140.17.0esr (the `unsupported` path).
- The amo xpi on stock Firefox 140.17.0esr and 162.0 through the e2e harness (temporary install, real companion): it installs, the host connects, `tabs_context_mcp`, `navigate`, `read_page`, `get_page_text` work, `javascript_tool` returns `js_disabled` by default. `computer screenshot` works on 162; on 140 it failed with `browser.tabs.captureTab is not a function` before the feature detection (MV3 `captureTab` appears in 152; checked on 146, 151, 152, 153, 156). Since then `capture.js` returns `unsupported` there (`tests/js/gif.test.mjs`), confirmed on 140 by `tests/e2e/amo.test.mjs`. 140 ESR is not pinned in `tools/fetch-firefox.mjs`, so CI runs only 162.
- `make sign-unlisted` without keys exits 2 and does nothing; with dummy keys inside a network-less namespace the whole chain up to web-ext's upload runs. It has never been run with real keys.

## 10. Open before upload

- **Hard precondition:** push the commit the xpi is built from to https://github.com/SzymonSow/gillie and tag it (`v<version>`) before `make sign-unlisted`, so the homepage, the listing and the reviewer notes point at the companion code that was submitted. The source archive carries the companion source either way.
- The AMO API keys and the first `make sign-unlisted` run (the owner's).
- Firefox 140 (known, cosmetic): `navigate` reports "Navigated to about:blank" although the tab loaded the URL; 162 reports the URL.
- The `javascript_tool` description in `tools.json` still says the `userScripts` permission bypasses a strict CSP; in this flavor the `csp_blocked` message says the build cannot bypass it. Changing the description changes `tools_hash` for every flavor, so it is left as is.
- Resolved in M6: captureTab feature detection, `unlimitedStorage` removed from the manifest, the hello frame reports `flavor: "amo"`.
