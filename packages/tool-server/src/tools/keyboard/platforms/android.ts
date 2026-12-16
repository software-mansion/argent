import type { DeviceInfo, Registry } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { isAndroidTv } from "../../../utils/adb";
import { isApksim, pressKeyOnApksim, typeOnApksim } from "../../../utils/apksim";
import {
  androidNamedKeycode,
  assertTypeableAndroidText,
  injectAndroidNamedKey,
  injectAndroidText,
} from "../../../utils/android-input";
import { fillAndroid } from "../../fill/android";
import type { KeyboardParams, KeyboardResult } from "../types";
import { typeTv } from "./tv";

interface PhoneInput {
  typeText(serial: string, text: string): Promise<void>;
  pressKey(serial: string, name: string, repeat: number): Promise<void>;
}

// Phones / tablets inject over `adb shell input`, not the simulator-server's HID
// transport: the guest silently drops HID key events on `hw.keyboard = no` AVDs
// (routine for CI / headless), so the tool reported success while typing nothing
// (#449). `device.id` is the adb serial.
const ADB_INPUT: PhoneInput = { typeText: injectAndroidText, pressKey: injectAndroidNamedKey };

// apksim ignores `adb shell input`.
const APKSIM_INPUT: PhoneInput = {
  typeText: typeOnApksim,
  pressKey: (serial, name, repeat) => pressKeyOnApksim(serial, androidNamedKeycode(name), repeat),
};

async function typeAndroidPhone(
  registry: Registry,
  device: DeviceInfo,
  params: KeyboardParams
): Promise<KeyboardResult> {
  const input = (await isApksim(device.id)) ? APKSIM_INPUT : ADB_INPUT;
  // Validate text up front so un-typeable text does not clear the field before failing.
  if (params.text) assertTypeableAndroidText(params.text);
  if (params.clear) await fillAndroid(registry, device, "");
  let keysPressed = 0;
  // `text` and `key` are at-most-one (rejected in ../index.ts), so at most one
  // branch runs and there is no ordering to get right.
  if (params.text) {
    await input.typeText(device.id, params.text);
    // The text is printable ASCII (asserted above), so `.length` is the codepoint
    // count (matching the tv / simulator-server backends).
    keysPressed += params.text.length;
  }
  if (params.key) {
    const count = params.repeat ?? 1;
    await input.pressKey(device.id, params.key, count);
    keysPressed += count;
  }
  return {
    typed: params.text ?? params.key ?? "",
    keys: keysPressed,
    ...(params.clear ? { cleared: true as const } : {}),
  };
}

// An Android TV emulator classifies as platform "android" by serial shape, and TV
// is a `runtimeKind` rather than a `platform`, so this branch probes the kind at
// runtime and routes a TV target to the focus-driven backend.
export function makeAndroidImpl(
  registry: Registry
): PlatformImpl<Record<string, unknown>, KeyboardParams, KeyboardResult> {
  return {
    // Both sub-paths shell out to `adb` (the `isAndroidTv` probe, then `input`
    // either way), so declaring it makes a missing binary fail with
    // `dispatchByPlatform`'s 424 install hint instead of from inside the probe.
    requires: ["adb"],
    handler: async (_services, params, device) =>
      (await isAndroidTv(device.id))
        ? typeTv(registry, device, params)
        : typeAndroidPhone(registry, device, params),
  };
}
