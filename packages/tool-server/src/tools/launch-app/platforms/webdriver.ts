import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { refuseLaunchOptions, webDriverActivateApp } from "../../../utils/webdriver/actions";
import { requireWebDriverDevice } from "../../../utils/webdriver/sessions";
import type { LaunchAppParams, LaunchAppResult } from "../types";

export const webDriverImpl: PlatformImpl<unknown, LaunchAppParams, LaunchAppResult> = {
  handler: async (_services, params, device) => {
    refuseLaunchOptions(params);
    await webDriverActivateApp(requireWebDriverDevice(device.id), params.bundleId);
    return { launched: true, bundleId: params.bundleId };
  },
};
