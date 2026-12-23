# Chromium (CDP) Targets

Core interaction rules in the MCP instructions apply; this page covers what differs on Chromium.

A Chromium (CDP) target is an Electron app or a Chromium-family browser (Chrome/Brave/Edge) exposing a Chrome DevTools Protocol endpoint. `describe`, `gesture-tap`, `keyboard` and `screenshot` work as on a phone. What differs:

- Scroll with `gesture-scroll` and drag with `gesture-drag`; `gesture-swipe` is touch-only.
- Tabs and windows: `chromium-tabs`. Every other tool acts on the **active** tab, so `select` before driving a different one. A cross-process navigation (some redirects) can swap a tab's CDP target; `list` again to pick it up under a fresh id.
- Cookies, HttpOnly included: `chromium-cookies`. Web Storage: `debugger-evaluate`, with `localStorage.getItem("token")` for one key or `Object.fromEntries(Object.entries(localStorage))` for all. A bare `localStorage` comes back as `{}` even when it has data. Use them to seed auth before an e2e test or assert app state after one.
- JavaScript dialogs (alert, confirm, prompt, and beforeunload) block the page. While one is open, `describe` shows the dialog instead of the page, and tools that need the page fail with `CHROMIUM_DIALOG_OPEN`. Tap its button, or press `enter` to accept or `escape` to dismiss with `keyboard`; `keyboard` text fills a prompt. Accepting can be destructive, so read the message first. A dialog that opened before Argent connected cannot be answered: ask the user to close it, or leave the page with `open-url` (in Electron, restart the app).
