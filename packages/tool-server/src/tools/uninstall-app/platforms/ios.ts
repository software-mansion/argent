import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import type { UninstallAppParams, UninstallAppResult } from "../schema";

const execFileAsync = promisify(execFile);

async function simctl(udid: string, args: string[]): Promise<void> {
  await execFileAsync("xcrun", await simctlArgsForUdid(udid, args), {
    timeout: 30_000,
    killSignal: SIMCTL_KILL_SIGNAL,
  });
}

const SIMCTL_APP_NOT_FOUND_EXIT_CODE = 2;

async function isInstalled(udid: string, bundleId: string): Promise<boolean> {
  try {
    await simctl(udid, ["get_app_container", udid, bundleId]);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === SIMCTL_APP_NOT_FOUND_EXIT_CODE) return false;
    throw uninstallFailure(bundleId, udid, err, "ios_uninstall_app_lookup");
  }
}

function uninstallFailure(bundleId: string, udid: string, err: unknown, stage: string) {
  const stderr = (err as { stderr?: string }).stderr?.trim();
  return new FailureError(
    `Failed to uninstall ${bundleId} from ${udid}: ${stderr || (err as Error).message}`,
    {
      error_code: FAILURE_CODES.IOS_UNINSTALL_APP_FAILED,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: (err as { killed?: boolean }).killed ? "timeout" : "subprocess",
      ...subprocessFailureMetadata(err, "xcrun_simctl"),
    },
    { cause: err as Error }
  );
}

export const iosImpl: PlatformImpl<
  Record<string, never>,
  UninstallAppParams,
  UninstallAppResult
> = {
  requires: ["xcrun"],
  async handler(_services, { udid, bundleId }) {
    if (!(await isInstalled(udid, bundleId))) return { uninstalled: false };
    try {
      await simctl(udid, ["uninstall", udid, bundleId]);
    } catch (err) {
      throw uninstallFailure(bundleId, udid, err, "ios_uninstall_app_simctl");
    }
    return { uninstalled: true };
  },
};
