import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";

vi.mock("../src/utils/check-deps", () => ({ ensureDeps: vi.fn(async () => {}) }));
vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: string[]) => ["simctl", ...args]),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

import { execFile } from "node:child_process";
import { uninstallAppTool } from "../src/tools/uninstall-app";

const UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEFFFF0000";
const BUNDLE_ID = "com.example.probe";

type Callback = (err: unknown, out?: unknown) => void;

function simctlFails(code: number, stderr: string): void {
  vi.mocked(execFile).mockImplementationOnce(((
    _cmd: string,
    _args: string[],
    _opts: unknown,
    cb: Callback
  ) => cb(Object.assign(new Error("Command failed"), { code, stderr }))) as never);
}

function simctlArgs(): string[][] {
  return vi.mocked(execFile).mock.calls.map((call) => call[1] as string[]);
}

afterEach(() => vi.clearAllMocks());

describe("uninstall-app on an iOS simulator", () => {
  it("returns false without uninstalling when simctl finds no such app", async () => {
    simctlFails(2, "No such file or directory\n");

    await expect(
      uninstallAppTool.execute({}, { udid: UDID, bundleId: BUNDLE_ID })
    ).resolves.toEqual({ uninstalled: false });
    expect(simctlArgs()).toEqual([["simctl", "get_app_container", UDID, BUNDLE_ID]]);
  });

  it("fails when simctl cannot look the app up, as on a shut-down simulator", async () => {
    simctlFails(149, "Unable to lookup in current state: Shutdown\n");

    const err = await uninstallAppTool
      .execute({}, { udid: UDID, bundleId: BUNDLE_ID })
      .catch((e: unknown) => e);

    expect((err as Error).message).toContain("Unable to lookup in current state: Shutdown");
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_UNINSTALL_APP_FAILED,
      failure_stage: "ios_uninstall_app_lookup",
    });
    expect(simctlArgs()).toHaveLength(1);
  });
});
