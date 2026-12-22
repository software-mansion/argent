# Physical iPhone setup

Read this only for a physical iPhone. Simulators use [iOS simulator setup](ios-simulator-setup.md).

## First run

1. Connect the phone in Xcode through USB or a CoreDevice network tunnel. Unlock it, keep the screen awake, and enable Developer Mode (Settings > Privacy & Security > Developer Mode). `list-devices` must show it `connected`; `paired` means unreachable. A network phone's tunnel comes up on its first call. A fleet provider must expose the CoreDevice tunnel to this Mac.
2. `launch-app` only registers the app. The first `describe`, gesture or `screenshot` builds, signs and starts the on-device runner: minutes cold, tens of seconds from cache or after a tool-server restart. Build cap 15 min, runner ready 120 s, or 20 s on a phone that stays locked.
3. On the first install the phone asks to trust the developer (Settings > General > VPN & Device Management), and an **Argent Runner** app appears on the home screen. Tell the user it is argent's automation runner and must stay installed.

## Signing and failures

Signing needs no configuration: the first call on a phone names the team it picked; `ARGENT_IOS_TEAM_ID` in the tool-server environment overrides it. Errors name their fix (cable, lock, trust, signing, a stuck runner): apply it and retry the same call. When it is up to the user (unlock the phone, sign in to Xcode), ask them first: a retry before that fails the same way. A failed build quotes xcodebuild's own `error:` lines.

For a network device, a missing tunnel requires reconnecting in Xcode or through its fleet provider. If the runner stops answering on its tunnel, Argent restarts it on the current address and retries the call once.

Then read [iOS device interact](ios-device-interact.md).
