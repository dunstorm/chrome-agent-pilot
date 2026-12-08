# Chrome Agent Pilot (Antigravity Plugin)

Self-contained Antigravity MCP + Skill plugin that drives your real, logged-in Google Chrome browser across one or multiple named Chrome profiles via the **Chrome Agent Pilot** MV3 extension, a localhost token-authenticated Native Messaging relay, and an optional remote tunnel gateway.

## Features

- **Named multi-profile support** — name each Chrome profile in the Chrome Agent Pilot popup (e.g., `Work`, `Personal`), inspect all connected profiles with `list_profiles`, and route commands to the exact profile.
- **Read-only tab & group listing** — `list_tabs` inspects open tabs and tab groups without attaching `chrome.debugger`.
- **Concurrent multi-tab control** — multiplexed WebSocket relay + per-tab session state lets your agent drive multiple tabs in parallel across profiles.
- **Intelligent named tab groups** — pass task-specific `groupName` + `groupColor` on `open_tab`, auto-infer from URLs when omitted, organize/collapse tabs anytime with `group_tabs`, and automatically keep Pilot-created groups while ungrouping pre-existing user tabs on `release_tab`.
- **Remote tunneling gateway** — expose selected profiles (e.g. `Work` only) to remote server agents via `cloudflared` or `ssh` reverse tunnels with Streamable HTTP MCP (`/mcp`) and Remote Relay Proxy (`/relay/...`).

## Available Tools (19)

`list_profiles`, `list_tabs`, `open_tab`, `navigate`, `activate_tab`, `close_tab`, `release_tab`, `group_tabs`, `snapshot`, `screenshot`, `click`, `fill`, `press_key`, `scroll`, `wait_for`, `evaluate`, `console_messages`, `network_requests`, `handle_dialog`.
