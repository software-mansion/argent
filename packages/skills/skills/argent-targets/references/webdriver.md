# WebDriver targets

A `platform: "webdriver"` entry is an Appium server (`kind: "hub"`, udid `webdriver:<hub>`) or a device open on it (`kind: "device"`, udid `webdriver-<hub>-<suffix>`). Argent reaches the device only through the server's WebDriver commands.

## Opening and releasing

- `boot-device` with the hub udid opens a session. Pass `capabilities` (`platformName` `Android` or `iOS` is required) when the configured ones do not pick the device the user wants. Drive the returned `webdriver-...` udid.
- An iOS session can take a minute to open: do not retry it.
- Call `release-device` when done. An open session holds the device on the server, and on a cloud it costs the user minutes.
- When a tool says no session is open, open one again with `boot-device`: it can be another device, and the app starts over.

## What runs

`describe`, `screenshot`, `await-ui-element`, `await-screen-idle`, `gesture-tap`, `gesture-swipe`, `keyboard`, `button`, `launch-app`, `restart-app`, `open-url`, `run-sequence`, and e2e tests. Everything else is refused: logs, network capture, profiling, screen recording, debugger, pinch, rotate, `reinstall-app` (install with the `appium:app` capability instead).

## Gotchas

- `keyboard` types only into the focused field: tap the field first. iOS has no `back` button: tap the app's back control.
- An empty `describe` right after a launch is normal: describe again.
- `webdriver:testmuai`: put `deviceName` and `platformVersion` in `LT:Options`, next to the top-level `platformName`. iOS apps: an `.ipa` built for real iPhones, not a simulator build.
