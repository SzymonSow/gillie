# Installing Gillie

Gillie has two parts, and you need both:

1. **The add-on** for Firefox, from addons.mozilla.org (AMO). It does the browser work.
2. **The companion**, a small program named `gillie`. Firefox starts it through native messaging, and your MCP client (Claude Code or another) talks to it.

The add-on alone cannot reach your MCP client, and the companion alone cannot see the browser. Install the companion first, then the add-on, then restart your MCP client.

Requirements: Firefox 140 or newer (or a Firefox-based browser such as FireDragon, LibreWolf or Waterfox), and an MCP client.

## 1. Get the companion

Prebuilt binaries are not published yet, so build it from source with Rust (stable toolchain from <https://rustup.rs>):

```sh
cargo install --locked --git https://github.com/SzymonSow/gillie
```

This puts `gillie` in `~/.cargo/bin` (`%USERPROFILE%\.cargo\bin` on Windows). That copy is only the installer: the next step copies the binary to its own place, so `cargo uninstall` or `cargo clean` later cannot break the browser connection.

## 2. Register it

```sh
gillie install
```

It does three things, and running it again is safe (it also upgrades in place while the browser is using the old binary):

- copies the binary to a fixed location;
- writes the native-messaging manifest `gillie.json`, which tells Firefox where the companion is and that only the add-on `gillie@gillie` may start it;
- runs `claude mcp add --scope user gillie -- <binary> mcp`. If `claude` is not on your PATH, or you pass `--no-claude`, it prints the command instead.

Where things go:

| OS | Binary | Native-messaging manifest |
|---|---|---|
| Linux | `~/.local/lib/gillie/gillie` | `~/.mozilla/native-messaging-hosts/gillie.json`, and also under `~/.librewolf/` and `~/.waterfox/` when those exist |
| macOS | `~/.local/lib/gillie/gillie` | `~/Library/Application Support/Mozilla/NativeMessagingHosts/gillie.json` |
| Windows | `%LOCALAPPDATA%\gillie\bin\<version>-<hash>\gillie.exe` | `%LOCALAPPDATA%\gillie\gillie.json`, registered under `HKCU\Software\Mozilla\NativeMessagingHosts\gillie` |

`gillie install --dry-run` prints the manifest and its path without changing anything.

**Other MCP clients.** Register a stdio server with the command `<binary> mcp`, where `<binary>` is the path from the table above.

## 3. Install the add-on

Install Gillie from addons.mozilla.org, then restart your MCP client. To check the setup:

```sh
gillie doctor
```

It reports the manifest, whether a browser is connected, the add-on's capabilities and the versions on both sides. In Claude Code, `list_connected_browsers` should show your browser.

Every action on a new site asks for your approval in a small Firefox window. The agent works only in its own orange `Gillie·` tab group and never touches your other tabs.

## Per-OS notes

### Linux (regular packages)

Firefox from your distribution, Mozilla's tarball or Mozilla's .deb, FireDragon, LibreWolf and Waterfox all read `~/.mozilla/native-messaging-hosts/` (LibreWolf and Waterfox also read their own folder, which `install` fills when it exists). Nothing else is needed.

### Linux: Flatpak Firefox (`org.mozilla.firefox`)

A Flatpak browser runs in a sandbox and cannot start programs on the host by itself. There are two ways in:

1. **The WebExtensions portal (preferred).** Recent xdg-desktop-portal versions start native-messaging hosts outside the sandbox and read the manifest from the normal host location, so `gillie install` is enough. Turn the portal on in Firefox: open `about:config` and set `widget.use-xdg-desktop-portal.native-messaging` to `1`, then restart Firefox. The first time the add-on connects, your desktop asks whether Firefox may start Gillie. Allow it.
2. **Without the portal**, the companion runs inside the sandbox. Copy the manifest to where the sandboxed Firefox looks for it, and give the sandbox access to the binary and to the socket folder that your MCP client connects to:

   ```sh
   mkdir -p ~/.var/app/org.mozilla.firefox/.mozilla/native-messaging-hosts
   cp ~/.mozilla/native-messaging-hosts/gillie.json ~/.var/app/org.mozilla.firefox/.mozilla/native-messaging-hosts/
   flatpak override --user org.mozilla.firefox --filesystem=~/.local/lib/gillie:ro --filesystem=xdg-run/gillie:create
   ```

   Restart Firefox afterwards. Run `gillie install` again after each upgrade, then repeat the `cp` line.

### Linux: Snap Firefox (Ubuntu's default)

The Firefox snap uses the same WebExtensions portal, and on current Ubuntu it is on by default. `gillie install` is enough. When the add-on first connects, Ubuntu asks whether Firefox may start Gillie. Allow it. If the add-on reports that it cannot reach the companion, check that the `xdg-desktop-portal` package is installed and up to date, then restart the session.

Flatpak and Snap setups are not covered by the automated tests. If `gillie doctor` shows the manifest but no connected browser, the sandbox is the first suspect.

### macOS

If you built the binary yourself with `cargo install`, Gatekeeper does not block it. A binary you downloaded carries the quarantine flag. Remove it before `install`:

```sh
xattr -d com.apple.quarantine ./gillie
```

### Windows

Run `gillie install` from a normal (not elevated) terminal: everything goes into your own profile and `HKCU`, and no administrator rights are needed. Each upgrade installs into a new versioned folder, because Windows cannot replace a running `.exe`. Older folders are removed once nothing uses them.

Firefox installed from the Microsoft Store (MSIX) virtualises parts of the registry and may not see the `HKCU` key. Use the installer from mozilla.org if the add-on cannot reach the companion.

## Uninstall

```sh
gillie uninstall
```

It removes the binary, the manifest (and on Windows the registry key) and the `claude mcp` entry. It is safe to run twice. On Windows it also removes saved screenshots and GIFs (`%LOCALAPPDATA%\gillie\run\shots` and `gifs`) and the logs: unlike the Linux runtime dir, that folder is not cleared at logout, so saved images stay there until you delete them or uninstall. Then remove the add-on in `about:addons`.

<!-- rename:off -->
## Upgrading from the ff-agent codename build

Builds from before the rename used the codename `ff-agent` for everything: binary, native-messaging host `ff_agent`, add-on id `ff-agent@codename`, MCP server `ff-agent`. The renamed product is a separate add-on with separate identifiers, so remove the old one first:

1. `~/.local/lib/ff-agent/ff-agent uninstall` (the old binary removes its own manifest, its `claude mcp` entry and itself).
2. In `about:addons`, remove the old add-on (`ff-agent@codename`). Its settings and site grants do not carry over.
3. Follow steps 1 to 3 above for the new name, then restart your MCP client. The tools now appear under the new MCP server name, so update any notes or instructions that name the old `mcp__ff-agent__*` tools.
<!-- rename:on -->
