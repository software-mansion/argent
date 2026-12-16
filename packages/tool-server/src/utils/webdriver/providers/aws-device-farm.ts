import { basename, extname } from "node:path";
import {
  getAwsDeviceFarmCapabilities,
  getAwsDeviceFarmProjectArn,
} from "@argent/configuration-core";
import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import { sleepOrAbort } from "../../timing";
import type { WebDriverProvider, WebDriverReservation } from "../provider";
import { RESTART_HINT } from "../sessions";
import { fileChangedDuringUpload, uploadFile } from "../upload-body";
import { hubFromUrl, type Capabilities, type WebDriverHub } from "../wire";
import { awsCredentials, signAwsJsonRequest, type AwsCredentials } from "./aws-request";

const REGION = "us-west-2";
const ENDPOINT_ENV = "AWS_ENDPOINT_URL_DEVICE_FARM";
const API_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const SESSION_START_TIMEOUT_MS = 15 * 60_000;
const POLL_INTERVAL_MS = 5_000;
/** Device Farm ends a remote access session after 5 minutes without activity. */
const IDLE_TIMEOUT_S = 300;
const NEW_COMMAND_TIMEOUT = "appium:newCommandTimeout";
const DEVICE_NAME = "appium:deviceName";
const PLATFORM_VERSION = "appium:platformVersion";
const APP = "appium:app";
const ARN_PREFIX = "arn:aws:devicefarm:";
/** Device Farm refuses a session that names a device itself: the remote access session picks it. */
const DEVICE_CAPABILITIES = [
  DEVICE_NAME,
  PLATFORM_VERSION,
  "appium:udid",
  "deviceName",
  "platformVersion",
  "udid",
];
const APP_TYPES: Record<string, string> = { ".apk": "ANDROID_APP", ".ipa": "IOS_APP" };
const AVAILABILITY_ORDER = ["HIGHLY_AVAILABLE", "AVAILABLE", "BUSY"];
/** Device Farm does not document its refusal of a deleted or expired upload. */
const APP_REFUSED =
  /CreateRemoteAccessSession failed \((ArgumentException|NotFoundException)\).*\b(app|upload)\b/i;
/** Device Farm's answers for keys it does not accept: unknown, wrong, or expired. */
const REJECTED_CREDENTIALS = new Set([
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "ExpiredTokenException",
]);

interface Device {
  arn: string;
  name: string;
  os: string;
  availability?: string;
}

interface Upload {
  arn: string;
  url?: string;
  status?: string;
  message?: string;
}

interface RemoteAccessSession {
  arn: string;
  status?: string;
  result?: string;
  message?: string;
  endpoints?: { remoteDriverEndpoint?: string; interactiveEndpoint?: string };
}

function failure(message: string, code: FailureCode, stage: string): FailureError {
  return new FailureError(message, {
    error_code: code,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: "unknown",
  });
}

/** A failed Device Farm call. `reason` is the cause alone, without what to do about it. */
class DeviceFarmError extends FailureError {
  constructor(
    message: string,
    readonly reason: string,
    code: FailureCode,
    stage: string
  ) {
    super(message, {
      error_code: code,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "unknown",
    });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Set when Device Farm rejected the keys, so the next call reads them again. */
let credentialsRejected = false;

async function signingCredentials(): Promise<AwsCredentials> {
  const refresh = credentialsRejected;
  credentialsRejected = false;
  try {
    return await awsCredentials(refresh);
  } catch (err) {
    throw credentialsMissing(errorMessage(err));
  }
}

function credentialsMissing(reason: string): DeviceFarmError {
  if (reason.includes("aws sso login")) {
    const profile = process.env.AWS_PROFILE?.trim();
    const login = profile ? `aws sso login --profile ${profile}` : "aws sso login";
    return new DeviceFarmError(
      `The IAM Identity Center sign-in has expired (${reason.replace(/\.$/, "")}). ` +
        `Run \`${login}\`, then try again.`,
      reason,
      FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      "devicefarm_credentials"
    );
  }
  return new DeviceFarmError(
    `No AWS credentials found (${reason}). Set AWS_PROFILE, or AWS_ACCESS_KEY_ID ` +
      "and AWS_SECRET_ACCESS_KEY, in the environment of the tool-server. For an IAM Identity " +
      `Center profile, run \`aws sso login\` first. ${RESTART_HINT}`,
    reason,
    FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
    "devicefarm_credentials"
  );
}

async function deviceFarm<T>(
  hub: WebDriverHub,
  action: string,
  body: unknown,
  code: FailureCode,
  signal?: AbortSignal
): Promise<T> {
  const credentials = await signingCredentials();
  const { headers, payload } = signAwsJsonRequest({
    endpoint: hub.url,
    region: REGION,
    service: "devicefarm",
    target: `DeviceFarm_20150623.${action}`,
    body,
    credentials,
  });
  const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${hub.url}/`, {
      method: "POST",
      headers,
      body: payload,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    const reason = ((err as Error).cause as Error | undefined)?.message ?? (err as Error).message;
    throw new DeviceFarmError(
      `Cannot reach AWS Device Farm (${action}): ${reason}`,
      reason,
      FAILURE_CODES.WEBDRIVER_HUB_UNREACHABLE,
      "devicefarm_fetch"
    );
  }
  const json = (await response.json().catch(() => ({}))) as {
    __type?: string;
    message?: string;
    Message?: string;
  };
  if (!response.ok) {
    const type = (json.__type ?? `HTTP ${response.status}`).split("#").pop();
    const message = (json.message ?? json.Message ?? response.statusText).replace(/\.$/, "");
    const reason = `${type}: ${message}`;
    if (type && REJECTED_CREDENTIALS.has(type)) {
      credentialsRejected = true;
      throw new DeviceFarmError(
        `AWS Device Farm rejected the credentials (${type}): ${message}. Renew them (for IAM ` +
          `Identity Center, \`aws sso login\`) and call again. ${RESTART_HINT}`,
        reason,
        FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
        "devicefarm_credentials"
      );
    }
    throw new DeviceFarmError(
      `AWS Device Farm ${action} failed (${type}): ${message}`,
      reason,
      code,
      "devicefarm_api"
    );
  }
  return json as T;
}

function platformOf(capabilities: Capabilities): "ANDROID" | "IOS" {
  return String(capabilities.platformName).toLowerCase() === "ios" ? "IOS" : "ANDROID";
}

/** `appium:<key>`, or `<key>` without the prefix. */
function stringCapability(capabilities: Capabilities, key: string): string | undefined {
  for (const name of [key, key.replace(/^appium:/, "")]) {
    const value = capabilities[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

async function listRemoteAccessDevices(
  hub: WebDriverHub,
  platform: string,
  signal?: AbortSignal
): Promise<Device[]> {
  const devices: Device[] = [];
  let nextToken: string | undefined;
  do {
    const page = await deviceFarm<{ devices?: Device[]; nextToken?: string }>(
      hub,
      "ListDevices",
      {
        filters: [
          { attribute: "PLATFORM", operator: "EQUALS", values: [platform] },
          { attribute: "REMOTE_ACCESS_ENABLED", operator: "EQUALS", values: ["TRUE"] },
        ],
        ...(nextToken ? { nextToken } : {}),
      },
      FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
      signal
    );
    devices.push(...(page.devices ?? []));
    nextToken = page.nextToken;
  } while (nextToken);
  return devices;
}

function availabilityRank(device: Device): number {
  const rank = AVAILABILITY_ORDER.indexOf(device.availability ?? "");
  return rank === -1 ? AVAILABILITY_ORDER.length : rank;
}

function isPickable(device: Device): boolean {
  return availabilityRank(device) < AVAILABILITY_ORDER.length;
}

/** The devices Argent can open, as `<name> (<os>)`, with `busy` for those another customer uses. */
function pickableDevices(devices: Device[]): string {
  const offered = devices
    .filter(isPickable)
    .map((device) =>
      device.availability === "BUSY"
        ? `${device.name} (${device.os}, busy)`
        : `${device.name} (${device.os})`
    );
  return [...new Set(offered)].slice(0, 15).join(", ") || "none";
}

/** The device ARN for `appium:deviceName` (a name or an ARN) and `appium:platformVersion`. */
async function pickDevice(
  hub: WebDriverHub,
  capabilities: Capabilities,
  signal?: AbortSignal
): Promise<string> {
  const name = stringCapability(capabilities, DEVICE_NAME);
  if (name?.startsWith(ARN_PREFIX)) return name;
  const version = stringCapability(capabilities, PLATFORM_VERSION);
  const platform = platformOf(capabilities);
  const devices = await listRemoteAccessDevices(hub, platform, signal);
  const matches = devices
    .filter((device) => !name || device.name.toLowerCase() === name.toLowerCase())
    .filter((device) => !version || device.os === version || device.os.startsWith(`${version}.`));
  const pickable = matches
    .filter(isPickable)
    .sort((a, b) => availabilityRank(a) - availabilityRank(b));
  if (pickable[0]) return pickable[0].arn;
  const available = `Available devices: ${pickableDevices(devices)}.`;
  if (matches[0]) {
    throw failure(
      `${matches[0].name} (${matches[0].os}) is temporarily not available on AWS Device Farm. ` +
        `Try again later or pick another device. ${available}`,
      FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
      "devicefarm_device"
    );
  }
  throw failure(
    `AWS Device Farm has no ${platform === "IOS" ? "iOS" : "Android"} device for ` +
      `remote access that matches ${JSON.stringify({ [DEVICE_NAME]: name, [PLATFORM_VERSION]: version })}. ` +
      available,
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    "devicefarm_device"
  );
}

async function putFile(url: string, localPath: string, signal?: AbortSignal): Promise<void> {
  const response = await uploadFile(url, localPath, { method: "PUT", signal }).catch(
    (err: Error) => {
      if (fileChangedDuringUpload(err)) throw err;
      throw failure(
        `Cannot upload the app to AWS Device Farm: ${err.message}`,
        FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
        "devicefarm_upload_put"
      );
    }
  );
  if (response.status < 200 || response.status >= 300) {
    const reason = /<Message>([^<]*)<\/Message>/.exec(response.text)?.[1];
    throw failure(
      `Uploading the app to AWS Device Farm failed with HTTP ${response.status}` +
        `${reason ? ` (${reason.replace(/\.$/, "")})` : ""}. Call boot-device again.`,
      FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      "devicefarm_upload_put"
    );
  }
}

async function waitForUpload(hub: WebDriverHub, arn: string, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { upload } = await deviceFarm<{ upload: Upload }>(
      hub,
      "GetUpload",
      { arn },
      FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      signal
    );
    if (upload.status === "SUCCEEDED") return;
    if (upload.status === "FAILED") {
      throw failure(
        `AWS Device Farm rejected the app: ${upload.message ?? "no reason given"}`,
        FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
        "devicefarm_upload_processing"
      );
    }
    if (!(await sleepOrAbort(2_000, signal))) break;
  }
  throw failure(
    signal?.aborted
      ? "Uploading the app to AWS Device Farm was canceled."
      : "AWS Device Farm did not finish processing the app in time.",
    FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
    "devicefarm_upload_processing"
  );
}

async function getSession(
  hub: WebDriverHub,
  arn: string,
  signal?: AbortSignal
): Promise<RemoteAccessSession> {
  const { remoteAccessSession } = await deviceFarm<{ remoteAccessSession: RemoteAccessSession }>(
    hub,
    "GetRemoteAccessSession",
    { arn },
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    signal
  );
  return remoteAccessSession;
}

function hasEnded(session: RemoteAccessSession): boolean {
  return session.status === "COMPLETED" || session.status === "STOPPING";
}

async function stopSession(hub: WebDriverHub, arn: string): Promise<void> {
  try {
    await deviceFarm(
      hub,
      "StopRemoteAccessSession",
      { arn },
      FAILURE_CODES.WEBDRIVER_COMMAND_FAILED
    );
  } catch (err) {
    if (await getSession(hub, arn).then(hasEnded, () => false)) return;
    const reason = err instanceof DeviceFarmError ? err.reason : errorMessage(err);
    throw failure(
      `AWS Device Farm did not stop remote access session ${arn} (${reason.replace(/\.$/, "")}). ` +
        "It counts device minutes until it ends the session after 5 minutes without activity. " +
        `To stop it now, run \`aws devicefarm stop-remote-access-session --arn ${arn}\`.`,
      FAILURE_CODES.WEBDRIVER_COMMAND_FAILED,
      "devicefarm_session_stop"
    );
  }
}

/** Stops the session once; a failed stop can be tried again. */
function stopOnce(hub: WebDriverHub, arn: string): () => Promise<void> {
  let stopped: Promise<void> | undefined;
  return () =>
    (stopped ??= stopSession(hub, arn).catch((err: unknown) => {
      stopped = undefined;
      throw err;
    }));
}

async function waitUntilRunning(
  hub: WebDriverHub,
  arn: string,
  signal: AbortSignal
): Promise<RemoteAccessSession> {
  const deadline = Date.now() + SESSION_START_TIMEOUT_MS;
  while (Date.now() < deadline && !signal.aborted) {
    const session = await getSession(hub, arn, signal);
    if (session.status === "RUNNING" && session.endpoints?.remoteDriverEndpoint) return session;
    if (hasEnded(session)) {
      throw failure(
        `The AWS Device Farm remote access session ended before it started ` +
          `(${session.result ?? session.status}): ${session.message ?? "no reason given"}`,
        FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
        "devicefarm_session_start"
      );
    }
    if (!(await sleepOrAbort(POLL_INTERVAL_MS, signal))) break;
  }
  throw failure(
    signal.aborted
      ? "Opening the AWS Device Farm session was canceled."
      : "AWS Device Farm did not start the remote access session within 15 minutes.",
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    "devicefarm_session_start"
  );
}

/** Without the tool's abort signal: an aborted request could start a session whose ARN never arrives. */
async function createSession(
  hub: WebDriverHub,
  deviceArn: string,
  appArn: string | undefined
): Promise<string> {
  const { remoteAccessSession } = await deviceFarm<{ remoteAccessSession: RemoteAccessSession }>(
    hub,
    "CreateRemoteAccessSession",
    {
      projectArn: getAwsDeviceFarmProjectArn(),
      deviceArn,
      name: "Argent",
      ...(appArn ? { appArn } : {}),
      configuration: { parameters: { "appium:version": "2" } },
    },
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED
  );
  return remoteAccessSession.arn;
}

function withoutKeys(capabilities: Capabilities, keys: string[]): Capabilities {
  return Object.fromEntries(Object.entries(capabilities).filter(([key]) => !keys.includes(key)));
}

/** Real phones and tablets of AWS Device Farm, through a remote access session per device. */
export const awsDeviceFarmProvider: WebDriverProvider = {
  id: "devicefarm",
  name: "AWS Device Farm",
  setupHint:
    "Set the project with `argent config set awsDeviceFarm.projectArn <project ARN>`, and AWS " +
    "credentials in the environment of the tool-server.",
  hub() {
    if (!getAwsDeviceFarmProjectArn()) return null;
    const url = process.env[ENDPOINT_ENV]?.trim() || `https://devicefarm.${REGION}.amazonaws.com`;
    return { url: url.replace(/\/+$/, ""), headers: {} };
  },
  defaultCapabilities() {
    return getAwsDeviceFarmCapabilities() ?? {};
  },
  prepareCapabilities(capabilities: Capabilities) {
    return NEW_COMMAND_TIMEOUT in capabilities
      ? capabilities
      : { ...capabilities, [NEW_COMMAND_TIMEOUT]: IDLE_TIMEOUT_S };
  },
  idleTimeoutSeconds(capabilities: Capabilities) {
    const value = capabilities[NEW_COMMAND_TIMEOUT];
    return typeof value === "number" && value > 0
      ? Math.min(value, IDLE_TIMEOUT_S)
      : IDLE_TIMEOUT_S;
  },
  appFileTypes: Object.keys(APP_TYPES),
  appFileHint:
    "AWS Device Farm runs real iPhones: pass an `.ipa` built for real iPhones (not a simulator build).",
  isAppRefused(message: string) {
    return APP_REFUSED.test(message);
  },
  async uploadApp(hub: WebDriverHub, localPath: string, signal?: AbortSignal) {
    const type = APP_TYPES[extname(localPath).toLowerCase()];
    const { upload } = await deviceFarm<{ upload: Upload }>(
      hub,
      "CreateUpload",
      {
        projectArn: getAwsDeviceFarmProjectArn(),
        name: basename(localPath),
        type,
        contentType: "application/octet-stream",
      },
      FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      signal
    );
    await putFile(upload.url!, localPath, signal);
    await waitForUpload(hub, upload.arn, signal);
    return upload.arn;
  },
  async reserveDevice(
    hub: WebDriverHub,
    capabilities: Capabilities,
    signal: AbortSignal
  ): Promise<WebDriverReservation> {
    const deviceArn = await pickDevice(hub, capabilities, signal);
    const app = stringCapability(capabilities, APP);
    const appArn = app?.startsWith(ARN_PREFIX) ? app : undefined;
    const arn = await createSession(hub, deviceArn, appArn);
    const release = stopOnce(hub, arn);
    let session: RemoteAccessSession;
    try {
      session = await waitUntilRunning(hub, arn, signal);
    } catch (err) {
      await release().catch(() => {});
      throw err;
    }
    const interactive = session.endpoints?.interactiveEndpoint;
    return {
      hub: hubFromUrl(session.endpoints!.remoteDriverEndpoint!),
      capabilities: withoutKeys(
        capabilities,
        appArn ? [...DEVICE_CAPABILITIES, APP] : DEVICE_CAPABILITIES
      ),
      ...(interactive ? { links: { dashboard: interactive } } : {}),
      ended: async () => hasEnded(await getSession(hub, arn)),
      release,
    };
  },
};
