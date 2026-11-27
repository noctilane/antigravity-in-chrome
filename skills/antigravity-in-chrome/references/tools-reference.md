# Antigravity in Chrome — MCP Tools Reference

All tools are exposed by the `antigravity_in_chrome` MCP server.

| Tool | Read-Only | Key Parameters | Purpose |
| :--- | :--- | :--- | :--- |
| `tabs_context` | Yes | `createIfEmpty?`, `includeAllTabs?` | List tabs in the `Antigravity` tab group (and optionally ungrouped tabs). |
| `tabs_create` | No | `url?`, `active?` | Create a new tab inside the `Antigravity` tab group. |
| `tabs_close` | No | `tabId`, `detachOnly?` | Close a managed tab or ungroup (`detachOnly: true`) without closing. |
| `navigate` | No | `tabId`, `url` | Load an `http(s)` URL, or `"back"`, `"forward"`, `"reload"`. |
| `read_page` | Yes | `tabId`, `filter?`, `depth?`, `ref_id?`, `max_chars?` | Return semantic/accessibility tree with `ref_1`, `ref_2`, ... identifiers. |
| `find` | Yes | `tabId`, `query` | Search elements by text, `aria-label`, `placeholder`, role, or CSS selector. |
| `get_page_text` | Yes | `tabId`, `max_chars?` | Extract clean readable article/main text from the page. |
| `form_input` | No | `tabId`, `ref`, `value` | Set input/textarea/select/checkbox/contenteditable values with React/Vue events. |
| `computer` | Varies | `tabId`, `action`, `ref?`, `coordinate?`, `text?`, `region?` | Clicks, drag, hover, `type`, `key`, `scroll`, `wait`, `screenshot`, `zoom`. |
| `javascript_tool` | No | `tabId`, `text` | Run async/sync JavaScript in the page's `MAIN` world. |
| `read_console_messages` | Yes | `tabId`, `pattern?`, `onlyErrors?`, `limit?`, `clear?` | Read buffered console logs, uncaught errors, and unhandled rejections. |
| `read_network_requests` | Yes | `tabId`, `urlPattern?`, `limit?`, `clear?` | Inspect captured `fetch` and `XMLHttpRequest` calls with status and timing. |
| `resize_window` | No | `tabId`, `width`, `height` | Resize the browser window for responsive layout checks. |
| `upload_image` | No | `tabId`, `filePath`, `ref?`, `coordinate?` | Upload a local file into `<input type="file">` or a drag-and-drop zone. |
| `gif_creator` | Export=No | `tabId`, `action`, `outputPath?`, `maxWidth?`, `delayMs?` | Record interaction frames and export a standalone animated GIF89a file. |
| `shortcuts_list` | Yes | `name?` | Retrieve user-saved workflow shortcuts from the Chrome Side Panel. |
