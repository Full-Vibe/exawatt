---
title: Use a browser with Codex in Exawatt
description: Continue the same chat in ChatGPT to use a signed-in tab, or inspect a page in a separate browser from Exawatt.
published: true
order: 4
---

Exawatt runs the Codex command-line app. If Codex reports that the browser access host is unavailable, choose the browser that holds the page you need.

## Use your signed-in Brave tab

1. Let the current turn finish. At the Codex prompt **inside the Exawatt tab**, type `/app` and press Enter. On macOS and Windows, this opens the saved chat in the ChatGPT desktop app.
2. In the desktop composer, type `@` and select **Brave Browser** or the specific tab. Ask it to inspect the page and review any website permission prompt there.

**Manage** in ChatGPT's Computer Use settings and a working Brave side chat are signs that desktop setup succeeded. That connection belongs to the desktop app. Changing the Exawatt Agent's permission setting cannot attach it. If your CLI lacks `/app`, open ChatGPT desktop and start the browser task in a new chat. If Brave is missing from its menu, check the browser toggle and active profile. [Codex slash commands](https://learn.chatgpt.com/docs/cli/slash-commands) · [ChatGPT browser setup](https://learn.chatgpt.com/docs/chrome-extension)

## Inspect a page inside Exawatt

A Codex Agent can use a browser MCP server you configure for a trusted project. Microsoft's Playwright MCP can start a separate browser with an empty profile. Your personal tabs, logins and extensions stay in your usual browser.

If you already use an approved browser MCP server, type `/mcp` in the Agent's prompt. Find its tools and ask the Agent to open a page you control and report a heading. A successful page read verifies that session's connection.

For a local preview on a Mac with Brave and Node.js installed, add this section to the project's `.codex/config.toml`. Replace the example origin with the origin of your preview. Codex starts the pinned server with `npx`, which can download and run the package on your machine.

```text
[mcp_servers.isolated_browser]
command = "npx"
args = [
  "--yes", "@playwright/mcp@0.0.86",
  "--isolated", "--headless", "--sandbox", "--no-webmcp",
  "--allowed-origins", "http://127.0.0.1:3000",
  "--executable-path", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
]
enabled_tools = ["browser_navigate", "browser_snapshot", "browser_click", "browser_close"]
default_tools_approval_mode = "prompt"
```

Start a fresh Codex Agent in the project and inspect `/mcp` for `isolated_browser`. For a dashboard, ask it to read the selected range, click **28D**, read back the new range and close the browser. A click can submit a form or change data. Review the intended control in the Codex prompt. For inspection only, omit `browser_click` from the list. If the tool fails, use its error to check the executable path, preview address or project trust. On another platform use the path to your installed compatible browser.

Closing the isolated browser discards its browsing state. Snapshots and other saved outputs can remain in the project. The origin filter helps direct requests and has limits around redirects. Choose sites and a project you trust. To remove access, end sessions using it, remove the section and start a new Agent. [Codex MCP settings](https://learn.chatgpt.com/docs/extend/mcp) · [Playwright MCP options](https://github.com/microsoft/playwright-mcp)
