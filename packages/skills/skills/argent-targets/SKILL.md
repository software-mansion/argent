---
name: argent-targets
description: Set up or drive Apple TV, Android TV, Fire TV (Vega), physical iPhones, Mac apps, HarmonyOS, foldables, or devices on an Appium server. Use when targeting specialized platforms, booting iOS simulators or Android emulators, or troubleshooting Android SDK/AVD discovery and driving issues.
---

# Specialized targets and device setup

Routine iOS simulator, Android emulator, and Chromium driving needs no skill; follow the MCP server instructions. Use this skill when booting a new device or driving a specialized target.

## Read the matching reference

- **Boot an iOS simulator**: read [iOS simulator setup](references/ios-simulator-setup.md) when no simulator is booted or you need to pick and boot one.
- **Boot or troubleshoot an Android emulator**: read [Android emulator setup](references/android-emulator-setup.md) when no emulator is running, `list-devices` shows no Android entries, the Android SDK is not found, or you need to pick and boot an AVD.
- **Physical iPhone (`kind: "device"`)**: read [iOS device setup](references/ios-device-setup.md) for USB/CoreDevice tunnel, trust, or signing, and [iOS device interact](references/ios-device-interact.md) before driving it. Never use these for a simulator.
- **Native Mac app (`platform: "macos"`)**: read [Mac app interact](references/macos.md). Never use for iOS or Electron/Chromium.
- **TV (`runtimeKind: "tv"` or `platform: "vega"`)**: read [TV interact](references/tv.md) for Apple TV, Android TV, and Fire TV (Vega), plus [Vega](references/vega.md) for Fire TV specifics.
- **Appium server (`platform: "webdriver"`)**: read [WebDriver](references/webdriver.md) before opening or driving a device on a `kind: "hub"` entry.
- **Chromium, HarmonyOS, foldables, or advanced driving**: read [Chromium](references/chromium.md), [HarmonyOS](references/harmonyos.md), [Foldables](references/foldables.md), or [Advanced driving](references/advanced.md) when handling edge cases (`network-conditions` reset, LogBox dismissal, empty `describe` trees, `paste`/secrets, or `reinstall-app`).

## Quick routing rules

1. Call `list-devices` first to inspect `platform`, `kind`, `runtimeKind`, and `foldable` before loading a target reference.
2. Load deferred tool schemas (such as `gesture-custom`, `gesture-pinch`, `gesture-rotate`) before their first call so numeric parameters do not serialize as strings.
3. Keep `stop-all-simulator-servers` scoped with `devices: [...]` if a reference tells you to recycle a device's services.
