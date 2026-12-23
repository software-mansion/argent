import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { injectVegaButtons } from "../../../utils/vega-input";
import { expandButtons, type TvRemoteParams, type TvRemoteResult } from "../types";

// Vega (Fire TV). The whole button path goes in one `inputd-cli` shell round trip,
// unlike the press-per-round-trip focus-remote path.
export const vegaImpl: PlatformImpl<Record<string, unknown>, TvRemoteParams, TvRemoteResult> = {
  requires: ["vega-bridge"],
  handler: async (_services, params) => {
    const buttons = expandButtons(params.button, params.repeat);
    await injectVegaButtons(params.udid, buttons);
    return { pressed: buttons, count: buttons.length };
  },
};
