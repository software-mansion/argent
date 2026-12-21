import { basename, extname } from "node:path";
import {
  CreateRemoteAccessSessionCommand,
  CreateUploadCommand,
  DeviceFarmClient,
  GetRemoteAccessSessionCommand,
  GetUploadCommand,
  paginateListDevices,
  StopRemoteAccessSessionCommand,
  type Device,
  type DeviceFarmClientConfig,
  type RemoteAccessSession,
  type UploadType,
} from "@aws-sdk/client-device-farm";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import {
  getAwsDeviceFarmCapabilities,
  getAwsDeviceFarmProjectArn,
} from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { sleepOrAbort } from "../../timing";
import type { WebDriverProvider, WebDriverReservation } from "../provider";
import { credentialsRejected } from "../sessions";
import { uploadFile } from "../upload-body";
import { hubFromUrl, networkReason, type Capabilities, type WebDriverHub } from "../wire";

/** The only Region of Device Farm. */
const REGION = "us-west-2";
const REQUEST_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 15 * 60_000;
const POLL_INTERVAL_MS = 3_000;
/** Device Farm ends a remote access session after 5 minutes without activity. */
const IDLE_TIMEOUT_S = 300;
const APP = "appium:app";
const DEVICE_NAME = "appium:deviceName";
const PLATFORM_VERSION = "appium:platformVersion";
/** Device Farm can refuse an Appium session that names a device: the remote access session has it. */
const DEVICE_CAPABILITIES = [DEVICE_NAME, PLATFORM_VERSION, "appium:udid"];
const APP_TYPES: Record<string, UploadType> = { ".apk": "ANDROID_APP", ".ipa": "IOS_APP" };
const CREDENTIAL_ERRORS = [
  "CredentialsProviderError",
  "TokenProviderError",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "ExpiredTokenException",
];

/** Reads the AWS credentials again each time, so renewed ones work without a restart. */
function deviceFarm(config: DeviceFarmClientConfig = {}): DeviceFarmClient {
  return new DeviceFarmClient({
    region: REGION,
    credentials: defaultProvider({ ignoreCache: true }),
    requestHandler: { requestTimeout: REQUEST_TIMEOUT_MS, throwOnRequestTimeout: true },
    ...config,
  });
}

function failure(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    failure_stage: "devicefarm_reservation",
    failure_area: "tool_server",
    error_kind: "unknown",
  });
}

function explained(err: unknown): never {
  if (!(err instanceof Error) || err instanceof FailureError) throw err;
  if (CREDENTIAL_ERRORS.includes(err.name)) {
    throw credentialsRejected(awsDeviceFarmProvider, err.message, "devicefarm_credentials");
  }
  throw failure(`AWS Device Farm: ${networkReason(err)}`);
}

/** Calls `check` until it returns a value. */
async function poll<T>(
  check: () => Promise<T | undefined>,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<T> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await sleepOrAbort(POLL_INTERVAL_MS, signal);
    signal?.throwIfAborted();
  }
  throw failure(timeoutMessage);
}

async function uploadApp(
  { url: projectArn }: WebDriverHub,
  localPath: string,
  signal?: AbortSignal
): Promise<string> {
  const client = deviceFarm();
  const { upload } = await client.send(
    new CreateUploadCommand({
      projectArn,
      name: basename(localPath),
      type: APP_TYPES[extname(localPath).toLowerCase()],
      contentType: "application/octet-stream",
    }),
    { abortSignal: signal }
  );
  const { arn, url } = upload!;
  const response = await uploadFile(url!, localPath, { method: "PUT", signal });
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${response.text.slice(0, 200)}`);
  }
  const processed = async () => {
    const answer = await client.send(new GetUploadCommand({ arn }), { abortSignal: signal });
    if (answer.upload?.status === "FAILED") {
      throw new Error(answer.upload.message ?? "Device Farm rejected the app.");
    }
    return answer.upload?.status === "SUCCEEDED" ? arn : undefined;
  };
  return poll(processed, "AWS Device Farm did not process the app within 15 minutes.", signal);
}

type Wanted = string | number | undefined;

function matches(device: Device, name: Wanted, version: Wanted): boolean {
  const sameName = !name || device.name?.toLowerCase() === String(name).toLowerCase();
  return sameName && (!version || `${device.os}.`.startsWith(`${version}.`));
}

/** The ARN of a free real device for `appium:deviceName` and `appium:platformVersion`. */
async function pickDevice(
  client: DeviceFarmClient,
  capabilities: Capabilities,
  signal: AbortSignal
): Promise<string> {
  const pages = paginateListDevices(
    { client },
    {
      filters: [
        {
          attribute: "PLATFORM",
          operator: "EQUALS",
          values: [String(capabilities.platformName).toUpperCase()],
        },
        { attribute: "REMOTE_ACCESS_ENABLED", operator: "EQUALS", values: ["TRUE"] },
        { attribute: "DEVICE_TYPE", operator: "EQUALS", values: ["PHYSICAL"] },
      ],
    },
    { abortSignal: signal }
  );
  const devices: Device[] = [];
  for await (const page of pages) devices.push(...(page.devices ?? []));
  const free = ["HIGHLY_AVAILABLE", "AVAILABLE"].flatMap((availability) =>
    devices.filter((device) => device.availability === availability)
  );
  const name = capabilities[DEVICE_NAME] as Wanted;
  const version = capabilities[PLATFORM_VERSION] as Wanted;
  const picked = free.find((device) => matches(device, name, version));
  if (picked) return picked.arn!;
  const names = [...new Set(free.map((device) => `${device.name} (${device.os})`))];
  throw failure(
    `AWS Device Farm has no free device for ` +
      `${JSON.stringify({ [DEVICE_NAME]: name, [PLATFORM_VERSION]: version })}. ` +
      `Free now: ${names.slice(0, 15).join(", ") || "none"}.`
  );
}

function hasEnded(session: RemoteAccessSession): boolean {
  return session.status === "COMPLETED" || session.status === "STOPPING";
}

function reservationOf(arn: string): WebDriverReservation {
  const client = deviceFarm();
  const getSession = async (signal?: AbortSignal) => {
    const answer = await client.send(new GetRemoteAccessSessionCommand({ arn }), {
      abortSignal: signal,
    });
    return answer.remoteAccessSession!;
  };
  return {
    async ready(signal) {
      const endpoint = async () => {
        const session = await getSession(signal);
        if (hasEnded(session)) {
          throw failure(
            `The AWS Device Farm session ended before it started (${session.result}): ` +
              `${session.message ?? "no reason given"}`
          );
        }
        return session.status === "RUNNING" ? session.endpoints?.remoteDriverEndpoint : undefined;
      };
      const url = await poll(
        endpoint,
        "AWS Device Farm did not start the session within 15 minutes.",
        signal
      ).catch(explained);
      return hubFromUrl(url);
    },
    async ended() {
      return hasEnded(await getSession());
    },
    async release() {
      await deviceFarm()
        .send(new StopRemoteAccessSessionCommand({ arn }))
        .catch((err: Error) => {
          throw new Error(
            `${networkReason(err).replace(/\.$/, "")}. To stop it now, run \`aws devicefarm stop-remote-access-session ` +
              `--region ${REGION} --arn ${arn}\``,
            { cause: err }
          );
        });
    },
  };
}

async function reserveDevice(
  { url: projectArn }: WebDriverHub,
  capabilities: Capabilities,
  signal: AbortSignal
): Promise<WebDriverReservation> {
  const deviceArn = await pickDevice(deviceFarm(), capabilities, signal);
  const app = capabilities[APP];
  // One attempt that is not aborted: a lost answer leaves a billed session with an unknown ARN.
  const { remoteAccessSession } = await deviceFarm({ maxAttempts: 1 }).send(
    new CreateRemoteAccessSessionCommand({
      projectArn,
      deviceArn,
      name: "Argent",
      appArn: isUpload(app) ? app : undefined,
      configuration: { parameters: { "appium:version": "2" } },
    })
  );
  return reservationOf(remoteAccessSession!.arn!);
}

function isUpload(app: unknown): app is string {
  return typeof app === "string" && app.startsWith("arn:aws:devicefarm:");
}

/** Real phones and tablets of AWS Device Farm, through a remote access session per device. */
export const awsDeviceFarmProvider: WebDriverProvider = {
  id: "devicefarm",
  name: "AWS Device Farm",
  setupHint:
    "Set the project with `argent config set awsDeviceFarm.projectArn <project ARN>`, and " +
    "AWS_PROFILE, or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, in the environment of the tool-server.",
  hub() {
    const projectArn = getAwsDeviceFarmProjectArn();
    return projectArn ? { url: projectArn, headers: {} } : null;
  },
  defaultCapabilities() {
    return getAwsDeviceFarmCapabilities() ?? {};
  },
  prepareCapabilities(capabilities) {
    const sent = Object.entries(capabilities).filter(
      ([key, value]) => !DEVICE_CAPABILITIES.includes(key) && !(key === APP && isUpload(value))
    );
    return { ...Object.fromEntries(sent), "appium:newCommandTimeout": IDLE_TIMEOUT_S };
  },
  idleTimeoutSeconds: () => IDLE_TIMEOUT_S,
  appFileTypes: Object.keys(APP_TYPES),
  appFileHint: "For an iPhone, pass an `.ipa` built for real iPhones.",
  uploadApp: (hub, localPath, signal) => uploadApp(hub, localPath, signal).catch(explained),
  reserveDevice: (hub, capabilities, signal) =>
    reserveDevice(hub, capabilities, signal).catch(explained),
};
