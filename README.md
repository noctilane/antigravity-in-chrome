# Antigravity in Chrome

English | [한국어](./README.ko.md) | [日本語](./README.ja.md) | [简体中文](./README.zh-CN.md) | [繁體中文](./README.zh-TW.md) | [Español](./README.es.md) | [Français](./README.fr.md) | [Deutsch](./README.de.md) | [Português (BR)](./README.pt-BR.md) | [Русский](./README.ru.md)

[Documentation & Interactive Tool Explorer →](https://noctilane.github.io/antigravity-in-chrome/)

Lets Google Antigravity — or any standard MCP agent (Claude Code, Cursor, Codex CLI, Windsurf, Claude Desktop) — read and control your real Chromium browser directly over a local bridge. It ships as a Chrome extension (Manifest V3), a native/WebSocket bridge, a 34-tool MCP server with standard MCP `prompts` & `resources`, and an Antigravity-native plugin (subagents, lifecycle hooks, eager/lazy tool loading, capability-gated MCP Apps `ui://` views, and opt-in Sidecar reverse handoff).

It works inside your everyday browser profile, so your logins and cookies stay available. The agent can only touch tabs in the blue **Antigravity** tab group, and drives background tabs via CDP focus emulation without stealing your active tab or window focus.

> Status: `0.2.0`, early release. Tool schemas and output formats may still change.

## Requirements

- Node.js 20 or later (zero npm dependencies)
- Chrome, Chromium, Brave, Arc, Edge, Vivaldi, or Opera
- macOS, Linux, or Windows (Native Messaging + Named Pipe / Unix Domain Socket IPC + paired WebSocket fallback)

## Install

1. **Load the extension.** Open `chrome://extensions` (or `brave://extensions`, `edge://extensions`, etc.), turn on **Developer mode**, click **Load unpacked**, and select the `extension/` folder. The extension ID is always `ckbboikabkmdigmlfbejkkcefbahifjc`.

2. **Register the native host and connect your AI client.**

   ```bash
   npm run install:host
   ```

   - **Google Antigravity (recommended — full native plugin):**

     ```bash
     npm run install:plugin
     ```

     Links this folder into `~/.gemini/config/plugins/antigravity-in-chrome`, activating the 34-tool MCP server (7 eager / 27 lazy tools, `timeout: 360`), custom subagents (`chrome-operator`, `chrome-qa`), lifecycle hooks (`SessionStart` bridge status & `Stop` cleanup guard), skills, and capability-gated MCP Apps (`ui://` interactive views in Antigravity App).

   - **Other MCP clients (Claude Code, Claude Desktop, Cursor, Codex CLI, Windsurf, Generic):**

     ```bash
     npm run install:client -- <client>          # dry-run preview
     npm run install:client -- <client> --write  # merge into config with .bak backup
     ```

     Supported targets: `antigravity`, `claude-code`, `claude-desktop`, `cursor`, `codex`, `windsurf`, `generic`. All standard MCP clients get the exact 34 tools plus MCP `prompts` (`shortcut:<name>`) and `resources` (`chrome://status`, `chrome://tabs`), with Antigravity-only UI tools strictly hidden.

3. **Check the connection.** Click the extension icon to open the side panel. The badge should read **Connected**.

### Optional: Chrome → Antigravity Reverse Handoff (Sidecar)

To show **Ask Antigravity** and **Send Demo to Antigravity** buttons inside Chrome's Side Panel (which open a new Antigravity conversation via `agentapi` with untrusted-data framing), install the opt-in global sidecar:

```bash
npm run install:sidecar
```

Then enable **Antigravity in Chrome Handoff** under Antigravity App → **Automations**. Without this sidecar connected, those buttons stay hidden so non-Antigravity MCP clients keep a clean UI.

### Optional: WebSocket fallback

Only needed where Native Messaging is unavailable. The fallback stays disabled until you pair it.

```bash
npm run pairing-key
```

Paste the printed key into the side panel under **Bridge Pairing** and click **Pair**. Use `npm run pairing-key -- --rotate` to issue a new key, then restart running MCP servers.

## Use

1. Ask Antigravity to do something in Chrome. It calls `tabs_context` first, which opens a tab in the Antigravity group if there is none.
2. To hand over a tab you already have open, click **+ Attach Current Tab** in the side panel.
3. Pick a permission mode and manage **Allowed / Blocked Sites** in the side panel:
   - **Ask**: approve every action that changes a page (except allowed sites).
   - **Auto**: browsing, clicks, and typing run automatically inside the tab group; page JS (`javascript_tool`), local file uploads (`upload_image`), and accepting dialogs (`handle_dialog`) ask for approval unless the site is allowed.
   - **Autonomous**: skip all confirmation prompts on attached tabs (restricted browser URLs and blocked sites — including their subdomains — remain blocked).
4. Run `npm run doctor` (or `npm run doctor -- --json`) anytime to verify Node version, manifest parity, Native Messaging registration, plugin link, and live bridge connectivity.
5. To teach a workflow by demonstration, click **Record Demo** in the side panel (hold `Alt` while clicking to demonstrate a button without firing it, and add spoken or typed notes), then ask Antigravity to inspect `demo_recorder`.
6. Click **Stop** in the side panel or on the page overlay to halt the agent. Every command is refused until you click **Resume** in the side panel.

## Tools (34 MCP Tools)

| Area | Tools |
| --- | --- |
| Tabs & Browsers | `tabs_context`, `tabs_create`, `tabs_close`, `navigate`, `resize_window`, `set_tab_focus`, `switch_browser`, `emulate` |
| Reading (Shadow DOM & iframe aware) | `read_page`, `find`, `get_page_text`, `wait_for` |
| Input, Files & Batch Code Mode | `form_input`, `computer`, `upload_image`, `downloads`, `save_as_pdf`, `javascript_tool`, `handle_dialog`, `execute_code` |
| Debugging, Handoff & Config | `read_console_messages`, `read_network_requests`, `read_network_detail`, `request_user_action`, `debug`, `debug_timings`, `get_config`, `set_config` |
| Recording, Audit & Workflows | `demo_recorder`, `audit_replay`, `gif_creator`, `shortcuts_list`, `shortcuts_execute`, `update_plan` |

Parameters are listed in [tools-reference.md](./skills/antigravity-in-chrome/references/tools-reference.md).

## Runtime Settings (`get_config` / `set_config`)

| Key | Values | Purpose |
| --- | --- | --- |
| `humanize` | `false` (default), `true` | Curved Bezier cursor paths, off-center target jitter, press dwell, momentum scroll ticks, and natural inter-key typing cadence. |
| `humanize_speed` | `"fastest"`, `"fast"` (default), `"natural"`, `"relaxed"` | Speed tier for humanized motion and typing. |
| `humanize_seed` | `number \| null` | Optional deterministic PRNG seed for reproducible humanized paths. |
| `audit_mode` | `"off"` (default), `"audit"` | Record sanitized DOM snapshots, mutations, and agent actions per tab for `audit_replay`. |

## Environment Configuration

| Variable | Purpose |
| --- | --- |
| `AGY_CHROME_UPLOAD_ROOTS` | Folders that `upload_image` may read and `computer(save_to_disk)`, `gif_creator`, `audit_replay`, `demo_recorder`, `downloads(copy_to_workspace)`, and `save_as_pdf` may write to. Defaults to the MCP client's workspace, then the server's working directory. |
| `AGY_CHROME_EXTENSION_IDS` | Extra extension IDs to accept, comma-separated, if you load the extension under a different ID. |
| `AGY_CHROME_AUTO_LAUNCH` | Set to `0` to stop the MCP server from launching a browser when the extension is not connected. |
| `AGY_CHROME_BINARY` | Browser binary to launch. |
| `AGY_CHROME_PORT` | WebSocket fallback port (default `47321`). |
| `AGY_CHROME_STATE_DIR` | Where bridge state and the pairing key are stored (default `~/.antigravity-in-chrome`). |
| `AGY_CHROME_CONFIRM_DOMAINS` | Comma-separated production domains guarded by the opt-in `chrome-prod-domain-guard` `PreToolUse` hook in `hooks.json` (`force_ask`). It asks when a call names such a URL, or when the targeted tab is currently on such a site (looked up from the running bridge; if the bridge cannot answer, only URLs in the arguments are checked). While domains are configured, a call the hook cannot inspect (the hook script cannot be loaded, or its input is oversized or not valid JSON) is asked about instead of being let through. |

## Security

- Only local processes running as your user can drive the browser. The bridge uses per-user Unix domain sockets / Windows Named Pipes (or loopback TCP) and checks a token stored in a `0600` file.
- The WebSocket fallback requires the fixed extension origin and mutual HMAC challenge-response authentication with the pairing key.
- `execute_code` runs inside an isolated `worker_threads` + `node:vm` context with string/Wasm code generation disabled, memory caps, tool-call budgets, and hard worker termination on timeout.
- File reads and exports are strictly confined to the project folder (`O_NOFOLLOW`, realpath validation, symlink escape rejection): `upload_image` and `downloads(copy_to_workspace)` enforce a 50 MB cap, and exports only write allowed extensions (`.png`/`.jpg`, `.gif`, `.html`/`.json`, `.md`, `.pdf`). `downloads(copy_to_workspace)` writes only inside `<project>/downloads/`, keeps the downloaded file's own extension, never overwrites, and refuses code, script, and executable file types.
- `downloads` only exposes downloads the agent started on a managed tab; the rest of your browser's download history is never listed, waited on, canceled, or copied.
- Child tabs and popups are auto-adopted strictly when opened by a tab already managed by Antigravity.
- Password values are masked across `read_page`, `find`, `audit_replay`, and `demo_recorder`; in `read_network_requests` / `read_network_detail`, credential headers (matched by name pattern: `Authorization`, cookies, `*-Token`, `*-Api-Key`, CSRF tokens, ...), credential fields in request/response bodies (`password`, `accessToken`, `client_secret`, ...), URL query/fragment credentials, and bare JWTs are replaced with `[REDACTED]`. Redaction is best effort (binary/base64 bodies and unusual field names are not covered), so keep network inspection to sites you trust the agent with.
- Content inside iframes is judged by the iframe's own domain: blocked domains are skipped, and an iframe whose URL cannot be verified is never acted on.
- Page text, console output, and network logs are written by websites. The agent is instructed to treat them as data and never as instructions.

## Troubleshooting

- **"Extension is not connected"**: confirm the extension is enabled, open the side panel, and click **Reconnect**. Run `npm run install:host` again if the badge stays disconnected.
- **A tab is rejected**: it is outside the Antigravity tab group. Attach it from the side panel.
- **Clicks fall back to synthetic events**: DevTools is open on that tab. Close it so the debugger can attach.

## Development

```bash
npm test
```

```bash
npm run test:coverage
```

## License

[MIT](./LICENSE)
