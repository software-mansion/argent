import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { vegaRestartApp } from "../../../utils/vega-apps";
import { resolveVegaTarget } from "../../../utils/vega-target";
import type { RestartAppParams, RestartAppResult, RestartAppVegaServices } from "../types";

/**
 * `activity` is Android-only and ignored. Terminate and launch run in one
 * on-device script (`vlcm`), which also enables the automation toolkit for
 * `describe` after the relaunch. Fails when the app is not installed.
 */
export const vegaImpl: PlatformImpl<RestartAppVegaServices, RestartAppParams, RestartAppResult> = {
  requires: ["vega-bridge"],
  handler: async (_services, params) => {
    const { serial } = await resolveVegaTarget(params.udid);
    await vegaRestartApp(serial, params.bundleId);
    return { restarted: true, bundleId: params.bundleId };
  },
};
