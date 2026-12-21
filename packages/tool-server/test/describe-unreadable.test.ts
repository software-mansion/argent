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

const { execSimctl, lookUpIosSimulator } = vi.hoisted(() => ({
  execSimctl: vi.fn(async (_args: readonly string[], _opts?: unknown): Promise<string> => ""),
  lookUpIosSimulator: vi.fn(
    async (_udid: string): Promise<{ found?: { state: string }; timedOut: boolean }> => ({
      found: { state: "Booted" },
      timedOut: false,
    })
  ),
}));
vi.mock("../src/utils/simctl-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/simctl-exec")>()),
  execSimctl,
}));
vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: async (udid: string, args: readonly string[]) => [
    "simctl",
    "--set",
    "/extra/set",
    ...args.map((arg) => (arg === udid ? "NATIVE-UDID" : arg)),
  ],
}));
vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  lookUpIosSimulator,
}));

import { createDescribeTool } from "../src/tools/describe";
import { readableOnIosSimulator } from "../src/tools/describe/unreadable";
import { SimctlTimeoutError } from "../src/utils/simctl-exec";
import { __primeDepCacheForTests } from "../src/utils/check-deps";

const EMPTY = { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] };
const SCREEN = { ...EMPTY, children: [{ ...EMPTY, role: "AXButton", label: "OK" }] };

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

  it("reads no boot state when the tree has elements", async () => {
    describeAndroid.mockResolvedValueOnce({ tree: SCREEN, source: "uiautomator" });

    await tool.execute({}, { udid: "emulator-5554" });

    expect(adbShell).not.toHaveBeenCalled();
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
  const read = (tree: DescribeTreeData["tree"]) => async (): Promise<DescribeTreeData> => ({
    tree,
    source: "ax-service",
  });
  const booted =
    "Monitoring boot status for iPhone (NATIVE-UDID).\nDevice already booted, nothing to do.\n";

  beforeEach(() => {
    execSimctl.mockReset();
    execSimctl.mockResolvedValue(booted);
    lookUpIosSimulator.mockReset();
    lookUpIosSimulator.mockResolvedValue({ found: { state: "Booted" }, timedOut: false });
  });

  it("fails as not booted for an empty tree of a shut-down simulator", async () => {
    lookUpIosSimulator.mockResolvedValue({ found: { state: "Shutdown" }, timedOut: false });

    expect(await failureCode(readableOnIosSimulator(SIM, read(EMPTY)))).toBe(
      FAILURE_CODES.DEVICE_NOT_CONNECTED
    );
  });

  it("fails as not connected for an empty tree of a simulator that does not exist", async () => {
    lookUpIosSimulator.mockResolvedValue({ timedOut: false });

    expect(await failureCode(readableOnIosSimulator(SIM, read(EMPTY)))).toBe(
      FAILURE_CODES.DEVICE_NOT_CONNECTED
    );
  });

  it("returns an empty screen when the simulator listing timed out", async () => {
    lookUpIosSimulator.mockResolvedValue({ timedOut: true });

    const data = await readableOnIosSimulator(SIM, read(EMPTY));

    expect(data.tree.children).toEqual([]);
  });

  it("fails as not ready for an empty tree read while the simulator boots", async () => {
    execSimctl.mockRejectedValue(new SimctlTimeoutError(["simctl", "bootstatus"], 3_000));

    expect(await failureCode(readableOnIosSimulator(SIM, read(EMPTY)))).toBe(
      FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY
    );
  });

  it("fails as not ready while the listing shows the simulator booting", async () => {
    lookUpIosSimulator.mockResolvedValue({ found: { state: "Booting" }, timedOut: false });

    expect(await failureCode(readableOnIosSimulator(SIM, read(EMPTY)))).toBe(
      FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY
    );
    expect(execSimctl).not.toHaveBeenCalled();
  });

  it("fails as not ready when the boot finishes during the check", async () => {
    execSimctl.mockResolvedValue("Monitoring boot status for iPhone (NATIVE-UDID).\nFinished.\n");

    expect(await failureCode(readableOnIosSimulator(SIM, read(EMPTY)))).toBe(
      FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY
    );
  });

  it("asks the simulator's own device set", async () => {
    await readableOnIosSimulator(SIM, read(EMPTY));

    expect(execSimctl.mock.calls[0]?.[0]).toEqual([
      "simctl",
      "--set",
      "/extra/set",
      "bootstatus",
      "NATIVE-UDID",
    ]);
  });

  it("returns an empty screen of a booted simulator", async () => {
    const data = await readableOnIosSimulator(SIM, read(EMPTY));

    expect(data.tree.children).toEqual([]);
  });

  it("reads no boot state when the tree has elements", async () => {
    await readableOnIosSimulator(SIM, read(SCREEN));

    expect(execSimctl).not.toHaveBeenCalled();
    expect(lookUpIosSimulator).not.toHaveBeenCalled();
  });
});
