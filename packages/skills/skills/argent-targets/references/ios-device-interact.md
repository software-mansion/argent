# Physical iPhone interaction

Read this only for a physical iPhone. Core interaction rules in the MCP instructions apply for everything not listed here.

## Contract

- Observation never changes the screen; mutation may. `describe` and `await-ui-element` fail on a backgrounded target instead of re-fronting it; `await-screen-idle` returns `settled: false` with no reason. The first `describe` within a second of `button home` can still return the old tree; describe again. Gestures and `keyboard` re-front it and return `reactivated: true`; re-describe before the next step.
- `launch-app`, `open-url` and `restart-app` set the app under automation; `reinstall-app` and `uninstall-app` clear it; a tool-server restart forgets it: launch again.
- Each tool's description states its own hardware limits (named keys, buttons, edge swipes, tap counts). A gated tool fails with a bare `not supported on ios device`: the fix is in the list below, not in the error.

## Tools on hardware

- Only these exist: `list-devices`, `launch-app`, `restart-app`, `reinstall-app`, `uninstall-app`, `open-url`, `clipboard` (Xcode 27.1+), `describe`, `screenshot`, `screenshot-diff`, `gesture-tap`, `gesture-swipe`, `gesture-custom`, `gesture-pinch`, `gesture-rotate`, `button` (`home`, `volumeUp`, `volumeDown`, `actionButton` on models that have one), `keyboard`, `await-ui-element`, `await-screen-idle`, `run-sequence`, `screen-recording-start` and `screen-recording-stop` on a cabled phone (load `argent-ui-testing` and read `references/screen-recording.md`), the e2e tools, `stop-simulator-server` and `stop-all-simulator-servers` (session end), `native-profiler-*`, `debugger-*`, `react-profiler-*`, and the `profiler-*` tools. Every other device tool fails with `not supported on ios device`.
- For an Instruments capture or iOS launch analysis, load `argent-profiler` and read `references/native-profiler.md`. For JS debugging or React profiling, load `argent-metro-debugger` or `argent-profiler`.
- No `rotate` (the orientation tool), `shake`, `paste`, `settings-permissions`, `native-*` outside `native-profiler-*`, network capture, `boot-device`: move the phone by hand, type with `keyboard`, change permissions in the phone's Settings, and capture network traffic on a simulator.
- Use the phone's Settings app for device-wide changes. On iOS, `system-settings` requires a local simulator.
