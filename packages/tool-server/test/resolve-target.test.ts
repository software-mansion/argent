import { describe, expect, it, vi, beforeEach } from "vitest";
import { Registry } from "@argent/registry";
import type { DescribeNode } from "../src/tools/describe/contract";
import { InvalidToolInputError } from "../src/utils/capability";

const { describeIosMock, isTvOsSimulatorMock, sendCommandMock, pressKeyMock } = vi.hoisted(() => ({
  describeIosMock: vi.fn(),
  isTvOsSimulatorMock: vi.fn(async () => false),
  sendCommandMock: vi.fn(async () => ({ ok: true })),
  pressKeyMock: vi.fn(),
}));

vi.mock("../src/tools/describe/platforms/ios", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/ios")>()),
  describeIos: describeIosMock,
}));

vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: isTvOsSimulatorMock,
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
    describeIosMock.mockResolvedValue({
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXTextField",
            value: "Search",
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

  it("settles between two consecutive target gesture-taps (never treats them as a coordinate double-tap)", async () => {
    describeIosMock.mockResolvedValue({
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXButton",
            label: "About",
            frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
          }),
        ],
      },
    });
    const invokeTool = vi.fn(async () => ({ tapped: true }));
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
          { tool: "gesture-tap", args: { target: { text: "General" } }, delayMs: 0 },
          { tool: "gesture-tap", args: { target: { text: "About" } }, delayMs: 0 },
        ],
      }
    );

    expect(result.completed).toBe(2);
    // waitForStillTree called describeIos at least twice between the two target taps.
    expect(describeIosMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
