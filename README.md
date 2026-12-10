<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
    <img src="assets/brand/logo.svg" alt="Gillie" width="320">
  </picture>
</p>

<p align="center"><b>Let your AI coding agent work in your real Firefox, in its own tab group and only with your approval.</b></p>

<p align="center">
  <a href="https://github.com/SzymonSow/gillie/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/SzymonSow/gillie/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="#status"><img alt="Status: pre-release" src="https://img.shields.io/badge/status-pre--release-orange"></a>
  <a href="#compatibility"><img alt="Firefox 153+" src="https://img.shields.io/badge/Firefox-153%2B-FF7139?logo=firefoxbrowser&logoColor=white"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP stdio server" src="https://img.shields.io/badge/MCP-stdio%20server-8A2BE2"></a>
  <a href="#development"><img alt="Rust edition 2024" src="https://img.shields.io/badge/Rust-edition%202024-B7410E?logo=rust&logoColor=white"></a>
  <a href="#installation"><img alt="Platforms: Linux, macOS, Windows" src="https://img.shields.io/badge/platforms-Linux%20%7C%20macOS%20%7C%20Windows-lightgrey"></a>
  <a href="https://buycoffee.to/clayy"><img alt="Buy me a coffee on buycoffee.to" src="https://img.shields.io/badge/%E2%98%95%20buy%20me%20a%20coffee-buycoffee.to-009052"></a>
</p>

<!--
Badges to enable later (paste into the row above):

After the first GitHub release:
  <a href="https://github.com/SzymonSow/gillie/releases"><img alt="Release" src="https://img.shields.io/github/v/release/SzymonSow/gillie"></a>

After the AMO listing is live (replace <slug> with the listing slug):
  <a href="https://addons.mozilla.org/firefox/addon/<slug>/"><img alt="AMO version" src="https://img.shields.io/amo/v/<slug>"></a>
  <a href="https://addons.mozilla.org/firefox/addon/<slug>/"><img alt="AMO users" src="https://img.shields.io/amo/users/<slug>"></a>
-->

---

A *gillie* is a Scottish guide who leads guests across someone else's estate, with the owner's permission. Gillie does the same for an AI agent in your browser.

Gillie is a Firefox add-on with a small native companion. Together they let [Claude Code](https://claude.com/claude-code), or any other MCP client, use the browser you already have: your everyday profile, where you are logged in. The agent works in its own orange `Gillie·` tab group, never takes focus, and acts on a site only after you approve it.

<a id="status"></a>

> [!NOTE]
> **Status: pre-release.** Every planned feature is built. Linux is tested end to end; the companion passes its unit tests on macOS and Windows in CI, but those systems, Flatpak and Snap are not tested end to end yet. Still to do: the first listing on [addons.mozilla.org](https://addons.mozilla.org) (AMO). Gillie is **not on AMO yet**. Until it is, you build the add-on from source as described [below](#3-the-add-on). Progress: [docs/MILESTONES.md](docs/MILESTONES.md).

## Contents

- [What it does](#what-it-does)
- [Screenshots](#screenshots)
- [How it works](#how-it-works)
- [Compatibility](#compatibility)
- [Installation](#installation)
- [Connect your MCP client](#connect-your-mcp-client)
- [Usage](#usage)
- [Tools](#tools)
- [Your browser, your rules](#your-browser-your-rules)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Support](#support) · [License](#license)

## What it does

- **Reads pages like a screen reader.** Gillie reads the accessibility tree and gives every element a stable reference such as `ref_12`. The agent clicks and types on real elements instead of guessing pixels. Screenshots are available when it needs to see the page.
- **Uses the Claude in Chrome tool set.** Tool names, parameters and output text follow Claude in Chrome, so existing skills and habits carry over. Of its 23 tools, 17 behave the same and 6 work with limits ([details](docs/TOOLS.md)). Gillie adds `wait_for` and `handle_dialog`.
- **Stays out of your way.** The agent opens background tabs in its own group, closes them when it is done, and never touches your other tabs.
- **Asks before it acts.** Each site needs your approval, and password and payment fields ask every time. See [Your browser, your rules](#your-browser-your-rules).

## Screenshots

<table>
  <tr>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/approve-thumb-dark.png"><img src="docs/screenshots/approve-thumb-light.png" alt="Gillie approval window: the agent wants to click, with a thumbnail of the target" width="260"></picture><br><sub>Approval before a click, with a thumbnail of the target</sub></td>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/approve-protected-dark.png"><img src="docs/screenshots/approve-protected-light.png" alt="Gillie approval window for a password field" width="260"></picture><br><sub>Password fields ask every time</sub></td>
    <td align="center" valign="top"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/popup-sessions-dark.png"><img src="docs/screenshots/popup-sessions-light.png" alt="Gillie toolbar popup with sessions, Pause and Stop, permission mode and per-site decisions" width="260"></picture><br><sub>Toolbar popup: sessions, Pause/Stop, per-site decisions</sub></td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
    A["AI agent<br/>(MCP client)"] -- "MCP over stdio" --> C
    subgraph C["gillie companion (Rust)"]
        direction TB
        M["gillie mcp"] -- "local socket" --> H["native host"]
    end
    C -- "native messaging" --> E["Gillie add-on"]
    E --> P{"Approved<br/>for this site?"}
    P -- "yes" --> T["Page in the<br/>Gillie· tab group"]
    P -- "no" --> D["Denied"]
```

The companion is one Rust binary named `gillie`. It serves MCP to the agent and relays calls to the add-on, and it holds no browser logic of its own. All browser work happens inside the add-on: the accessibility tree, input, screenshots, console and network logs, GIF recording and approvals.

The local socket is a Unix socket on Linux and macOS. On Windows it is a loopback TCP connection that accepts only processes of your own user and needs the per-instance token. Only the add-on with the ID `gillie@gillie` may start the native host. More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Compatibility

| Browser | Status |
|---|---|
| Firefox 153 or newer (ESR 153 included) | Full tool set. The end-to-end suite passes on Firefox 162.0. Input is synthetic, see the note below. |
| FireDragon | The development browser. The end-to-end suite passes. Trusted input needs the `make xpi-trusted` build and `extensions.experiments.enabled=true` in `about:config` (FireDragon and other builds that allow unsigned add-ons only). |
| LibreWolf, Waterfox | Supported. On Linux, `gillie install` also writes the manifest into `~/.librewolf` and `~/.waterfox` if they exist. If you install one of them later, run `gillie install` again. Not covered by automated tests. |
| Firefox as Flatpak or Snap | Works through the WebExtensions portal, with extra steps for Flatpak. Not covered by automated tests. See [docs/INSTALL.md](docs/INSTALL.md#per-os-notes). |
| Firefox for Android | Not supported. Android has no native messaging. |

**Synthetic input:** on stock Firefox, `computer` sends synthetic events. Pages that check for trusted events, CSS `:hover`, popups and clipboard access do not react to them. When that happens, the result says `[effect: none]` and the agent can switch to `form_input` or the Enter key.

| OS | Companion |
|---|---|
| Linux | Built and tested end to end. |
| macOS, Windows | Built and unit-tested in CI (`cargo test` on macos-15 and windows-2025), and the install paths are implemented. Not yet tested end to end with Firefox on these systems. |

## Installation

Gillie needs two parts, and they only work together: the **companion** (`gillie`), which your MCP client talks to, and the **add-on**, which does the work in Firefox. Install the companion first, then the add-on, then restart your MCP client. The full guide, with per-OS notes, is [docs/INSTALL.md](docs/INSTALL.md).

### 1. The companion

Linux and macOS:

```sh
curl -fsSL https://github.com/SzymonSow/gillie/releases/latest/download/install.sh | sh
```

Windows, in PowerShell (a normal window, not an elevated one):

```powershell
irm https://github.com/SzymonSow/gillie/releases/latest/download/install.ps1 | iex
```

The script downloads the binary for your system from the latest [release](https://github.com/SzymonSow/gillie/releases), checks it against `SHA256SUMS`, refuses it on a mismatch, and runs `gillie install` (step 2). It needs no administrator rights. Run it again to upgrade. Options go to `gillie install`: `curl -fsSL <url> | sh -s -- --no-claude`, or in PowerShell set `$env:GILLIE_INSTALL_ARGS = "--no-claude"` first. To pick a release instead of the latest, set the variable after the pipe: `curl -fsSL <url> | GILLIE_VERSION=v0.1.0 sh`, or `$env:GILLIE_VERSION = "v0.1.0"` first in PowerShell.

The script does not put `gillie` on your `PATH`. For the `gillie doctor` and `gillie uninstall` commands below, use the binary path from the table in step 2, for example `~/.local/lib/gillie/gillie doctor`.

<details>
<summary><b>Verify it yourself, or build from source</b></summary>

The scripts' checksum check catches a broken or mismatched download. `SHA256SUMS` comes from the same release as the binary, so only `gh attestation verify` proves the file was built by this repository's release workflow.

**By hand:** download your binary (`gillie-linux-x86_64`, `gillie-linux-aarch64`, `gillie-macos-universal` or `gillie-windows-x86_64.exe`) and `SHA256SUMS` from the release page, then:

```sh
sha256sum -c SHA256SUMS --ignore-missing                      # macOS: shasum -a 256 -c SHA256SUMS --ignore-missing
gh attestation verify gillie-linux-x86_64 --repo SzymonSow/gillie   # proves this repo's release workflow built it
chmod +x gillie-linux-x86_64 && ./gillie-linux-x86_64 install
```

The Linux binaries are static and run on any distribution. The macOS and Windows binaries are not signed. A file downloaded in a browser gets a mark that makes Windows SmartScreen warn and macOS Gatekeeper block it; the scripts avoid that (`curl` sets no quarantine flag, and `install.ps1` runs `Unblock-File`). See the macOS note below for a browser download.

**From source:** install a stable Rust toolchain from <https://rustup.rs>, then:

```sh
cargo install --locked --git https://github.com/SzymonSow/gillie
gillie install
```

The binary goes to `~/.cargo/bin` (`%USERPROFILE%\.cargo\bin` on Windows). That copy only serves as the installer.

</details>

### 2. What `gillie install` does

The install script runs it for you. After a build from source, run it yourself:

```sh
gillie install
```

This command does three things, and you can run it again safely. Running it again also upgrades an existing install.

1. It copies the binary to a fixed location.
2. It writes the native-messaging manifest `gillie.json`, which only the add-on `gillie@gillie` may use.
3. It registers the MCP server with Claude Code: `claude mcp add --scope user gillie -- <binary> mcp`.

If `claude` is not on your `PATH`, or you pass `--no-claude`, it prints the command instead of running it. `gillie install --dry-run` shows what it would write and changes nothing.

| OS | Binary | Native-messaging manifest |
|---|---|---|
| Linux | `~/.local/lib/gillie/gillie` | `~/.mozilla/native-messaging-hosts/gillie.json` |
| macOS | `~/.local/lib/gillie/gillie` | `~/Library/Application Support/Mozilla/NativeMessagingHosts/gillie.json` |
| Windows | `%LOCALAPPDATA%\gillie\bin\<version>-<hash>\gillie.exe` | `%LOCALAPPDATA%\gillie\gillie.json`, registered under `HKCU\Software\Mozilla\NativeMessagingHosts\gillie` |

<details>
<summary><b>Linux: Flatpak and Snap Firefox</b></summary>

Firefox from your distribution, Mozilla's tarball or `.deb`, FireDragon, LibreWolf and Waterfox need nothing extra.

**Flatpak (`org.mozilla.firefox`), preferred route:** open `about:config`, set `widget.use-xdg-desktop-portal.native-messaging` to `1` and restart Firefox. When the add-on first connects, your desktop asks whether Firefox may start Gillie. Allow it.

**Flatpak without the portal:**

```sh
mkdir -p ~/.var/app/org.mozilla.firefox/.mozilla/native-messaging-hosts
cp ~/.mozilla/native-messaging-hosts/gillie.json ~/.var/app/org.mozilla.firefox/.mozilla/native-messaging-hosts/
flatpak override --user org.mozilla.firefox --filesystem=~/.local/lib/gillie:ro --filesystem=xdg-run/gillie:create
```

Restart Firefox. After each upgrade, run `gillie install` and then the `cp` line again.

With either route, `gillie doctor` still prints a Flatpak warning. You can ignore it once the add-on connects.

**Snap:** the snap uses the same portal. Allow the prompt when the add-on first connects. If the add-on cannot reach the companion, make sure `xdg-desktop-portal` is installed and up to date, then restart your session.

</details>

<details>
<summary><b>macOS</b></summary>

The install script and `cargo install` give a binary that Gatekeeper does not block. A binary downloaded in a browser carries the quarantine flag. Remove it before running `install`:

```sh
xattr -d com.apple.quarantine ./gillie-macos-universal
```

</details>

<details>
<summary><b>Windows</b></summary>

Run `gillie install` from a normal terminal, not an elevated one. Everything goes into your profile and `HKCU`, so no administrator rights are needed. Each upgrade goes into a new versioned folder.

Firefox from the Microsoft Store (MSIX) may not see the `HKCU` key. If the add-on cannot reach the companion, use the installer from mozilla.org.

</details>

### 3. The add-on

When Gillie is listed on AMO, you will install it from there. Until then, build it from a checkout. You need Node (26 is the tested version, no `npm install` needed), GNU `make` and Info-ZIP `zip`:

```sh
git clone https://github.com/SzymonSow/gillie
cd gillie
make xpi-amo    # dist/gillie-amo.xpi, for Firefox 153 and newer
make xpi        # dist/gillie.xpi, the development build for Firefox 153 and newer
```

- **Stock Firefox** only installs signed add-ons permanently. Load `dist/gillie-amo.xpi` as a temporary add-on: open `about:debugging`, choose *This Firefox*, then *Load Temporary Add-on*. Firefox removes temporary add-ons when it restarts.
- **FireDragon and other builds without signature enforcement** accept `dist/gillie.xpi` as a normal install.

### 4. Check it

Restart your MCP client, then run:

```sh
gillie doctor
```

It checks the manifest, the Claude Code registration and the binary, shows the log path, and lists connected browsers with their versions and capabilities. In Claude Code, the `list_connected_browsers` tool should show your browser.

### Uninstall

```sh
gillie uninstall
```

This removes the binary, the manifest, the registry key on Windows and the `claude mcp` entry. Running it again does no harm, though it reports that the `claude mcp` entry is already gone. On Windows it also deletes saved screenshots, GIFs and logs under `%LOCALAPPDATA%\gillie`, which Windows does not clear at logout. Then remove the add-on in `about:addons`. If you used the old `ff-agent` codename build, see [upgrading from ff-agent](docs/INSTALL.md#upgrading-from-the-ff-agent-codename-build).

## Connect your MCP client

**Claude Code:** `gillie install` registers the server for you. To do it by hand:

```sh
claude mcp add --scope user gillie -- ~/.local/lib/gillie/gillie mcp
```

Use the binary path for your OS from the table above. The tools appear in Claude Code as `mcp__gillie__<tool>`.

**Other MCP clients:** register a stdio server that runs the binary with the argument `mcp`. Many clients take a JSON entry shaped like this. Check your client's documentation for the exact file and keys:

```json
{
  "mcpServers": {
    "gillie": {
      "command": "/home/you/.local/lib/gillie/gillie",
      "args": ["mcp"]
    }
  }
}
```

## Usage

Ask your agent for a browser task in plain words. A few examples:

**"Open http://localhost:3000/signup, submit the form with an invalid email and tell me what error the page shows."**
The agent creates its tab group, opens a background tab and navigates. A small Firefox window titled *Gillie approval* asks you about `localhost`: *Allow once*, *Always allow on this site* or *Deny*. Approvals are per kind of action (navigate, read, click, type), so an *Always allow* for reading does not cover typing. The agent then reads the page through the accessibility tree, fills the field with `form_input`, clicks submit and reads the result. It can also check `read_console_messages` for errors.

**"Summarize the article in the tab I have open."**
The agent cannot see your own tabs. It calls `request_user_tab`, and Firefox shows a list of your tabs. The tab you click joins the agent's session. When the agent is done, `tabs_close_mcp` gives the tab back to you instead of closing it.

**"Log in to the staging admin with the test account and check the orders page."**
Password, one-time-code and card fields always ask for a fresh *Allow once*, even on a site you have allowed. An *Always allow* grant does not cover them.

**"Record a GIF of the checkout flow on staging."**
`gif_creator` captures a frame for each `computer` and `navigate` call and exports an animated GIF.

If you do not answer an approval window within 120 seconds, the request counts as denied. **Pause** in the toolbar popup stops all agents at once. **Stop** halts one session until the agent starts it again.

## Tools

These are the 25 tools, grouped by purpose. [docs/TOOLS.md](docs/TOOLS.md) documents the parameters, the output formats and the parity table.

| Tabs and session | |
|---|---|
| `tabs_context_mcp` | List the session's tabs. Start the tab group with `createIfEmpty`. |
| `tabs_create_mcp` | Open a background tab in the group. |
| `tabs_close_mcp` | Close a session tab, or give a shared tab back to you. |
| `request_user_tab` | Ask you to share one of your own tabs. |
| `list_connected_browsers` | List the Firefox browsers on this computer that have Gillie connected. |
| `select_browser` | Send this session's calls to one of those browsers. |
| `switch_browser` | Switch to another browser. You confirm in its toolbar popup. |

| Navigation and reading | |
|---|---|
| `navigate` | Load a URL, or go back or forward, and wait until the page has loaded. |
| `read_page` | Show the page as an accessibility outline with `ref_N` element references. |
| `find` | Find elements from a plain-language description. |
| `get_page_text` | Extract the page's readable text, with the main content first. |
| `wait_for` | Wait until text, an element or a condition appears, instead of polling. |

| Acting | |
|---|---|
| `computer` | Click, type, press keys, scroll, drag, hover and take screenshots. |
| `form_input` | Set text fields, selects, checkboxes and radio buttons directly. |
| `handle_dialog` | Choose how `alert`, `confirm` and `prompt` dialogs are answered. |
| `javascript_tool` | Run JavaScript in the page. Off until you enable it. |
| `browser_batch` | Run several tool calls on one tab in a single round trip. |
| `resize_window` | Resize the window that holds a session tab. |

| Observing, files and media | |
|---|---|
| `read_console_messages` | Console messages, uncaught errors and CSP violations. |
| `read_network_requests` | HTTP requests with their method and status. |
| `file_upload` | Put local files into a file input without opening the file picker. |
| `upload_image` | Upload a screenshot taken earlier in the session to the page. |
| `gif_creator` | Record the session's actions as an animated GIF. |
| `shortcuts_list`, `shortcuts_execute` | Use the prompt shortcuts saved in the Gillie popup. |

`gillie mcp` does not list two diagnostic tools, `__noop` and `_ax_probe`: the test harness calls them by name, and outside development installs they return `unsupported`.

## Your browser, your rules

| Guard | Behavior |
|---|---|
| Per-site approval | The default mode asks in a *Gillie approval* window before a new kind of action on a new site. For clicks, the window shows a thumbnail with the click point. |
| Approval modes | In the toolbar popup: *Ask for each new site* (default), *Only sites allowed below*, or *Skip permission prompts*. The skip mode still asks every time for password and payment fields. |
| Protected fields | Password, one-time-code and card fields, and every `file_upload`, need a fresh *Allow once*. Gillie re-checks focus before each key, so a page cannot move focus into a password field after you approve. |
| Embedded frames | A login or payment frame from another origin needs its own approval. |
| Tab isolation | The agent sees only tabs it opened and tabs you share with it. Private windows are never used. |
| Pause and Stop | In the toolbar popup. Both cancel calls already in progress. The toolbar badge shows the state. |
| Blocked sites | One domain per line in the popup. Subdomains are included. Firefox's restricted pages are always off limits. |
| JavaScript | `javascript_tool` is off by default. It runs only in approved agent tabs, and secrets in its results are hidden by default. |
| Redaction | Password, one-time-code and card values are hidden in `read_page` and `form_input` output. |

**What Gillie deliberately does not do:**

- It does not store or fill passwords for the agent.
- It does not give any standing permission for password, payment or one-time-code fields.
- It does not accept approvals answered in Claude Code unless you turn that on in the popup, and never for protected fields.
- It does not run on Android or in private windows.

**Privacy:** Gillie has no accounts, no server of its own, no telemetry and no analytics: the add-on talks only to the companion on your own computer. What the agent reads goes from there to your MCP client and on to its AI model provider (for Claude Code, Anthropic); see the [privacy policy](docs/AMO.md#5-data-collection-and-privacy). Only your user and the per-instance random token can reach the companion. On Linux and macOS the socket also lives in a folder that only your user can open.

## Troubleshooting

Start with `gillie doctor`. It prints `ok`, `warn` or `FAIL` for each part of the setup and shows the log path.

| OS | Logs |
|---|---|
| Linux | `~/.local/state/gillie/logs` (or `$XDG_STATE_HOME/gillie/logs`) |
| macOS | `~/Library/Logs/gillie` |
| Windows | `%LOCALAPPDATA%\gillie\logs` |

<details>
<summary><b><code>list_connected_browsers</code> is empty, or doctor shows no connected browser</b></summary>

- Check that the add-on is installed and enabled in `about:addons`. A temporary add-on disappears when Firefox restarts.
- Run `gillie install` again, then restart Firefox and your MCP client.
- Flatpak or Snap Firefox: the sandbox is the first suspect. See the Flatpak and Snap notes above.
- Windows with Firefox from the Microsoft Store: use the mozilla.org installer.

</details>

<details>
<summary><b>The Gillie tools do not show up in Claude Code</b></summary>

- `gillie doctor` reports whether the server is registered. If it is not, run the `claude mcp add` command from [Connect your MCP client](#connect-your-mcp-client).
- Restart the Claude Code session after you register it.

</details>

<details>
<summary><b>A call waits and then fails with "Permission denied"</b></summary>

- An approval window may be hidden behind other windows. Look for *Gillie approval*, or click the Gillie notification to bring it to the front.
- No answer within 120 seconds counts as *Deny*.
- Check that Gillie is not paused in the toolbar popup and that the site is not on your blocked list.

</details>

<details>
<summary><b>Clicks return <code>[effect: none]</code></b></summary>

Stock Firefox only allows synthetic input, and some pages ignore it. Ask the agent to use `form_input`, the Enter key or a `ref` from `read_page` instead of repeating the click.

</details>

<details>
<summary><b><code>javascript_tool</code> returns <code>js_disabled</code></b></summary>

Turn on *Allow Claude to run JavaScript in its tabs* in the toolbar popup. A strict Content Security Policy on a page can still block it.

</details>

## Development

Building and running the tests needs `~/.cargo/bin`, Node 26 and FireDragon at `/usr/lib/firedragon/firedragon`. There are no npm dependencies.

```sh
make test              # Rust (fmt, test, clippy), JS units, e2e and spikes on headless FireDragon
make test-e2e-firefox  # the e2e suite on a pinned stock Firefox, downloaded into .tools/
make parity            # parity report in tests/e2e/out/parity.md
make flake-gate N=20   # the e2e suite N times in a row
make xpi-amo           # dist/gillie-amo.xpi (AMO build, reproducible)
make amo-lint-amo      # addons-linter on the AMO build
make source-zip        # source archive for the AMO review
make amo-repro         # rebuild the AMO xpi from the source archive and compare sha256
```

To try the companion without an AI agent, run `npx @modelcontextprotocol/inspector target/release/gillie mcp` after `cargo build --release`, then call `tabs_context_mcp` with `{"createIfEmpty": true}`.

| Doc | Content |
|---|---|
| [docs/INSTALL.md](docs/INSTALL.md) | Install per OS, Flatpak and Snap, uninstall |
| [docs/TOOLS.md](docs/TOOLS.md) | Tool reference and the Claude in Chrome parity table |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, IPC, protocol, security model |
| [docs/AMO.md](docs/AMO.md) | AMO build, permissions, privacy policy, signing |
| [docs/TEST-PLAN.md](docs/TEST-PLAN.md) | Rust, JS and headless end-to-end tests |
| [docs/MILESTONES.md](docs/MILESTONES.md) | Roadmap: M0 to M6, each with acceptance tests |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Design decisions and rejected alternatives |

## Support

Gillie is free and open source, with no ads, no accounts and no paid tier. If it saves you time, a coffee helps keep it going.

<p align="center">
  <a href="https://buycoffee.to/clayy"><img alt="Buy me a coffee on buycoffee.to" src="https://buycoffee.to/static/img/share/share-button-primary--en.png" width="203" height="46"></a>
</p>

The add-on itself only shows a small Coffee button at the bottom of its toolbar popup; it never asks on its own.

## License

Free and open source under the [MIT License](LICENSE). Bundled third-party code keeps its own licence and is listed in `extension/vendor/NOTICE`: Playwright `roleUtils` and Mozilla Readability are Apache-2.0, and gifenc is MIT.

Gillie is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic or Mozilla. Claude is a trademark of Anthropic, PBC. Firefox is a trademark of the Mozilla Foundation.
