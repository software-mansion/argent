import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getKobitonCapabilities, getKobitonCredentials } from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider } from "../provider";
import { basicAuth, type Capabilities, type WebDriverHub } from "../wire";

const HUB_PATH = "/wd/hub";
const PUBLIC_API_HOST = "api.kobiton.com";
const PUBLIC_PORTAL = "https://portal.kobiton.com";
const APPIUM_APP = "appium:app";
const KOBITON_APP = "kobiton:app";
const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
/** Appium's own default. Kobiton also ends a session after 10 minutes without a request. */
const DEFAULT_NEW_COMMAND_TIMEOUT_S = 60;
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
const APP_READY_TIMEOUT_MS = 10 * 60_000;
const APP_POLL_INTERVAL_MS = 3_000;

const AUTOMATION_NAMES: Record<string, string> = { android: "UiAutomator2", ios: "XCUITest" };

function uploadFailure(message: string, cause?: unknown): FailureError {
  return new FailureError(
    `Kobiton app upload failed: ${message}`,
    {
      error_code: FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      failure_stage: "webdriver_app_upload",
      failure_area: "tool_server",
      error_kind: "unknown",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

function apiUrl(hub: WebDriverHub, path: string): string {
  return `${hub.url.slice(0, -HUB_PATH.length)}${path}`;
}

function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function send(url: string, init: RequestInit, label: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    const cause = (err as Error).cause;
    throw uploadFailure(`${label}: ${cause instanceof Error ? cause.message : String(err)}`, err);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw uploadFailure(`${label} answered ${response.status}: ${text.slice(0, 200)}`);
  }
  return response;
}

async function kobitonApi<T>(
  hub: WebDriverHub,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  signal?: AbortSignal
): Promise<T> {
  const response = await send(
    apiUrl(hub, path),
    {
      method,
      headers: { ...hub.headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: withTimeout(REQUEST_TIMEOUT_MS, signal),
    },
    `${method} ${path}`
  );
  return (await response.json()) as T;
}

async function waitUntilProcessed(
  hub: WebDriverHub,
  versionId: number,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + APP_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { state } = await kobitonApi<{ state?: string }>(
      hub,
      "GET",
      `/v1/app/versions/${versionId}`,
      undefined,
      signal
    );
    if (state === "OK") return;
    if (state?.startsWith("FAILURE")) {
      throw uploadFailure(`Kobiton could not process the app (${state}).`);
    }
    await delay(APP_POLL_INTERVAL_MS, undefined, { signal });
  }
  throw uploadFailure(
    `Kobiton did not finish processing the app within ${APP_READY_TIMEOUT_MS / 60_000} minutes.`
  );
}

/** Real Android phones and iPhones in Kobiton's cloud or the team's own Kobiton devices. */
export const kobitonProvider: WebDriverProvider = {
  id: "kobiton",
  name: "Kobiton",
  setupHint:
    "Set KOBITON_USER and KOBITON_API_KEY (and KOBITON_PORTAL for a custom domain or a " +
    "standalone install) in the tool-server's environment.",
  hub() {
    const credentials = getKobitonCredentials();
    if (!credentials) return null;
    return {
      url: `${credentials.portal}${HUB_PATH}`,
      headers: { Authorization: basicAuth(credentials.user, credentials.apiKey) },
    };
  },
  defaultCapabilities() {
    return getKobitonCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    const os = String(capabilities.platformName).toLowerCase();
    const { [APPIUM_APP]: app, ...rest } = capabilities;
    return {
      "kobiton:runtime": "appium",
      "kobiton:sessionName": "Argent",
      ...(AUTOMATION_NAMES[os] ? { "appium:automationName": AUTOMATION_NAMES[os] } : {}),
      ...(app === undefined ? {} : { [KOBITON_APP]: app }),
      ...rest,
    };
  },
  async uploadApp(hub, localPath, signal) {
    const filename = basename(localPath);
    const target = await kobitonApi<{ appPath: string; url: string }>(
      hub,
      "POST",
      "/v1/apps/uploadUrl",
      { filename },
      signal
    );
    await send(
      target.url,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "x-amz-tagging": "unsaved=true" },
        body: await readFile(localPath),
        signal: withTimeout(UPLOAD_TIMEOUT_MS, signal),
      },
      "PUT to the upload URL"
    );
    const app = await kobitonApi<{ appId: number; versionId: number }>(
      hub,
      "POST",
      "/v1/apps",
      { filename, appPath: target.appPath },
      signal
    );
    await waitUntilProcessed(hub, app.versionId, signal);
    return `kobiton-store:v${app.versionId}`;
  },
  idleTimeoutSeconds(capabilities: Capabilities) {
    const value = capabilities[NEW_COMMAND_TIMEOUT];
    return typeof value === "number" && value > 0 ? value : DEFAULT_NEW_COMMAND_TIMEOUT_S;
  },
  async sessionLinks(hub, _sessionId, capabilities) {
    const id = capabilities.kobitonSessionId;
    if (
      (typeof id !== "number" && typeof id !== "string") ||
      new URL(hub.url).host !== PUBLIC_API_HOST
    ) {
      return {};
    }
    return { dashboard: `${PUBLIC_PORTAL}/sessions/${id}` };
  },
};
