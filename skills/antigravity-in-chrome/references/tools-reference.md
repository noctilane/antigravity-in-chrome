# Antigravity in Chrome — MCP Tools Reference

All 28 tools are exposed by the `antigravity_in_chrome` MCP server.

| Tool | Read-Only | Key Parameters | Purpose |
| :--- | :--- | :--- | :--- |
| `tabs_context` | Yes | `createIfEmpty?` | List tabs in the `Antigravity` tab group (auto-creates a tab when empty by default; never exposes ungrouped tabs). |
| `tabs_create` | No | `url?`, `active?` | Create a new tab inside the `Antigravity` tab group. |
| `tabs_close` | No | `tabId`, `detachOnly?` | Close a managed tab or ungroup (`detachOnly: true`) without closing. |
| `navigate` | No | `tabId`, `url` | Load an `http(s)` URL, or `"back"`, `"forward"`, `"reload"`. |
| `resize_window` | No | `tabId`, `width`, `height` | Resize the browser window for responsive layout checks. |
| `set_tab_focus` | No | `tabId`, `focus_window?` | Explicitly select a managed tab in its window and optionally raise the browser window (`focus_window: true`). Background tabs run without stealing focus unless this tool is called. |
| `read_page` | Yes | `tabId`, `filter?`, `depth?`, `ref_id?`, `max_chars?`, `include_href?`, `viewport_only?` | Return semantic/accessibility tree (piercing open Shadow DOM and including hidden `<input type="file">` elements) with `ref_1`, `ref_2`, ... identifiers. |
| `find` | Yes | `tabId`, `query` | Search elements (including open Shadow DOM and hidden file inputs) by text, `aria-label`, `placeholder`, role, or CSS selector. |
| `get_page_text` | Yes | `tabId`, `max_chars?` | Extract clean readable article/main text (including open Shadow DOM) from the page. |
| `form_input` | No | `tabId`, `ref`, `value` | Set input/textarea/select/checkbox/contenteditable values with React/Vue-compatible events. |
| `computer` | Varies | `tabId`, `action`, `ref?`, `coordinate?`, `start_coordinate?`, `text?`, `modifiers?`, `repeat?`, `scroll_direction?`, `scroll_amount?`, `region?`, `format?`, `quality?`, `save_to_disk?`, `outputPath?`, `duration?` | Clicks, drag, hover, `scroll_to` (by `ref`), `type` (real `keyDown`/`keyUp` for ASCII + batched `insertText` for IME/Unicode), `key` (combos/sequences with `repeat` 1–100), `scroll`, `wait`, `screenshot`, `zoom`. Pointer actions return hit-test `warnings` (`occluded`, `empty_background`, `inactive_label`) when intercepted. Screenshots do not steal tab focus, return `imageId` for re-upload, and support `save_to_disk` inside the workspace. |
| `upload_image` | No | `tabId`, `filePath?` \| `paths?` \| `imageId?`, `ref?`, `coordinate?` | Upload one file (`filePath`), multiple files (`paths: string[]`), or a cached screenshot (`imageId`) into `<input type="file">` via CDP `DOM.setFileInputFiles` (with chunked `DataTransfer` fallback for dropzones). Local paths must reside inside the workspace roots. |
| `javascript_tool` | No | `tabId`, `text` | Run async/sync JavaScript in the page's `MAIN` world (prefers CDP `Runtime.evaluate` for strict-CSP pages). |
| `handle_dialog` | No | `tabId`, `action` (`accept`/`dismiss`), `promptText?` | Accept or dismiss a blocking `alert`/`confirm`/`prompt`/`beforeunload` dialog. |
| `execute_code` | No | `code`, `timeoutMs?`, `maxToolCalls?` | Run async JavaScript inside an isolated `worker_threads` + `node:vm` sandbox driving `await chrome.<tool>(args)` (alias `agy.<tool>(args)`), `await sleep(ms)`, and `console.log(...)` to batch multi-step workflows in a single round trip. |
| `read_console_messages` | Yes | `tabId`, `pattern?`, `onlyErrors?`, `limit?`, `clear?` | Read console logs, uncaught errors, and unhandled rejections via CDP (`channelTamperProof: true`). |
| `read_network_requests` | Yes | `tabId`, `urlPattern?`, `limit?`, `clear?` | Inspect HTTP/fetch/XHR/resource requests with status and timing via CDP. |
| `debug` | Yes | `limit?`, `kind?`, `filter?`, `tabId?`, `since_ms?`, `clear?` | Inspect detailed extension diagnostic events (`tool`, `cdp`, `input`, `hit`, `port`) omitted from normal responses. |
| `debug_timings` | Yes | `tabId?`, `limit?` | Read recent command execution durations and extension runtime/CDP status counters. |
| `get_config` | Yes | `tabId?` | Read global default settings, per-tab overrides, effective config, and the catalog (`humanize`, `humanize_speed`, `humanize_seed`, `audit_mode`). |
| `set_config` | No | `key`, `value`, `tabId?` | Set a runtime automation config globally or scoped to one tab (`value: null` clears/resets). |
| `audit_replay` | Export=No | `action` (`status`/`get`/`export`/`clear`), `outputPath?` | Inspect, clear, or export the `audit_mode` session timeline as a standalone interactive `.html` replay viewer or `.json` bundle inside the workspace. |
| `demo_recorder` | Status/List/Get=Yes | `action` (`start`/`stop`/`annotate`/`status`/`list`/`get`/`export`/`clear`), `title?`, `notes?`, `text?`, `source?`, `recordingId?`, `outputPath?`, `includeFrames?` | Record user demonstrations across managed tabs in 4 tracks (`behavior` with durable selectors & `Alt+Click` non-firing demos, `cursor`, `frames`, `narration`), return distilled recipes, or export `.json`/`.md` bundles. |
| `gif_creator` | Export=No | `tabId`, `action`, `outputPath?`, `maxWidth?`, `delayMs?` | Record interaction frames and export a standalone animated GIF89a file inside the workspace. |
| `shortcuts_list` | Yes | `name?` | Retrieve user-saved workflow shortcuts from the Chrome Side Panel. |
| `shortcuts_execute` | No | `name`, `tabId?` | Look up and retrieve/run a saved user workflow shortcut by exact or partial name. |
| `update_plan` | Yes | `title?`, `steps?`, `currentStep?`, `notes?` | Track and update per-session structured plan steps and notes in the MCP server. |
| `switch_browser` | Yes | `browserId?`, `list_only?` | List connected Chromium browsers (`Chrome`, `Brave`, `Edge`, `Vivaldi`, `Opera`, `Arc`) or switch the active browser routed by `BridgeHub`. |
