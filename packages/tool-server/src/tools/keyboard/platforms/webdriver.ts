import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import {
  webDriverClearFocused,
  webDriverKeyValue,
  webDriverPressKey,
  webDriverType,
} from "../../../utils/webdriver/actions";
import { requireWebDriverDevice } from "../../../utils/webdriver/sessions";
import type { KeyboardParams, KeyboardResult } from "../types";

async function typeWebDriver(udid: string, params: KeyboardParams): Promise<KeyboardResult> {
  const device = requireWebDriverDevice(udid);
  if (params.key) webDriverKeyValue(device.os, params.key);
  if (params.clear) await webDriverClearFocused(device);
  let keys = 0;
  if (params.text) {
    await webDriverType(device, params.text);
    keys += [...params.text].length;
  }
  if (params.key) {
    for (let i = 0; i < (params.repeat ?? 1); i++) {
      await webDriverPressKey(device, params.key);
      keys++;
    }
  }
  return {
    typed: params.text ?? params.key ?? "",
    keys,
    ...(params.clear ? { cleared: true as const } : {}),
  };
}

export const webDriverImpl: PlatformImpl<unknown, KeyboardParams, KeyboardResult> = {
  handler: (_services, params, device) => typeWebDriver(device.id, params),
};
