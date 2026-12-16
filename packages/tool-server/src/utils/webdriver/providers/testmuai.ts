import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Readable } from "node:stream";
import { getTestMuAiCapabilities, getTestMuAiCredentials } from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { WebDriverProvider } from "../provider";
import { basicAuth, networkReason, type Capabilities, type WebDriverHub } from "../wire";

const HUB_URL = "https://mobile-hub.lambdatest.com/wd/hub";
const UPLOAD_URL = "https://manual-api.lambdatest.com/app/upload/realDevice";
const SESSIONS_API_URL = "https://mobile-api.lambdatest.com/mobile-automation/api/v1/sessions";
const VENDOR_OPTIONS = "LT:Options";
const APP_EXTENSIONS = [".apk", ".aab", ".ipa"];
const DEFAULT_IDLE_TIMEOUT_S = 120;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const API_TIMEOUT_MS = 15_000;

function asObject(value: unknown): Capabilities {
  return typeof value === "object" && value !== null ? (value as Capabilities) : {};
}

/** The session API documents `video_url` as a query string without a host. */
function isHttpsUrl(value: unknown): value is string {
  return typeof value === "string" && URL.parse(value)?.protocol === "https:";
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

function headerValue(value: string): string {
  return value.replace(/["\r\n]/g, (char) => encodeURIComponent(char));
}

/**
 * The `appFile` and `name` form as a stream of the file. A read error then fails
 * the request; a file `Blob` (`openAsBlob`) that cannot be read rejects outside
 * `fetch` and stops the tool-server.
 */
async function uploadForm(localPath: string) {
  const fileName = basename(localPath);
  const boundary = `argent-${randomBytes(12).toString("hex")}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${fileName}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="appFile"; ` +
      `filename="${headerValue(fileName)}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const { size } = await stat(localPath);
  async function* parts() {
    yield head;
    yield* createReadStream(localPath);
    yield tail;
  }
  return {
    body: Readable.toWeb(Readable.from(parts())) as ReadableStream<Uint8Array>,
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": String(head.length + size + tail.length),
    },
  };
}

function uploadRejection(fileName: string, status: number, body: string): FailureError {
  if (status === 401 || status === 403) {
    return uploadFailure(
      `TestMu AI refused LT_USERNAME and LT_ACCESS_KEY (HTTP ${status}) when uploading ${fileName}. ` +
        "Check them in the environment of the tool-server, then restart it with `argent server stop`."
    );
  }
  if (status >= 500) {
    return uploadFailure(
      `TestMu AI could not take the upload of ${fileName} (HTTP ${status}). Try again in a few minutes.`
    );
  }
  return uploadFailure(
    `TestMu AI did not accept ${fileName} (HTTP ${status}): ${body.slice(0, 200)}`
  );
}

async function uploadApp(hub: WebDriverHub, localPath: string, signal?: AbortSignal) {
  const fileName = basename(localPath);
  if (!APP_EXTENSIONS.includes(extname(localPath).toLowerCase())) {
    throw uploadFailure(
      `TestMu AI real devices install an .apk, .aab, or .ipa file, not ${fileName}. ` +
        "For an iPhone, pass the .ipa of a device build."
    );
  }
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  let response: Response;
  try {
    const form = await uploadForm(localPath);
    response = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: { ...hub.headers, ...form.headers },
      body: form.body,
      duplex: "half",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    } as RequestInit);
  } catch (err) {
    throw uploadFailure(`Cannot upload ${fileName} to TestMu AI: ${networkReason(err)}`, err);
  }
  const text = await response.text();
  const appUrl = response.ok ? appUrlOf(text) : undefined;
  if (!appUrl) throw uploadRejection(fileName, response.status, text);
  return appUrl;
}

/** The TestMu AI (formerly LambdaTest) real device cloud. */
export const testMuAiProvider: WebDriverProvider = {
  id: "testmuai",
  name: "TestMu AI",
  setupHint:
    "Set LT_USERNAME and LT_ACCESS_KEY to your TestMu AI user name and access key in the " +
    "environment of the tool-server.",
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
    const { "appium:app": app, ...rest } = capabilities;
    const options: Capabilities = {
      isRealMobile: true,
      w3c: true,
      platformName: rest.platformName,
    };
    for (const key of Object.keys(rest)) {
      if (key.toLowerCase() !== VENDOR_OPTIONS.toLowerCase()) continue;
      Object.assign(options, asObject(rest[key]));
      delete rest[key];
    }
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
    return isHttpsUrl(data?.video_url) ? { video: data.video_url } : {};
  },
};
