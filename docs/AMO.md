# Gillie on addons.mozilla.org

Everything needed to submit the `amo` flavor: the build, the source archive, the reviewer notes, the permission and data-collection rationale, the listing text in English and Polish, and signing.

## 1. The amo flavor

| | |
|---|---|
| Build | `make xpi-amo` → `dist/gillie-amo.xpi` (the file name is the `id` in `product.json`) |
| Lint | `make amo-lint-amo` → addons-linter 10.17.0, full report in `dist/amo-lint-amo.json` |
| Source archive | `make source-zip` → `dist/gillie-amo-source.zip` |
| Reproducibility check | `make amo-repro`: rebuilds the xpi from the unpacked source archive and compares sha256 |
| Unlisted signing | `make sign-unlisted` (section 8); optional, not used for the first listed submission |
| Script | `extension-amo/build.mjs`; signing `extension-amo/sign.sh` with web-ext pinned in `extension-amo/sign/` |

The xpi holds the files of `extension/` that git tracks or would track (`git ls-files -co --exclude-standard`, the same list the source archive takes, so an ignored editor or OS file never ships), byte for byte, except `manifest.json`, where the build changes three things:
- `browser_specific_settings.gecko.strict_min_version` is set to `"153.0"` (ESR 153, the current ESR; ESR 140 stopped getting updates with 140.17.0). That is the same floor as `extension/`, set explicitly so a later bump of the development build does not move the AMO one.
- `browser_specific_settings.gecko.data_collection_permissions` is set to `{"required": ["websiteContent", "browsingActivity", "websiteActivity"]}` (section 5).
- `userScripts` is removed from `optional_permissions` (AMO policy reserves it for user-script managers). The key goes away when nothing else is left in it.

The build refuses a manifest with `experiment_apis`; the trusted flavor (`make xpi-trusted`) is never uploaded.

**Reproducible.** Files are zipped in sorted order with no directory entries, no extra fields, mode 0644 (0755 if executable) and a fixed mtime of 2026-01-01 00:00 UTC (`SOURCE_DATE_EPOCH` overrides it). Two builds of the same tree give the same sha256, and so does a build from the unpacked source archive. `make amo-repro` checks the second claim (unpack into a temp dir under `dist/`, rebuild there, compare); `make sign-unlisted` and the CI `amo` job run it before anything is uploaded.

**Every supported Firefox has the full tool set.** Each API the build calls exists in 153, including MV3 `tabs.captureTab`, which first appears in 152 (measured on stock Firefox, section 9). The one feature-detected call is `userScripts.execute`: it is reached only after `browser.userScripts?.execute` and `permissions.contains` both pass, so in this flavor it is dead code.

## 2. Source submission (build instructions)

AMO asks for sources when a file is generated. Here only `extension/vendor/pw-roleutils.js` is generated (see below); nothing is minified, bundled or transpiled. Upload `dist/gillie-amo-source.zip` with every version. It holds `extension/`, `extension-amo/`, `tools/vendor.mjs`, `tools/amo-lint.sh`, `tools/amo-lint/`, `Makefile`, `product.json`, `LICENSE`, `README.md` and this file, and the native companion's source too (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `src/`, and `tests/mcp_end_to_end.rs`, which `Cargo.toml` names), so the reviewer can build the native app the add-on talks to without anything else.

Requirements: Linux or macOS, Node.js 26 (any version with `node:module` `stripTypeScriptTypes`), Info-ZIP `zip`, GNU make. No npm packages are needed for the build. For the companion: rustup (it installs Rust 1.100.1 from `rust-toolchain.toml`).

```sh
unzip gillie-amo-source.zip -d gillie && cd gillie
node tools/vendor.mjs --check   # downloads the pinned upstream files, checks their sha256, regenerates extension/vendor/ in memory and compares it with the files in the archive
make xpi-amo                    # writes dist/gillie-amo.xpi
sha256sum dist/gillie-amo.xpi   # equals the sha256 of dist/gillie-amo.xpi as uploaded through the Developer Hub (section 3.1)
make amo-lint-amo               # optional: the same linter run as ours (downloads a sha256-pinned npm into .tools/)
cargo build --release --locked  # the companion: target/release/gillie (section 3, "Test it")
```

`tools/vendor.mjs` is the vendoring script; its header lists every route, and `extension/vendor/NOTICE` lists every upstream URL, its sha256, and each modification:
- `pw-roleutils.js` is **first-party code derived from Playwright**, not a library copy, and is submitted for review as our own code (policy 4.8 on unmodified library releases does not apply to it). Source: Playwright v1.65.2 (Apache-2.0) `packages/injected/src/roleUtils.ts`, `packages/injected/src/domUtils.ts` and `packages/isomorphic/cssTokenizer.ts`, from `https://raw.githubusercontent.com/microsoft/playwright/v1.65.2/…`. Transformations, all done by `tools/vendor.mjs`: TypeScript types erased (`node:module` `stripTypeScriptTypes`); ES imports and exports replaced by one scoped IIFE per module in a single classic script; every `.shadowRoot` read replaced by `(e.openOrClosedShadowRoot ?? e.shadowRoot)` and every `.assignedSlot` read by a one-line `__assignedSlot(e)` helper, so closed shadow roots are walked; in the AccName embedded-control step a field that `ffa.ax.sensitive()` redacts contributes an empty string.
- `Readability.js`, `Readability-readerable.js`: Mozilla Readability 0.6.0 (Apache-2.0) release files, byte-identical. Together with `gifenc.js` below, these are the unmodified third-party libraries.
- `gifenc.js`: gifenc 1.0.3 (MIT) release file `https://raw.githubusercontent.com/mattdesl/gifenc/v1.0.3/dist/gifenc.js` (the same bytes as `dist/gifenc.js` in the npm package `gifenc@1.0.3`), byte-identical. Upstream ships no classic-script build, so the manifest loads this CommonJS build as a background script right after our own `background/gifenc-shim.js`, which only supplies the global `exports` object it fills.

## 3. Notes to reviewer (paste into the submission form)

AMO's field takes plain text (no Markdown) and at most 3000 characters, which `tests/js/amo_texts.test.mjs` checks. The details the notes point to are in section 3.1 and the rest of this file, which ships in the source archive.

> Gillie lets a local AI agent (e.g. Claude Code, via MCP) drive Firefox: tabs, accessibility tree, clicks, typing, forms, screenshots, console/network log, GIFs.
>
> Native messaging. The add-on talks only to its companion gillie (Rust, MIT; source attached), which relays tool calls from any local process running "gillie mcp", normally the MCP client. The add-on sends nothing elsewhere (no own requests, remote code or analytics); what the agent reads goes on to the MCP client and its model provider.
>
> Test it (Linux; needs rustup, a C linker, non-Snap Firefox): cargo build --release --locked, target/release/gillie install --no-claude, install the xpi, target/release/gillie doctor lists the browser. No AI needed: npx @modelcontextprotocol/inspector target/release/gillie mcp, then tabs_context_mcp {"createIfEmpty":true}, navigate, read_page, computer {"action":"screenshot"}.
>
> Consent. The agent works only in its tab group "Gillie·xxxx": tabs it opened, their pop-ups, tabs the user shares or drags in. A new site asks first (once/always/deny). Fields marked as password, one-time-code or card, and file_upload, ask every time; their values are left out of page text and form readouts. upload_image and GIF drops follow the site grant. Popup modes that skip prompts are opt-in. A console recorder registered per agent-tab host (any port, all frames; file:///* for a file: tab) also runs in the user's tabs and iframes of that host; only agent tabs are read.
>
> javascript_tool is off until the user ticks popup > Advanced > JavaScript (js_disabled, nothing injected). Then it runs the agent's JS string in an approved agent tab (executeScript, MAIN world; page CSP applies, no extension privileges). background/tools.js has three dynamic-code constructs: Function (DANGEROUS_EVAL) only syntax-checks, never called; the AsyncFunction constructor (from an async arrow, not flagged) runs most code; indirect eval (DANGEROUS_EVAL) runs plain scripts. It is outside the protected-field rules: it can read or set password, OTP and card values and document.cookie. Its result redaction only matches key names and token shapes, and can be turned off. The model writes the strings, and page content it reads (prompt injection) can steer them; the add-on's code never changes.
>
> content/main_hook.js, injected into agent frames only, replaces alert/confirm/prompt (no native dialog; handle_dialog's policy answers, else undefined/false/null), wraps addEventListener to track beforeunload, and logs CSP violations. Both keep the original toString and stay until navigation, even if the tab leaves the group.
>
> Test hook. test_config (auto-approved hosts, even protected and file_upload prompts) works only in a development (temporary) install; our companion sends it only with GILLIE_TEST_SECRET, a non-real HOME and a 0600 file (§3.1).
>
> Build. make xpi-amo in the archive rebuilds the uploaded xpi byte for byte (same sha256; AMO's signed copy adds META-INF/). Details: docs/AMO.md §2-6.

### 3.1 Details for the reviewer

**Console buffer.** The manifest declares no content scripts; the page agent is injected on demand into agent tabs only. One script runs beyond them: while an agent tab is open on a site, a small console buffer (`content/console_buffer.js`) is registered with `scripting.registerContentScripts` for that site (`http(s)://host/*`, any port, or `file:///*` for local files), MAIN world, `document_start`, all frames, so console output from the first moment of a page load is not lost; it is registered before the agent tab's navigation to that host starts. Registration works per host, not per tab, so while that agent tab is open the buffer also runs in the user's own tabs of that host on any port, in iframes of that host inside any other site, and (while an agent tab shows a `file:` URL) in every local file the user opens: it wraps `console.log/info/warn/error/debug` (pass-through, original `toString`; logged objects are serialised with `JSON.stringify`, which may call the page's own getters and `toJSON`), records `error` and `unhandledrejection` events, and keeps up to 1000 entries in a page-visible `window.__ffa` object. Nothing is ever read from those tabs: entries are drained only from agent tabs, by tab id, and only those logged after the tab joined the agent group; the registration is removed when no agent tab is left on that origin. Network capture is filtered by the agent tab's id.

**content/main_hook.js** is injected with `executeScript` into each agent frame, never registered per origin. It replaces `window.alert/confirm/prompt` (the originals are never called, so no native dialog appears in that frame) and answers each one from the policy `handle_dialog` set, else alert `undefined`, confirm `false`, prompt `null`; it wraps `EventTarget.prototype.addEventListener` to remember `beforeunload` handlers, which the agent can remove to leave a page; and it adds a `securitypolicyviolation` listener that puts CSP violations into the console log. Both wrappers override `toString` to return the original function's source, only so that pages relying on it do not break. The hook is never removed: a tab that leaves the group, or a shared user tab after its session ends, keeps it until its next navigation.

**Test hook.** The add-on itself checks only two things: `test_config` (`background/main.js`, `applyTestConfig`) is honoured only when `management.getSelf().installType` is `development`, which a temporary install is, and only with the exact schema `{auto_approve: [hostnames], approval_timeout_ms, ax_probe}`. An `auto_approve` host stands in for the user answering "once", so it also passes the prompts that otherwise always ask (protected fields, `file_upload`); it never overrides a deny or the allowed list. In a development install the test tools `__noop` and, with `ax_probe`, `_ax_probe` are reachable too, by name only: `gillie mcp` leaves them out of `tools/list`, and elsewhere they return `unsupported`. The other gates are in our companion, not the add-on: it sends `test_config` only on Unix, only when `GILLIE_TEST_CONFIG` names a regular 0600 file owned by the user, under a `HOME` that differs from the passwd home, whose `run_secret` matches `GILLIE_TEST_SECRET` (`src/host.rs`, `read_test_config`). The e2e harness (`tests/e2e/harness.mjs`) sets all of that up; a normal (signed) install ignores it.

**Linter warnings** (0 errors; the list is pinned in `tools/amo-lint/expected-amo.txt` and `make amo-lint-amo` fails on any other): `DANGEROUS_EVAL` ×2 in `background/tools.js` (`javascript_tool`, section 6): a `Function` call that only syntax-checks a script candidate and never runs it, and the indirect `eval` that runs that script. The third construct there, `new AF(src)` with `AF = (async () => {}).constructor`, runs most `javascript_tool` code and is not flagged, because the linter does not recognise a constructor taken from a function; `UNSAFE_VAR_ASSIGNMENT` ×2 in `vendor/Readability.js` (Mozilla's own Readability, unmodified; it sets `innerHTML` on a detached document it created itself).

**Sources.** Nothing is minified, bundled or transpiled. `vendor/pw-roleutils.js` is our own code derived from Playwright v1.65.2 source (Apache-2.0), please review it as first-party code (section 2). `vendor/Readability.js` and `vendor/Readability-readerable.js` are the Mozilla Readability 0.6.0 release files, unmodified. `vendor/gifenc.js` is the gifenc 1.0.3 release file `dist/gifenc.js`, unmodified, sha256 `ab1ff6a05a05ddb85f642ae4c3f96d9e69e56fcfc472982172b088344e0fdb59`; it is a CommonJS build, so our `background/gifenc-shim.js`, loaded just before it, supplies the `exports` object it fills. `node tools/vendor.mjs --check` verifies every vendored file against its pinned upstream sha256.

**Reproducibility.** `dist/gillie-amo.xpi` is the file uploaded through the Developer Hub. `make xpi-amo` in the unpacked source archive gives the same bytes (`make amo-repro` checks exactly that). AMO serves a signed copy, which adds `META-INF/` signature files; unpacked, it differs from the rebuild only there (`diff -r` with `META-INF/` excluded).

## 4. Permissions

| Permission | Why |
|---|---|
| `nativeMessaging` | The only channel to the local `gillie` companion, which relays the MCP client's tool calls. Without it the add-on does nothing. The companion's native-messaging manifest allows only this add-on's id. |
| `<all_urls>` (host) | `tabs.captureTab` requires the literal `<all_urls>`, and the agent works on whatever site the user asks for. Per-site consent is our own approval window, not a host grant. |
| `scripting` | Injects the page agent (accessibility tree, input, forms) into agent tabs on demand, and the opt-in `javascript_tool`. One MAIN-world console buffer (`document_start`, all frames) is registered for the origins of currently open agent tabs; it also runs in the user's tabs of those origins, where it only buffers and is never read (section 3.1, "Console buffer"). |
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
- `websiteContent`: page text, the accessibility tree, form values (values of fields marked as password, one-time-code or card-number/CVC/expiry fields left out), screenshots, console messages, and `javascript_tool` results of agent tabs.
- `browsingActivity`: URLs and titles of agent tabs, and navigations in them.
- `websiteActivity`: actions on pages (clicks, typing, form input, scrolling) and the network requests of agent tabs.

Not collected: no telemetry, analytics, crash reports or tracking identifiers; nothing from tabs outside the agent's tab group (tabs it opened, pop-ups they open, and tabs the user shares or drags into the group); no data sent to the developer. On connecting, the add-on sends the companion a hello frame: a random per-profile `instanceId`, the extension version and flavor, the browser's name, version and Gecko version, the install type, the user-set browser label, whether the JavaScript switch is on, and capability flags. The companion passes it on to the MCP client (`list_connected_browsers`, `select_browser`), so it reaches the model provider. This is browser and settings data of the kind Mozilla files under `technicalAndInteraction`; it is not declared because it is not usage telemetry: it goes only to the user's own agent, in the same required flow as the website data, so the agent can pick a browser and know which tools work. The same goes for the user's saved shortcut prompts, which `shortcuts_list` and `shortcuts_execute` hand to the agent. `personallyIdentifyingInfo`, `authenticationInfo` and `financialAndPaymentInfo` are not declared because Gillie has no feature that collects them as such: it never reads saved passwords, autofill entries or payment details from the browser's stores, and the browser's cookie jar is never read. What reaches the companion is website content, and a page may show a name, an email address, a username or a bank statement; Mozilla's `websiteContent` ("anything visible on a website") covers that. Field values are left out only for fields the page marks as password, one-time-code or card-number/CVC/expiry fields (`type=password` or those `autocomplete` tokens; an unmarked card or code field is read like any other), and only in page text, the accessibility tree and form readouts; screenshots and GIF recordings show the page as rendered. One route gets around that: when the user turns on `javascript_tool`, agent-written code in the page can read field values, non-HttpOnly `document.cookie` and web storage, and its result redaction is a best-effort pattern match (section 6). It is off by default and documented as such in the privacy policy. If the review asks for these categories, they go into `DATA_COLLECTION.required` in `extension-amo/build.mjs`.

**Privacy policy (listing text).**
> Gillie does not send any data to its developer and contains no analytics or telemetry. When you use it, the content of the tabs the AI agent opens or you share with it (page text, screenshots, URLs, console and network logs and, only if you turn it on, JavaScript results) goes to the Gillie companion program on your computer and from there to the AI agent you run, such as Claude Code. The agent sends what it reads to its AI model provider (for Claude, that is Anthropic) under that provider's terms. That content includes whatever personal details the page shows. Values of fields a page marks as password, one-time-code or payment-card fields are left out of page text and form readouts; screenshots and GIF recordings show the page as you see it. If you turn on JavaScript, the code the agent runs in a page can read whatever that page can, including such field values and the cookies the page can see, and its results are filtered only for common secret patterns. The agent also learns your browser's name and version, the label you gave this browser, which Gillie options are on, and a random ID of this browser profile, so it can tell browsers apart and know which tools work; shortcut prompts you save in Gillie are sent to the agent when it lists or runs them. Files you approve for an upload are sent to the website you upload them to; on a site you allowed, the agent can also drop its own screenshots or GIF recordings into the page, which sends them to that website. When the agent saves a screenshot or GIF recording to disk, the companion writes it to a temporary folder on your computer (on Windows %LOCALAPPDATA%\gillie, kept until `gillie uninstall`); a GIF can also go to your Downloads folder. The companion keeps a local log of tool names, result codes, timings and connections, without page content, covering the last 7 days on which it ran (on Linux in ~/.local/state/gillie/logs, on macOS in ~/Library/Logs/gillie, where you can delete it; on Windows `gillie uninstall` removes it). Nothing is read from your own tabs unless you share one or move it into the agent's tab group; while an agent tab is open on a site, a console recorder also runs in your other tabs of that site, and its contents are never read. Settings and site permissions are kept in your browser's extension storage; of them, only the browser label, the option switches and your shortcut prompts reach the agent, as described above. Questions and requests: https://github.com/SzymonSow/gillie/issues

## 6. javascript_tool in the AMO build

Decision (2026-12-09, confirmed 2026-12-10 for the listed submission): the AMO build **keeps** `javascript_tool`, opt-in and off by default.
- Off until the user ticks it in the popup, under Advanced > JavaScript (`jsEnabled` in `storage.local`; absent means off). The call returns `js_disabled` before anything is injected.
- Only agent tabs that passed the site approval (`execute_javascript` permission class); the user's own tabs are out of reach.
- Runs in the page's world through `scripting.executeScript({world: "MAIN"})`; the injected function compiles the string with the `AsyncFunction` constructor (`(async () => {}).constructor`, which the linter does not flag), or, when the string is a plain script, syntax-checks it with `Function` (never called) and runs it through indirect `(0, eval)` to get its completion value. The two `DANGEROUS_EVAL` warnings are that `Function` and that `eval`. A strict page CSP blocks all three (`csp_blocked`); the extension's own privileges are never exposed to the string.
- It is outside the protected-field rules: once enabled for an approved site, it can read and set password, one-time-code and card values, read non-HttpOnly `document.cookie` and web storage, and submit forms without the per-use prompt that `form_input` and typing get.
- Results are redacted by default, but only as a best-effort pattern match: values under secret-looking keys (`password`, `token`, `cookie`...) and strings shaped like a JWT or a 13-19 digit number. A bare password string or a cookie header string returned on its own passes through. The user can turn redaction off (popup, "Hide secrets in JavaScript results").
- The strings are written by the AI model the user chose and relayed over native messaging by whatever local process runs `gillie mcp`, normally the user's MCP client; page content the model read can steer them. The extension fetches nothing and its own code never changes, but a reviewer may still treat this as remotely generated code: if asked, remove the tool from the listed build (`extension-amo/build.mjs`) and keep it in the development and FireDragon builds.
- No `userScripts` path in this flavor, so the CSP bypass that FireDragon builds can offer is absent.

## 7. Listing text

Same in both languages: categories "Web Development" and "Tabs" (AMO allows up to 3; "Other" cannot be combined with any); no tags (AMO takes tags only from its fixed list, and none of the 42 at https://addons.mozilla.org/api/v5/addons/tags/ fits, checked 2026-12-10); license MIT; homepage https://github.com/SzymonSow/gillie; support site https://github.com/SzymonSow/gillie/issues, no support e-mail; contributions URL empty (AMO accepts only its own list of donation platforms and buycoffee.to is not on it; donations go through the popup link and the README); platforms: Firefox desktop only.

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
> - Every new site asks first: allow once, always, or deny. Fields marked as password, one-time-code or payment fields, and uploads of your files, always ask.
> - Pause Gillie or stop a single session from the toolbar.
> - Running JavaScript strings is off unless you turn it on.
>
> **Private by design.** No account, no analytics, no telemetry, nothing sent to the developer. Page content goes to the companion app on your computer and to the agent you run, which sends it to its AI model provider (Anthropic, for Claude).
>
> **Requirements.** The free, open-source Gillie companion app and an MCP client such as Claude Code. The companion installs with one command from its GitHub release (curl ... | sh on Linux and macOS, irm ... | iex in PowerShell on Windows), or from source with Rust's cargo. Linux is tested end to end; macOS and Windows are experimental: tested in CI, not yet end to end with Firefox. Setup: https://github.com/SzymonSow/gillie#installation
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
> - Każda nowa strona najpierw pyta: zezwól raz, zawsze albo odmów. Pola oznaczone jako pola haseł, kodów jednorazowych lub płatności oraz wysyłanie Twoich plików pytają zawsze.
> - Z paska narzędzi wstrzymasz Gillie albo zatrzymasz pojedynczą sesję.
> - Uruchamianie kodu JavaScript jest wyłączone, dopóki sam go nie włączysz.
>
> **Prywatność od początku.** Bez konta, bez analityki, bez telemetrii, nic nie trafia do autora. Treść stron trafia do aplikacji towarzyszącej na Twoim komputerze i do agenta, którego uruchamiasz, a on przesyła ją do swojego dostawcy modelu AI (w przypadku Claude: Anthropic).
>
> **Wymagania.** Darmowa aplikacja towarzysząca Gillie o otwartym kodzie oraz klient MCP, np. Claude Code. Aplikację instalujesz jednym poleceniem z wydania na GitHubie (curl ... | sh w Linuksie i macOS, irm ... | iex w PowerShellu w Windows) albo ze źródeł narzędziem cargo Rusta. Linux jest przetestowany w całości; wersje na macOS i Windows są eksperymentalne: przechodzą testy w CI, ale nie były jeszcze testowane w całości z Firefoksem. Instalacja: https://github.com/SzymonSow/gillie#installation
>
> Gillie to niezależny projekt open source, niezwiązany z Anthropic ani Mozillą. Claude jest znakiem towarowym Anthropic.

**Polityka prywatności:**
> Gillie nie wysyła żadnych danych do autora i nie zawiera analityki ani telemetrii. Podczas pracy treść kart, które otworzył agent AI albo które mu udostępniłeś (tekst strony, zrzuty ekranu, adresy, logi konsoli i sieci oraz, tylko jeśli to włączysz, wyniki JavaScriptu), trafia do programu Gillie na Twoim komputerze, a stamtąd do uruchomionego przez Ciebie agenta AI, np. Claude Code. Agent przesyła to, co odczyta, do swojego dostawcy modelu AI (w przypadku Claude jest to Anthropic) na zasadach tego dostawcy. Obejmuje to wszystkie dane osobowe widoczne na stronie. Wartości pól, które strona oznacza jako pola haseł, kodów jednorazowych lub kart płatniczych, są pomijane w tekście strony i odczytach formularzy; zrzuty ekranu i nagrania GIF pokazują stronę tak, jak ją widzisz. Jeśli włączysz JavaScript, kod uruchamiany przez agenta na stronie może odczytać to samo co ta strona, w tym wartości takich pól i widoczne dla niej ciasteczka, a jego wyniki są filtrowane tylko pod kątem typowych wzorców sekretów. Agent poznaje też nazwę i wersję Twojej przeglądarki, nadaną jej przez Ciebie etykietę, włączone opcje Gillie oraz losowy identyfikator tego profilu przeglądarki, żeby odróżniać przeglądarki od siebie i wiedzieć, które narzędzia działają; zapisane w Gillie skróty poleceń trafiają do agenta, gdy je wyświetla lub uruchamia. Pliki, na których wysłanie się zgodzisz, trafiają do strony, na którą je wysyłasz; agent może też wstawić własne zrzuty ekranu lub nagrania GIF do strony, na którą się zgodziłeś, co wysyła je do tej strony. Gdy agent zapisuje zrzut ekranu albo nagranie GIF na dysk, program Gillie zapisuje je w folderze tymczasowym na Twoim komputerze (w Windows %LOCALAPPDATA%\gillie, aż do `gillie uninstall`); GIF może też trafić do folderu Pobrane. Program Gillie prowadzi lokalny dziennik z nazwami narzędzi, kodami wyników, czasami i połączeniami, bez treści stron, obejmujący 7 ostatnich dni, w których działał (w Linuksie w ~/.local/state/gillie/logs, w macOS w ~/Library/Logs/gillie, skąd możesz go usunąć; w Windows usuwa go `gillie uninstall`). Z Twoich własnych kart nic nie jest odczytywane, chyba że którąś udostępnisz albo przeniesiesz do grupy kart agenta; gdy karta agenta jest otwarta na danej stronie, w Twoich pozostałych kartach tej strony działa też rejestrator konsoli, ale jego zawartość nigdy nie jest odczytywana. Ustawienia i zgody dla stron są przechowywane w pamięci rozszerzenia w Twojej przeglądarce; z nich do agenta trafiają tylko etykieta przeglądarki, przełączniki opcji i Twoje skróty poleceń, jak opisano wyżej. Pytania i prośby: https://github.com/SzymonSow/gillie/issues

### Submission form: field by field

The first version goes straight to a listed version through the Developer Hub web form; no API keys are involved. Build the files from the tagged commit first: `make xpi-amo source-zip amo-repro`, and check that the `release` workflow has published that tag's GitHub Release (the listing's Requirements point to its installer). Upload `dist/gillie-amo.xpi` and `dist/gillie-amo-source.zip`, not the older `dist/ff-agent-*` files from before the rename. Copy quoted text from the rendered page on GitHub, which drops the `> ` markers.

| Form field | Value |
|---|---|
| Submit a New Add-on → where to host | "On this site" (listed) |
| Upload | `dist/gillie-amo.xpi`; compatible platform: Firefox desktop only (untick Android) |
| Source code | "Yes", then `dist/gillie-amo-source.zip` |
| Name | Gillie (from the manifest) |
| Add-on URL (slug) | `gillie` |
| Summary | section 7, English summary |
| Description | section 7, English description |
| Experimental / requires payment | both unticked |
| Categories | Web Development, Tabs |
| Support e-mail | empty |
| Support website | https://github.com/SzymonSow/gillie/issues |
| License | MIT |
| Privacy policy | ticked; section 5, "Privacy policy (listing text)" |
| Notes to reviewer | section 3, the quoted block (≤ 3000 characters) |

After the submission, on Edit Product Page:
- Homepage: https://github.com/SzymonSow/gillie; contributions URL: empty; tags: none.
- Switch the locale to Polski and paste the Polish name, summary, description and privacy policy from section 7.
- Screenshots: upload these four from `docs/screenshots/amo/` in this order (1280×800 PNG each), with the caption in each locale:

  | File | Caption (English) | Podpis (Polski) |
  |---|---|---|
  | `1-approve-new-site.png` | Every new site asks first: allow once, always, or deny. | Każda nowa strona najpierw pyta: zezwól raz, zawsze albo odmów. |
  | `2-protected-password-field.png` | Fields marked as password, one-time-code or payment fields, and uploads of your files, always ask. | Pola oznaczone jako pola haseł, kodów jednorazowych lub płatności oraz wysyłanie Twoich plików pytają zawsze. |
  | `3-toolbar-popup.png` | Pause Gillie or stop a session from the toolbar, and see the sites you allowed. | Z paska narzędzi wstrzymasz Gillie albo zatrzymasz sesję i zobaczysz strony, na które się zgodziłeś. |
  | `4-read-page.png` | The agent reads the page as an accessibility tree; password values are left out. | Agent czyta stronę jako drzewo dostępności; wartości pól haseł są pomijane. |

  Each shows the real add-on UI rendered by the e2e harness (isolated headless Firefox, real companion, a local demo page served as `http://shop.test`), placed next to the agent's tab on a plain 1280×800 stage. The images carry no burned-in text, so the caption in each locale is the only headline; the `read_page` panel leaves out the result's header line.

## 8. Signing

**Optional; not used for the first listed submission**, which goes through the Developer Hub form (section 7). This path signs an unlisted version through the AMO API, for example a build to test before a listed update, and needs API keys. `sign.sh` sends no reviewer notes (`web-ext sign` without `--amo-metadata`); add them in the Developer Hub if it is ever used.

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
- `make amo-lint-amo`: 0 errors, 4 warnings, 0 notices, all explained in section 3.1 and pinned in `tools/amo-lint/expected-amo.txt`; with one entry removed from that list the run exits 1.
- `tests/e2e/amo.test.mjs` (part of `make test-e2e` and `make test-e2e-firefox`) installs the built amo xpi itself: flavor `amo`, `userScripts` absent, `read_page`, `js_disabled` by default, and `computer screenshot` returns an image. Green on FireDragon (before 1ec12de) and on stock 162.0 at 477ec67 (`make test-e2e-firefox`, 0 failures; the skips are the dev-only checks a release build refuses). Re-run both on the tagged commit if code changes before it.
- `make test-install-script` is green locally on Linux (both scripts against a local copy of a release); the `release` workflow builds and smoke-tests on every OS and ran green on GitHub at 3307ec1 (publishing has not run: no tag yet).
- `tests/js/amo_texts.test.mjs`: reviewer notes 2993 of 3000 characters (counted with CRLF), summaries 214 (EN) and 248 (PL) of 250. Any edit to section 3 must be offset by an equal cut.
- The amo xpi on stock Firefox 162.0 through the e2e harness (temporary install, real companion): it installs, the host connects, `tabs_context_mcp`, `navigate`, `read_page`, `get_page_text` and `computer screenshot` work, `javascript_tool` returns `js_disabled` by default. MV3 `tabs.captureTab` first appears in 152 (with the earlier 140 floor, 140.17.0esr failed with `browser.tabs.captureTab is not a function`; checked on 140, 146, 151, 152, 153, 156), one reason the floor is now 153.
- `make sign-unlisted` without keys exits 2 and does nothing; with dummy keys inside a network-less namespace the whole chain up to web-ext's upload runs. It has never been run with real keys.

## 10. Open before upload

- Push the tag `v0.1.0` (the version in both `extension/manifest.json` and `Cargo.toml`; the `release` workflow refuses a tag that differs from `Cargo.toml`) on the commit the uploaded xpi is built from, once the `ci` and `release` workflows are green on that commit. Wait until the `release` workflow has published the GitHub Release, then run the one-line installer once: the listing's Requirements, README step 1 and docs/INSTALL.md all point to `releases/latest/download/`, which returns 404 until then. No tag or release exists yet. The source archive carries the companion source either way.
- The owner's AMO account: two-factor authentication on, a display name set and the Developer Agreement accepted in the Developer Hub; then the form above.
- Resolved in M6: the minimum raised to 153 (current ESR), so `captureTab` is always there; `unlimitedStorage` removed from the manifest; the hello frame reports `flavor: "amo"`; `vendor/gifenc.js` shipped byte-identical to the upstream release; the popup says "Not connected" without the companion; reviewer notes cut to AMO's 3000-character limit (`tests/js/amo_texts.test.mjs`); listing screenshots at 1280×800 in `docs/screenshots/amo/` (section 7, after the form table); `javascript_tool`'s description no longer mentions `userScripts` (its CSP sentence holds for every flavor); ready-made companion binaries, `SHA256SUMS` and provenance attestations with one-line install scripts (`.github/workflows/release.yml`, `install.sh`, `install.ps1`); agent guidance in `extension/tools.json` (server `instructions`, tool descriptions), with `__noop` and `_ax_probe` left out of `tools/list` by `gillie mcp`.
- Done after approval (2026-12-13): the listing is public as `gillie`, version 0.1.0, https://addons.mozilla.org/firefox/addon/gillie/. README status note and step 3 point to it (build lines under "Build it yourself"), docs/INSTALL.md step 3 drops its fallback, and the AMO and release badges are enabled in the README.
