import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, FailureError, getFailureSignal, type Registry } from "@argent/registry";

const { execOut } = vi.hoisted(() => ({
  execOut: vi.fn<(serial: string, command: string, options: object) => Promise<Buffer>>(),
}));

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbExecOutBinary: execOut,
  adbShell: vi.fn(async () => "Physical size: 1080x2424\n"),
}));

import { describeAndroid } from "../src/tools/describe/platforms/android";

const EMPTY = `<hierarchy rotation="0"></hierarchy>`;
const PAGE = `<hierarchy rotation="0">
  <node class="android.widget.Button" package="com.example" text="Pay" clickable="true" enabled="true" bounds="[0,100][1080,200]" />
</hierarchy>`;
const NOT_ANSWERING = /did not answer.*`screenshot`/;

type FailureCode = (typeof FAILURE_CODES)[keyof typeof FAILURE_CODES];

function failure(message: string, code: FailureCode, kind: "timeout" | "subprocess") {
  return new FailureError(message, {
    error_code: code,
    failure_stage: "test",
    failure_area: "tool_server",
    error_kind: kind,
  });
}

const workerTimeout = failure(
  "android-devtools: Helper worker timed out",
  FAILURE_CODES.ANDROID_DEVTOOLS_RPC_ERROR,
  "subprocess"
);
const adbTimeout = failure("adb timed out", FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED, "timeout");
const deviceOffline = failure(
  "device offline",
  FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
  "subprocess"
);
const connectionClosed = new Error("client closed");

function registryWith(getHierarchy: () => Promise<{ xml: string; elapsedMs: number }>): Registry {
  const helper = {
    getHierarchy,
    getScreenSize: async () => ({ width: 1080, height: 2424, rotation: 0 }),
  };
  return { resolveService: async () => helper } as unknown as Registry;
}

function read(getHierarchy: () => Promise<{ xml: string; elapsedMs: number }>) {
  return describeAndroid(registryWith(getHierarchy), "emulator-5554", undefined, false);
}

beforeEach(() => {
  execOut.mockReset();
});

describe("describeAndroid when the helper ran out of time", () => {
  const helperTimesOut = async () => {
    throw workerTimeout;
  };

  it("reads the page with uiautomator, within a short limit", async () => {
    execOut.mockResolvedValue(Buffer.from(PAGE));
    const data = await read(helperTimesOut);
    expect(data.source).toBe("uiautomator");
    expect(data.tree.children[0]?.label).toBe("Pay");
    expect(execOut.mock.calls[0]?.[2]).toEqual({ timeoutMs: 8_000 });
  });

  it("says that the app did not answer when uiautomator finds no page", async () => {
    execOut.mockResolvedValue(
      Buffer.from("ERROR: null root node returned by UiTestAutomationBridge.")
    );
    const err = await read(helperTimesOut).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(NOT_ANSWERING);
    expect((err as Error).message).not.toMatch(/locked/);
    expect(getFailureSignal(err)?.failure_stage).toBe("android_app_not_answering");
  });

  it("says that the app did not answer when uiautomator runs out of time too", async () => {
    execOut.mockRejectedValue(adbTimeout);
    await expect(read(helperTimesOut)).rejects.toThrow(NOT_ANSWERING);
  });

  it("keeps the reason when the device is gone", async () => {
    execOut.mockRejectedValue(deviceOffline);
    await expect(read(helperTimesOut)).rejects.toThrow("device offline");
  });

  it("sees the timeout when the screen size request fails first", async () => {
    execOut.mockResolvedValue(Buffer.from("ERROR: null root node"));
    const helper = {
      getHierarchy: () => new Promise((_, reject) => setTimeout(reject, 5, workerTimeout)),
      getScreenSize: async () => {
        throw connectionClosed;
      },
    };
    const registry = { resolveService: async () => helper } as unknown as Registry;
    await expect(describeAndroid(registry, "emulator-5554", undefined, false)).rejects.toThrow(
      NOT_ANSWERING
    );
  });
});

describe("describeAndroid when the helper failed for another reason", () => {
  it("keeps the usual limit and the locked screen advice", async () => {
    execOut.mockResolvedValue(Buffer.from("ERROR: null root node"));
    const helperIsGone = async () => {
      throw connectionClosed;
    };
    await expect(read(helperIsGone)).rejects.toThrow(/locked/);
    expect(execOut.mock.calls[0]?.[2]).toEqual({ timeoutMs: 20_000 });
  });
});

describe("describeAndroid when the helper read no page", () => {
  it("notes that the app did not answer when the read waited for a window", async () => {
    const data = await read(async () => ({ xml: EMPTY, elapsedMs: 2_043 }));
    expect(data.tree.children).toHaveLength(0);
    expect(data.hint).toMatch(NOT_ANSWERING);
  });

  it("adds no note to an empty screen that was read at once", async () => {
    const data = await read(async () => ({ xml: EMPTY, elapsedMs: 40 }));
    expect(data.hint).toBeUndefined();
  });

  it("adds no note to a page that took long to read", async () => {
    const data = await read(async () => ({ xml: PAGE, elapsedMs: 6_100 }));
    expect(data.hint).toBeUndefined();
  });
});
