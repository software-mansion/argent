import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { FAILURE_CODES } from "@argent/registry";
import { InvalidToolInputError } from "../capability";
import { scaleDecodedPng } from "../png-scale";
import { webDriverCommand, type WebDriverDevice } from "./sessions";
import { hubError } from "./wire";

interface WindowRect {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

const TAP_HOLD_MS = 50;
const MULTI_TAP_GAP_MS = 100;

/** The screen size in the units W3C actions take (Android pixels, iOS points). */
export async function windowRect(device: WebDriverDevice): Promise<WindowRect> {
  const rect = (await webDriverCommand(device, "GET", "/window/rect")) as Partial<WindowRect>;
  return { width: rect.width ?? 0, height: rect.height ?? 0 };
}

function toWindowPoint(rect: WindowRect, x: number, y: number): Point {
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max - 1, Math.round(v * max)));
  return { x: clamp(x, rect.width), y: clamp(y, rect.height) };
}

function touchActions(id: string, steps: unknown[]): unknown {
  return {
    actions: [{ type: "pointer", id, parameters: { pointerType: "touch" }, actions: steps }],
  };
}

async function performActions(device: WebDriverDevice, actions: unknown): Promise<void> {
  await webDriverCommand(device, "POST", "/actions", { body: actions });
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
  const point = toWindowPoint(await windowRect(device), x, y);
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
  await performActions(device, touchActions("finger", steps));
}

export interface WebDriverStroke {
  points: Point[];
  durationMs: number;
  /** Rest at the last point before lifting, so the release has no fling. */
  endHoldMs?: number;
}

/** A one-finger drag through `points` (fractions of the screen) over `durationMs`. */
export async function webDriverStroke(
  device: WebDriverDevice,
  { points, durationMs, endHoldMs = 0 }: WebDriverStroke
): Promise<void> {
  const rect = await windowRect(device);
  const [first, ...rest] = points.map((p) => toWindowPoint(rect, p.x, p.y));
  if (!first) return;
  const stepMs = rest.length > 0 ? Math.max(1, Math.round(durationMs / rest.length)) : 0;
  await performActions(
    device,
    touchActions("finger", [
      { type: "pointerMove", duration: 0, x: first.x, y: first.y },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 20 },
      ...rest.map((p) => ({ type: "pointerMove", duration: stepMs, x: p.x, y: p.y })),
      ...(endHoldMs > 0 ? [{ type: "pause", duration: endHoldMs }] : []),
      { type: "pointerUp", button: 0 },
    ])
  );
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

const WEBDRIVER_KEY_NAMES = Object.keys(WEBDRIVER_KEYS);

export function webDriverKeyValue(key: string): string {
  const lower = key.toLowerCase();
  const value = Object.hasOwn(WEBDRIVER_KEYS, lower) ? WEBDRIVER_KEYS[lower] : undefined;
  if (value === undefined) {
    throw new InvalidToolInputError(
      `Key '${key}' is not available on a WebDriver device. Supported: ` +
        `${WEBDRIVER_KEY_NAMES.join(", ")}.`,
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

/** Android's focused element can be a launcher icon; only an EditText takes text. */
const ANDROID_FOCUSED_FIELD = 'new UiSelector().focused(true).className("android.widget.EditText")';

/** The focused text field, or null when none has focus. */
async function focusedFieldId(device: WebDriverDevice): Promise<string | null> {
  const lookup =
    device.os === "android"
      ? webDriverCommand(device, "POST", "/element", {
          body: { using: "-android uiautomator", value: ANDROID_FOCUSED_FIELD },
        })
      : webDriverCommand(device, "GET", "/element/active");
  try {
    const element = (await lookup) as Record<string, string> | null;
    return element?.[W3C_ELEMENT_KEY] ?? element?.ELEMENT ?? null;
  } catch {
    return null;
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
    body: { text, value: [...text] },
  });
}

/** UiAutomator2 drivers before 1.44.0 (Appium 1.16 and older) have no `mobile: type`. */
function isUnknownCommand(err: unknown): boolean {
  const answer = hubError(err);
  return answer?.error === "unknown command" || answer?.error === "unknown method";
}

/**
 * Types at the cursor of the focused field. UiAutomator2 runs the element value
 * command as a replace of the whole text, and its key actions cannot type
 * non-ASCII characters. iOS (XCUITest) types only through the focused element.
 * Returns a warning when the text replaced the field's content.
 */
export async function webDriverType(
  device: WebDriverDevice,
  text: string
): Promise<string | undefined> {
  const element = await focusedFieldId(device);
  if (!element) throw noFocusedField();
  if (device.os === "ios") {
    await setElementValue(device, element, text);
    return undefined;
  }
  try {
    await mobile(device, "type", { text });
    return undefined;
  } catch (err) {
    if (!isUnknownCommand(err)) throw err;
    await setElementValue(device, element, text);
    return (
      "The text replaced the field's content: the UiAutomator2 driver on the hub is older " +
      "than 1.44.0 and cannot type at the cursor. To add text, type the whole new value."
    );
  }
}

async function webDriverKeyActions(device: WebDriverDevice, values: string[]): Promise<void> {
  const actions = values.flatMap((value) => [
    { type: "keyDown", value },
    { type: "keyUp", value },
  ]);
  await performActions(device, { actions: [{ type: "key", id: "keyboard", actions }] });
}

/** Presses a named key. iOS keys go to the focused field, the only target XCUITest has for them. */
export async function webDriverPressKey(device: WebDriverDevice, key: string): Promise<void> {
  const value = webDriverKeyValue(key);
  if (device.os === "android") {
    await webDriverKeyActions(device, [value]);
    return;
  }
  const element = await focusedFieldId(device);
  if (!element) throw noFocusedField();
  await webDriverCommand(device, "POST", `/element/${element}/value`, {
    body: { text: value, value: [value] },
  });
}

/** Empties the focused field. */
export async function webDriverClearFocused(device: WebDriverDevice): Promise<void> {
  const element = await focusedFieldId(device);
  if (!element) throw noFocusedField();
  await webDriverCommand(device, "POST", `/element/${element}/clear`, { body: {} });
}

async function mobile(device: WebDriverDevice, script: string, args: unknown): Promise<unknown> {
  return webDriverCommand(device, "POST", "/execute/sync", {
    body: { script: `mobile: ${script}`, args: [args] },
  });
}

function appArgs(device: WebDriverDevice, appId: string): Record<string, string> {
  return device.os === "android" ? { appId } : { bundleId: appId };
}

export async function webDriverActivateApp(device: WebDriverDevice, appId: string): Promise<void> {
  await mobile(device, "activateApp", appArgs(device, appId));
}

export async function webDriverTerminateApp(
  device: WebDriverDevice,
  appId: string
): Promise<boolean> {
  return (await mobile(device, "terminateApp", appArgs(device, appId))) !== false;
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
