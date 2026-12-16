import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { runAdb } from "../../../utils/adb";
import { isInstalled } from "../../reinstall-app/platforms/android";
import type { UninstallAppParams, UninstallAppResult } from "../schema";

function uninstallFailure(message: string, stage: string, cause?: unknown): FailureError {
  return new FailureError(
    message,
    {
      error_kind: "subprocess",
      ...getFailureSignal(cause),
      error_code: FAILURE_CODES.ANDROID_UNINSTALL_APP_FAILED,
      failure_stage: stage,
      failure_area: "tool_server",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function adbUninstall(udid: string, bundleId: string): Promise<string> {
  try {
    const { stdout, stderr } = await runAdb(["-s", udid, "uninstall", bundleId], {
      timeoutMs: 30_000,
    });
    return `${stdout}\n${stderr}`.trim();
  } catch (err) {
    return errorText(err);
  }
}

async function stillInstalledAfter(udid: string, bundleId: string, adbOutput: string) {
  try {
    return await isInstalled(udid, bundleId);
  } catch (err) {
    throw uninstallFailure(
      `Could not check whether \`adb uninstall\` removed ${bundleId} from ${udid}, so the app may be gone. adb said: ${adbOutput}. The check failed: ${errorText(err)}`,
      "android_uninstall_app_check",
      err
    );
  }
}

export const androidImpl: PlatformImpl<
  Record<string, never>,
  UninstallAppParams,
  UninstallAppResult
> = {
  requires: ["adb"],
  async handler(_services, { udid, bundleId }) {
    if (!(await isInstalled(udid, bundleId))) return { uninstalled: false };
    const output = await adbUninstall(udid, bundleId);
    if (await stillInstalledAfter(udid, bundleId, output)) {
      throw uninstallFailure(
        `${bundleId} is still on ${udid} after \`adb uninstall\`. A system app, an active device admin, or a device policy can block the uninstall. adb said: ${output}`,
        "android_uninstall_app_adb"
      );
    }
    return { uninstalled: true };
  },
};
