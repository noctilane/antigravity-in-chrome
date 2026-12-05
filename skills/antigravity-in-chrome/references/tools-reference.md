# Antigravity in Chrome — MCP Tools Reference

All tools are exposed by the `antigravity_in_chrome` MCP server.

| Tool | Read-Only | Key Parameters | Purpose |
| :--- | :--- | :--- | :--- |
| `tabs_context` | Yes | `createIfEmpty?` | List tabs in the `Antigravity` tab group (auto-creates a tab when empty by default; never exposes ungrouped tabs). |
| `tabs_create` | No | `url?`, `active?` | Create a new tab inside the `Antigravity` tab group. |
| `tabs_close` | No | `tabId`, `detachOnly?` | Close a managed tab or ungroup (`detachOnly: true`) without closing. |
| `navigate` | No | `tabId`, `url` | Load an `http(s)` URL, or `"back"`, `"forward"`, `"reload"`. |
| `read_page` | Yes | `tabId`, `filter?`, `depth?`, `ref_id?`, `max_chars?`, `include_href?`, `viewport_only?` | Return semantic/accessibility tree with `ref_1`, `ref_2`, ... identifiers. `include_href` defaults to `false` to save tokens; set `viewport_only: true` to inspect only the visible viewport. `depth` counts nesting of returned nodes (layout wrappers are skipped). |
| `find` | Yes | `tabId`, `query` | Search elements by text, `aria-label`, `placeholder`, role, or CSS selector. |
| `get_page_text` | Yes | `tabId`, `max_chars?` | Extract clean readable article/main text from the page. |
| `form_input` | No | `tabId`, `ref`, `value` | Set input/textarea/select/checkbox/contenteditable values with React/Vue events. |
| `computer` | Varies | `tabId`, `action`, `ref?`, `coordinate?`, `text?`, `region?`, `format?`, `quality?` | Clicks, drag, hover, `type`, `key` (combos like `cmd+a` or sequences like `"Tab Tab Enter"`), `scroll`, `wait`, `screenshot`, `zoom`. Screenshots default to compact JPEG (`quality: 78`; pass `format: "png"` for lossless), suspend the active overlay, fall back to CDP on occluded/background windows, and are returned in CSS pixels (`coordinateScale: 1`). Pointer actions need `ref` or `coordinate`. |
| `javascript_tool` | No | `tabId`, `text` | Run async/sync JavaScript in the page's `MAIN` world. |
| `handle_dialog` | No | `tabId`, `action` (`accept`/`dismiss`), `promptText?` | Accept or dismiss a blocking `alert`/`confirm`/`prompt`/`beforeunload` dialog. Other tools report it via `dialogOpened` (from `computer`), `pendingDialog` (from `tabs_context`), or a "blocked by a JavaScript dialog" error. |
| `read_console_messages` | Yes | `tabId`, `pattern?`, `onlyErrors?`, `limit?`, `clear?` | Read console logs, uncaught errors, and unhandled rejections. Captured via the debugger on first use (`captureChannel: "cdp"`, `channelTamperProof: true`; earlier console history is replayed). If the debugger cannot attach (e.g. DevTools is open), only uncaught errors/rejections are available. Message text is always website-authored data. |
| `read_network_requests` | Yes | `tabId`, `urlPattern?`, `limit?`, `clear?` | Inspect all network requests (document, script, fetch, XHR, ...) with status and timing, captured via the debugger. Requests sent before monitoring started appear under `pageReportedBeforeMonitoring` (`captureChannel: "page-hook"`, `channelTamperProof: false`). |
| `resize_window` | No | `tabId`, `width`, `height` | Resize the browser window for responsive layout checks. |
| `upload_image` | No | `tabId`, `filePath`, `ref?`, `coordinate?` | Upload a local file into `<input type="file">` or a drag-and-drop zone. `filePath` must be inside the project (workspace) directory. |
| `gif_creator` | Export=No | `tabId`, `action`, `outputPath?`, `maxWidth?`, `delayMs?` | Record interaction frames and export a standalone animated GIF89a file. |
| `shortcuts_list` | Yes | `name?` | Retrieve user-saved workflow shortcuts from the Chrome Side Panel. |
