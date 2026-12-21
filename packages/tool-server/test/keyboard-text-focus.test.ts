import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal, type DeviceInfo } from "@argent/registry";

const { adbShell, isAndroidTv } = vi.hoisted(() => ({
  adbShell: vi.fn(async (_serial: string, _cmd: string, _opts?: unknown): Promise<string> => ""),
  isAndroidTv: vi.fn(async (_serial: string): Promise<boolean> => false),
}));
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell,
  isAndroidTv,
}));

vi.mock("../src/utils/apksim", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/apksim")>()),
  isApksim: async () => false,
}));

vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: async () => false,
}));

import { makeIosImpl } from "../src/tools/keyboard/platforms/ios";
import { FOCUS_PROBE_TIMING, makeAndroidImpl } from "../src/tools/keyboard/platforms/android";
import { READBACK_TIMING } from "../src/tools/keyboard/ios-readback";
import type { AXTreeNode } from "../src/blueprints/ax-service";
import { FOCUS_WAIT_TIMING } from "../src/utils/ios-focus-wait";

const IOS_SIM: DeviceInfo = { id: "TEST-UDID", platform: "ios", kind: "simulator" };
const ANDROID: DeviceInfo = { id: "emulator-5554", platform: "android", kind: "emulator" };

function registryWith(api: unknown) {
  return { resolveService: vi.fn(async () => api) } as never;
}

async function failureCode(run: Promise<unknown>): Promise<string | undefined> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e
  );
  return err === undefined ? undefined : getFailureSignal(err)?.error_code;
}

const FOCUSED_FIELD: AXTreeNode = {
  index: 0,
  elementType: 49,
  frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
  value: "",
  traits: ["isEditing"],
};

function iosScreen(nodes: AXTreeNode[], firstResponder: boolean) {
  const keys: number[] = [];
  return {
    keys,
    api: {
      degraded: false,
      tree: vi.fn(async () => ({ alertVisible: false, nodes, truncated: false })),
      fill: vi.fn(async () => ({ focused: firstResponder, verified: false })),
      pressKey: vi.fn(async (_direction: string, keyCode: number) => keys.push(keyCode)),
    },
  };
}

describe("keyboard text with nothing focused", () => {
  const saved = { ...READBACK_TIMING };
  const savedFocusWait = { ...FOCUS_WAIT_TIMING };
  beforeEach(() => {
    Object.assign(READBACK_TIMING, { resolveMs: 50, focusResolveMs: 50, treeMs: 50, checkMs: 300 });
    Object.assign(FOCUS_WAIT_TIMING, { budgetMs: 60, pollMs: 10 });
    adbShell.mockClear();
  });
  afterEach(() => {
    Object.assign(READBACK_TIMING, saved);
    Object.assign(FOCUS_WAIT_TIMING, savedFocusWait);
  });

  it("iOS simulator: fails and sends no key when the app has no first responder", async () => {
    const screen = iosScreen([], false);
    const run = makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(await failureCode(run)).toBe(FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED);
    expect(screen.keys).toEqual([]);
  });

  it("iOS simulator: types into a field that takes focus after the call", async () => {
    const screen = iosScreen([], true);
    screen.api.fill
      .mockResolvedValueOnce({ focused: false, verified: false })
      .mockResolvedValueOnce({ focused: false, verified: false });
    await makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
  });

  it("iOS simulator: fails when a page script marks an input as edited but the app has no first responder", async () => {
    const screen = iosScreen([FOCUSED_FIELD], false);
    screen.api.tree.mockResolvedValueOnce({ alertVisible: false, nodes: [], truncated: false });
    const run = makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(await failureCode(run)).toBe(FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED);
    expect(screen.keys).toEqual([]);
  });

  const APP: AXTreeNode = { index: 0, elementType: 2, label: "Settings" };
  const UNFOCUSED_BUTTON: AXTreeNode = {
    index: 1,
    parentIndex: 0,
    elementType: 9,
    label: "General",
  };

  it("iOS simulator: fails also on a simulator booted without boot-device", async () => {
    const screen = iosScreen([APP, UNFOCUSED_BUTTON], false);
    const run = makeIosImpl(registryWith({ ...screen.api, degraded: true })).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(await failureCode(run)).toBe(FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED);
    expect(screen.keys).toEqual([]);
  });

  it("iOS simulator: types into a web input a simulator booted without boot-device reads untyped", async () => {
    const webInput: AXTreeNode = {
      ...FOCUSED_FIELD,
      elementType: 0,
      traits: ["textEntry", "isEditing"],
    };
    const screen = iosScreen([webInput], false);
    await makeIosImpl(registryWith({ ...screen.api, degraded: true })).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
  });

  it("iOS simulator: types when a simulator booted without boot-device reads a banner but not the app", async () => {
    const screen = iosScreen(
      [APP, { index: 1, label: "SpringBoard" }, { index: 2, parentIndex: 1, label: "New message" }],
      false
    );
    await makeIosImpl(registryWith({ ...screen.api, degraded: true })).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
    expect(screen.api.fill).not.toHaveBeenCalled();
  });

  it("iOS simulator: types when a simulator booted without boot-device reads only the app", async () => {
    const screen = iosScreen([APP], false);
    await makeIosImpl(registryWith({ ...screen.api, degraded: true })).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
    expect(screen.api.fill).not.toHaveBeenCalled();
  });

  it("iOS simulator: types into a field the tree shows focused, without the slower check", async () => {
    const screen = iosScreen([FOCUSED_FIELD], false);
    await makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
    expect(screen.api.fill).not.toHaveBeenCalledWith("", { check: true });
  });

  it("iOS simulator: types when focus is outside the tree but the app has a first responder", async () => {
    const screen = iosScreen([], true);
    await makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
  });

  it("iOS simulator: types when the tree read gives up", async () => {
    const screen = iosScreen([], false);
    screen.api.tree.mockImplementation(() => new Promise(() => {}));
    await makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, text: "hi", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
    expect(screen.api.fill).not.toHaveBeenCalled();
  });

  it("iOS simulator: presses a named key with nothing focused", async () => {
    const screen = iosScreen([], false);
    await makeIosImpl(registryWith(screen.api)).handler(
      {},
      { udid: IOS_SIM.id, key: "enter", delayMs: 0 },
      IOS_SIM
    );

    expect(screen.keys.length).toBeGreaterThan(0);
  });

  function androidHelper(xml: string, focused: boolean) {
    return {
      getHierarchy: vi.fn(async () => ({ xml })),
      setText: vi.fn(async () => ({ focused, verified: false })),
    };
  }
  const typedOverAdb = () => adbShell.mock.calls.some(([, cmd]) => cmd.startsWith("input"));

  it("Android: fails and types nothing when the helper finds no focused input", async () => {
    const helper = androidHelper('<node focused="true" class="android.widget.Button">', false);
    const run = makeAndroidImpl(registryWith(helper)).handler(
      {},
      { udid: ANDROID.id, text: "hi" },
      ANDROID
    );

    expect(await failureCode(run)).toBe(FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED);
    expect(typedOverAdb()).toBe(false);
  });

  it("Android: types into a focused editable node without the helper's check", async () => {
    const helper = androidHelper('<node focused="true" editable="true">', false);
    await makeAndroidImpl(registryWith(helper)).handler(
      {},
      { udid: ANDROID.id, text: "hi" },
      ANDROID
    );

    expect(typedOverAdb()).toBe(true);
    expect(helper.setText).not.toHaveBeenCalled();
  });

  const chromeWindow = (pageLabel: string) =>
    '<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="" focused="false" window-type="1" window-focused="true">' +
    '<node index="0" text="" resource-id="com.android.chrome:id/compositor_view_holder" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="" focusable="false" focused="false">' +
    `<node index="1" text="" resource-id="" class="android.widget.FrameLayout" package="com.android.chrome" content-desc="${pageLabel}" focusable="true" focused="true" />` +
    "</node></node>";

  it("Android: types when a Chrome page has focus, in any UI language", async () => {
    for (const label of ["Web View", "Webansicht"]) {
      adbShell.mockClear();
      const helper = androidHelper(chromeWindow(label), false);
      await makeAndroidImpl(registryWith(helper)).handler(
        {},
        { udid: ANDROID.id, text: "hi" },
        ANDROID
      );

      expect(typedOverAdb()).toBe(true);
      expect(helper.setText).not.toHaveBeenCalled();
    }
  });

  it("Android: fails when the focused input is in a window behind the focused one", async () => {
    const helper = androidHelper(
      '<node class="android.widget.FrameLayout" package="com.acme" window-type="1" window-focused="true">' +
        '<node class="android.widget.Button" focused="false" /></node>' +
        '<node class="android.widget.FrameLayout" package="com.acme" window-type="1" window-focused="false">' +
        '<node class="android.widget.EditText" focused="true" editable="true" /></node>',
      false
    );
    const run = makeAndroidImpl(registryWith(helper)).handler(
      {},
      { udid: ANDROID.id, text: "hi" },
      ANDROID
    );

    expect(await failureCode(run)).toBe(FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED);
    expect(typedOverAdb()).toBe(false);
  });

  it("Android: types when an app's WebView has focus", async () => {
    const helper = androidHelper('<node class="android.webkit.WebView" focused="true">', false);
    await makeAndroidImpl(registryWith(helper)).handler(
      {},
      { udid: ANDROID.id, text: "hi" },
      ANDROID
    );

    expect(typedOverAdb()).toBe(true);
  });

  it("Android: types when the helper cannot start", async () => {
    const registry = {
      resolveService: vi.fn(async () => {
        throw new Error("install refused");
      }),
    } as never;
    await makeAndroidImpl(registry).handler({}, { udid: ANDROID.id, text: "hi" }, ANDROID);

    expect(typedOverAdb()).toBe(true);
  });

  it("Android: types when the helper does not answer within the budget", async () => {
    const saved = FOCUS_PROBE_TIMING.budgetMs;
    FOCUS_PROBE_TIMING.budgetMs = 50;
    try {
      const helper = androidHelper("<node>", false);
      helper.getHierarchy.mockImplementation(() => new Promise(() => {}));
      await makeAndroidImpl(registryWith(helper)).handler(
        {},
        { udid: ANDROID.id, text: "hi" },
        ANDROID
      );

      expect(typedOverAdb()).toBe(true);
    } finally {
      FOCUS_PROBE_TIMING.budgetMs = saved;
    }
  });

  it("Android: presses a named key with nothing focused", async () => {
    const helper = androidHelper("<node>", false);
    await makeAndroidImpl(registryWith(helper)).handler(
      {},
      { udid: ANDROID.id, key: "enter" },
      ANDROID
    );

    expect(typedOverAdb()).toBe(true);
    expect(helper.getHierarchy).not.toHaveBeenCalled();
  });
});
