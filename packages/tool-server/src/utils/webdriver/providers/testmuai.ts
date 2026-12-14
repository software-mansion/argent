import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import { getTestMuAiCapabilities, getTestMuAiCredentials } from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider } from "../provider";
import { basicAuth, networkReason, type Capabilities, type WebDriverHub } from "../wire";

const HUB_URL = "https://mobile-hub.lambdatest.com/wd/hub";
const UPLOAD_URL = "https://manual-api.lambdatest.com/app/upload/realDevice";
const SESSIONS_API_URL = "https://mobile-api.lambdatest.com/mobile-automation/api/v1/sessions";
const VENDOR_OPTIONS = "LT:Options";
const DEFAULT_IDLE_TIMEOUT_S = 120;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const API_TIMEOUT_MS = 15_000;

function asObject(value: unknown): Capabilities {
  return typeof value === "object" && value !== null ? (value as Capabilities) : {};
}

function uploadFailure(message: string, cause?: unknown): FailureError {
  return new FailureError(
    message,
    {
      error_code: FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      failure_stage: "webdriver_app_upload",
      failure_area: "tool_server",
      error_kind: "unknown",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

function appUrlOf(body: string): string | undefined {
  try {
    const appUrl = (JSON.parse(body) as { app_url?: unknown }).app_url;
    return typeof appUrl === "string" ? appUrl : undefined;
  } catch {
    return undefined;
  }
}

async function uploadApp(hub: WebDriverHub, localPath: string, signal?: AbortSignal) {
  const form = new FormData();
  form.append("appFile", await openAsBlob(localPath), basename(localPath));
  form.append("name", basename(localPath));
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: hub.headers,
      body: form,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    throw uploadFailure(
      `Cannot upload ${basename(localPath)} to TestMu AI: ${networkReason(err)}`,
      err
    );
  }
  const text = await response.text();
  const appUrl = response.ok ? appUrlOf(text) : undefined;
  if (!appUrl) {
    throw uploadFailure(
      `TestMu AI did not accept ${basename(localPath)} (HTTP ${response.status}): ${text.slice(0, 200)}`
    );
  }
  return appUrl;
}

/** The TestMu AI (formerly LambdaTest) real device cloud. */
export const testMuAiProvider: WebDriverProvider = {
  id: "testmuai",
  name: "TestMu AI",
  setupHint:
    "Set LT_USERNAME and LT_ACCESS_KEY to your TestMu AI user name and access key in the " +
    "environment of the tool-server, then restart it with `argent server stop`.",
  hub() {
    const credentials = getTestMuAiCredentials();
    if (!credentials) return null;
    return {
      url: HUB_URL,
      headers: { Authorization: basicAuth(credentials.username, credentials.accessKey) },
    };
  },
  defaultCapabilities() {
    return getTestMuAiCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    const {
      "lt:options": lower,
      [VENDOR_OPTIONS]: upper,
      "appium:app": app,
      ...rest
    } = capabilities;
    const options: Capabilities = {
      isRealMobile: true,
      w3c: true,
      platformName: rest.platformName,
      ...asObject(lower),
      ...asObject(upper),
    };
    if (app !== undefined) options.app = app;
    return { ...rest, [VENDOR_OPTIONS]: options };
  },
  uploadApp,
  idleTimeoutSeconds(capabilities: Capabilities) {
    const value = asObject(capabilities[VENDOR_OPTIONS]).idleTimeout;
    return typeof value === "number" && value > 0 ? value : DEFAULT_IDLE_TIMEOUT_S;
  },
  async sessionLinks(hub: WebDriverHub, sessionId: string) {
    const response = await fetch(`${SESSIONS_API_URL}/${encodeURIComponent(sessionId)}`, {
      headers: hub.headers,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!response.ok) return {};
    const { data } = (await response.json()) as { data?: { video_url?: unknown } };
    return typeof data?.video_url === "string" ? { video: data.video_url } : {};
  },
};
