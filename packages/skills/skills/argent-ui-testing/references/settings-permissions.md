`settings-permissions` edits the platform's permission store directly (the iOS simulator's TCC database, Android's runtime permissions over adb). It is a **test-setup / out-of-band** tool, not a general permissions toggle: the default way to change a permission is still through the app. The tool's description covers the supported permissions per platform, the parameters, the result (`applied` / `skipped`) and the per-platform requirements.

## When to use it - and when NOT to

The first matching row wins.

| Situation                                                                                       | Do this                                                                                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The app has an **in-app control** for the permission (a toggle in its own settings screen)      | **Tap it in the app** (`describe` → `gesture-tap`); it exercises the flow you're testing               |
| The app asked and the **system permission dialog is on screen**                                 | **Tap the dialog** (`Allow` / `Don't Allow` / `Allow While Using App`); `describe` exposes its buttons |
| The permission must be **granted/denied before the app runs**, so no dialog interrupts the flow | **Use this tool** (`grant` / `deny`) before `launch-app`                                               |
| The user **already denied** it and you need it **on** again                                     | **Use this tool** (`grant`): iOS never re-shows a dialog once denied                                   |
| You need the **first-run dialog to appear again**                                               | **Use this tool** (`reset`)                                                                            |
| You need a device-wide setting such as dark mode or Wi-Fi                                       | Use `system-settings` where supported, or use the device's Settings app                                |
| The tool cannot set the permission on this device                                               | Answer the app's dialog, or use the app's UI or the Settings app                                       |

**Rule of thumb:** if a human tester could flip it _inside the app_, do that. Reach for `settings-permissions` only for an app's permission that a human would otherwise change in the **system Settings app**.

## Gotchas

- **iOS simulator only on Apple platforms.** A physical iPhone has no host-side TCC switch, so the tool does not apply there.
- **A pre-launch `deny` suppresses the prompt on iOS only.** On iOS a TCC denial answers the app's request, so no dialog appears. On Android a `deny` clears the grant but sets no "user-fixed" flag, so the app's next request still shows the system dialog: a pre-launch `deny` there tests the revoked _state_, not a suppressed prompt.
- **Android `reset` below API 33 can't clear "don't ask again".** It revokes the grant, but clearing the user-fixed flag needs Android 13 / API 33+, so the dialog may stay suppressed on older devices.
- **iOS stores a change for an app that is not installed yet.** A grant or deny applies once the app installs, and the result's `note` says the app is missing; check the bundle id if you expected it installed. Location grants still need the app installed first.
- **Set permissions before `launch-app`.** A change can terminate a running app; if you change one while it runs, `restart-app` afterwards.
- **Android `location-always`**: a `grant` also adds fine and coarse location, since background alone can't read location.
