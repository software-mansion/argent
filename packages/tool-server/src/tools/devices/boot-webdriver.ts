import { FAILURE_CODES, type ToolContext } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import type { WebDriverOs, WebDriverSessionLinks } from "../../utils/webdriver/provider";
import { findWebDriverProvider, WEBDRIVER_PROVIDERS } from "../../utils/webdriver/providers";
import { openWebDriverSession, webDriverBootId } from "../../utils/webdriver/sessions";
import type { Capabilities } from "../../utils/webdriver/wire";

export type WebDriverBootResult = {
  platform: "webdriver";
  /** `webdriver-<provider>-<suffix>`: the device id every other tool takes. */
  udid: string;
  booted: true;
  os: WebDriverOs;
  name: string;
  sessionId: string;
  links?: WebDriverSessionLinks;
  note: string;
};

const NOTE =
  "Release the device with release-device when you are done: the session holds it on the hub " +
  "until then. Logs, network capture, profiling, and app debugging are not available on it.";

/** A line on a streamed call at least this often keeps the caller's fetch from giving up. */
const WAITING_PROGRESS_MS = 60_000;

/** Opens a session on the provider that `webdriver:<providerId>` names. */
export async function bootWebDriver(
  providerId: string,
  capabilities: Capabilities | undefined,
  ctx?: Pick<ToolContext, "signal" | "emitProgress" | "session">
): Promise<WebDriverBootResult> {
  const provider = findWebDriverProvider(providerId);
  if (!provider) {
    throw new InvalidToolInputError(
      `Unknown WebDriver hub '${providerId}'. Use one of: ` +
        `${WEBDRIVER_PROVIDERS.map(webDriverBootId).join(", ")}.`,
      {
        error_code: FAILURE_CODES.BOOT_DEVICE_TARGET_SELECTION_INVALID,
        failure_stage: "boot_device_webdriver_provider",
      }
    );
  }
  const emitProgress = ctx?.emitProgress;
  const waiting = emitProgress
    ? setInterval(
        () =>
          emitProgress({
            type: "device-action",
            message: `Waiting for ${provider.name} to start a session`,
          }),
        WAITING_PROGRESS_MS
      )
    : undefined;
  const device = await openWebDriverSession({
    provider,
    capabilities: capabilities ?? {},
    signal: ctx?.signal,
    session: ctx?.session,
  }).finally(() => clearInterval(waiting));
  return {
    platform: "webdriver",
    udid: device.id,
    booted: true,
    os: device.os,
    name: device.name,
    sessionId: device.sessionId,
    ...(device.links ? { links: device.links } : {}),
    note: NOTE,
  };
}
