import { resolve as resolvePath } from "node:path";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlInstall, simctlUninstall } from "../../../utils/cloud-ios";
import { assertIosAppBundle } from "../validate-app";
import type { ReinstallAppParams, ReinstallAppResult, ReinstallAppServices } from "../types";

/**
 * Remote analogue of the iOS impl: `argent-cloud simctl install` uploads the local
 * `.app` to the orchestrator, so the same on-disk path works against a remote sim.
 */
export const iosRemoteImpl: PlatformImpl<
  ReinstallAppServices,
  ReinstallAppParams,
  ReinstallAppResult
> = {
  requires: ["argent-cloud"],
  handler: async (_services, params) => {
    const { udid, bundleId, appPath } = params;
    const absolute = resolvePath(appPath);
    // The tool-server may run on Linux here, with no plutil to read the bundle id.
    await assertIosAppBundle(absolute, bundleId, { readBundleId: false });
    try {
      await simctlUninstall(udid, bundleId);
    } catch {
      // App may not be installed — continue to install.
    }
    await simctlInstall(udid, absolute);
    return { reinstalled: true, bundleId };
  },
};
