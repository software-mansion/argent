import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAwaitScreenIdleTool } from "../src/tools/await-screen-idle";
import { adbShell } from "../src/utils/adb";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  isAndroidTv: async () => false,
  adbShell: vi.fn(),
}));

const screen = vi.hoisted(() => ({ changingReads: 0, reads: 0, labels: [] as string[] }));

vi.mock("../src/tools/describe/platforms/android", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/android")>()),
  describeAndroid: async () => {
    screen.reads++;
    return {
      source: "uiautomator",
      tree: {
        role: "root",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "StaticText",
            label:
              screen.labels.shift() ??
              (screen.changingReads > 0 ? `Frame ${screen.changingReads--}` : "Phone"),
            frame: { x: 0, y: 0.8, width: 0.2, height: 0.1 },
            children: [],
          },
        ],
      },
    };
  },
}));

const adbShellMock = vi.mocked(adbShell);
const params = { udid: "emulator-5554", timeoutMs: 1000, pollIntervalMs: 10, minStableMs: 30 };

describe("await-screen-idle on Android", () => {
  beforeEach(() => {
    __resetDepCacheForTests();
    __primeDepCacheForTests(["adb"]);
    adbShellMock.mockReset();
    screen.changingReads = 0;
    screen.reads = 0;
    screen.labels = [];
  });

  it("waits while an app's splash screen shows over a still launcher", async () => {
    const splashUntil = Date.now() + 150;
    adbShellMock.mockImplementation(async () =>
      Date.now() < splashUntil ? "Window{2c0d8e u0 Splash Screen com.google.android.dialer}:" : ""
    );
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, params);

    expect(result.settled).toBe(true);
    expect(result.waitedMs).toBeGreaterThanOrEqual(150);
  });

  it("checks for a splash only on reads that repeat the previous tree", async () => {
    adbShellMock.mockResolvedValue("");
    screen.changingReads = 5;
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, params);

    expect(result.settled).toBe(true);
    expect(adbShellMock).toHaveBeenCalledTimes(result.polls - 6);
  });

  it("does not settle on the launcher read while the splash was still showing", async () => {
    screen.labels = ["Launcher", "Launcher", "Launcher", "Launcher", "Launcher"];
    adbShellMock.mockImplementation(async () =>
      screen.reads <= 3 ? "Window{2c0d8e u0 Splash Screen com.google.android.dialer}:" : ""
    );
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, { ...params, pollIntervalMs: 20, minStableMs: 25 });

    expect(result.settled).toBe(true);
    expect(result.polls).toBeGreaterThan(5);
  });

  it("reports launching when the splash outlasts the wait", async () => {
    adbShellMock.mockResolvedValue("Window{2c0d8e u0 Splash Screen com.google.android.dialer}:");
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, { ...params, timeoutMs: 200 });

    expect(result).toMatchObject({ settled: false, launching: true });
  });

  it("does not probe for a splash after the wait was cancelled", async () => {
    const controller = new AbortController();
    let probesAfterAbort = 0;
    adbShellMock.mockImplementation(async () => {
      if (controller.signal.aborted) probesAfterAbort++;
      return "Window{2c0d8e u0 Splash Screen com.google.android.dialer}:";
    });
    const tool = createAwaitScreenIdleTool({} as never);
    setTimeout(() => controller.abort(), 50);

    await tool.execute({}, params, { signal: controller.signal } as never);

    expect(probesAfterAbort).toBe(0);
  });
});
