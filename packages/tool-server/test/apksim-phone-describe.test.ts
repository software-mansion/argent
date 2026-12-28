import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { describeAndroid } from "../src/tools/describe/platforms/android";
import { adbExecOutBinary, adbShell } from "../src/utils/adb";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(),
  adbExecOutBinary: vi.fn(),
}));

const serial = "emulator-5554";
const dump = (label: string) =>
  `<hierarchy rotation="0"><node class="android.widget.Button" text="${label}" bounds="[0,0][100,50]"/></hierarchy>`;

function helper() {
  const resolveService = vi.fn(async () => ({
    getHierarchy: async () => ({ xml: dump("Native") }),
    getScreenSize: async () => ({ width: 400, height: 800 }),
  }));
  return { registry: { resolveService } as unknown as Registry, resolveService };
}

describe("describe on aglose/apksim", () => {
  beforeEach(() => {
    vi.mocked(adbShell)
      .mockReset()
      .mockImplementation(async (_, command) => {
        if (command === "getprop ro.product.device") return "apksim_phone\n";
        if (command === "wm size") return "Physical size: 400x800";
        return "";
      });
    vi.mocked(adbExecOutBinary)
      .mockReset()
      .mockResolvedValue(Buffer.from(dump("Home")));
  });

  it("reads a fresh dump with normalized bounds without starting the helper", async () => {
    const { registry, resolveService } = helper();
    const first = await describeAndroid(registry, serial, undefined, false);
    expect(first.source).toBe("uiautomator");
    expect(first.tree.children[0]).toMatchObject({
      label: "Home",
      frame: { x: 0, y: 0, width: 0.25, height: 0.0625 },
    });

    vi.mocked(adbExecOutBinary).mockResolvedValueOnce(Buffer.from(dump("Settings")));
    const next = await describeAndroid(registry, serial, undefined, false);
    expect(next.tree.children[0]?.label).toBe("Settings");
    expect(resolveService).not.toHaveBeenCalled();
  });

  it("uses the helper again when another emulator takes the same serial", async () => {
    const { registry } = helper();
    await describeAndroid(registry, serial, undefined, false);
    vi.mocked(adbShell).mockResolvedValueOnce("emu64a");
    const result = await describeAndroid(registry, serial, undefined, false);
    expect(result.source).toBe("android-devtools");
    expect(adbExecOutBinary).toHaveBeenCalledTimes(1);
  });

  it("recovers through the helper when the dump fails", async () => {
    vi.mocked(adbExecOutBinary).mockResolvedValueOnce(Buffer.from("ERROR: no window"));
    const result = await describeAndroid(helper().registry, serial, undefined, false);
    expect(adbExecOutBinary).toHaveBeenCalledTimes(1);
    expect(result.tree.children[0]?.label).toBe("Native");
  });

  it("does not repeat the dump when both readers fail", async () => {
    vi.mocked(adbExecOutBinary).mockRejectedValueOnce(new Error("capture failed"));
    const { registry, resolveService } = helper();
    resolveService.mockRejectedValueOnce(new Error("helper unavailable"));
    await expect(describeAndroid(registry, serial, undefined, false)).rejects.toThrow(
      "helper unavailable"
    );
    expect(adbExecOutBinary).toHaveBeenCalledTimes(1);
  });

  it("keeps the normal fallback when the device property is unavailable", async () => {
    vi.mocked(adbShell).mockRejectedValueOnce(new Error("adb timed out"));
    const { registry, resolveService } = helper();
    resolveService.mockRejectedValueOnce(new Error("helper unavailable"));
    const result = await describeAndroid(registry, serial, undefined, false);
    expect(resolveService).toHaveBeenCalledOnce();
    expect(result.source).toBe("uiautomator");
  });

  it.each([
    ["A1B2C3D4", false],
    [serial, true],
  ] as const)("skips the probe on a physical device or TV (%s, tv=%s)", async (id, tv) => {
    const result = await describeAndroid(helper().registry, id, undefined, tv);
    expect(result.source).toBe("android-devtools");
    expect(adbShell).not.toHaveBeenCalled();
  });
});
