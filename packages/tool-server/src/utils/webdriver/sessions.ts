import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, extname, isAbsolute, win32 } from "node:path";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { WEBDRIVER_ID_PREFIX } from "../device-info";
import type {
  WebDriverOs,
  WebDriverProvider,
  WebDriverReservation,
  WebDriverSessionLinks,
} from "./provider";
import { uploadAuthRejected } from "./upload-body";
import {
  hubError,
  isAuthRejected,
  isSessionGone,
  networkReason,
  newSession,
  wireCommand,
  type Capabilities,
  type NewSessionResult,
  type WebDriverHub,
} from "./wire";

/** `webdriver:<provider>`: what boot-device takes to open a session. */
const WEBDRIVER_BOOT_PREFIX = "webdriver:";

const APP_CAPABILITY = "appium:app";
const UDID_CAPABILITY = "appium:udid";
/** Without it XCUITest reads and taps the app under a system alert, and never shows the alert. */
const SYSTEM_ALERTS_CAPABILITY = "appium:settings[respectSystemAlerts]";
const DEFAULT_NEW_SESSION_TIMEOUT_S = 10 * 60;
const COMMAND_TIMEOUT_MS = 90_000;
const RELEASE_TIMEOUT_MS = 15_000;
/** Past this long without a tool call, Argent stops keeping the session alive, and the hub's idle timeout runs. */
const KEEP_ALIVE_LIMIT_MS = 15 * 60_000;

export interface WebDriverDevice {
  id: string;
  provider: WebDriverProvider;
  hub: WebDriverHub;
  reservation?: WebDriverReservation;
  os: WebDriverOs;
  name: string;
  /** The device the session runs on, as requested or as the hub reported it. */
  udid?: string;
  sessionId: string;
  /** The Argent session that opened the device. */
  openedBy?: string;
  links?: WebDriverSessionLinks;
  lastUsedAt: number;
  keepAlive?: NodeJS.Timeout;
}

const devices = new Map<string, WebDriverDevice>();
/** `<provider>:<appium:udid>` of sessions that are being opened; the udid is empty when none was given. */
const opening = new Set<string>();
/** boot-device calls still waiting for the hub. Shutdown waits for them and ends what they open. */
const starting = new Set<Promise<WebDriverDevice>>();
const shutdown = new AbortController();

const RESTART_HINT =
  "After you change an environment variable, run `argent server stop` so the next call " +
  "starts a tool-server that has it.";

/** The provider id in `webdriver:<id>`, or null for any other id. */
export function parseWebDriverBootId(id: string): string | null {
  if (!id.startsWith(WEBDRIVER_BOOT_PREFIX)) return null;
  const provider = id.slice(WEBDRIVER_BOOT_PREFIX.length);
  return provider === "" ? null : provider;
}

export function webDriverBootId(provider: WebDriverProvider): string {
  return `${WEBDRIVER_BOOT_PREFIX}${provider.id}`;
}

function failure(
  message: string,
  code: (typeof FAILURE_CODES)[keyof typeof FAILURE_CODES],
  stage: string,
  kind: "not_found" | "validation" | "unknown" = "unknown"
): FailureError {
  return new FailureError(message, {
    error_code: code,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: kind,
  });
}

function osOf(capabilities: Capabilities): WebDriverOs | null {
  const name = capabilities.platformName;
  if (typeof name !== "string") return null;
  const lower = name.toLowerCase();
  if (lower === "android") return "android";
  if (lower === "ios") return "ios";
  return null;
}

function stringCapability(capabilities: Capabilities, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = capabilities[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

/** The model when the hub reports one (Appium reports the UDID as `deviceName` for a local device). */
function deviceName(os: WebDriverOs, capabilities: Capabilities): string {
  const model = stringCapability(
    capabilities,
    "deviceModel",
    "appium:deviceModel",
    "appium:deviceName",
    "deviceName"
  );
  const version = stringCapability(capabilities, "platformVersion", "appium:platformVersion");
  const system = [os === "ios" ? "iOS" : "Android", version].filter(Boolean).join(" ");
  return model ? `${model} (${system})` : system;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVendorOptions(key: string): boolean {
  return key.toLowerCase().endsWith(":options");
}

/**
 * `override` wins key by key, and also key by key inside vendor options
 * (`<vendor>:options`, matched without case; the configured spelling stays).
 * When `override` names an app in any of `appKeys`, no configured app key stays.
 */
function mergeCapabilities(
  base: Capabilities,
  override: Capabilities,
  appKeys: readonly string[]
): Capabilities {
  const merged = { ...base };
  if (appKeys.some((key) => key in override)) {
    for (const key of appKeys) delete merged[key];
  }
  for (const [key, value] of Object.entries(override)) {
    const baseKey = isVendorOptions(key)
      ? Object.keys(base).find((name) => name.toLowerCase() === key.toLowerCase())
      : undefined;
    const baseValue = baseKey === undefined ? undefined : base[baseKey];
    if (baseKey !== undefined && isPlainObject(value) && isPlainObject(baseValue)) {
      merged[baseKey] = { ...baseValue, ...value };
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/** Absolute here or on a Windows Appium server (`C:\apps\my.apk`, `\\server\apps\my.apk`). */
function isAbsolutePath(app: string): boolean {
  return isAbsolute(app) || win32.isAbsolute(app);
}

function appFailure(message: string): FailureError {
  return failure(
    message,
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    "webdriver_app_path",
    "validation"
  );
}

/** One tool-server serves every project, so it cannot tell which directory a path is relative to. */
function refuseRelativeApp(capabilities: Capabilities): void {
  const app = capabilities[APP_CAPABILITY];
  if (typeof app !== "string" || !/^(~|\.\.?[/\\])/.test(app)) return;
  throw appFailure(
    `\`${APP_CAPABILITY}\` is a relative path (${app}). Pass the absolute path of the app file.`
  );
}

const FILE_TYPE_LIST = new Intl.ListFormat("en", { type: "disjunction" });

function refuseFileType(provider: WebDriverProvider, path: string): void {
  const accepted = provider.appFileTypes;
  if (!accepted || accepted.includes(extname(path).toLowerCase())) return;
  const refusal = `${provider.name} installs ${FILE_TYPE_LIST.format(accepted)} files, not ${basename(path)}.`;
  throw appFailure(provider.appFileHint ? `${refusal} ${provider.appFileHint}` : refusal);
}

/**
 * The hub's id of each uploaded app, by provider, hub, credentials, path, size,
 * and mtime, so the next boot-device with the same file does not send it again.
 */
const uploads = new Map<string, string>();

async function uploadApp(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  path: string,
  signal: AbortSignal | undefined
): Promise<string> {
  try {
    return await provider.uploadApp!(hub, path, signal);
  } catch (err) {
    const rejected = uploadAuthRejected(err);
    if (rejected) {
      throw credentialsRejected(provider, rejected.message, "webdriver_app_upload_auth");
    }
    if (err instanceof FailureError || signal?.aborted) throw err;
    throw failure(
      `Uploading ${path} to ${provider.name} failed: ${networkReason(err)}`,
      FAILURE_CODES.WEBDRIVER_APP_UPLOAD_FAILED,
      "webdriver_app_upload"
    );
  }
}

interface LocalApp {
  capabilities: Capabilities;
  /** The key in {@link uploads} when `appium:app` is an uploaded file. */
  uploadKey?: string;
}

async function uploadLocalApp(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  capabilities: Capabilities,
  signal?: AbortSignal
): Promise<LocalApp> {
  const app = capabilities[APP_CAPABILITY];
  if (!provider.uploadApp || typeof app !== "string" || !isAbsolutePath(app)) {
    return { capabilities };
  }
  refuseFileType(provider, app);
  const file = await stat(app).catch((err: unknown) => {
    throw appFailure(`Cannot read \`${APP_CAPABILITY}\`: ${errorMessage(err)}`);
  });
  const uploadKey = JSON.stringify([provider.id, hub, app, file.size, file.mtimeMs]);
  const uploaded = uploads.get(uploadKey) ?? (await uploadApp(provider, hub, app, signal));
  uploads.set(uploadKey, uploaded);
  return { capabilities: { ...capabilities, [APP_CAPABILITY]: uploaded }, uploadKey };
}

function deviceBusy(message: string): FailureError {
  return failure(
    message,
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    "webdriver_device_busy",
    "validation"
  );
}

function openingKey(provider: WebDriverProvider, udid: string | undefined): string {
  return `${provider.id}:${udid ?? ""}`;
}

/** For a device another Argent session opened: how the user frees it once that session has ended. */
export function endedSessionHint(id: string): string {
  return (
    "If that session has ended, ask the user to run " +
    `\`argent run release-device --udid ${id}\` in a terminal without ARGENT_SESSION.`
  );
}

/** A second session on the same device stops the first one's automation server. */
function refuseBusyDevice(
  provider: WebDriverProvider,
  udid: string,
  session: string | undefined
): void {
  const open = [...devices.values()].find(
    (device) => device.provider.id === provider.id && device.udid === udid
  );
  if (open && open.openedBy !== session) {
    throw deviceBusy(
      `${udid} is open in another Argent session (${open.id}). Pick another device, ` +
        `or ask the user. ${endedSessionHint(open.id)}`
    );
  }
  if (open) {
    throw deviceBusy(
      `You already have ${udid} open as ${open.id}. Drive ${open.id}, ` +
        "or release it with release-device first."
    );
  }
  if (opening.has(openingKey(provider, udid))) {
    throw deviceBusy(
      `A session on ${udid} is still opening. Wait for that boot-device call to finish.`
    );
  }
}

/** On a hub that does not allocate devices, a session without `appium:udid` may land on a busy device. */
function refuseBusyServer(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  session: string | undefined
): void {
  const open = [...devices.values()].filter(
    (device) => device.provider.id === provider.id && device.hub.url === hub.url
  );
  const own = open.find((device) => device.openedBy === session);
  if (own) {
    throw deviceBusy(
      `You already have ${own.id} open on the ${provider.name}. Drive it, or release it with ` +
        `release-device first. To open another device as well, pass \`${UDID_CAPABILITY}\`.`
    );
  }
  const takes = `a session without \`${UDID_CAPABILITY}\` may take its device`;
  if (open[0]) {
    throw deviceBusy(
      `Another Argent session has ${open[0].id} open on the ${provider.name}, and ${takes}. ` +
        `Pass \`${UDID_CAPABILITY}\` to pick another device, or ask the user. ${endedSessionHint(open[0].id)}`
    );
  }
  if ([...opening].some((key) => key.startsWith(openingKey(provider, undefined)))) {
    throw deviceBusy(
      `Another session is opening on the ${provider.name}, and ${takes}. ` +
        `Pass \`${UDID_CAPABILITY}\` to pick another device.`
    );
  }
}

/**
 * Marks the session as being opened. Throws when it may take the device of a
 * session this tool-server has open or is opening.
 */
function reserveDevice(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  capabilities: Capabilities,
  session: string | undefined
): () => void {
  const udid = requestedUdid(capabilities);
  if (udid) refuseBusyDevice(provider, udid, session);
  else if (provider.allocatesDevices === false) refuseBusyServer(provider, hub, session);
  else return () => {};
  const key = openingKey(provider, udid);
  opening.add(key);
  return () => opening.delete(key);
}

function newSessionTimeoutMs(provider: WebDriverProvider): number {
  return (provider.newSessionTimeoutSeconds ?? DEFAULT_NEW_SESSION_TIMEOUT_S) * 1000;
}

/** On a reserved device, giving the device back ends the session. */
function endSession({
  hub,
  sessionId,
  reservation,
}: Pick<WebDriverDevice, "hub" | "sessionId" | "reservation">): Promise<unknown> {
  if (reservation) return reservation.release();
  return wireCommand(hub, "DELETE", `/session/${sessionId}`, undefined, RELEASE_TIMEOUT_MS);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function startKeepAlive(device: WebDriverDevice, idleTimeoutMs: number): NodeJS.Timeout {
  const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(idleTimeoutMs / 3)));
  const timer = setInterval(() => {
    const unusedMs = Date.now() - device.lastUsedAt;
    if (unusedMs > KEEP_ALIVE_LIMIT_MS + idleTimeoutMs) void releaseWebDriverDevice(device.id);
    if (unusedMs > KEEP_ALIVE_LIMIT_MS) return;
    wireCommand(
      device.hub,
      "GET",
      `/session/${device.sessionId}/timeouts`,
      undefined,
      COMMAND_TIMEOUT_MS
    ).catch(async (err: unknown) => {
      if (await sessionGone(device, err)) await releaseWebDriverDevice(device.id);
    });
  }, intervalMs);
  timer.unref();
  return timer;
}

export interface OpenWebDriverSessionOptions {
  provider: WebDriverProvider;
  capabilities: Capabilities;
  signal?: AbortSignal;
  /** The Argent session that opens the device. */
  session?: string;
}

/** Opens a session on the provider's hub and registers its device. */
export async function openWebDriverSession({
  provider,
  capabilities,
  signal,
  session,
}: OpenWebDriverSessionOptions): Promise<WebDriverDevice> {
  const hub = provider.hub();
  if (!hub) {
    throw failure(
      `${provider.name} is not set up. ${provider.setupHint} ${RESTART_HINT}`,
      FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      "webdriver_hub_config",
      "validation"
    );
  }
  const merged = mergeCapabilities(provider.defaultCapabilities?.() ?? {}, capabilities, [
    APP_CAPABILITY,
    ...(provider.appCapabilities ?? []),
  ]);
  refuseRelativeApp(merged);
  if (!osOf(merged)) {
    throw failure(
      'The session needs the `platformName` capability, "Android" or "iOS". Pass it in ' +
        "`capabilities`, or set it in the provider's configured capabilities.",
      FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
      "webdriver_platform_name",
      "validation"
    );
  }
  shutdown.signal.throwIfAborted();
  const release = reserveDevice(provider, hub, merged, session);
  const start = startSession(provider, hub, merged, { signal, session });
  starting.add(start);
  try {
    return await start;
  } finally {
    starting.delete(start);
    release();
  }
}

function stoppingFailure(): FailureError {
  return failure(
    "The tool-server is stopping: the new session was ended. Call boot-device again.",
    FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
    "webdriver_tool_server_stopping"
  );
}

async function requestSession(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  request: Capabilities
): Promise<NewSessionResult> {
  try {
    return await newSession(hub, request, newSessionTimeoutMs(provider));
  } catch (err) {
    if (hubError(err)?.error === "unknown command") {
      throw failure(
        `${provider.name} takes no sessions at ${new URL(hub.url).host}. Check the path of its URL.`,
        FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
        "webdriver_hub_path",
        "validation"
      );
    }
    if (!isAuthRejected(err)) throw err;
    throw credentialsRejected(provider, errorMessage(err), "webdriver_hub_auth");
  }
}

export function credentialsRejected(
  provider: WebDriverProvider,
  detail: string,
  stage: string
): FailureError {
  return failure(
    `${provider.name} rejected the credentials (${detail}). ${provider.setupHint} ${RESTART_HINT}`,
    FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
    stage,
    "validation"
  );
}

interface OpenedSession {
  hub: WebDriverHub;
  session: NewSessionResult;
  reservation?: WebDriverReservation;
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
  });
}

/** Gives the device back when the session does not open or `signal` aborts first. */
async function openOnReservation(
  provider: WebDriverProvider,
  reservation: WebDriverReservation,
  request: Capabilities,
  signal: AbortSignal
): Promise<OpenedSession> {
  try {
    const hub = await reservation.ready(signal);
    const session = await Promise.race([
      requestSession(provider, hub, request),
      rejectOnAbort(signal),
    ]);
    return { hub, session, reservation };
  } catch (err) {
    await reservation.release().catch((failed: unknown) => {
      process.stderr.write(
        `[webdriver] Giving back a ${provider.name} device failed: ${errorMessage(failed)}.\n`
      );
    });
    throw err;
  }
}

async function openSession(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  capabilities: Capabilities,
  request: Capabilities,
  signal: AbortSignal
): Promise<OpenedSession> {
  if (!provider.reserveDevice) {
    // Not aborted with the call: the hub opens the session anyway, and only its answer has the id to end it.
    return { hub, session: await requestSession(provider, hub, request) };
  }
  const reservation = await provider.reserveDevice(hub, capabilities, signal);
  return openOnReservation(provider, reservation, request, signal);
}

async function startSession(
  provider: WebDriverProvider,
  providerHub: WebDriverHub,
  merged: Capabilities,
  { signal, session: openedBy }: Pick<OpenWebDriverSessionOptions, "signal" | "session">
): Promise<WebDriverDevice> {
  const canceled = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
  const { capabilities, uploadKey } = await uploadLocalApp(provider, providerHub, merged, signal);
  const iosDefaults = osOf(merged) === "ios" ? { [SYSTEM_ALERTS_CAPABILITY]: true } : {};
  const request = provider.prepareCapabilities({ ...iosDefaults, ...capabilities });
  const { hub, session, reservation } = await openSession(
    provider,
    providerHub,
    capabilities,
    request,
    canceled
  ).catch((err: unknown) => {
    canceled.throwIfAborted();
    // The hub may have deleted the uploaded app: the next boot-device sends it again.
    if (uploadKey) uploads.delete(uploadKey);
    throw err;
  });
  const links = await provider.sessionLinks?.(hub, session.sessionId).catch(() => undefined);
  if (canceled.aborted) {
    await endSession({ hub, sessionId: session.sessionId, reservation }).catch(() => {});
    throw canceled.reason;
  }
  const effective = { ...request, ...session.capabilities };
  const os = osOf(effective) ?? osOf(merged)!;
  const id = `${WEBDRIVER_ID_PREFIX}${provider.id}-${randomBytes(3).toString("hex")}`;
  const device: WebDriverDevice = {
    id,
    provider,
    hub,
    reservation,
    os,
    name: deviceName(os, effective),
    udid: sessionUdid(request, effective),
    sessionId: session.sessionId,
    openedBy,
    lastUsedAt: Date.now(),
    links,
  };
  device.keepAlive = startKeepAlive(device, provider.idleTimeoutSeconds(request) * 1000);
  devices.set(id, device);
  return device;
}

/** The device `appium:udid` names. XCUITest picks a connected one for `auto`. */
function requestedUdid(capabilities: Capabilities): string | undefined {
  const udid = stringCapability(capabilities, UDID_CAPABILITY);
  return udid === "auto" ? undefined : udid;
}

/** XCUITest reports the device it picked as `udid`, UiAutomator2 as `deviceUDID`. */
function sessionUdid(request: Capabilities, effective: Capabilities): string | undefined {
  return (
    requestedUdid(request) ??
    requestedUdid(effective) ??
    stringCapability(effective, "udid", "deviceUDID")
  );
}

export function listWebDriverDevices(): WebDriverDevice[] {
  return [...devices.values()];
}

export function findWebDriverDevice(id: string): WebDriverDevice | undefined {
  return devices.get(id);
}

/** The device behind `id`, or a not-found error that says how to get a new one. */
export function requireWebDriverDevice(id: string): WebDriverDevice {
  const device = devices.get(id);
  if (device) return device;
  throw sessionNotOpen(id);
}

function sessionNotOpen(id: string): FailureError {
  const provider = id.slice(WEBDRIVER_ID_PREFIX.length).split("-", 1)[0] ?? "";
  return failure(
    `No WebDriver session is open for ${id}: its hub ended it (for example, after 15 minutes without a tool call), its device disconnected, ` +
      `it was released, or the tool-server restarted. ` +
      `Open a new one with boot-device \`${WEBDRIVER_BOOT_PREFIX}${provider}\`.`,
    FAILURE_CODES.WEBDRIVER_SESSION_NOT_FOUND,
    "webdriver_device_lookup",
    "not_found"
  );
}

async function sessionGone(device: WebDriverDevice, err: unknown): Promise<boolean> {
  if (isSessionGone(err)) return true;
  const answer = hubError(err);
  if (answer !== null && device.provider.isSessionGone?.(answer) === true) return true;
  return (await device.reservation?.ended().catch(() => false)) ?? false;
}

/**
 * Sends a command on the device's session. `path` is relative to the session
 * (`/screenshot`). When the hub ended the session, the device is gone too: a
 * new session could start on another device or lose the app's state, and on a
 * cloud it costs money, so the caller decides whether to open one.
 */
export async function webDriverCommand(
  device: WebDriverDevice,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown
): Promise<unknown> {
  device.lastUsedAt = Date.now();
  try {
    return await wireCommand(
      device.hub,
      method,
      `/session/${device.sessionId}${path}`,
      body,
      COMMAND_TIMEOUT_MS
    );
  } catch (err) {
    if (!(await sessionGone(device, err))) throw err;
    await releaseWebDriverDevice(device.id);
    throw sessionNotOpen(device.id);
  }
}

export interface WebDriverRelease {
  id: string;
  /** Why the hub may still run the session, when ending it failed. */
  problem?: string;
}

/** Ends the session on the hub and forgets the device. Null when `id` has no session. */
export async function releaseWebDriverDevice(id: string): Promise<WebDriverRelease | null> {
  const device = devices.get(id);
  if (!device) return null;
  devices.delete(id);
  clearInterval(device.keepAlive);
  try {
    await endSession(device);
    return { id };
  } catch (err) {
    if (await sessionGone(device, err)) return { id };
    const problem =
      `Ending session ${device.sessionId} of ${id} on ${device.provider.name} failed: ` +
      `${errorMessage(err)}. It may keep the device until the hub's idle timeout ends it.`;
    process.stderr.write(`[webdriver] ${problem}\n`);
    return { id, problem };
  }
}

function waitAtMost(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms).unref())]);
}

/**
 * For tool-server shutdown: ends every session, and those boot-device is still
 * opening when the hub answers within the release timeout.
 */
export async function releaseAllWebDriverDevices(): Promise<void> {
  shutdown.abort(stoppingFailure());
  const started = Promise.all([...starting].map((start) => start.catch(() => {})));
  await Promise.all([
    ...[...devices.keys()].map((id) => releaseWebDriverDevice(id)),
    waitAtMost(started, RELEASE_TIMEOUT_MS),
  ]);
}
