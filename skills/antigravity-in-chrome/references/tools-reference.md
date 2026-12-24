# Antigravity in Chrome — MCP Tools Reference

All 34 tools are exposed by the `antigravity_in_chrome` MCP server.

| Tool | Read-Only | Key Parameters | Purpose |
| :--- | :--- | :--- | :--- |
| `tabs_context` | Yes | `createIfEmpty?` | List tabs in the `Antigravity` tab group and auto-adopted popups opened by managed tabs (never exposes ungrouped tabs). |
| `tabs_create` | No | `url?`, `active?` | Create a new tab inside the `Antigravity` tab group. |
| `tabs_close` | No | `tabId`, `detachOnly?` | Close a managed tab or ungroup (`detachOnly: true`) without closing. |
| `navigate` | No | `tabId`, `url` | Load an `http(s)` URL, or `"back"`, `"forward"`, `"reload"`. |
| `resize_window` | No | `tabId`, `width`, `height` | Resize the browser window for responsive layout checks. |
| `set_tab_focus` | No | `tabId`, `focus_window?` | Explicitly select a managed tab in its window and optionally raise the browser window (`focus_window: true`). |
| `emulate` | No | `tabId`, `viewport?`, `color_scheme?`, `reduced_motion?`, `timezone?`, `locale?`, `user_agent?`, `reset?` | Emulate device metrics, media queries, timezone, locale, or User-Agent via CDP without resizing the user browser window. |
| `read_page` | Yes | `tabId`, `filter?`, `depth?`, `ref_id?`, `max_chars?`, `include_href?`, `viewport_only?` | Return semantic/accessibility tree (piercing open Shadow DOM and iframes with `f<frameId>_ref_<n>` refs, plus hidden `<input type="file">`). |
| `find` | Yes | `tabId`, `query` | Search elements across top document, open Shadow DOM, and iframes (including hidden file inputs). Iframe matches carry top-level viewport `rect`/`center` when the frame offset is known; otherwise they are flagged `rectFrameLocal: true` with no `center` (act on the `ref`). |
| `get_page_text` | Yes | `tabId`, `max_chars?` | Extract clean readable article/main text (including open Shadow DOM) from the page. |
| `wait_for` | Yes | `tabId`, `text?`, `text_gone?`, `selector?`, `url_includes?`, `network_idle?`, `idle_ms?`, `timeout_ms?`, `poll_ms?` | Poll dynamic page conditions (DOM/Shadow DOM text/selector, URL substring, CDP network idle) and return immediately once satisfied or on timeout. |
| `form_input` | No | `tabId`, `ref`, `value` | Set input/textarea/select/checkbox/contenteditable values (including `<select multiple>` string arrays and `date`/`time`/`range`/`color`) with React/Vue-compatible events. |
| `computer` | Varies | `tabId`, `action`, `ref?`, `coordinate?`, `start_coordinate?`, `text?`, `modifiers?`, `repeat?`, `scroll_direction?`, `scroll_amount?`, `region?`, `format?`, `quality?`, `annotate_refs?`, `full_page?`, `save_to_disk?`, `outputPath?`, `duration?` | Clicks, drag, hover, `scroll_to`, `type`, `key` (`repeat` 1–100), `scroll` (reports what actually moved: `scrolled`, `scrollTarget` `window`/`element`/`iframe`, `scrollDelta`, `container`, reach bounds `atTop`/`atBottom`; `scrollVerified: false` when the wheel went into an unmeasurable iframe), `wait`, `screenshot` (supports `annotate_refs` Set-of-Marks, `full_page`, and element `ref` clipping), `zoom`. Returns hit-test `warnings` and compact post-action `delta` (`urlChanged`, `newTabs`, `dialogsDelta`). |
| `upload_image` | No | `tabId`, `filePath?` \| `paths?` \| `imageId?`, `ref?`, `coordinate?` | Upload files or a cached screenshot into `<input type="file">` via CDP `DOM.setFileInputFiles` (supports iframe refs; `DataTransfer` fallback for dropzones). Local paths must reside inside workspace roots. |
| `downloads` | List/Get/Wait=Yes | `action` (`list`/`get`/`wait`/`cancel`/`copy_to_workspace`), `id?`, `state?`, `since_ts?`, `limit?`, `timeout_ms?`, `outputPath?` | Track downloads the agent started on managed tabs (user-initiated or unrelated downloads are never visible), wait for completion (`wait` without `id` returns the download started after the last agent action), cancel them, or copy a completed file into `<root>/downloads/` (`lstat`/`O_NOFOLLOW`, 50 MB cap, same extension as the download, no overwrite, no code/script/executable types). |
| `save_as_pdf` | No | `tabId`, `outputPath?`, `landscape?`, `printBackground?`, `scale?`, `paperWidth?`, `paperHeight?`, `pageRanges?`, `preferCSSPageSize?` | Export the current page to a `.pdf` file strictly inside workspace roots via CDP `Page.printToPDF`. |
| `javascript_tool` | No | `tabId`, `text` | Run async/sync JavaScript in the page's `MAIN` world (prefers CDP `Runtime.evaluate` for strict-CSP pages). |
| `handle_dialog` | No | `tabId`, `action` (`accept`/`dismiss`), `promptText?` | Accept or dismiss a blocking `alert`/`confirm`/`prompt`/`beforeunload` dialog. |
| `request_user_action` | No | `tabId`, `message`, `timeout_ms?`, `focus_window?` | Pause automation and display a Continue/Cancel prompt card in the tab overlay for manual user steps (login/2FA/confirmation). Returns `status`: `continued`/`cancelled`/`timed_out`/`tab_closed`/`stopped`, or `undeliverable` at once when the page cannot show the card (blank, PDF, browser or error page). |
| `execute_code` | No | `code`, `timeoutMs?`, `maxToolCalls?` | Run async JavaScript inside an isolated `worker_threads` + `node:vm` sandbox driving `await chrome.<tool>(args)` (alias `agy.<tool>(args)`), `await sleep(ms)`, and `console.log(...)`. |
| `read_console_messages` | Yes | `tabId`, `pattern?`, `onlyErrors?`, `limit?`, `clear?` | Read console logs, uncaught errors, and unhandled rejections via CDP (`channelTamperProof: true`). |
| `read_network_requests` | Yes | `tabId`, `urlPattern?`, `limit?`, `clear?` | Inspect HTTP/fetch/XHR/resource requests with `requestId`, status, and timing via CDP. |
| `read_network_detail` | Yes | `tabId`, `requestId`, `includeBody?`, `maxBodyChars?` | Inspect request/response headers, clipped POST body, and on-demand response body for a `requestId` from `read_network_requests`. Credential headers, body fields, URL parameters, and JWTs are replaced with `[REDACTED]` (best effort). |
| `debug` | Yes | `limit?`, `kind?`, `filter?`, `tabId?`, `since_ms?`, `clear?` | Inspect detailed extension diagnostic events (`tool`, `cdp`, `input`, `hit`, `port`). |
| `debug_timings` | Yes | `tabId?`, `limit?` | Read recent command execution durations and extension runtime/CDP status counters. |
| `get_config` | Yes | `tabId?` | Read global default settings, per-tab overrides, effective config, and catalog (`humanize`, `humanize_speed`, `humanize_seed`, `audit_mode`). |
| `set_config` | No | `key`, `value`, `tabId?` | Set a runtime automation config globally or scoped to one tab (`value: null` clears/resets). |
| `audit_replay` | Export=No | `action` (`status`/`get`/`export`/`clear`), `outputPath?` | Inspect, clear, or export the `audit_mode` session timeline as a standalone `.html` replay viewer or `.json` bundle inside the workspace. |
| `demo_recorder` | Status/List/Get=Yes | `action` (`start`/`stop`/`annotate`/`status`/`list`/`get`/`export`/`clear`), `title?`, `notes?`, `text?`, `source?`, `recordingId?`, `outputPath?`, `includeFrames?` | Record user demonstrations across managed tabs in 4 tracks (`behavior`, `cursor`, `frames`, `narration`), return distilled recipes, or export `.json`/`.md` bundles. |
| `gif_creator` | Export=No | `tabId`, `action`, `outputPath?`, `maxWidth?`, `delayMs?` | Record interaction frames and export a standalone animated GIF89a file inside the workspace. |
| `shortcuts_list` | Yes | `name?` | Retrieve user-saved workflow shortcuts from the Chrome Side Panel. |
| `shortcuts_execute` | No | `name`, `tabId?` | Look up and retrieve/run a saved user workflow shortcut by exact or partial name. |
| `update_plan` | Yes | `title?`, `steps?`, `currentStep?`, `notes?` | Track and update per-session structured plan steps and notes in the MCP server. |
| `switch_browser` | Yes | `browserId?`, `list_only?` | List connected Chromium browsers or switch the active browser routed by `BridgeHub`. |
