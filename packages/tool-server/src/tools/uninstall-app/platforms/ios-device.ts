import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import {
  clearCurrentIosDeviceApp,
  isSessionOnlySystemUi,
} from "../../../utils/ios-device/app-session";
import {
  ensureDeviceReady,
  findInstalledApp,
  uninstallApp,
} from "../../../utils/ios-device/devicectl";
import type { UninstallAppParams, UninstallAppResult } from "../schema";

function uninstallFailure(
  message: string,
  stage: string,
  kind: "unsupported" | "unknown"
): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.IOS_UNINSTALL_APP_FAILED,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: kind,
  });
}

export const iosDeviceImpl: PlatformImpl<
  Record<string, never>,
  UninstallAppParams,
  UninstallAppResult
> = {
  requires: ["xcrun"],
  async handler(_services, { udid, bundleId }) {
    if (isSessionOnlySystemUi(bundleId)) {
      throw new InvalidToolInputError(`${bundleId} is system UI and cannot be uninstalled.`);
    }
    await ensureDeviceReady(udid);
    const app = await findInstalledApp(udid, bundleId);
    if (!app) return { uninstalled: false };
    if (!app.removable) {
      throw uninstallFailure(
        `${bundleId} is a system app on ${udid} and cannot be uninstalled.`,
        "ios_device_uninstall_app_system",
        "unsupported"
      );
    }
    await uninstallApp(udid, bundleId);
    clearCurrentIosDeviceApp(udid, bundleId);
    if (await findInstalledApp(udid, bundleId)) {
      throw uninstallFailure(
        `${bundleId} is still installed on ${udid} after the uninstall.`,
        "ios_device_uninstall_app_verify",
        "unknown"
      );
    }
    return { uninstalled: true };
  },
};
