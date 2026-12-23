import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { vegaLaunchApp } from "../../../utils/vega-apps";
import { resolveVegaTarget } from "../../../utils/vega-target";
import type { LaunchAppParams, LaunchAppResult, LaunchAppVegaServices } from "../types";

/**
 * `bundleId` is the Vega interactive component app id (the `….main` entry from
 * the package's manifest.toml); `activity` is Android-only and ignored, and Vega
 * has no native-devtools injection, hence no services.
 *
 * The launch also enables the automation toolkit, which `describe` reads. Every
 * Vega device, the VVD included, launches over adb with the on-device `vlcm`, so
 * the `vega` CLI is not needed here.
 */
export const vegaImpl: PlatformImpl<LaunchAppVegaServices, LaunchAppParams, LaunchAppResult> = {
  requires: ["vega-bridge"],
  handler: async (_services, params) => {
    const { serial } = await resolveVegaTarget(params.udid);
    await vegaLaunchApp(serial, params.bundleId);
    return { launched: true, bundleId: params.bundleId };
  },
};
