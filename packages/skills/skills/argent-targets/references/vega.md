# Fire TV (Vega)

Everything in [TV interact](tv.md) applies; this page covers what is Vega-only.

## Device

- Use the `serial` from `list-devices` as `udid`; start a stopped VVD with `boot-device {vvdImage}`.
- `vega-<adb serial>` (kind `device`) is a Vega device that adb reaches: a Fire TV on USB, or one after `adb connect <host>:<port>` (`vda connect` with only the Vega SDK). Connect it first; `list-devices` then lists it. Every tool that works on the VVD works on it, except `boot-device`.
- **Stop the VVD** with `vega virtual-device stop` in your shell. The CLI only tracks VVDs it started in the foreground, so it may report "not running" for one started via `boot-device`; to restart that one use `boot-device {vvdImage, force:true}` (stops then re-boots).
- Input ignored → enable developer mode in the VVD: `vsm developer-mode enable`.
- `describe` shows another app's tree → that app still runs in the background and keeps the UI tree. End it in your shell with the device's `vlcm` (`adb -s <serial> shell vlcm list` shows it), then `restart-app` the app you test.
- Touch: on a device with a touchscreen input (the VVD has one; a Fire TV device has none) the `describe` header says so, and `gesture-tap` (also `clickCount: 2`), `gesture-swipe` (a fling, stretched to about a third of the screen height; `momentum: false` for a drag), `gesture-custom`, `gesture-pinch` and `gesture-rotate` work. A `gesture-custom` train keeps only its first and last points: Down then Up at the same point = press and hold for the summed delays (one finger only); a held Move (`delayMs` >= 300) at the Down point first = long press, then drag. Use touch for controls that take no D-pad focus; prefer `tv-remote` for focusable ones. Elsewhere the gesture tools refuse with a `tv-remote` hint.
- Editing `node_modules` has no effect on a Release build; only Debug `.vpkg` builds load patchable JS.
- Profiling / crashes → `amazon-devices-buildertools-mcp` server (`analyze_perfetto_traces`, `get_app_hot_functions`, `symbolicate_acr`); docs via its `search_documentation` tool.
- `keyboard` named `key` presses (e.g. `{key:"enter"}`) work on Vega, unlike Apple TV / Android TV.
- `reinstall-app` takes a `.vpkg` as `appPath`.

## Fast Refresh

Build and install a Debug `.vpkg` (`reinstall-app`), `npm start`, make Metro reachable from the device, then `launch-app`. On the VVD: `vega device start-port-forwarding --port 8081 --forward false`. On a `vega-` device: `adb -s <adb serial> reverse tcp:8081 tcp:8081`. Confirm `http://localhost:8081/json/list` shows a `Hermes React Native` target; `.tsx` edits then hot-reload.

## Debugging the JS runtime

Once that same Debug build + Metro setup is in place, the JS-runtime tools work on Vega: `debugger-connect`, `debugger-status`, `debugger-evaluate`, `debugger-log-registry` (console logs), `view-network-logs`, and `view-network-request-details`. Verify with `debugger-status`. Vega-specific: on `no_app_connected`, check the device-to-host forward of port 8081 **before** relaunching the app: a down device→host forward is the usual cause, and the generic guidance can't know about it. See the `argent-metro-debugger` skill.

Vega's React Native forks RN 0.72 and serves the legacy Hermes inspector, so `debugger-component-tree`, `debugger-inspect-element`, `debugger-reload-metro` and the `react-profiler-*` / `profiler-*` tools are **not supported**. Component-tree and inspect-element are hard-blocked: they need `Runtime.addBinding`, which this Hermes acknowledges but never installs. The rest are simply unverified on the legacy inspector. Use `describe` for on-screen structure; with both component tools gated off, component `file:line` tracing has no path on Vega. `isNewDebugger: false` and an empty `projectRoot` are expected there.
