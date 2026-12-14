import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import {
  getBrowserStackCapabilities,
  getBrowserStackCredentials,
} from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider, WebDriverSessionLinks } from "../provider";
import { basicAuth, type Capabilities, type WebDriverHub } from "../wire";

const HUB_URL = "https://hub-cloud.browserstack.com/wd/hub";
const API_URL = "https://api-cloud.browserstack.com/app-automate";
const VENDOR_OPTIONS = "bstack:options";
const DEFAULT_IDLE_TIMEOUT_S = 90;
const MAX_IDLE_TIMEOUT_S = 300;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const API_TIMEOUT_MS = 15_000;

function vendorOptions(capabilities: Capabilities | null): Capabilities {
  const value = capabilities?.[VENDOR_OPTIONS];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Capabilities)
    : {};
}

const FILE_TYPES_HINT = "BrowserStack takes .apk, .aab, .xapk, and .ipa files.";
const CREDENTIALS_HINT = "Check BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY.";

function uploadFailure(localPath: string, reason: string, hint: string): FailureError {
  return new FailureError(
    `Uploading ${basename(localPath)} to BrowserStack failed: ${reason}. ${hint}`,
    {
      error_code: FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      failure_stage: "webdriver_app_upload",
      failure_area: "tool_server",
      error_kind: "unknown",
    }
  );
}

async function postApp(
  hub: WebDriverHub,
  localPath: string,
  signal?: AbortSignal
): Promise<Response> {
  const form = new FormData();
  form.set("file", await openAsBlob(localPath), basename(localPath));
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  return fetch(`${API_URL}/upload`, {
    method: "POST",
    headers: hub.headers,
    body: form,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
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
    const options = {
      ...vendorOptions(getBrowserStackCapabilities()),
      ...vendorOptions(capabilities),
    };
    if (Object.keys(options).length === 0) return capabilities;
    return { ...capabilities, [VENDOR_OPTIONS]: options };
  },
  async uploadApp(hub: WebDriverHub, localPath: string, signal?: AbortSignal) {
    let response: Response;
    try {
      response = await postApp(hub, localPath, signal);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw uploadFailure(localPath, reason, FILE_TYPES_HINT);
    }
    const text = await response.text();
    const appUrl = response.ok ? appUrlOf(text) : undefined;
    if (!appUrl) {
      const hint = response.status === 401 ? CREDENTIALS_HINT : FILE_TYPES_HINT;
      throw uploadFailure(localPath, `HTTP ${response.status} ${text.slice(0, 300)}`, hint);
    }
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
