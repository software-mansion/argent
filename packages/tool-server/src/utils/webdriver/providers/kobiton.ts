import { basename } from "node:path";
import { getKobitonCapabilities, getKobitonCredentials } from "@argent/configuration-core";
import { sleepOrAbort } from "../../timing";
import type { WebDriverProvider } from "../provider";
import { UploadAuthRejectedError, uploadFile } from "../upload-body";
import { basicAuth, networkReason, type WebDriverHub } from "../wire";

const HUB_PATH = "/wd/hub";
const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
const NEW_COMMAND_TIMEOUT_S = 120;
const REQUEST_TIMEOUT_MS = 60_000;
/** Kobiton stops processing an app after 10 minutes. */
const PROCESSING_TIMEOUT_MS = 11 * 60_000;
const POLL_INTERVAL_MS = 3_000;

const AUTOMATION_NAMES: Record<string, string> = { android: "UiAutomator2", ios: "XCUITest" };

async function kobitonApi<T>(
  hub: WebDriverHub,
  path: string,
  signal: AbortSignal | undefined,
  body?: Record<string, string>
): Promise<T> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${hub.url.slice(0, -HUB_PATH.length)}/v2/apps${path}`, {
    method: body ? "POST" : "GET",
    headers: { ...hub.headers, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((err: unknown) => {
    throw new Error(networkReason(err), { cause: err });
  });
  if (response.ok) return (await response.json()) as T;
  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    throw new UploadAuthRejectedError(response.status, text);
  }
  throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
}

async function waitUntilProcessed(
  hub: WebDriverHub,
  versionId: number,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + PROCESSING_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { state } = await kobitonApi<{ state: string }>(
      hub,
      `/parsing-status?appVersionId=${versionId}`,
      signal
    );
    if (state === "OK") return;
    if (state !== "PARSING") throw new Error(`Kobiton could not process the app (${state}).`);
    await sleepOrAbort(POLL_INTERVAL_MS, signal);
    signal?.throwIfAborted();
  }
  throw new Error("Kobiton did not finish processing the app.");
}

/** Real Android phones and iPhones in Kobiton's cloud or the team's own Kobiton devices. */
export const kobitonProvider: WebDriverProvider = {
  id: "kobiton",
  name: "Kobiton",
  setupHint:
    "Set KOBITON_USER and KOBITON_API_KEY (and KOBITON_PORTAL for a custom domain or a " +
    "standalone installation) in the tool-server's environment.",
  hub() {
    const credentials = getKobitonCredentials();
    if (!credentials) return null;
    if (!credentials.portal.startsWith("http")) throw new Error("KOBITON_PORTAL needs https://.");
    return {
      url: `${credentials.portal}${HUB_PATH}`,
      headers: { Authorization: basicAuth(credentials.user, credentials.apiKey) },
    };
  },
  defaultCapabilities() {
    return getKobitonCapabilities() ?? {};
  },
  appCapabilities: ["kobiton:app"],
  appFileTypes: [".apk", ".aab", ".ipa", ".zip"],
  appFileHint: "For an iPhone, pass an `.ipa`, or a `.zip` of an `.app` built for real iPhones.",
  prepareCapabilities({ "appium:app": app, ...capabilities }) {
    return {
      "kobiton:runtime": "appium",
      "kobiton:sessionName": "Argent",
      "appium:automationName": AUTOMATION_NAMES[String(capabilities.platformName).toLowerCase()],
      [NEW_COMMAND_TIMEOUT]: NEW_COMMAND_TIMEOUT_S,
      ...capabilities,
      ...(app === undefined ? {} : { "kobiton:app": app }),
    };
  },
  idleTimeoutSeconds: (capabilities) =>
    Number(capabilities[NEW_COMMAND_TIMEOUT]) || NEW_COMMAND_TIMEOUT_S,
  async uploadApp(hub, localPath, signal) {
    const fileName = basename(localPath);
    const target = await kobitonApi<{ app_path: string; url: string }>(hub, "/upload-url", signal, {
      file_name: fileName,
    });
    const response = await uploadFile(target.url, localPath, {
      method: "PUT",
      headers: { "x-amz-tagging": "unsaved=true" },
      signal,
    });
    if (response.status !== 200) {
      throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 200)}`);
    }
    const app = await kobitonApi<{ version_id: number }>(hub, "", signal, {
      file_name: fileName,
      app_path: target.app_path,
    });
    await waitUntilProcessed(hub, app.version_id, signal);
    return `kobiton-store:v${app.version_id}`;
  },
  isSessionGone: ({ message }) => message.includes("is not running on Kobiton"),
};
