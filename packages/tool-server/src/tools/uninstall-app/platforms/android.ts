import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { runAdb } from "../../../utils/adb";
import { isInstalled } from "../../reinstall-app/platforms/android";
import type { UninstallAppParams, UninstallAppResult } from "../schema";

export const androidImpl: PlatformImpl<
  Record<string, never>,
  UninstallAppParams,
  UninstallAppResult
> = {
  requires: ["adb"],
  async handler(_services, { udid, bundleId }) {
    if (!(await isInstalled(udid, bundleId))) return { uninstalled: false };
    const output = await runAdb(["-s", udid, "uninstall", bundleId], { timeoutMs: 30_000 }).then(
      ({ stdout, stderr }) => `${stdout}\n${stderr}`.trim(),
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );
    if (await isInstalled(udid, bundleId)) {
      throw new FailureError(
        `${bundleId} is still on ${udid} after \`adb uninstall\`. A system app or an active device admin cannot be uninstalled. adb said: ${output}`,
        {
          error_code: FAILURE_CODES.ANDROID_UNINSTALL_APP_FAILED,
          failure_stage: "android_uninstall_app_adb",
          failure_area: "tool_server",
          error_kind: "subprocess",
        }
      );
    }
    return { uninstalled: true };
  },
};
