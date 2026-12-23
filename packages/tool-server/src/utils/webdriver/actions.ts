import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { FAILURE_CODES } from "@argent/registry";
import { splitForVerbatimPercent } from "../android-input";
import { InvalidToolInputError } from "../capability";
import { scaleDecodedPng } from "../png-scale";
import { webDriverCommand, type WebDriverDevice } from "./sessions";
import type { WebDriverOs } from "./provider";
import { hubError } from "./wire";

interface ScreenSize {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

const TAP_HOLD_MS = 50;
const MULTI_TAP_GAP_MS = 100;

/**
 * The screen size in the units W3C actions take (Android pixels, iOS points).
 * On iOS `/window/rect` is the app's window, which can be narrower than the screen.
 */
export async function screenSize(device: WebDriverDevice): Promise<ScreenSize> {
  if (device.os === "ios") {
    const info = (await mobile(device, "deviceScreenInfo", {})) as { screenSize?: ScreenSize };
    if (info.screenSize) return info.screenSize;
  }
  const { width, height } = (await webDriverCommand(device, "GET", "/window/rect")) as ScreenSize;
  return { width, height };
}

function toScreenPoint(size: ScreenSize, x: number, y: number): Point {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max - 1, Math.round(v * max)));
  return { x: clamp(x, size.width), y: clamp(y, size.height) };
}

async function performTouch(device: WebDriverDevice, steps: unknown[]): Promise<void> {
  const parameters = { pointerType: "touch" };
  await webDriverCommand(device, "POST", "/actions", {
    actions: [{ type: "pointer", id: "finger", parameters, actions: steps }],
  });
}

export async function webDriverScreenshotPng(
  device: WebDriverDevice,
  scale: number | undefined
): Promise<string> {
  const base64 = (await webDriverCommand(device, "GET", "/screenshot")) as string;
  const decoded = PNG.sync.read(Buffer.from(base64, "base64"));
  const scaled = scaleDecodedPng(decoded, scale);
  const outPath = join(tmpdir(), `argent-webdriver-screenshot-${process.hrtime.bigint()}.png`);
  await writeFile(outPath, PNG.sync.write(scaled));
  return outPath;
}

export async function webDriverPageSource(device: WebDriverDevice): Promise<string> {
  return (await webDriverCommand(device, "GET", "/source")) as string;
}

export async function webDriverTap(
  device: WebDriverDevice,
  x: number,
  y: number,
  clickCount: number
): Promise<void> {
  const point = toScreenPoint(await screenSize(device), x, y);
  const steps: unknown[] = [];
  for (let i = 0; i < clickCount; i++) {
    if (i > 0) steps.push({ type: "pause", duration: MULTI_TAP_GAP_MS });
    steps.push(
      { type: "pointerMove", duration: 0, x: point.x, y: point.y },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: TAP_HOLD_MS },
      { type: "pointerUp", button: 0 }
    );
  }
  await performTouch(device, steps);
}

interface WebDriverSwipe {
  from: Point;
  to: Point;
  durationMs: number;
  /** Rest at the last point before lifting, so the release has no fling. */
  endHoldMs?: number;
}

/** A one-finger drag between two points (fractions of the screen) over `durationMs`. */
export async function webDriverSwipe(
  device: WebDriverDevice,
  { from, to, durationMs, endHoldMs = 0 }: WebDriverSwipe
): Promise<void> {
  const size = await screenSize(device);
  await performTouch(device, [
    { type: "pointerMove", duration: 0, ...toScreenPoint(size, from.x, from.y) },
    { type: "pointerDown", button: 0 },
    { type: "pause", duration: 20 },
    { type: "pointerMove", duration: durationMs, ...toScreenPoint(size, to.x, to.y) },
    { type: "pause", duration: endHoldMs },
    { type: "pointerUp", button: 0 },
  ]);
}

/** W3C key codes (WebDriver spec, "keyboard actions"). */
const WEBDRIVER_KEYS: Record<string, string> = {
  "enter": "",
  "return": "",
  "backspace": "",
  "delete": "",
  "tab": "",
  "escape": "",
  "space": " ",
  "arrow-left": "",
  "arrow-up": "",
  "arrow-right": "",
  "arrow-down": "",
};

/** XCUITest types the other key codes as text. */
const IOS_KEYS = ["enter", "return", "backspace", "delete", "space"];

export function webDriverKeyValue(os: WebDriverOs, key: string): string {
  const lower = key.toLowerCase();
  const supported = os === "ios" ? IOS_KEYS : Object.keys(WEBDRIVER_KEYS);
  const value = supported.includes(lower) ? WEBDRIVER_KEYS[lower] : undefined;
  if (value === undefined) {
    throw new InvalidToolInputError(
      `Key '${key}' is not available on a WebDriver ${os === "ios" ? "iOS" : "Android"} device. ` +
        `Supported: ${supported.join(", ")}.`,
      {
        error_code: FAILURE_CODES.KEYBOARD_KEY_UNSUPPORTED,
        failure_stage: "webdriver_keyboard_resolve_key",
        error_kind: "unsupported",
      }
    );
  }
  return value;
}

const W3C_ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

/** Android's focused element can be a launcher icon; only these classes take text. */
const ANDROID_FOCUSED_FIELD =
  'new UiSelector().focused(true).classNameMatches(".*(EditText|AutoCompleteTextView)")';

/** The focused text field, or null when none has focus. */
async function focusedFieldId(device: WebDriverDevice): Promise<string | null> {
  const lookup =
    device.os === "android"
      ? webDriverCommand(device, "POST", "/element", {
          using: "-android uiautomator",
          value: ANDROID_FOCUSED_FIELD,
        })
      : webDriverCommand(device, "GET", "/element/active");
  try {
    const element = (await lookup) as Record<string, string> | null;
    return element?.[W3C_ELEMENT_KEY] ?? element?.ELEMENT ?? null;
  } catch (err) {
    if (hubError(err)?.error === "no such element") return null;
    throw err;
  }
}

function noFocusedField(): InvalidToolInputError {
  return new InvalidToolInputError(
    "No text field has focus on the WebDriver device. Tap the field first, then type.",
    { failure_stage: "webdriver_keyboard_no_focus" }
  );
}

async function setElementValue(device: WebDriverDevice, element: string, text: string) {
  await webDriverCommand(device, "POST", `/element/${element}/value`, {
    text,
    value: [...text],
  });
}

/**
 * Types at the cursor of the focused field. UiAutomator2's element value command
 * replaces the whole text, and the phone's autocorrect changes its key actions.
 * `mobile: type` ends in `input text`, so `%` needs the same split as on a local phone.
 */
export async function webDriverType(device: WebDriverDevice, text: string): Promise<void> {
  const element = await focusedFieldId(device);
  if (device.os === "android") {
    if (!element && !(await isAndroidKeyboardShown(device))) throw noFocusedField();
    for (const part of splitForVerbatimPercent(text)) await mobile(device, "type", { text: part });
    return;
  }
  if (!element) throw noFocusedField();
  await setElementValue(device, element, text);
}

/** In landscape a full-screen keyboard can cover the focused field, so the lookup does not find it. */
async function isAndroidKeyboardShown(device: WebDriverDevice): Promise<boolean> {
  return (await mobile(device, "isKeyboardShown", {})) === true;
}

async function webDriverKeyActions(device: WebDriverDevice, values: string[]): Promise<void> {
  const actions = values.flatMap((value) => [
    { type: "keyDown", value },
    { type: "keyUp", value },
  ]);
  await webDriverCommand(device, "POST", "/actions", {
    actions: [{ type: "key", id: "keyboard", actions }],
  });
}

/** Presses a named key. iOS keys go to the focused field, the only target XCUITest has for them. */
export async function webDriverPressKey(device: WebDriverDevice, key: string): Promise<void> {
  const value = webDriverKeyValue(device.os, key);
  if (device.os === "android") {
    await webDriverKeyActions(device, [value]);
    return;
  }
  const element = await focusedFieldId(device);
  if (!element) throw noFocusedField();
  await setElementValue(device, element, value);
}

/** Empties the focused field. */
export async function webDriverClearFocused(device: WebDriverDevice): Promise<void> {
  const element = await focusedFieldId(device);
  if (!element && device.os === "android" && (await isAndroidKeyboardShown(device))) {
    throw new InvalidToolInputError(
      "The keyboard covers the text field, so it cannot be cleared. Press the back button to close the keyboard, then try again.",
      { failure_stage: "webdriver_keyboard_covers_field" }
    );
  }
  if (!element) throw noFocusedField();
  await webDriverCommand(device, "POST", `/element/${element}/clear`);
}

async function mobile(device: WebDriverDevice, script: string, args: unknown): Promise<unknown> {
  return webDriverCommand(device, "POST", "/execute/sync", {
    script: `mobile: ${script}`,
    args: [args],
  });
}

function appArgs(device: WebDriverDevice, appId: string): Record<string, string> {
  return device.os === "android" ? { appId } : { bundleId: appId };
}

/** The hub's launch commands take only the app id: a launch without these would look like it worked. */
export function refuseLaunchOptions(options: { activity?: string; launchArgs?: string[] }): void {
  if (!options.activity && !options.launchArgs?.length) return;
  throw new InvalidToolInputError(
    "`activity` and `launchArgs` do not work on WebDriver devices. Launch without them.",
    { failure_stage: "webdriver_launch_options", error_kind: "unsupported" }
  );
}

export async function webDriverActivateApp(device: WebDriverDevice, appId: string): Promise<void> {
  await mobile(device, "activateApp", appArgs(device, appId));
}

/** UiAutomator2 fails when the app still runs after `timeout`, 500 ms by default. */
const ANDROID_TERMINATE_TIMEOUT_MS = 10_000;

export async function webDriverTerminateApp(
  device: WebDriverDevice,
  appId: string
): Promise<boolean> {
  const timeout = device.os === "android" ? { timeout: ANDROID_TERMINATE_TIMEOUT_MS } : {};
  const answer = await mobile(device, "terminateApp", { ...appArgs(device, appId), ...timeout });
  return answer !== false;
}

export async function webDriverOpenUrl(
  device: WebDriverDevice,
  url: string,
  appId?: string
): Promise<void> {
  const app = appId ? { [device.os === "android" ? "package" : "bundleId"]: appId } : {};
  await mobile(device, "deepLink", { url, ...app });
}

const ANDROID_KEYCODES: Record<string, number> = {
  home: 3,
  back: 4,
  power: 26,
  volumeUp: 24,
  volumeDown: 25,
  appSwitch: 187,
};

const IOS_BUTTONS: Record<string, string> = {
  volumeUp: "volumeup",
  volumeDown: "volumedown",
};

/** XCUITest's home press does nothing on some simulators (iOS 27.1); bringing SpringBoard forward works everywhere. */
const IOS_HOME_SCREEN_BUNDLE_ID = "com.apple.springboard";

const WEBDRIVER_ANDROID_BUTTONS = Object.keys(ANDROID_KEYCODES);
const WEBDRIVER_IOS_BUTTONS = ["home", ...Object.keys(IOS_BUTTONS)];

export async function webDriverPressButton(device: WebDriverDevice, button: string): Promise<void> {
  if (device.os === "android") {
    const keycode = ANDROID_KEYCODES[button];
    if (keycode === undefined)
      throw unsupportedButton(button, "Android", WEBDRIVER_ANDROID_BUTTONS);
    await mobile(device, "pressKey", { keycode });
    return;
  }
  if (button === "home") {
    await webDriverActivateApp(device, IOS_HOME_SCREEN_BUNDLE_ID);
    return;
  }
  const name = IOS_BUTTONS[button];
  if (name === undefined) throw unsupportedButton(button, "iOS", WEBDRIVER_IOS_BUTTONS);
  await mobile(device, "pressButton", { name });
}

function unsupportedButton(
  button: string,
  system: string,
  supported: string[]
): InvalidToolInputError {
  return new InvalidToolInputError(
    `Button '${button}' is not available on a WebDriver ${system} device. Supported: ${supported.join(", ")}.`,
    { failure_stage: "webdriver_button_resolve", error_kind: "unsupported" }
  );
}
