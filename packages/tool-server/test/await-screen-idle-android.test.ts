import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAwaitScreenIdleTool } from "../src/tools/await-screen-idle";
import { createDescribeTool } from "../src/tools/describe";
import { adbShell } from "../src/utils/adb";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { resetSettledTreeCache } from "../src/utils/settled-tree-cache";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  isAndroidTv: async () => false,
  adbShell: vi.fn(),
}));

const screen = vi.hoisted(() => ({
  changingReads: 0,
  reads: 0,
  readMs: 0,
  labels: [] as string[],
  role: "StaticText",
  scrollingUntil: 0,
  rowName: "Row",
  keyboardAt: 0,
}));

const keyboard = {
  role: "Keyboard",
  label: "Keyboard",
  frame: { x: 0, y: 0.6, width: 1, height: 0.4 },
  children: [],
};

function scrollingRows() {
  if (screen.scrollingUntil === 0) return [];
  const offset = (Math.min(Date.now(), screen.scrollingUntil) % 1000) / 10_000;
  return [1, 2, 3].map((row) => ({
    role: "StaticText",
    label: `${screen.rowName} ${row}`,
    frame: { x: 0, y: row / 10 + offset, width: 1, height: 0.1 },
    children: [],
  }));
}

vi.mock("../src/tools/describe/platforms/android", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/android")>()),
  describeAndroid: async () => {
    screen.reads++;
    await new Promise((resolve) => setTimeout(resolve, screen.readMs));
    const keyboardShown = Date.now() >= screen.keyboardAt;
    return {
      source: "uiautomator",
      awaitsKeyboard: !keyboardShown,
      tree: {
        role: "root",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: screen.role,
            label:
              screen.labels.shift() ??
              (screen.changingReads > 0 ? `Frame ${screen.changingReads--}` : "Phone"),
            frame: { x: 0, y: 0.8, width: 0.2, height: 0.1 },
            children: [],
          },
          ...scrollingRows(),
          ...(screen.keyboardAt > 0 && keyboardShown ? [keyboard] : []),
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
    screen.readMs = 0;
    screen.labels = [];
    screen.role = "StaticText";
    screen.scrollingUntil = 0;
    screen.rowName = "Row";
    screen.keyboardAt = 0;
    resetSettledTreeCache();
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

  it("checks for a splash when the tree changes, not on every read", async () => {
    adbShellMock.mockResolvedValue("");
    screen.changingReads = 2;
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, { ...params, timeoutMs: 3000 });

    expect(result.settled).toBe(true);
    expect(result.polls).toBeGreaterThan(5);
    expect(adbShellMock).toHaveBeenCalledTimes(3);
  });

  it("does not settle on the launcher read while the splash was still showing", async () => {
    screen.labels = ["Launcher", "Launcher", "Launcher", "Launcher", "Launcher"];
    adbShellMock.mockImplementation(async () =>
      screen.reads <= 3 ? "Window{2c0d8e u0 Splash Screen com.google.android.dialer}:" : ""
    );
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, { ...params, timeoutMs: 3000 });

    expect(result.settled).toBe(true);
    expect(result.polls).toBeGreaterThan(5);
  });

  it("does not settle on a focused text field while the keyboard still starts", async () => {
    adbShellMock.mockResolvedValue("");
    screen.keyboardAt = Date.now() + 850;
    const tool = createAwaitScreenIdleTool({} as never);

    const result = await tool.execute({}, { ...params, timeoutMs: 3000 });

    expect(result.settled).toBe(true);
    expect(result.waitedMs).toBeGreaterThan(850);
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

  describe("on a page that still scrolls when the time is up", () => {
    const afterAction = { afterAction: true } as never;

    beforeEach(() => {
      adbShellMock.mockResolvedValue("");
    });

    it("keeps to the caller's time limit", async () => {
      screen.scrollingUntil = Date.now() + 1500;

      const wait = await createAwaitScreenIdleTool({} as never).execute({}, params);

      expect(wait.settled).toBe(false);
      expect(wait.waitedMs).toBeLessThan(1400);
    });

    it("waits for it to stop after an action", async () => {
      screen.scrollingUntil = Date.now() + 1500;

      const wait = await createAwaitScreenIdleTool({} as never).execute({}, params, afterAction);

      expect(wait.settled).toBe(true);
      expect(wait.waitedMs).toBeGreaterThan(1500);
    });

    it("waits longer only once on a page that never stops, and again on another", async () => {
      screen.scrollingUntil = Number.MAX_SAFE_INTEGER;
      const tool = createAwaitScreenIdleTool({} as never);

      const first = await tool.execute({}, params, afterAction);
      const second = await tool.execute({}, params, afterAction);

      expect(first.settled).toBe(false);
      expect(first.waitedMs).toBeGreaterThan(3000);
      expect(second.settled).toBe(false);
      expect(second.waitedMs).toBeLessThan(1500);

      screen.rowName = "Message";
      screen.scrollingUntil = Date.now() + 1500;
      const otherPage = await tool.execute({}, params, afterAction);

      expect(otherPage.settled).toBe(true);
    }, 15_000);
  });

  describe("on a phone that answers one tree read within the wait", () => {
    const slowParams = { udid: "emulator-5554", timeoutMs: 200 };
    const readAfterWait = () =>
      createDescribeTool({} as never).execute({}, { udid: "emulator-5554" }, {
        reuseSettledTree: true,
      } as never);

    beforeEach(() => {
      adbShellMock.mockResolvedValue("");
      screen.readMs = 120;
    });

    it("reports how long the tree has held, and the next read tells if it still does", async () => {
      const wait = await createAwaitScreenIdleTool({} as never).execute({}, slowParams);

      expect(wait.settled).toBe(false);
      expect(wait.unchangedMs).toBeGreaterThanOrEqual(50);
      expect(wait.unchangedMs).toBeLessThan(120);
      expect(await readAfterWait()).toMatchObject({ steady: true });
    });

    it("does not call a screen steady that changed after the wait", async () => {
      screen.labels = ["Loading", "Loading"];

      await createAwaitScreenIdleTool({} as never).execute({}, slowParams);

      expect(await readAfterWait()).not.toHaveProperty("steady");
    });

    it("says nothing about a screen that shows progress", async () => {
      screen.role = "ProgressBar";

      const wait = await createAwaitScreenIdleTool({} as never).execute({}, slowParams);

      expect(wait).not.toHaveProperty("unchangedMs");
      expect(await readAfterWait()).not.toHaveProperty("steady");
    });
  });
});
