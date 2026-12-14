import { getAppiumCapabilities, getAppiumUrl } from "@argent/configuration-core";
import type { WebDriverProvider } from "../provider";
import { hubFromUrl, type Capabilities } from "../wire";

const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
const DEFAULT_NEW_COMMAND_TIMEOUT_S = 120;

/** An Appium server the user runs, local or on their own network. */
export const appiumProvider: WebDriverProvider = {
  id: "appium",
  name: "Appium server",
  setupHint:
    "Set the server URL with `argent config set appium.url http://127.0.0.1:4723` " +
    "or the ARGENT_APPIUM_URL environment variable of the tool-server.",
  hub() {
    const url = getAppiumUrl();
    return url ? hubFromUrl(url) : null;
  },
  defaultCapabilities() {
    return getAppiumCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    return NEW_COMMAND_TIMEOUT in capabilities
      ? capabilities
      : { ...capabilities, [NEW_COMMAND_TIMEOUT]: DEFAULT_NEW_COMMAND_TIMEOUT_S };
  },
  idleTimeoutSeconds(capabilities: Capabilities) {
    const value = capabilities[NEW_COMMAND_TIMEOUT];
    return typeof value === "number" && value > 0 ? value : DEFAULT_NEW_COMMAND_TIMEOUT_S;
  },
};
