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
import { androidDevtoolsRef, type AndroidDevtoolsApi } from "../../../blueprints/android-devtools";
import { fillAndroid } from "../../fill/android";
import { textNotFocusedError } from "../not-focused";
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

const NODE_TAG = /<node\b[^>]*>/g;

const WEB_VIEW = / class="android\.webkit\.WebView"/;
// A Chromium browser's page is a FrameLayout with no resource id; its label is translated.
const CHROMIUM_BROWSER = / resource-id="[^"]*:id\/compositor_view_holder"/;
const CHROMIUM_PAGE = / resource-id="" class="android\.widget\.FrameLayout"/;

/** The node tags of windows with input focus, or of every window when the dump does not say. */
function focusedWindowTags(xml: string): string[] {
  let inFocusedWindow = true;
  return (xml.match(NODE_TAG) ?? []).filter((tag) => {
    if (tag.includes(" window-focused=")) inFocusedWindow = tag.includes(' window-focused="true"');
    return inFocusedWindow;
  });
}

function showsFocusedInputOrPage(xml: string): boolean {
  const tags = focusedWindowTags(xml);
  const browser = tags.some((tag) => CHROMIUM_BROWSER.test(tag));
  const takesKeys = (tag: string) =>
    tag.includes(' editable="true"') || WEB_VIEW.test(tag) || (browser && CHROMIUM_PAGE.test(tag));
  return tags.some((tag) => tag.includes(' focused="true"') && takesKeys(tag));
}

/**
 * True only when the devtools helper answers that no text input has focus.
 * The tree answers first: the helper's own check waits on a read-back when
 * the field holds text, so it runs only when the tree shows no focused input.
 * A focused web page counts as an input: Chromium may not have published its
 * focused field to the helper yet, and a page can use keys as shortcuts.
 */
async function helperFindsNoFocus(registry: Registry, device: DeviceInfo): Promise<boolean> {
  try {
    const ref = androidDevtoolsRef(device);
    const helper = await registry.resolveService<AndroidDevtoolsApi>(ref.urn, ref.options);
    const { xml } = await helper.getHierarchy({ waitForIdleMs: 0, clearCache: true });
    if (showsFocusedInputOrPage(xml)) return false;
    return (await helper.setText("", { check: true })).focused === false;
  } catch {
    return false;
  }
}

/** Mutable for tests only. */
export const FOCUS_PROBE_TIMING = { budgetMs: 5_000 };

/** As {@link helperFindsNoFocus}, answering false once the budget runs out. */
async function nothingHasTextFocus(registry: Registry, device: DeviceInfo): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outOfTime = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), FOCUS_PROBE_TIMING.budgetMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([helperFindsNoFocus(registry, device), outOfTime]);
  } finally {
    clearTimeout(timer);
  }
}

async function typeAndroidPhone(
  registry: Registry,
  device: DeviceInfo,
  params: KeyboardParams
): Promise<KeyboardResult> {
  const input = (await isApksim(device.id)) ? APKSIM_INPUT : ADB_INPUT;
  // Validate text up front so un-typeable text does not clear the field before failing.
  if (params.text) assertTypeableAndroidText(params.text);
  if (params.clear) {
    await fillAndroid(registry, device, "");
  } else if (params.text && (await nothingHasTextFocus(registry, device))) {
    throw textNotFocusedError("keyboard_text_not_focused_android");
  }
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
