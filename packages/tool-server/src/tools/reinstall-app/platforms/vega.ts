import { resolve as resolvePath } from "node:path";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { vegaReinstallApp } from "../../../utils/vega-apps";
import { resolveVegaTarget } from "../../../utils/vega-target";
import { assertVpkg } from "../validate-app";
import type { ReinstallAppParams, ReinstallAppResult, ReinstallAppServices } from "../types";

/**
 * Uninstalls the package the `.vpkg` holds, then installs it, to match the
 * clean-wipe semantics of the iOS/Android branches. `bundleId` is the Vega
 * interactive component app id (e.g. com.example.app.main); `appPath` is a `.vpkg`.
 */
export const vegaImpl: PlatformImpl<ReinstallAppServices, ReinstallAppParams, ReinstallAppResult> =
  {
    requires: ["vega-bridge"],
    handler: async (_services, params) => {
      const { udid, bundleId, appPath } = params;
      const absolute = resolvePath(appPath);
      await assertVpkg(absolute);
      const { serial } = await resolveVegaTarget(udid);
      await vegaReinstallApp(serial, absolute);
      return { reinstalled: true, bundleId };
    },
  };
