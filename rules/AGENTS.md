# Antigravity in Chrome Rules

When interacting with the user's live Google Chrome session through the `antigravity_in_chrome` MCP server:

- **Initialize context first**: Always call `tabs_context` (with `createIfEmpty: true` when starting fresh) before calling tab-scoped tools so you operate on valid `tabId`s inside the **Antigravity** tab group.
- **Prefer semantic `ref`s over pixel coordinates**: Use `read_page` (or `find`) to obtain `ref_1`, `ref_2`, ... element references, then pass `ref` to `form_input` or `computer` instead of guessing `[x, y]` coordinates. Reserve `computer(action="screenshot")` and `action="zoom"` for visual layout inspection or canvas-only UIs.
- **Respect browser and user boundaries**: Never attempt to navigate to or inspect `chrome://`, `chrome-extension://`, or Chrome Web Store pages. If an action is denied in the user's Antigravity Side Panel, stop and ask the user how they would like to proceed.
