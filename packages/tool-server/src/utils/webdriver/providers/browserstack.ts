import { basename } from "node:path";
import {
  getBrowserStackCapabilities,
  getBrowserStackCredentials,
} from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider, WebDriverSessionLinks } from "../provider";
import { uploadMultipart } from "../upload-body";
import { basicAuth, type Capabilities, type WebDriverHub } from "../wire";

const HUB_URL = "https://hub-cloud.browserstack.com/wd/hub";
const API_URL = "https://api-cloud.browserstack.com/app-automate";
const VENDOR_OPTIONS = "bstack:options";
const DEFAULT_IDLE_TIMEOUT_S = 90;
const MAX_IDLE_TIMEOUT_S = 300;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const API_TIMEOUT_MS = 15_000;
/** How long BrowserStack queues a new session while all parallels are busy. */
const QUEUE_LIMIT_S = 15 * 60;
/** Device setup and app install, after the session leaves the queue. */
const DEVICE_SETUP_S = 5 * 60;

function vendorOptions(capabilities: Capabilities | null): Capabilities {
  const value = capabilities?.[VENDOR_OPTIONS];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Capabilities)
    : {};
}

const FILE_TYPES_HINT = "BrowserStack takes .apk, .aab, .xapk, and .ipa files.";
const APP_REFUSALS = ["BROWSERSTACK_INVALID_APP_CAP", "BROWSERSTACK_APP_DELETED"];

function uploadAdvice(status: number): string | undefined {
  if (status >= 500) return "Try again in a few minutes.";
  if (status === 422) return FILE_TYPES_HINT;
  return undefined;
}

function uploadFailure(localPath: string, status: number, body: string): FailureError {
  const failed = `Uploading ${basename(localPath)} to BrowserStack failed: HTTP ${status} ${body.slice(0, 300)}.`;
  const advice = uploadAdvice(status);
  return new FailureError(advice ? `${failed} ${advice}` : failed, {
    error_code: FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
    failure_stage: "webdriver_app_upload",
    failure_area: "tool_server",
    error_kind: "unknown",
  });
}

function appUrlOf(body: string): string | undefined {
  try {
    const appUrl = (JSON.parse(body) as { app_url?: unknown }).app_url;
    return typeof appUrl === "string" ? appUrl : undefined;
  } catch {
    return undefined;
  }
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

/** BrowserStack App Automate: real Android phones and iPhones. */
export const browserStackProvider: WebDriverProvider = {
  id: "browserstack",
  name: "BrowserStack App Automate",
  setupHint:
    "Set BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY in the environment of the " +
    "tool-server, from the Access Key panel of the App Automate dashboard.",
  hub() {
    const credentials = getBrowserStackCredentials();
    if (!credentials) return null;
    return {
      url: HUB_URL,
      headers: { Authorization: basicAuth(credentials.userName, credentials.accessKey) },
    };
  },
  defaultCapabilities() {
    return getBrowserStackCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    return capabilities;
  },
  appFileTypes: [".apk", ".aab", ".xapk", ".ipa"],
  appFileHint:
    "BrowserStack runs real iPhones: pass an `.ipa` built for real iPhones (not a simulator build).",
  isAppRefused(message: string) {
    return APP_REFUSALS.some((code) => message.includes(code));
  },
  newSessionTimeoutSeconds: QUEUE_LIMIT_S + DEVICE_SETUP_S,
  async uploadApp(hub: WebDriverHub, localPath: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    const response = await uploadMultipart(
      `${API_URL}/upload`,
      localPath,
      { fileField: "file" },
      {
        method: "POST",
        headers: hub.headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }
    );
    const ok = response.status >= 200 && response.status < 300;
    const appUrl = ok ? appUrlOf(response.text) : undefined;
    if (!appUrl) throw uploadFailure(localPath, response.status, response.text);
    return appUrl;
  },
  idleTimeoutSeconds(capabilities: Capabilities) {
    const seconds = Number(vendorOptions(capabilities).idleTimeout);
    if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_IDLE_TIMEOUT_S;
    return Math.min(seconds, MAX_IDLE_TIMEOUT_S);
  },
  async sessionLinks(hub: WebDriverHub, sessionId: string): Promise<WebDriverSessionLinks> {
    const response = await fetch(`${API_URL}/sessions/${encodeURIComponent(sessionId)}.json`, {
      headers: hub.headers,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!response.ok) return {};
    const { automation_session: session } = (await response.json()) as {
      automation_session?: Record<string, unknown>;
    };
    return {
      dashboard: stringField(session, "browser_url"),
      video: stringField(session, "video_url"),
      logs: stringField(session, "device_logs_url"),
    };
  },
};
