import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getKobitonCapabilities, getKobitonCredentials } from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverHubError, WebDriverProvider } from "../provider";
import { UploadAuthRejectedError, uploadFile, type UploadResponse } from "../upload-body";
import { basicAuth, type Capabilities, type WebDriverHub } from "../wire";

const HUB_PATH = "/wd/hub";
const PUBLIC_API_HOST = "api.kobiton.com";
const PUBLIC_PORTAL = "https://portal.kobiton.com";
const PORTAL_ENV = "KOBITON_PORTAL";
const APPIUM_APP = "appium:app";
const KOBITON_APP = "kobiton:app";
const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
/** Appium's own default. Kobiton also ends a session after 10 minutes without a request. */
const DEFAULT_NEW_COMMAND_TIMEOUT_S = 60;
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
/** Inside the 10 minutes the backend gives a new session, so this message reaches the agent. */
const APP_READY_TIMEOUT_MS = 5 * 60_000;
const APP_POLL_INTERVAL_MS = 3_000;
const APP_POLL_RETRIES = 3;

const AUTOMATION_NAMES: Record<string, string> = { android: "UiAutomator2", ios: "XCUITest" };

class UploadFailure extends FailureError {
  /**
   * @param transient A network error or a 5xx answer: the same request may work a moment later.
   */
  constructor(
    message: string,
    readonly transient = false,
    cause?: unknown
  ) {
    super(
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
}

function apiUrl(hub: WebDriverHub, path: string): string {
  return `${hub.url.slice(0, -HUB_PATH.length)}${path}`;
}

function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function reasonOf(err: unknown): string {
  const cause = (err as Error).cause;
  return cause instanceof Error ? cause.message : String(err);
}

async function send(url: string, init: RequestInit, label: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    throw new UploadFailure(`${label}: ${reasonOf(err)}`, true, err);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    if (response.status === 401 || response.status === 403) {
      throw new UploadAuthRejectedError(response.status, text);
    }
    throw new UploadFailure(
      `${label} answered ${response.status}: ${text.slice(0, 200)}`,
      response.status >= 500
    );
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
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UploadFailure(
      `${method} ${path} answered with a body that is not JSON: ${text.slice(0, 200)}. ` +
        `Check that ${PORTAL_ENV} is the API address of your Kobiton host.`
    );
  }
}

async function putFile(url: string, localPath: string, signal?: AbortSignal): Promise<void> {
  const label = "PUT to the upload URL";
  let response: UploadResponse;
  try {
    response = await uploadFile(url, localPath, {
      method: "PUT",
      headers: { "x-amz-tagging": "unsaved=true" },
      signal: withTimeout(UPLOAD_TIMEOUT_MS, signal),
    });
  } catch (err) {
    throw new UploadFailure(`${label}: ${reasonOf(err)}`, true, err);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new UploadFailure(
      `${label} answered ${response.status}: ${response.text.slice(0, 200)}`,
      response.status >= 500
    );
  }
}

async function appState(
  hub: WebDriverHub,
  versionId: number,
  signal?: AbortSignal
): Promise<string | undefined> {
  const { state } = await kobitonApi<{ state?: string }>(
    hub,
    "GET",
    `/v1/app/versions/${versionId}`,
    undefined,
    signal
  );
  return state;
}

async function waitUntilProcessed(
  hub: WebDriverHub,
  versionId: number,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + APP_READY_TIMEOUT_MS;
  let failedPolls = 0;
  while (Date.now() < deadline) {
    let state: string | undefined;
    try {
      state = await appState(hub, versionId, signal);
      failedPolls = 0;
    } catch (err) {
      const transient = err instanceof UploadFailure && err.transient;
      if (!transient || ++failedPolls >= APP_POLL_RETRIES) throw err;
    }
    if (state === "OK") return;
    if (state?.startsWith("FAILURE")) {
      throw new UploadFailure(`Kobiton could not process the app (${state}).`);
    }
    await delay(APP_POLL_INTERVAL_MS, undefined, { signal });
  }
  throw new UploadFailure(
    `Kobiton did not finish processing the app within ${APP_READY_TIMEOUT_MS / 60_000} minutes. ` +
      `When the Kobiton portal shows it as ready, pass \`kobiton-store:v${versionId}\` as \`appium:app\`.`
  );
}

function portalFailure(portal: string): FailureError {
  return new FailureError(
    `${PORTAL_ENV} is "${portal}". Set it to the address of your Kobiton API host without a ` +
      "path, such as https://example.kobiton.com:3000 for a standalone installation. Do not " +
      "add /wd/hub, and do not use the address of the Kobiton portal. Then run " +
      "`argent server stop` so the next call starts a tool-server that has it.",
    {
      error_code: FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      failure_stage: "webdriver_hub_config",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/** The API origin in `KOBITON_PORTAL`, or a failure that names the setting. */
function apiOrigin(portal: string): string {
  let url: URL;
  try {
    url = new URL(portal);
  } catch {
    throw portalFailure(portal);
  }
  const http = url.protocol === "http:" || url.protocol === "https:";
  const pathless = url.pathname === "/" && !url.search && !url.hash;
  if (!http || !pathless || url.hostname.startsWith("portal.")) throw portalFailure(portal);
  return url.origin;
}

function isKobitonSessionGone({ status, error, message }: WebDriverHubError): boolean {
  return status === 404 && error === "unknown error" && /is not running on Kobiton/i.test(message);
}

/** Real Android phones and iPhones in Kobiton's cloud or the team's own Kobiton devices. */
export const kobitonProvider: WebDriverProvider = {
  id: "kobiton",
  name: "Kobiton",
  setupHint:
    "Set KOBITON_USER and KOBITON_API_KEY (and KOBITON_PORTAL for a standalone " +
    "installation) in the tool-server's environment.",
  hub() {
    const credentials = getKobitonCredentials();
    if (!credentials) return null;
    return {
      url: `${apiOrigin(credentials.portal)}${HUB_PATH}`,
      headers: { Authorization: basicAuth(credentials.user, credentials.apiKey) },
    };
  },
  defaultCapabilities() {
    return getKobitonCapabilities() ?? {};
  },
  appCapabilities: [KOBITON_APP],
  appFileTypes: [".apk", ".aab", ".ipa", ".zip"],
  appFileHint:
    "Kobiton installs an `.ipa` or a `.zip` of an `.app` built for real iPhones (not a simulator build).",
  prepareCapabilities(capabilities: Capabilities) {
    const os = String(capabilities.platformName).toLowerCase();
    const { [APPIUM_APP]: app, ...rest } = capabilities;
    return {
      "kobiton:runtime": "appium",
      "kobiton:sessionName": "Argent",
      ...(AUTOMATION_NAMES[os] ? { "appium:automationName": AUTOMATION_NAMES[os] } : {}),
      ...rest,
      ...(app === undefined ? {} : { [KOBITON_APP]: app }),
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
    await putFile(target.url, localPath, signal);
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
  isSessionGone: isKobitonSessionGone,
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
