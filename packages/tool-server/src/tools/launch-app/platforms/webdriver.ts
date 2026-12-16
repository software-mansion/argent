import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { webDriverActivateApp } from "../../../utils/webdriver/actions";
import { requireWebDriverDevice } from "../../../utils/webdriver/sessions";
import type { LaunchAppParams, LaunchAppResult } from "../types";

/** The hub starts the app's launcher activity; `activity` and `launchArgs` are ignored. */
export const webDriverImpl: PlatformImpl<unknown, LaunchAppParams, LaunchAppResult> = {
  handler: async (_services, params, device) => {
    await webDriverActivateApp(requireWebDriverDevice(device.id), params.bundleId);
    return { launched: true, bundleId: params.bundleId };
  },
};
