import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRotateTool } from "../src/tools/rotate";
import { UnsupportedOperationError } from "../src/utils/capability";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  isAndroidTv: vi.fn(async () => false),
}));
vi.mock("../src/utils/simulator-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/simulator-client")>()),
  sendCommand: vi.fn(async () => ({})),
}));
// The display has turned by the first read unless a test says otherwise.
vi.mock("../src/utils/device-orientation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/device-orientation")>()),
  readAndroidSurfaceRotation: vi.fn(async () => 1),
}));

import { ADB_DEVICES_TIMEOUT_MS, isAndroidTv } from "../src/utils/adb";
import { sendCommand } from "../src/utils/simulator-client";
import { readAndroidSurfaceRotation } from "../src/utils/device-orientation";
import { ANDROID_ROTATION_TIMEOUT_MS } from "../src/tools/rotate";

const IOS_UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEFFFF0000";
const REMOTE_IOS_UDID = `remote:${IOS_UDID}`;
const ANDROID_SERIAL = "emulator-5554";

const api = { id: "simulator-server-api" };
const resolveService = vi.fn(async () => api);
const rotateTool = createRotateTool({ resolveService } as never);

beforeEach(() => {
  vi.mocked(isAndroidTv).mockClear();
  vi.mocked(sendCommand).mockClear();
  vi.mocked(readAndroidSurfaceRotation).mockReset().mockResolvedValue(1);
  resolveService.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("rotate tool", () => {
  it("refuses an Android TV without starting a simulator-server or sending a rotate", async () => {
    vi.mocked(isAndroidTv).mockResolvedValueOnce(true);

    const run = rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" });
    await expect(run).rejects.toBeInstanceOf(UnsupportedOperationError);
    await expect(run).rejects.toThrow(
      "Tool 'rotate' is not supported on android emulator (Android TV has a fixed orientation)."
    );
    expect(isAndroidTv).toHaveBeenCalledWith(ANDROID_SERIAL, {
      devicesTimeoutMs: ADB_DEVICES_TIMEOUT_MS,
    });
    expect(sendCommand).not.toHaveBeenCalled();
    expect(resolveService).not.toHaveBeenCalled();
    expect(rotateTool.services({ udid: ANDROID_SERIAL, orientation: "LandscapeLeft" })).toEqual({});
  });

  it("rotates when the TV probe fails", async () => {
    vi.mocked(isAndroidTv).mockRejectedValueOnce(new Error("adb devices failed"));

    await expect(
      rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" })
    ).resolves.toEqual({ orientation: "LandscapeLeft" });
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it("refuses an Android TV whose probe answers only after 10 s", async () => {
    vi.useFakeTimers();
    vi.mocked(isAndroidTv).mockReturnValueOnce(
      new Promise((resolve) => setTimeout(() => resolve(true), 10_000))
    );

    const run = rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" });
    const settled = expect(run).rejects.toBeInstanceOf(UnsupportedOperationError);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("rotates an Android phone", async () => {
    await expect(
      rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" })
    ).resolves.toEqual({ orientation: "LandscapeLeft" });
    expect(resolveService).toHaveBeenCalledTimes(1);
    expect(sendCommand).toHaveBeenCalledWith(api, { cmd: "rotate", direction: "LandscapeLeft" });
  });

  it("returns only once the Android display reports the new rotation", async () => {
    vi.useFakeTimers();
    // The device turns its display after simulator-server has answered.
    vi.mocked(readAndroidSurfaceRotation)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0)
      .mockResolvedValue(1);
    let returned = false;
    const run = rotateTool
      .execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" })
      .finally(() => {
        returned = true;
      });

    await vi.advanceTimersByTimeAsync(100);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    await expect(run).resolves.toEqual({ orientation: "LandscapeLeft" });
    expect(readAndroidSurfaceRotation).toHaveBeenCalledTimes(3);
  });

  it("notes an Android display that does not turn within the timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(readAndroidSurfaceRotation).mockResolvedValue(0);

    const run = rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeRight" });
    const settled = expect(run).resolves.toEqual({
      orientation: "LandscapeRight",
      note: "The display did not turn to LandscapeRight within 3 s. The app on screen may be locked to one orientation, or auto-rotate may be off.",
    });
    await vi.advanceTimersByTimeAsync(ANDROID_ROTATION_TIMEOUT_MS + 100);
    await settled;
  });

  it("does not wait when the Android rotation cannot be read", async () => {
    vi.mocked(readAndroidSurfaceRotation).mockResolvedValue(null);

    await expect(
      rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "Portrait" })
    ).resolves.toEqual({ orientation: "Portrait" });
    expect(readAndroidSurfaceRotation).toHaveBeenCalledTimes(1);
  });

  it("bounds a hung Android rotation read to the timeout without a lock note", async () => {
    vi.useFakeTimers();
    vi.mocked(readAndroidSurfaceRotation).mockReturnValue(new Promise(() => {}));

    const run = rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" });
    const settled = expect(run).resolves.toEqual({ orientation: "LandscapeLeft" });
    await vi.advanceTimersByTimeAsync(ANDROID_ROTATION_TIMEOUT_MS);
    await settled;
  });

  it("stops waiting for Android rotation when aborted", async () => {
    vi.useFakeTimers();
    vi.mocked(readAndroidSurfaceRotation).mockResolvedValue(0);
    const controller = new AbortController();

    const run = rotateTool.execute({}, { udid: ANDROID_SERIAL, orientation: "LandscapeLeft" }, {
      signal: controller.signal,
    } as never);
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await expect(run).resolves.toEqual({ orientation: "LandscapeLeft" });
  });

  it.each([IOS_UDID, REMOTE_IOS_UDID])("rotates %s without probing adb", async (udid) => {
    await expect(rotateTool.execute({}, { udid, orientation: "Portrait" })).resolves.toEqual({
      orientation: "Portrait",
    });
    expect(isAndroidTv).not.toHaveBeenCalled();
    expect(readAndroidSurfaceRotation).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });
});
