import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { adbShell, shellQuote } from "../../../utils/adb";
import { InvalidToolInputError } from "../../../utils/capability";
import type { ClearAppDataParams, ClearAppDataResult, ClearAppDataServices } from "../types";

export const androidImpl: PlatformImpl<
  ClearAppDataServices,
  ClearAppDataParams,
  ClearAppDataResult
> = {
  requires: ["adb"],
  async handler(_services, { udid, bundleId, resetKeychain }): Promise<ClearAppDataResult> {
    if (resetKeychain) {
      throw new InvalidToolInputError("resetKeychain applies to iOS simulators only.");
    }
    // `|| true` keeps pm's own refusal (`Failed`) as output; adb transport errors still throw.
    const out = (
      await adbShell(udid, `pm clear ${shellQuote(bundleId)} 2>&1 || true`, { timeoutMs: 30_000 })
    ).trim();
    if (!/^Success\r?$/m.test(out)) {
      throw new FailureError(
        `Failed to clear ${bundleId} on ${udid}: ${out || "no output"}. Check that the package is installed.`,
        {
          error_code: FAILURE_CODES.ANDROID_CLEAR_APP_DATA_FAILED,
          failure_stage: "android_clear_app_data_pm_clear",
          failure_area: "tool_server",
          error_kind: "subprocess",
        }
      );
    }
    return { bundleId, cleared: true };
  },
};
