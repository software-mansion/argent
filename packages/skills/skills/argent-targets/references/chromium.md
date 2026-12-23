# Chromium (CDP) Targets

Core interaction rules in the MCP instructions apply; this page covers what differs on Chromium.

A Chromium (CDP) target is an Electron app or a Chromium-family browser (Chrome/Brave/Edge) exposing a Chrome DevTools Protocol endpoint. `describe`, `gesture-tap`, `keyboard` and `screenshot` work as on a phone. What differs:

- Web apps: `boot-device` with `browser: "chrome"` (or `chromium`, `edge`, `brave`; a missing one fails naming the installed ones), then `open-url` to the app's URL. Each boot starts a separate browser on a throwaway profile, so no cookies or logins carry over from the user's own browser or a previous boot; seed them with `chromium-cookies` / `debugger-evaluate`. On a host without a display, add `electronArgs: ["--headless=new"]`.
- Scroll with `gesture-scroll` and drag with `gesture-drag`; `gesture-swipe` is touch-only.
- Tabs and windows: `chromium-tabs`. Every other tool acts on the **active** tab, so `select` before driving a different one. A cross-process navigation (some redirects) can swap a tab's CDP target; `list` again to pick it up under a fresh id.
- Cookies, HttpOnly included: `chromium-cookies`. Web Storage: `debugger-evaluate`, with `localStorage.getItem("token")` for one key or `Object.fromEntries(Object.entries(localStorage))` for all. A bare `localStorage` comes back as `{}` even when it has data. Use them to seed auth before an e2e test or assert app state after one.
