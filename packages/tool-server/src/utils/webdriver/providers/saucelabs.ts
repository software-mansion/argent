import { basename } from "node:path";
import {
  getInvalidSauceLabsRegion,
  getSauceLabsCapabilities,
  getSauceLabsRegion,
  SAUCE_LABS_REGIONS,
} from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider } from "../provider";
import { uploadMultipart, type UploadResponse } from "../upload-body";
import { basicAuth, networkReason, type Capabilities, type WebDriverHub } from "../wire";

const OPTIONS = "sauce:options";
const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
const DEVICE_NAME = "appium:deviceName";
/** Virtual devices end a session after `sauce:options.idleTimeout` seconds without a command. */
const DEFAULT_IDLE_TIMEOUT_S = 90;
/** Real devices end it after `appium:newCommandTimeout` seconds instead. */
const DEFAULT_NEW_COMMAND_TIMEOUT_S = 60;
/** Sauce Labs ends a virtual-device session after `maxDuration` (default 1800 s); this is its maximum. */
const VIRTUAL_MAX_DURATION_S = 10_800;
/** Sauce Labs queues a real-device session for up to 30 minutes; Argent waits longer, so Sauce answers first. */
const QUEUE_TIMEOUT_S = 35 * 60;
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const JOB_LOOKUP_TIMEOUT_MS = 10_000;

function isVirtualDevice(capabilities: Capabilities): boolean {
  const name = capabilities[DEVICE_NAME];
  return typeof name === "string" && /\b(Emulator|Simulator)\b/i.test(name);
}

function sauceOptions(capabilities: Capabilities): Record<string, unknown> {
  const options = capabilities[OPTIONS];
  return typeof options === "object" && options !== null && !Array.isArray(options)
    ? (options as Record<string, unknown>)
    : {};
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && value > 0 ? value : fallback;
}

function regionOf(hub: WebDriverHub): string {
  return new URL(hub.url).host.replace(/^ondemand\./, "").replace(/\.saucelabs\.com$/, "");
}

function restBase(hub: WebDriverHub): string {
  return `https://api.${regionOf(hub)}.saucelabs.com`;
}

function dashboardBase(hub: WebDriverHub): string {
  const region = regionOf(hub);
  return region === "us-west-1"
    ? "https://app.saucelabs.com"
    : `https://app.${region}.saucelabs.com`;
}

function uploadFailure(message: string, cause?: unknown): FailureError {
  return new FailureError(
    message,
    {
      error_code: FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      failure_stage: "webdriver_app_upload",
      failure_area: "tool_server",
      error_kind: "network",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

function invalidRegion(value: unknown): FailureError {
  return new FailureError(
    `sauceLabs.region ${JSON.stringify(value)} names no Sauce Labs data center. Set one of ` +
      `${SAUCE_LABS_REGIONS.join(", ")} with \`argent config set sauceLabs.region <region>\`.`,
    {
      error_code: FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      failure_stage: "webdriver_hub_config",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

function storageId(text: string): unknown {
  try {
    return (JSON.parse(text) as { item?: { id?: unknown } }).item?.id;
  } catch {
    return undefined;
  }
}

async function uploadToAppStorage(
  hub: WebDriverHub,
  localPath: string,
  signal?: AbortSignal
): Promise<string> {
  const name = basename(localPath);
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  let response: UploadResponse;
  try {
    response = await uploadMultipart(
      `${restBase(hub)}/v1/storage/upload`,
      localPath,
      { fileField: "payload", fields: { name } },
      {
        method: "POST",
        headers: hub.headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }
    );
  } catch (err) {
    throw uploadFailure(
      `Cannot upload ${name} to Sauce Labs App Storage: ${networkReason(err)}`,
      err
    );
  }
  const { status, text } = response;
  if (status < 200 || status >= 300) {
    throw uploadFailure(
      `Sauce Labs App Storage refused ${name} (HTTP ${status}): ${text.slice(0, 300)}`
    );
  }
  const id = storageId(text);
  if (typeof id !== "string") {
    throw uploadFailure(`Sauce Labs App Storage answered without a file id: ${text.slice(0, 300)}`);
  }
  return `storage:${id}`;
}

/**
 * Sauce Labs uses the WebDriver session id as the job id of a virtual device; a real device job
 * can have its own id, so the link is given only when the Jobs API knows the session id.
 */
async function isJob(hub: WebDriverHub, path: string): Promise<boolean> {
  const response = await fetch(`${restBase(hub)}${path}`, {
    headers: hub.headers,
    signal: AbortSignal.timeout(JOB_LOOKUP_TIMEOUT_MS),
  });
  return response.ok;
}

export const sauceLabsProvider: WebDriverProvider = {
  id: "saucelabs",
  name: "Sauce Labs",
  setupHint:
    "Set SAUCE_USERNAME and SAUCE_ACCESS_KEY in the environment of the tool-server, and the " +
    "data center with `argent config set sauceLabs.region <region>` when it is not us-west-1.",
  hub() {
    const username = process.env.SAUCE_USERNAME?.trim();
    const accessKey = process.env.SAUCE_ACCESS_KEY?.trim();
    if (!username || !accessKey) return null;
    const invalid = getInvalidSauceLabsRegion();
    if (invalid !== undefined) throw invalidRegion(invalid);
    return {
      url: `https://ondemand.${getSauceLabsRegion()}.saucelabs.com/wd/hub`,
      headers: { Authorization: basicAuth(username, accessKey) },
    };
  },
  defaultCapabilities() {
    return getSauceLabsCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    const defaults = isVirtualDevice(capabilities)
      ? { name: "Argent", maxDuration: VIRTUAL_MAX_DURATION_S }
      : { name: "Argent" };
    return { ...capabilities, [OPTIONS]: { ...defaults, ...sauceOptions(capabilities) } };
  },
  uploadApp: uploadToAppStorage,
  appFileTypes: [".apk", ".aab", ".ipa", ".zip"],
  appFileHint:
    "For iOS, use a `.zip` of a simulator `.app` on simulators and an `.ipa` built for real " +
    "iPhones on real devices.",
  isAppRefused: (message) => /Failed to Download Mobile Application/i.test(message),
  newSessionTimeoutSeconds: QUEUE_TIMEOUT_S,
  idleTimeoutSeconds(capabilities: Capabilities) {
    return Math.min(
      positiveNumber(sauceOptions(capabilities).idleTimeout, DEFAULT_IDLE_TIMEOUT_S),
      positiveNumber(capabilities[NEW_COMMAND_TIMEOUT], DEFAULT_NEW_COMMAND_TIMEOUT_S)
    );
  },
  async sessionLinks(hub: WebDriverHub, sessionId: string) {
    const user = encodeURIComponent(process.env.SAUCE_USERNAME?.trim() ?? "");
    const found = await Promise.all([
      isJob(hub, `/rest/v1/${user}/jobs/${sessionId}`),
      isJob(hub, `/v1/rdc/jobs/${sessionId}`),
    ]);
    return found.includes(true) ? { dashboard: `${dashboardBase(hub)}/tests/${sessionId}` } : {};
  },
};
