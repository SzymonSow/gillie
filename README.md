<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo-dark.svg">
    <img src="assets/brand/logo.svg" alt="Gillie" width="320">
  </picture>
</p>

<p align="center"><b>Let your AI coding agent work in your real Firefox, in its own tab group and only with your approval.</b></p>

---

A *gillie* is a Scottish guide who leads guests across someone else's estate, with the owner's permission. Gillie does the same for an AI agent in your browser.

Gillie is a Firefox add-on with a small native companion. Together they let [Claude Code](https://claude.com/claude-code) (or any MCP client) use the browser you already have: your everyday profile, where you are logged in. The agent works in its own tab group, does not steal focus, and acts on a site only after you approve it.

> **Status: in active development, not released yet.** The first public release is planned on [addons.mozilla.org](https://addons.mozilla.org). The source code will be published here soon.

## What it does

- **Reads pages like a screen reader.** It reads the accessibility tree and gives every element a stable reference (`ref_12`), so the agent clicks and types on real elements, not on guessed pixels. Screenshots are there when needed.
- **Speaks the Claude in Chrome dialect.** Tool names, parameters and outputs follow the Claude in Chrome tools, so existing skills and habits carry over: `navigate`, `read_page`, `find`, `form_input`, `computer` (click, type, keys, drag, scroll, screenshot), `get_page_text`, console and network reading, dialogs, file upload, GIF recording and more.
- **Stays out of your way.** The agent gets its own tab group and closes its tabs when done. It never touches your other tabs and never moves your focus.

## Your browser, your rules

- **Per-site approvals.** The first time the agent wants to read, click, type or navigate on a site, a small Gillie window asks you: *Allow once*, *Always allow on this site*, or *Deny*.
- **Password and payment fields ask every time.** No standing permission covers them.
- **Pause and Stop** in the toolbar popup stop the agent immediately.
- **Blocked sites** are never touched, subdomains included.
- **Running JavaScript on pages is off by default.** You can turn it on if you want it.
- **Local only.** Gillie talks only to the agent on your own computer. No accounts, no servers, no telemetry.

## How it works

```
AI agent (MCP client) ─stdio─> gillie companion (Rust) ─native messaging─> Gillie add-on ─> page
```

The companion is one small Rust binary: it serves MCP to the agent and relays to the add-on. All browser work (accessibility tree, input, screenshots, approvals) happens inside the add-on.

## Platforms

Firefox and Firefox-based browsers (developed on FireDragon). Linux first, then macOS and Windows.

## Support

Gillie is free and open source. If it saves you time, you can [buy me a coffee on buycoffee.to](https://buycoffee.to/clayy) ☕. The add-on itself only shows a small link at the bottom of its toolbar popup; it never asks on its own.

## License

Free and open source under the [MIT License](LICENSE).

Gillie is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic or Mozilla. Claude is a trademark of Anthropic, PBC. Firefox is a trademark of the Mozilla Foundation.
