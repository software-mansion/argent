# WebDriver targets

A `platform: "webdriver"` entry is an Appium server or a device cloud (`kind: "hub"`, udid `webdriver:<hub>`) or a device open on it (`kind: "device"`, udid `webdriver-<hub>-<suffix>`). Argent reaches the device only through the server's WebDriver commands.

## Opening and releasing

- `boot-device` with the hub udid opens a session. Pass `capabilities` (`platformName` `Android` or `iOS` is required) when the configured ones do not pick the device the user wants. Drive the returned `webdriver-...` udid.
- On a device cloud, pass `appium:automationName` (`UiAutomator2` or `XCUITest`) and pick the device with `appium:deviceName` and `appium:platformVersion`. Set `appium:app` to the absolute path of a local app file: Argent uploads it. Real iPhones need an `.ipa` built for devices.
- An iOS session can take a minute to open, and a cloud queues sessions while its devices are busy: do not retry.
- Call `release-device` when done. An open session holds the device on the server, and on a cloud it costs the user minutes.
- When a tool says no session is open, open one again with `boot-device`: it can be another device, and the app starts over.

## What runs

`describe`, `screenshot`, `await-ui-element`, `await-screen-idle`, `gesture-tap`, `gesture-swipe`, `keyboard`, `button`, `launch-app`, `restart-app`, `open-url`, `run-sequence`, and e2e tests. Everything else is refused: logs, network capture, profiling, screen recording, debugger, pinch, rotate, `reinstall-app` (install with the `appium:app` capability instead).

## Gotchas

- `keyboard` types only into the focused field: tap the field first. iOS has no `back` button (tap the app's back control) and takes only the keys `enter`, `backspace`, and `space`.
- An empty `describe` right after a launch is normal: describe again.
