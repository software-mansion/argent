import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { webDriverOpenUrl } from "../../../utils/webdriver/actions";
import { requireWebDriverDevice } from "../../../utils/webdriver/sessions";
import type { OpenUrlParams, OpenUrlResult } from "../types";

export const webDriverImpl: PlatformImpl<unknown, OpenUrlParams, OpenUrlResult> = {
  handler: async (_services, params, device) => {
    await webDriverOpenUrl(requireWebDriverDevice(device.id), params.url, params.bundleId);
    return { opened: true, url: params.url };
  },
};
