# Chrome Agent Pilot

Let AI agents drive your **real, logged-in Chrome** across multiple named profiles, locally or from a remote server, while you stay in control of exactly which tabs and profiles they can touch.

Works with any MCP client (Antigravity, `omp`, Claude Code, Cursor, …) and with agents running on a remote VPS via a scoped, token-authenticated tunnel.

## Why this one?

There are several "MCP for your real browser" projects. Chrome Agent Pilot focuses on what they mostly don't do:

- **Multi-profile routing.** Name each Chrome profile (`Work`, `Personal`, …); agents call `list_profiles` and target a specific one.
- **Claimed tabs only.** `chrome.debugger` attaches only to tabs the agent opens or claims, kept in named, colored tab groups. A popup offers **Pause Automation** and **Detach / Detach All** at any time.
- **Remote agents, scoped exposure.** A gateway + tunnel CLI lets a server-side agent use your local browser over `cloudflared` or an `ssh` reverse tunnel, exposing **only the profiles you choose**, with an auto-expiring TTL.
- **Parallel work.** A multiplexed WebSocket relay lets one or more agents drive many tabs across profiles concurrently.

## Architecture

1. **MV3 Chrome extension** ([`extension/`](extension/manifest.json)): claims tabs, manages tab groups, and provides the popup (profile name, pause, detach).
2. **Native messaging relay** ([`relay/native-host.ts`](relay/native-host.ts)): one per Chrome profile (`com.chromeagentpilot.relay`). Serves a bearer-token-authenticated HTTP + WebSocket bridge on `127.0.0.1` and records its endpoint in `~/.chrome-agent-pilot/endpoints/` (mode `0600`).
3. **MCP server** ([`mcp/core.ts`](mcp/core.ts), [`mcp/chrome-agent-pilot-mcp.ts`](mcp/chrome-agent-pilot-mcp.ts)): 19 tools. See below.
4. **Remote gateway & tunnel CLI** ([`gateway/server.ts`](gateway/server.ts), [`scripts/tunnel.ts`](scripts/tunnel.ts)): Streamable HTTP MCP at `/mcp` and a relay proxy at `/relay/...`.

### Tools

`list_profiles`, `list_tabs`, `open_tab`, `navigate`, `activate_tab`, `close_tab`, `release_tab`, `group_tabs`, `snapshot` (DOM `@ref` snapshots), `screenshot`, `click`, `fill`, `press_key`, `scroll`, `wait_for`, `evaluate`, `console_messages`, `network_requests`, `handle_dialog`.

## Requirements

- macOS (the installer currently registers native messaging hosts under `~/Library/Application Support/`; Linux/Windows PRs welcome)
- [Bun](https://bun.sh) (tested with 1.4)
- Google Chrome (also detects Chrome Beta/Dev/Canary, Chrome for Testing, Chromium, Brave)
- Optional: `cloudflared` or `ssh` for remote tunnels

## Quick setup

```bash
git clone https://github.com/dunstorm/chrome-agent-pilot.git && cd chrome-agent-pilot
bun run install-all
```

The installer:

- copies the relay and MCP server to `~/.chrome-agent-pilot/`
- registers the `com.chromeagentpilot.relay` native messaging host for each detected Chromium browser
- installs the Antigravity plugin to `~/.gemini/config/plugins/chrome-agent-pilot/` and, if `~/.omp` exists, the `omp` skill

Then, in each Chrome profile you want to control:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this repo's `extension/` folder.
3. Open the **Chrome Agent Pilot** toolbar popup and set a **Profile** name (e.g. `Work`).

### Using it from another MCP client

Point your client at the installed server:

```json
{
  "mcpServers": {
    "chrome-agent-pilot": {
      "command": "/absolute/path/to/bun",
      "args": ["run", "/Users/<you>/.chrome-agent-pilot/chrome-agent-pilot-mcp.ts"]
    }
  }
}
```

## Remote tunneling for server agents

```bash
# Public HTTPS URL (Cloudflare Quick Tunnel), only the "Work" profile, auto-stops after 2 hours:
~/.chrome-agent-pilot/tunnel --via cloudflared --profiles Work --ttl 2h

# Private SSH reverse tunnel to your VPS (no public URL):
~/.chrome-agent-pilot/tunnel --via ssh --host ubuntu@your-vps --profiles Work
```

The CLI prints the URL and a bearer token; give both to the remote agent. Run `~/.chrome-agent-pilot/tunnel --help` for all options.

## Security model

Chrome Agent Pilot gives an agent the same power as a person sitting at your browser, **including your logged-in sessions**. Please read this section.

**Local**

- The relay binds to `127.0.0.1` only, requires a random 256-bit bearer token (constant-time comparison), and **rejects any request carrying an `Origin` header**, so web pages cannot reach it from your browser.
- Tokens live in `~/.chrome-agent-pilot/endpoints/` (directory `0700`, files `0600`). Any process running as your user can read them, the same trust boundary as your Chrome profile itself.
- The extension attaches the debugger only to claimed tabs. Pause or detach from the popup at any time.

**Remote (tunnel)**

- The gateway uses its own revocable token, separate from the local relay tokens.
- The tunnel refuses to start unless you name the profiles to expose with `--profiles` (or deliberately pass `--all-profiles`).
- Prefer `--via ssh` when possible: nothing is publicly reachable. With `--via cloudflared`, the URL is public and the bearer token is the only barrier, so always use `--ttl` and don't paste the token anywhere you wouldn't paste a password.
- Use a dedicated Chrome profile for remote agents, signed into only what they need.
- Tools like `evaluate` run arbitrary JavaScript in claimed tabs. Treat a remote agent as having full control of the exposed profile.

Found a vulnerability? Please open a private security advisory on GitHub rather than a public issue.

## Development

```bash
bun test          # integration tests (mock extension + real relay/MCP processes)
bun run typecheck
```

Note: `extension/manifest.json` contains a fixed RSA **public** key so the unpacked extension gets a stable ID that the native messaging host can allowlist. No private key is stored.

## License

MIT. See [LICENSE](LICENSE).
