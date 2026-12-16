import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import type { DescribeTreeData } from "../src/tools/describe/contract";

const { adbShell, isAndroidTv } = vi.hoisted(() => ({
  adbShell: vi.fn(async (_serial: string, _cmd: string, _opts?: unknown): Promise<string> => ""),
  isAndroidTv: vi.fn(async (_serial: string): Promise<boolean> => false),
}));
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell,
  isAndroidTv,
}));

const { describeAndroid } = vi.hoisted(() => ({
  describeAndroid: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: EMPTY,
    source: "uiautomator",
  })),
}));
vi.mock("../src/tools/describe/platforms/android", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/android")>()),
  describeAndroid,
}));

const { bootstatus, findIosSimulator } = vi.hoisted(() => ({
  bootstatus: { booting: false },
  findIosSimulator: vi.fn(async (_udid: string) => ({ state: "Booted" })),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_cmd: string, _args: string[], _opts: unknown, done: (err: unknown) => void) =>
    done(bootstatus.booting ? Object.assign(new Error("timed out"), { killed: true }) : null),
}));
vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  findIosSimulator,
}));

import { createDescribeTool } from "../src/tools/describe";
import { readableOnIosSimulator } from "../src/tools/describe/unreadable";
import { __primeDepCacheForTests } from "../src/utils/check-deps";

const EMPTY = { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] };

async function failureCode(run: Promise<unknown>): Promise<string | undefined> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e
  );
  return err === undefined ? undefined : getFailureSignal(err)?.error_code;
}

describe("describe on an Android device", () => {
  const tool = createDescribeTool({} as Registry);

  beforeEach(() => {
    __primeDepCacheForTests(["adb"]);
    adbShell.mockReset();
  });

  it("fails as not ready when the empty tree was read before boot completed", async () => {
    adbShell.mockResolvedValue("\n");

    expect(await failureCode(tool.execute({}, { udid: "emulator-5554" }))).toBe(
      FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY
    );
  });

  it("samples the boot state as the read starts, not after it", async () => {
    let booted = false;
    adbShell.mockImplementation(async () => (booted ? "1" : ""));
    describeAndroid.mockImplementationOnce(async () => {
      booted = true;
      return { tree: EMPTY, source: "uiautomator" };
    });

    expect(await failureCode(tool.execute({}, { udid: "emulator-5554" }))).toBe(
      FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY
    );
  });

  it("returns an empty screen of apksim, which never reports boot completed", async () => {
    adbShell.mockResolvedValue("\n1\n");

    const result = await tool.execute({}, { udid: "emulator-5554" });

    expect(result.source).toBe("uiautomator");
  });

  it("returns an empty screen of a booted device", async () => {
    adbShell.mockResolvedValue("1\n");

    const result = await tool.execute({}, { udid: "emulator-5554" });

    expect(result.source).toBe("uiautomator");
  });
});

describe("describe on an iOS simulator", () => {
  const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
  const emptyRead = async (): Promise<DescribeTreeData> => ({ tree: EMPTY, source: "ax-service" });

  beforeEach(() => {
    bootstatus.booting = false;
    findIosSimulator.mockResolvedValue({ state: "Booted" });
  });

  it("fails as not booted for an empty tree of a shut-down simulator", async () => {
    bootstatus.booting = true;
    findIosSimulator.mockResolvedValue({ state: "Shutdown" });

    expect(await failureCode(readableOnIosSimulator(SIM, emptyRead))).toBe(
      FAILURE_CODES.DEVICE_NOT_CONNECTED
    );
  });

  it("fails as not ready for an empty tree read while the simulator boots", async () => {
    bootstatus.booting = true;

    expect(await failureCode(readableOnIosSimulator(SIM, emptyRead))).toBe(
      FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY
    );
  });

  it("returns an empty screen of a booted simulator", async () => {
    const data = await readableOnIosSimulator(SIM, emptyRead);

    expect(data.tree.children).toEqual([]);
  });
});
