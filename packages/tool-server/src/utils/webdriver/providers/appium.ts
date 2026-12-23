import { getAppiumCapabilities, getAppiumUrl } from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider } from "../provider";
import { hubFromUrl, type Capabilities } from "../wire";

const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
const DEFAULT_NEW_COMMAND_TIMEOUT_S = 120;
/** Without it UiAutomator2 keeps an installed app of the same version, so a rebuilt app never runs. */
const ENFORCE_APP_INSTALL = "appium:enforceAppInstall";

function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** `appium.url` is checked when it is set, so only the environment variable can be malformed. */
function invalidUrl(): FailureError {
  return new FailureError(
    "ARGENT_APPIUM_URL is not an http:// or https:// URL. Set it to the Appium server URL, " +
      "such as http://127.0.0.1:4723. Then run `argent server stop` so the next call " +
      "starts a tool-server that has it.",
    {
      error_code: FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      failure_stage: "webdriver_hub_config",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/** An Appium server the user runs, local or on their own network. */
export const appiumProvider: WebDriverProvider = {
  id: "appium",
  name: "Appium server",
  allocatesDevices: false,
  setupHint:
    "Set the server URL with `argent config set appium.url http://127.0.0.1:4723` " +
    "or the ARGENT_APPIUM_URL environment variable of the tool-server.",
  hub() {
    const url = getAppiumUrl();
    if (!url) return null;
    if (!isHttpUrl(url)) throw invalidUrl();
    return hubFromUrl(url);
  },
  defaultCapabilities() {
    return getAppiumCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    return {
      [NEW_COMMAND_TIMEOUT]: DEFAULT_NEW_COMMAND_TIMEOUT_S,
      ...("appium:app" in capabilities ? { [ENFORCE_APP_INSTALL]: true } : {}),
      ...capabilities,
    };
  },
  idleTimeoutSeconds(capabilities: Capabilities) {
    const value = capabilities[NEW_COMMAND_TIMEOUT];
    return typeof value === "number" && value > 0 ? value : DEFAULT_NEW_COMMAND_TIMEOUT_S;
  },
};
