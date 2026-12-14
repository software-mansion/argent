import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { webDriverActivateApp, webDriverTerminateApp } from "../../../utils/webdriver/actions";
import { requireWebDriverDevice } from "../../../utils/webdriver/sessions";
import type { RestartAppParams, RestartAppResult } from "../types";

export const webDriverImpl: PlatformImpl<unknown, RestartAppParams, RestartAppResult> = {
  handler: async (_services, params, device) => {
    const session = requireWebDriverDevice(device.id);
    await webDriverTerminateApp(session, params.bundleId);
    await webDriverActivateApp(session, params.bundleId);
    return { restarted: true, bundleId: params.bundleId };
  },
};
