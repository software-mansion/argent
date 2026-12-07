import { describe, expect, it, vi, beforeEach } from "vitest";
import { Registry } from "@argent/registry";
import type { DescribeNode } from "../src/tools/describe/contract";
import { InvalidToolInputError } from "../src/utils/capability";

const {
  describeIosMock,
  describeAndroidMock,
  isTvOsSimulatorMock,
  isAndroidTvMock,
  sendCommandMock,
  pressKeyMock,
} = vi.hoisted(() => ({
  describeIosMock: vi.fn(),
  describeAndroidMock: vi.fn(),
  isTvOsSimulatorMock: vi.fn(async () => false),
  isAndroidTvMock: vi.fn(async () => false),
  sendCommandMock: vi.fn(async () => ({ ok: true })),
  pressKeyMock: vi.fn(),
}));

vi.mock("../src/tools/describe/platforms/ios", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/ios")>()),
  describeIos: describeIosMock,
}));

vi.mock("../src/tools/describe/platforms/android", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/android")>()),
  describeAndroid: describeAndroidMock,
}));

vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: isTvOsSimulatorMock,
}));

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  isAndroidTv: isAndroidTvMock,
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDeps: vi.fn(async () => {}),
}));

vi.mock("../src/utils/simulator-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/simulator-client")>()),
  sendCommand: sendCommandMock,
}));

import { noteTypedSecrets } from "../src/utils/typed-secrets";
import {
  TargetAmbiguousError,
  TargetNotFoundError,
  resolveTargetInTree,
} from "../src/utils/resolve-target";
import { createGestureTapTool } from "../src/tools/gesture-tap";
import { createKeyboardTool } from "../src/tools/keyboard";
import { createRunSequenceTool } from "../src/tools/run-sequence";

function leaf(
  partial: Partial<DescribeNode> & { role: string; frame: DescribeNode["frame"] }
): DescribeNode {
  return { children: [], ...partial };
}

const IOS_UDID = "809A848B-1671-4A72-B9C9-B1683D95973E";
const ANDROID_UDID = "emulator-5554";

describe("resolveTargetInTree", () => {
  it("resolves an unambiguous element to its clipped center coordinate", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "General",
          identifier: "com.apple.settings.general",
          frame: { x: 0.04, y: 0.34, width: 0.92, height: 0.06 },
        }),
      ],
    };

    expect(resolveTargetInTree(root, { text: "General" })).toEqual({
      x: 0.5,
      y: 0.37,
      role: "AXButton",
      label: "General",
      identifier: "com.apple.settings.general",
    });
  });

  it("prefers exact matches over substring hits without false ambiguity", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "General",
          frame: { x: 0.04, y: 0.2, width: 0.92, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "General Preferences Overview",
          frame: { x: 0.04, y: 0.5, width: 0.92, height: 0.06 },
        }),
      ],
    };

    const resolved = resolveTargetInTree(root, { text: "general" });
    expect(resolved.label).toBe("General");
    expect(resolved.y).toBe(0.23);
  });

  it("clusters overlapping button + inner label nodes and prefers tapPoint / interactive control", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Live Text",
          value: "0",
          frame: { x: 0.05, y: 0.5, width: 0.9, height: 0.06 },
          tapPoint: { x: 0.832, y: 0.53 },
        }),
        leaf({
          role: "AXStaticText",
          label: "Live Text",
          frame: { x: 0.09, y: 0.51, width: 0.3, height: 0.04 },
        }),
      ],
    };

    const resolved = resolveTargetInTree(root, { text: "Live Text" });
    expect(resolved).toMatchObject({ x: 0.832, y: 0.53, role: "AXButton", label: "Live Text" });
  });

  it("fails fast with candidates on multiple distinct matches and supports explicit 0-based index", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Delete",
          frame: { x: 0.1, y: 0.3, width: 0.2, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Delete",
          frame: { x: 0.1, y: 0.6, width: 0.2, height: 0.06 },
        }),
      ],
    };

    expect(() => resolveTargetInTree(root, { text: "Delete" })).toThrow(TargetAmbiguousError);
    expect(() => resolveTargetInTree(root, { text: "Delete" })).toThrow(/\[0\].*\[1\]/s);

    expect(resolveTargetInTree(root, { text: "Delete", index: 0 }).y).toBe(0.33);
    expect(resolveTargetInTree(root, { text: "Delete", index: 1 }).y).toBe(0.63);
    expect(() => resolveTargetInTree(root, { text: "Delete", index: 2 })).toThrow(/out of range/);
  });

  it("prefers the frontmost layer when a modal overlays a background button", () => {
    const root: DescribeNode = {
      role: "AXApplication",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Continue",
          frame: { x: 0.1, y: 0.8, width: 0.8, height: 0.06 },
          layer: 0,
        }),
        leaf({
          role: "AXButton",
          label: "Continue",
          frame: { x: 0.2, y: 0.4, width: 0.6, height: 0.06 },
          layer: 1,
        }),
      ],
    };

    expect(resolveTargetInTree(root, { text: "Continue" }).y).toBe(0.43);
  });

  it("throws TargetNotFoundError when nothing matches", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [],
    };
    expect(() => resolveTargetInTree(root, { text: "Missing" })).toThrow(TargetNotFoundError);
  });

  it("restricts editable mode to input fields and never selects a static label", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXStaticText",
          label: "Password",
          frame: { x: 0.05, y: 0.2, width: 0.4, height: 0.03 },
        }),
        leaf({
          role: "AXTextField",
          value: "Enter your password",
          password: true,
          frame: { x: 0.05, y: 0.25, width: 0.9, height: 0.05 },
        }),
      ],
    };

    const resolved = resolveTargetInTree(root, { text: "Password" }, { mode: "editable" });
    expect(resolved).toMatchObject({ role: "AXTextField", x: 0.5, y: 0.275 });

    const labelOnly: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXStaticText",
          label: "Password",
          frame: { x: 0.05, y: 0.2, width: 0.4, height: 0.03 },
        }),
      ],
    };
    expect(() =>
      resolveTargetInTree(labelOnly, { text: "Password" }, { mode: "editable" })
    ).toThrow(TargetNotFoundError);
  });

  it("never merges distinct interactive controls inside a matched container or adjacent toolbar icons", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "ViewGroup",
          label: "Delete card",
          clickable: true,
          frame: { x: 0.05, y: 0.2, width: 0.9, height: 0.2 },
          children: [
            leaf({
              role: "Button",
              label: "Delete A",
              clickable: true,
              frame: { x: 0.1, y: 0.25, width: 0.3, height: 0.05 },
            }),
            leaf({
              role: "Button",
              label: "Delete B",
              clickable: true,
              frame: { x: 0.5, y: 0.25, width: 0.3, height: 0.05 },
            }),
          ],
        },
      ],
    };

    expect(() => resolveTargetInTree(root, { text: "Delete" })).toThrow(TargetAmbiguousError);

    const toolbar: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Icon",
          frame: { x: 0.1, y: 0.05, width: 0.015, height: 0.03 },
        }),
        leaf({
          role: "AXButton",
          label: "Icon",
          frame: { x: 0.118, y: 0.05, width: 0.015, height: 0.03 },
        }),
      ],
    };
    expect(() => resolveTargetInTree(toolbar, { text: "Icon" })).toThrow(TargetAmbiguousError);
  });

  it("excludes collapsed iOS software keyboard keys and rejects disabled-only or wide-switch/slider targets", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];
    const keys: DescribeNode[] = [];
    qwerty.forEach((row, r) =>
      row.forEach((l, c) =>
        keys.push(
          leaf({
            role: "AXGroup",
            label: l,
            frame: { x: 0.01 + c * 0.098, y: 0.675 + r * 0.062, width: 0.095, height: 0.06 },
          })
        )
      )
    );
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        ...keys,
        leaf({
          role: "AXButton",
          label: "shift",
          identifier: "shift",
          frame: { x: 0.01, y: 0.8, width: 0.12, height: 0.06 },
        }),
        leaf({
          role: "AXGroup",
          label: " ",
          identifier: "space",
          frame: { x: 0.25, y: 0.86, width: 0.5, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Search",
          identifier: "Search",
          frame: { x: 0.76, y: 0.86, width: 0.22, height: 0.06 },
        }),
        leaf({ role: "AXButton", label: "M", frame: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 } }),
        leaf({
          role: "AXButton",
          label: "Save",
          disabled: true,
          frame: { x: 0.1, y: 0.3, width: 0.2, height: 0.05 },
        }),
        leaf({
          role: "AXButton",
          label: "Show Borders",
          value: "0",
          frame: { x: 0.09, y: 0.4, width: 0.82, height: 0.04 },
        }),
        leaf({
          role: "AXSlider",
          label: "Brightness",
          frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.04 },
        }),
      ],
    };

    // App button "M" wins unambiguously because keyboard "M" is excluded.
    expect(resolveTargetInTree(root, { text: "M" }).y).toBe(0.225);
    expect(() => resolveTargetInTree(root, { text: "Save" })).toThrow(/disabled/);
    expect(() => resolveTargetInTree(root, { text: "Show Borders" })).toThrow(
      InvalidToolInputError
    );
    expect(() => resolveTargetInTree(root, { text: "Brightness" })).toThrow(InvalidToolInputError);
  });

  it("redacts typed secrets in candidate lists and omits value from resolved targets", () => {
    const devId = "SECRET-REDACT-DEVICE";
    noteTypedSecrets(devId, [{ name: "PW", value: "hunter2secret" }]);
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          label: "Email hunter2secret",
          value: "hunter2secret",
          frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.05 },
        }),
        leaf({
          role: "AXTextField",
          label: "Confirm hunter2secret",
          value: "hunter2secret",
          frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
        }),
      ],
    };

    try {
      resolveTargetInTree(root, { role: "AXTextField" }, { mode: "editable", deviceId: devId });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TargetAmbiguousError);
      expect((err as Error).message).not.toContain("hunter2secret");
    }

    const single = resolveTargetInTree(
      root,
      { role: "AXTextField", index: 0 },
      { mode: "editable", deviceId: devId }
    );
    expect(JSON.stringify(single)).not.toContain("hunter2secret");
    expect("value" in single).toBe(false);
  });

  it("ranks exact static-text tappables ahead of substring-matching interactive buttons", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXStaticText",
          label: "Delete",
          frame: { x: 0.1, y: 0.3, width: 0.2, height: 0.04 },
        }),
        leaf({
          role: "AXButton",
          label: "Delete account",
          frame: { x: 0.1, y: 0.5, width: 0.4, height: 0.05 },
        }),
      ],
    };

    const resolved = resolveTargetInTree(root, { text: "Delete" });
    expect(resolved).toMatchObject({ role: "AXStaticText", label: "Delete", y: 0.32 });
  });

  it("refuses targets occluded by the software keyboard band while allowing keyboard action keys in tap mode", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];
    const keys: DescribeNode[] = [];
    qwerty.forEach((row, r) =>
      row.forEach((l, c) =>
        keys.push(
          leaf({
            role: "AXGroup",
            label: l,
            frame: { x: 0.01 + c * 0.098, y: 0.675 + r * 0.062, width: 0.095, height: 0.06 },
          })
        )
      )
    );
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          label: "Notes",
          frame: { x: 0.05, y: 0.72, width: 0.9, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Done",
          identifier: "done",
          frame: { x: 0.05, y: 0.86, width: 0.25, height: 0.06 },
        }),
        ...keys,
        leaf({
          role: "AXButton",
          label: "shift",
          identifier: "shift",
          frame: { x: 0.01, y: 0.8, width: 0.12, height: 0.06 },
        }),
        leaf({
          role: "AXGroup",
          label: " ",
          identifier: "space",
          frame: { x: 0.25, y: 0.86, width: 0.5, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Search",
          identifier: "Search",
          frame: { x: 0.76, y: 0.86, width: 0.22, height: 0.06 },
        }),
      ],
    };

    expect(() => resolveTargetInTree(root, { text: "Notes" }, { mode: "editable" })).toThrow(
      /software keyboard/i
    );
    expect(() => resolveTargetInTree(root, { text: "Notes" }, { mode: "tap" })).toThrow(
      /software keyboard/i
    );
    // An app button with identifier "done" behind the keyboard is still refused.
    expect(() => resolveTargetInTree(root, { text: "Done" }, { mode: "tap" })).toThrow(
      /software keyboard/i
    );
    // Tapping a real keyboard action button (Search) remains allowed in tap mode.
    expect(resolveTargetInTree(root, { text: "Search" }, { mode: "tap" })).toMatchObject({
      role: "AXButton",
      label: "Search",
    });
  });

  it("excludes Android IME keys and iOS Typing Predictions suggestions from matching", () => {
    const androidRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "Button",
          label: "Delete",
          clickable: true,
          identifier: "com.example.app:id/delete_btn",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.06 },
        }),
        leaf({
          role: "EditText",
          label: "Notes",
          clickable: true,
          identifier: "com.example.app:id/notes",
          frame: { x: 0.1, y: 0.75, width: 0.8, height: 0.06 },
        }),
        {
          role: "FrameLayout",
          identifier: "com.google.android.inputmethod.latin:id/keyboard_holder",
          frame: { x: 0, y: 0.6, width: 1, height: 0.4 },
          children: [
            leaf({
              role: "ImageView",
              label: "Delete",
              clickable: true,
              identifier: "com.google.android.inputmethod.latin:id/key_pos_del",
              frame: { x: 0.85, y: 0.78, width: 0.13, height: 0.06 },
            }),
          ],
        },
      ],
    };

    expect(resolveTargetInTree(androidRoot, { text: "Delete" })).toMatchObject({
      identifier: "com.example.app:id/delete_btn",
      y: 0.23,
    });
    // Field behind Gboard band is also refused.
    expect(() => resolveTargetInTree(androidRoot, { text: "Notes" }, { mode: "editable" })).toThrow(
      /software keyboard/i
    );

    const iosPredictionsRoot: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "General",
          frame: { x: 0.04, y: 0.34, width: 0.92, height: 0.06 },
        }),
        leaf({
          role: "AXGroup",
          label: "Typing Predictions",
          frame: { x: 0, y: 0.61, width: 1, height: 0.055 },
        }),
        leaf({
          role: "AXButton",
          label: "Generalnie",
          frame: { x: 0.02, y: 0.615, width: 0.3, height: 0.045 },
        }),
      ],
    };

    expect(resolveTargetInTree(iosPredictionsRoot, { text: "General" })).toMatchObject({
      label: "General",
      y: 0.37,
    });
    expect(() => resolveTargetInTree(iosPredictionsRoot, { text: "Generalnie" })).toThrow(
      TargetNotFoundError
    );
  });

  it("refuses matches whose tap point is covered by a later overlay or web modal backdrop", () => {
    // Flat iOS overlay (Settings Search): Developer sits on top of General at the same point.
    const iosOverlay: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "General",
          frame: { x: 0.04, y: 0.34, width: 0.92, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Developer",
          frame: { x: 0.04, y: 0.34, width: 0.92, height: 0.06 },
        }),
      ],
    };
    expect(() => resolveTargetInTree(iosOverlay, { text: "General" })).toThrow(
      /covered by AXButton "Developer"/
    );
    // The foreground node itself still resolves.
    expect(resolveTargetInTree(iosOverlay, { text: "Developer" })).toMatchObject({
      label: "Developer",
    });

    // Nested Chromium modal: backdrop covers Settings button behind it, while Close inside modal resolves.
    const webModal: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "main",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "button",
              value: "Settings",
              clickable: true,
              frame: { x: 0.05, y: 0.05, width: 0.15, height: 0.05 },
            }),
          ],
        },
        {
          role: "div",
          clickable: true,
          identifier: "modal-backdrop",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            {
              role: "dialog",
              label: "Confirm",
              frame: { x: 0.2, y: 0.25, width: 0.6, height: 0.4 },
              children: [
                leaf({
                  role: "button",
                  value: "Close",
                  clickable: true,
                  frame: { x: 0.3, y: 0.52, width: 0.4, height: 0.06 },
                }),
              ],
            },
          ],
        },
      ],
    };

    expect(() => resolveTargetInTree(webModal, { text: "Settings" })).toThrow(
      InvalidToolInputError
    );
    expect(() => resolveTargetInTree(webModal, { text: "Settings" })).toThrow(/covered by/);
    expect(resolveTargetInTree(webModal, { text: "Close" })).toMatchObject({
      role: "button",
      x: 0.5,
      y: 0.55,
    });

    // Android multi-window dump emits windows topmost-first: dialog window at index 0
    // is in front of background app window at index 1.
    const androidWindows: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AlertDialog",
          label: "Allow notifications",
          frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.35 },
          children: [
            leaf({
              role: "Button",
              label: "Allow",
              clickable: true,
              frame: { x: 0.5, y: 0.55, width: 0.35, height: 0.07 },
            }),
          ],
        },
        {
          role: "FrameLayout",
          clickable: true,
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "Button",
              label: "Background Action",
              clickable: true,
              frame: { x: 0.2, y: 0.45, width: 0.6, height: 0.08 },
            }),
          ],
        },
      ],
    };
    expect(
      resolveTargetInTree(androidWindows, { text: "Allow" }, { source: "android-devtools" })
    ).toMatchObject({ label: "Allow" });
    expect(() =>
      resolveTargetInTree(
        androidWindows,
        { text: "Background Action" },
        { source: "android-devtools" }
      )
    ).toThrow(/covered by AlertDialog/);
  });

  it("includes value in candidate lists for non-password Chromium buttons while hiding password values", () => {
    const webButtons: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "button",
          value: "Apply filter",
          clickable: true,
          frame: { x: 0.8, y: 0.17, width: 0.16, height: 0.04 },
        }),
        leaf({
          role: "button",
          value: "Apply coupon",
          clickable: true,
          frame: { x: 0.8, y: 0.246, width: 0.16, height: 0.04 },
        }),
      ],
    };
    try {
      resolveTargetInTree(webButtons, { text: "Apply" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TargetAmbiguousError);
      expect((err as Error).message).toContain('value="Apply filter"');
      expect((err as Error).message).toContain('value="Apply coupon"');
    }

    const passwordFields: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "input",
          label: "New Password",
          value: "topsecret1",
          password: true,
          frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.05 },
        }),
        leaf({
          role: "input",
          label: "Confirm Password",
          value: "topsecret2",
          password: true,
          frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
        }),
      ],
    };
    try {
      resolveTargetInTree(passwordFields, { text: "Password" }, { mode: "editable" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TargetAmbiguousError);
      expect((err as Error).message).not.toContain("topsecret1");
      expect((err as Error).message).not.toContain("topsecret2");
    }
  });

  it("refuses a disabled button even when an inner text span matches", () => {
    const root: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "button",
          disabled: true,
          clickable: true,
          frame: { x: 0.2, y: 0.5, width: 0.6, height: 0.06 },
          children: [
            leaf({
              role: "span",
              value: "Continue",
              frame: { x: 0.35, y: 0.51, width: 0.3, height: 0.04 },
            }),
          ],
        },
      ],
    };

    expect(() => resolveTargetInTree(root, { text: "Continue" })).toThrow(/disabled/);

    // Structural/window containers (e.g., locked Mac `AXWindow [disabled]`, Android
    // disabled `ViewGroup`, or `<fieldset disabled>` around a link) must NOT disable
    // enabled descendant controls.
    const lockedMacWindow: DescribeNode = {
      role: "AXApplication",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AXWindow",
          label: "MacWeb",
          disabled: true,
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXLink",
              label: "Continue as guest",
              clickable: true,
              frame: { x: 0.2, y: 0.5, width: 0.4, height: 0.05 },
            }),
          ],
        },
      ],
    };
    expect(resolveTargetInTree(lockedMacWindow, { text: "Continue as guest" })).toMatchObject({
      role: "AXLink",
      label: "Continue as guest",
    });

    // `<div role="link" aria-disabled="true"><span>Next</span></div>` refuses as disabled.
    const disabledAriaLink: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "link",
          disabled: true,
          clickable: true,
          frame: { x: 0.1, y: 0.5, width: 0.4, height: 0.05 },
          children: [
            leaf({
              role: "span",
              value: "Next",
              frame: { x: 0.15, y: 0.51, width: 0.15, height: 0.03 },
            }),
          ],
        },
      ],
    };
    expect(() => resolveTargetInTree(disabledAriaLink, { text: "Next" })).toThrow(/disabled/);

    // A disabled `<label>` blocks plain text inside it, but NEVER disables
    // working interactive controls (`<a>`, `<button>`, `<input>`) nested inside it.
    const disabledLabelWithControls: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "label",
          label: "I have read the Terms",
          disabled: true,
          frame: { x: 0.05, y: 0.4, width: 0.9, height: 0.06 },
          children: [
            leaf({
              role: "input",
              disabled: true,
              editable: false,
              clickable: true,
              frame: { x: 0.05, y: 0.41, width: 0.04, height: 0.04 },
            }),
            leaf({
              role: "span",
              value: "I agree",
              frame: { x: 0.1, y: 0.41, width: 0.2, height: 0.04 },
            }),
            leaf({
              role: "a",
              label: "Terms of Service",
              clickable: true,
              frame: { x: 0.35, y: 0.41, width: 0.3, height: 0.04 },
            }),
            leaf({
              role: "input",
              label: "Email address",
              clickable: true,
              frame: { x: 0.68, y: 0.41, width: 0.25, height: 0.04 },
            }),
          ],
        },
      ],
    };
    expect(() => resolveTargetInTree(disabledLabelWithControls, { text: "I agree" })).toThrow(
      /disabled/
    );
    expect(
      resolveTargetInTree(disabledLabelWithControls, { text: "Terms of Service" })
    ).toMatchObject({
      role: "a",
      label: "Terms of Service",
    });
    expect(
      resolveTargetInTree(
        disabledLabelWithControls,
        { text: "Email address" },
        { mode: "editable" }
      )
    ).toMatchObject({
      role: "input",
      label: "Email address",
    });
  });

  it("excludes non-text inputs and non-text comboboxes from editable mode", () => {
    const form: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "input",
          label: "Search products",
          frame: { x: 0.05, y: 0.2, width: 0.65, height: 0.05 },
        }),
        leaf({
          role: "input",
          label: "Search",
          value: "Search",
          editable: false,
          clickable: true,
          frame: { x: 0.72, y: 0.2, width: 0.23, height: 0.05 },
        }),
        leaf({
          role: "combobox",
          label: "Search scope",
          editable: false,
          clickable: true,
          frame: { x: 0.05, y: 0.3, width: 0.5, height: 0.05 },
        }),
      ],
    };

    const resolved = resolveTargetInTree(form, { text: "Search" }, { mode: "editable" });
    expect(resolved).toMatchObject({ role: "input", label: "Search products" });
  });

  it("never matches iOS switch 0/1 values as digits and prefers buttons over a search field's typed value", () => {
    const keypadWithSwitch: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          value: "0",
          frame: { x: 0.8, y: 0.2, width: 0.15, height: 0.04 },
        }),
        leaf({
          role: "AXGroup",
          label: "0",
          frame: { x: 0.4, y: 0.7, width: 0.2, height: 0.08 },
        }),
      ],
    };
    expect(resolveTargetInTree(keypadWithSwitch, { text: "0" })).toMatchObject({
      role: "AXGroup",
      label: "0",
      y: 0.74,
    });

    const searchScreen: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          value: "Alpha",
          focused: true,
          frame: { x: 0.05, y: 0.1, width: 0.9, height: 0.05 },
        }),
        leaf({
          role: "AXButton",
          label: "Alpha Settings",
          frame: { x: 0.05, y: 0.25, width: 0.9, height: 0.06 },
        }),
      ],
    };
    expect(resolveTargetInTree(searchScreen, { text: "Alpha" })).toMatchObject({
      role: "AXButton",
      label: "Alpha Settings",
    });

    // Empty unfocused iOS UITextField reports its placeholder in `value` (no `label`);
    // tapping `{ text: "Password" }` must focus the field rather than hitting "Forgot password?".
    const iosLoginScreen: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          value: "Password",
          frame: { x: 0.08, y: 0.4, width: 0.84, height: 0.05 },
        }),
        leaf({
          role: "AXButton",
          label: "Forgot password?",
          frame: { x: 0.2, y: 0.5, width: 0.6, height: 0.05 },
        }),
      ],
    };
    expect(resolveTargetInTree(iosLoginScreen, { text: "Password" })).toMatchObject({
      role: "AXTextField",
    });

    // Auto-focused empty iOS UITextField (`value="Email" [focused]`) must still
    // win over `"Confirm email"` when tapping `{ text: "Email" }`.
    const iosAutoFocusedSignup: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          value: "Email",
          focused: true,
          frame: { x: 0.08, y: 0.2, width: 0.84, height: 0.05 },
        }),
        leaf({
          role: "AXTextField",
          value: "Confirm email",
          focused: false,
          frame: { x: 0.08, y: 0.28, width: 0.84, height: 0.05 },
        }),
      ],
    };
    expect(resolveTargetInTree(iosAutoFocusedSignup, { text: "Email" })).toMatchObject({
      role: "AXTextField",
      y: 0.225,
    });
  });

  it("allows compact physical-iPhone switches and wide Android CheckedTextView rows", () => {
    const root: DescribeNode = {
      role: "Application",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXAdjustable",
          label: "Airplane Mode",
          value: "0",
          frame: { x: 0.8, y: 0.2, width: 0.14, height: 0.04 },
        }),
        leaf({
          role: "AXAdjustable",
          label: "Zoom Switch",
          value: "0",
          frame: { x: 0.78, y: 0.25, width: 0.197, height: 0.04 },
        }),
        leaf({
          role: "AXAdjustable",
          label: "Wide Toggle",
          value: "1",
          frame: { x: 0.05, y: 0.3, width: 0.9, height: 0.05 },
        }),
        leaf({
          role: "AXAdjustable",
          label: "Quantity",
          value: "1",
          frame: { x: 0.6, y: 0.38, width: 0.24, height: 0.04 },
        }),
        leaf({
          role: "CheckedTextView",
          label: "Option A",
          clickable: true,
          checkable: true,
          frame: { x: 0.05, y: 0.45, width: 0.9, height: 0.06 },
        }),
      ],
    };

    expect(resolveTargetInTree(root, { text: "Airplane Mode" })).toMatchObject({
      role: "AXAdjustable",
      label: "Airplane Mode",
    });
    expect(resolveTargetInTree(root, { text: "Zoom Switch" })).toMatchObject({
      role: "AXAdjustable",
      label: "Zoom Switch",
    });
    expect(() => resolveTargetInTree(root, { text: "Wide Toggle" })).toThrow(/wide switch/);
    expect(() => resolveTargetInTree(root, { text: "Quantity" })).toThrow(/center is unreliable/);
    expect(resolveTargetInTree(root, { text: "Option A" })).toMatchObject({
      role: "CheckedTextView",
      label: "Option A",
    });
  });
});

describe("gesture-tap with semantic target", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isTvOsSimulatorMock.mockResolvedValue(false);
  });

  it("resolves target live and taps the resolved coordinates", async () => {
    describeIosMock.mockResolvedValue({
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXButton",
            label: "General",
            identifier: "com.apple.settings.general",
            frame: { x: 0.04, y: 0.34, width: 0.92, height: 0.06 },
          }),
        ],
      },
    });
    const registry = new Registry();
    const tap = createGestureTapTool(registry);
    const res = await tap.execute(
      { simulatorServer: {} as never },
      { udid: IOS_UDID, target: { text: "General" } }
    );

    expect(res).toMatchObject({
      tapped: true,
      resolved: { x: 0.5, y: 0.37, role: "AXButton", label: "General" },
    });
    expect(sendCommandMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cmd: "touch", type: "Down", x: 0.5, y: 0.37 })
    );
  });

  it("rejects combining target with x/y or omitting both before touching the device", async () => {
    const tap = createGestureTapTool(new Registry());
    await expect(
      tap.execute({}, { udid: IOS_UDID, x: 0.5, y: 0.5, target: { text: "General" } })
    ).rejects.toThrow(InvalidToolInputError);
    await expect(tap.execute({}, { udid: IOS_UDID })).rejects.toThrow(InvalidToolInputError);
    await expect(tap.execute({}, { udid: IOS_UDID, x: 0.5 })).rejects.toThrow(
      InvalidToolInputError
    );
    expect(sendCommandMock).not.toHaveBeenCalled();
  });
});

describe("keyboard with semantic target and submit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isTvOsSimulatorMock.mockResolvedValue(false);
    isAndroidTvMock.mockResolvedValue(false);
  });

  function makeKeyboardRig() {
    const registry = new Registry();
    const tapTool = createGestureTapTool(registry);
    const keyboardTool = createKeyboardTool(registry);
    registry.registerTool(tapTool);
    registry.registerTool(keyboardTool);
    vi.spyOn(registry, "resolveService").mockResolvedValue({
      pressKey: pressKeyMock,
    } as never);
    return { registry, keyboardTool };
  }

  it("focuses target, types text, and submits with Enter when submit: true", async () => {
    describeIosMock
      .mockResolvedValueOnce({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextField",
              value: "Search",
              focused: false,
              frame: { x: 0.08, y: 0.9, width: 0.84, height: 0.04 },
            }),
          ],
        },
      })
      .mockResolvedValue({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextField",
              value: "Search",
              focused: true,
              frame: { x: 0.08, y: 0.9, width: 0.84, height: 0.04 },
            }),
          ],
        },
      });
    const { keyboardTool } = makeKeyboardRig();
    const res = await keyboardTool.execute(
      {},
      { udid: IOS_UDID, target: { role: "AXTextField" }, text: "hi", submit: true, delayMs: 0 }
    );

    expect(res.resolved).toMatchObject({ x: 0.5, y: 0.92, role: "AXTextField" });
    expect(res.submitted).toBe(true);
    expect(sendCommandMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cmd: "touch", type: "Down", x: 0.5, y: 0.92 })
    );
    // Typed "hi" + pressed Enter (HID usage 40)
    expect(pressKeyMock).toHaveBeenCalledWith("Down", 40);
  });

  it("refuses to type plain text on iOS and Android when focus stays on a different field", async () => {
    // iOS simulator: focus remains on adjacent Email (y=0.2..0.25) instead of Notes (y=0.26..0.31).
    describeIosMock.mockResolvedValue({
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXTextField",
            label: "Email",
            identifier: "email",
            focused: true,
            frame: { x: 0.08, y: 0.2, width: 0.84, height: 0.05 },
          }),
          leaf({
            role: "AXTextField",
            label: "Notes",
            identifier: "notes",
            focused: false,
            frame: { x: 0.08, y: 0.26, width: 0.84, height: 0.05 },
          }),
        ],
      },
    });
    const { keyboardTool } = makeKeyboardRig();
    await expect(
      keyboardTool.execute(
        {},
        { udid: IOS_UDID, target: { text: "Notes" }, text: "note", submit: true }
      )
    ).rejects.toThrow(/did not gain input focus/);
    expect(pressKeyMock).not.toHaveBeenCalled();

    // Android emulator: same check runs via describeAndroid.
    describeAndroidMock.mockResolvedValue({
      source: "uiautomator",
      tree: {
        role: "Screen",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "EditText",
            label: "Email",
            focused: true,
            clickable: true,
            frame: { x: 0.08, y: 0.2, width: 0.84, height: 0.05 },
          }),
          leaf({
            role: "EditText",
            label: "Notes",
            focused: false,
            clickable: true,
            frame: { x: 0.08, y: 0.5, width: 0.84, height: 0.05 },
          }),
        ],
      },
    });
    await expect(
      keyboardTool.execute({}, { udid: ANDROID_UDID, target: { text: "Notes" }, text: "note" })
    ).rejects.toThrow(/did not gain input focus/);
  });

  it("accepts focus when raising the keyboard scrolls the targeted field upward", async () => {
    describeIosMock
      .mockResolvedValueOnce({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextField",
              label: "Notes",
              focused: false,
              frame: { x: 0.08, y: 0.65, width: 0.84, height: 0.05 },
            }),
          ],
        },
      })
      .mockResolvedValue({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextField",
              label: "Notes",
              focused: true,
              frame: { x: 0.08, y: 0.35, width: 0.84, height: 0.05 },
            }),
          ],
        },
      });
    const { keyboardTool } = makeKeyboardRig();
    const res = await keyboardTool.execute(
      {},
      { udid: IOS_UDID, target: { text: "Notes" }, text: "ok", delayMs: 0 }
    );
    expect(res.resolved).toMatchObject({ label: "Notes", y: 0.675 });
  });

  it("rejects submit with key, submit without text, and submit on TV before resolving secrets", async () => {
    const { keyboardTool } = makeKeyboardRig();
    await expect(
      keyboardTool.execute({}, { udid: IOS_UDID, key: "enter", submit: true })
    ).rejects.toThrow(InvalidToolInputError);
    await expect(keyboardTool.execute({}, { udid: IOS_UDID, submit: true })).rejects.toThrow(
      InvalidToolInputError
    );

    isTvOsSimulatorMock.mockResolvedValue(true);
    await expect(
      keyboardTool.execute(
        {},
        { udid: IOS_UDID, text: "{{secret:MISSING_TV_SECRET}}", submit: true }
      )
    ).rejects.toThrow(/Apple TV/);
    expect(pressKeyMock).not.toHaveBeenCalled();

    // Unknown secret with target must fail BEFORE tapping the field.
    isTvOsSimulatorMock.mockResolvedValue(false);
    await expect(
      keyboardTool.execute(
        {},
        {
          udid: IOS_UDID,
          target: { text: "Password" },
          text: "{{secret:DEFINITELY_UNKNOWN_SECRET}}",
        }
      )
    ).rejects.toThrow(/DEFINITELY_UNKNOWN_SECRET/);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it("omits submitted: true with a warning when submit: true runs on a multiline textarea", async () => {
    describeIosMock
      .mockResolvedValueOnce({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextArea",
              label: "Bio",
              focused: false,
              frame: { x: 0.08, y: 0.3, width: 0.84, height: 0.15 },
            }),
          ],
        },
      })
      .mockResolvedValue({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextArea",
              label: "Bio",
              focused: true,
              frame: { x: 0.08, y: 0.3, width: 0.84, height: 0.15 },
            }),
          ],
        },
      });
    const { keyboardTool } = makeKeyboardRig();
    const res = await keyboardTool.execute(
      {},
      { udid: IOS_UDID, target: { text: "Bio" }, text: "hi", submit: true, delayMs: 0 }
    );
    // HID keycode 40 is Return/Enter, confirming Enter was sent alongside "hi" (3 keys total).
    expect(pressKeyMock).toHaveBeenCalledWith("Down", 40);
    expect(res.keys).toBe(3);
    expect(res.submitted).toBeUndefined();
    expect(res.warning).toMatch(/multiline/i);
  });

  it("refuses to type a secret when the targeted field does not gain focus after tapping", async () => {
    vi.stubEnv("ARGENT_SECRET_TEST_PW", "SuperSecret123");
    try {
      describeIosMock.mockResolvedValue({
        source: "ax-service",
        tree: {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          children: [
            leaf({
              role: "AXTextField",
              label: "Password",
              focused: false,
              frame: { x: 0.08, y: 0.4, width: 0.84, height: 0.05 },
            }),
          ],
        },
      });
      const { keyboardTool } = makeKeyboardRig();
      await expect(
        keyboardTool.execute(
          {},
          {
            udid: IOS_UDID,
            target: { text: "Password" },
            text: "{{secret:TEST_PW}}",
            submit: true,
          }
        )
      ).rejects.toThrow(/did not gain input focus/);
      expect(pressKeyMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("run-sequence with target steps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isTvOsSimulatorMock.mockResolvedValue(false);
  });

  it("waits for the tree to change from the pre-step screen before running the next target step", async () => {
    const screen1 = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXButton",
            label: "Next",
            identifier: "step1",
            frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
          }),
        ],
      },
    };
    const screen2 = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXButton",
            label: "Next",
            identifier: "step2",
            frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
          }),
        ],
      },
    };
    // Pre-step read + first two post-step reads still show screen1 (delayed
    // transition); reads 4 & 5 show settled screen2.
    let reads = 0;
    describeIosMock.mockImplementation(async () => {
      reads++;
      return reads <= 3 ? screen1 : screen2;
    });
    const seenAtInvoke: number[] = [];
    const invokeTool = vi.fn(async () => {
      seenAtInvoke.push(reads);
      return { tapped: true };
    });
    const registry = {
      getTool: vi.fn(() => undefined),
      invokeTool,
    } as unknown as Registry;
    const seq = createRunSequenceTool(registry);

    const result = await seq.execute(
      {},
      {
        udid: IOS_UDID,
        steps: [
          { tool: "gesture-tap", args: { target: { text: "Next" } }, delayMs: 0 },
          { tool: "gesture-tap", args: { target: { text: "Next" } }, delayMs: 0 },
        ],
      }
    );

    expect(result.completed).toBe(2);
    // Step 1 ran after the pre-step read (reads === 1); step 2 did NOT run after
    // the two matching screen1 reads (reads 2 & 3) and waited until two matching
    // screen2 reads completed (reads >= 5).
    expect(seenAtInvoke[0]).toBe(1);
    expect(seenAtInvoke[1]).toBeGreaterThanOrEqual(5);
  });
});
