/**
 * An Android native-profiler capture holds a leased Argent Cloud emulator
 * between start and stop, since perfetto records with no adb traffic. The hold
 * must end on every terminal path, the recording cap and an abandoned capture
 * included, or the emulator stays billed for as long as a client keeps the
 * tool-server up. An ordinary stop must still pull the trace before it ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo } from "@argent/registry";
import { RECORDING_CAP_MS } from "../src/utils/profiler-shared/types";

const order = vi.hoisted(() => [] as string[]);
const hold = vi.hoisted(() => ({ maxMs: 0, released: 0 }));

vi.mock("../src/utils/cloud-android/leases", () => ({
  holdCloudAndroidLease: vi.fn((_serial: string, options: { maxMs: number }) => {
    hold.maxMs = options.maxMs;
    order.push("hold");
    return () => {
      hold.released++;
      order.push("release");
    };
  }),
}));
vi.mock("../src/utils/android-profiler/capture", () => ({
  startPerfetto: vi.fn(async () => ({
    pid: 4242,
    onDeviceTracePath: "/data/misc/perfetto-traces/t.pftrace",
    child: null,
  })),
  stopPerfetto: vi.fn(async () => {
    order.push("pull trace");
    return { hostTracePath: "/tmp/t.pftrace", warning: null };
  }),
}));
vi.mock("../src/utils/android-profiler/detect-app", () => ({
  detectAndroidRunningApp: vi.fn(async () => "com.example"),
  validateAndroidAppProcess: vi.fn(async () => {}),
}));
vi.mock("../src/utils/android-profiler/session-metadata", () => ({
  writeAndroidNativeProfilerMetadata: vi.fn(async () => {}),
}));
vi.mock("../src/utils/react-profiler/debug/dump", () => ({ getDebugDir: async () => "/tmp" }));
vi.mock("../src/utils/adb", () => ({ adbShell: vi.fn(async () => "") }));

import {
  startNativeProfilerAndroid,
  stopNativeProfilerAndroid,
} from "../src/tools/profiler/native-profiler/platforms/android";
import { nativeProfilerSessionBlueprint } from "../src/blueprints/native-profiler-session";

const SERIAL = "127.0.0.1:10007";
const device: DeviceInfo = { id: SERIAL, platform: "android", kind: "device" };

async function session() {
  const instance = await nativeProfilerSessionBlueprint.factory({}, device, { device });
  return instance;
}

beforeEach(() => {
  order.length = 0;
  hold.maxMs = 0;
  hold.released = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the cloud lease hold of an Android native-profiler capture", () => {
  it("is bounded just past the recording cap", async () => {
    const { api } = await session();
    await startNativeProfilerAndroid(api, { device_id: SERIAL });

    expect(hold.maxMs).toBeGreaterThan(RECORDING_CAP_MS);
    expect(hold.maxMs).toBeLessThanOrEqual(RECORDING_CAP_MS + 2 * 60_000);
  });

  it("ends at the recording cap of a capture nobody stops", async () => {
    vi.useFakeTimers();
    const { api } = await session();
    await startNativeProfilerAndroid(api, { device_id: SERIAL });
    expect(hold.released).toBe(0);

    await vi.advanceTimersByTimeAsync(RECORDING_CAP_MS);

    expect(hold.released).toBe(1);
    // The partial trace stays on the device for a stop to pull.
    expect(api.recordingTimedOut).toBe(true);
  });

  it("ends only after an ordinary stop pulled the trace", async () => {
    const { api } = await session();
    await startNativeProfilerAndroid(api, { device_id: SERIAL });

    await stopNativeProfilerAndroid(api);

    expect(order).toEqual(["hold", "pull trace", "release"]);
  });

  it("ends once, when a stop follows the cap", async () => {
    vi.useFakeTimers();
    const { api } = await session();
    await startNativeProfilerAndroid(api, { device_id: SERIAL });
    await vi.advanceTimersByTimeAsync(RECORDING_CAP_MS);

    await stopNativeProfilerAndroid(api);

    expect(order).toEqual(["hold", "release", "pull trace"]);
    expect(hold.released).toBe(1);
  });

  it("ends when the session is torn down", async () => {
    const instance = await session();
    await startNativeProfilerAndroid(instance.api, { device_id: SERIAL });

    await instance.dispose?.();

    expect(hold.released).toBe(1);
  });

  it("ends when the session lost its trace handles", async () => {
    const { api } = await session();
    await startNativeProfilerAndroid(api, { device_id: SERIAL });
    api.traceFile = null;

    await expect(stopNativeProfilerAndroid(api)).rejects.toThrow();

    expect(hold.released).toBe(1);
  });
});
