import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import type { ChromiumCdpApi } from "../../../blueprints/chromium-cdp";
import type { OpenUrlParams, OpenUrlResult } from "../types";

export interface OpenUrlChromiumServices {
  chromium: ChromiumCdpApi;
}

export const chromiumImpl: PlatformImpl<OpenUrlChromiumServices, OpenUrlParams, OpenUrlResult> = {
  handler: async (services, params) => {
    await services.chromium.navigate(params.url);
    try {
      await services.chromium.refreshViewport();
    } catch (err) {
      // The new page loaded and opened a dialog, which describe shows.
      if (!services.chromium.dialogs?.current()) throw err;
    }
    return { opened: true, url: params.url };
  },
};
