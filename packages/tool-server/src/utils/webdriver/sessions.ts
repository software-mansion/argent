import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, win32 } from "node:path";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { WEBDRIVER_ID_PREFIX } from "../device-info";
import type {
  WebDriverOs,
  WebDriverProvider,
  WebDriverReservation,
  WebDriverSessionLinks,
} from "./provider";
import { fileChangedDuringUpload, uploadAuthRejected } from "./upload-body";
import {
  hubError,
  isAuthRejected,
  isSessionGone,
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
const DEFAULT_NEW_SESSION_TIMEOUT_S = 10 * 60;
const COMMAND_TIMEOUT_MS = 90_000;
const RELEASE_TIMEOUT_MS = 15_000;
/** Past this long without a tool call, Argent stops keeping the session alive and the hub's idle timeout ends it. */
const KEEP_ALIVE_LIMIT_MS = 30 * 60_000;

export interface WebDriverDevice {
  id: string;
  provider: WebDriverProvider;
  /** What `provider.hub()` returned when the device was opened. */
  providerHub: WebDriverHub;
  /** Where the session's commands go. */
  hub: WebDriverHub;
  reservation?: WebDriverReservation;
  os: WebDriverOs;
  name: string;
  sessionId: string;
  /** The Argent session that opened the device. */
  openedBy?: string;
  /** Sent again to open a new session when the hub loses this one. */
  request: Capabilities;
  capabilities: Capabilities;
  links?: WebDriverSessionLinks;
  lastUsedAt: number;
  /** Sessions the hub lost that Argent replaced. */
  recoveries: number;
  /** Set when a replaced session has not been reported in a tool result yet. */
  restartUnreported: boolean;
  keepAlive?: NodeJS.Timeout;
  recovering: Promise<void> | null;
}

const devices = new Map<string, WebDriverDevice>();
/** `<provider>:<appium:udid>` of sessions that are being opened; the udid is empty when none was given. */
const opening = new Set<string>();
/** boot-device calls still waiting for the hub. Shutdown waits for them and ends what they open. */
const starting = new Set<Promise<WebDriverDevice>>();
/** Reserved devices whose session is still being opened. Shutdown gives them back. */
const reservedForStart = new Set<WebDriverReservation>();
const shutdown = new AbortController();

export const RESTART_HINT =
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

/**
 * A file path, as opposed to a hub reference (`bs://<id>`, an http(s) URL) or
 * an app id some clouds take (`MyApp`, `user/MyApp`, `MyApp.apk`).
 */
async function isAppPath(app: string): Promise<boolean> {
  if (isAbsolutePath(app) || /^(~|\.\.?[/\\])/.test(app)) return true;
  return (await stat(app).catch(() => null)) !== null;
}

function appPathFailure(message: string, kind: "not_found" | "validation"): FailureError {
  return failure(message, FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED, "webdriver_app_path", kind);
}

/**
 * `appium:app` with `~` expanded. A relative path is refused: one tool-server
 * serves every project, so it cannot tell which directory the path is relative to.
 */
async function resolveAppPath(capabilities: Capabilities): Promise<Capabilities> {
  const app = capabilities[APP_CAPABILITY];
  if (typeof app !== "string" || isAbsolutePath(app) || !(await isAppPath(app))) {
    return capabilities;
  }
  if (app === "~" || app.startsWith("~/")) {
    return { ...capabilities, [APP_CAPABILITY]: join(homedir(), app.slice(1)) };
  }
  throw appPathFailure(
    `\`${APP_CAPABILITY}\` is a relative path (${app}). Pass the absolute path of the app file.`,
    "validation"
  );
}

const FILE_TYPE_LIST = new Intl.ListFormat("en", { type: "disjunction" });

function withFileHint(provider: WebDriverProvider, message: string): string {
  return provider.appFileHint ? `${message} ${provider.appFileHint}` : message;
}

function folderAdvice(provider: WebDriverProvider): string {
  const accepted = provider.appFileTypes;
  if (!provider.appFileHint && (!accepted || accepted.includes(".zip"))) {
    return (
      "Pass the `.ipa` file, a `.zip` of the `.app` folder where the hub takes simulator builds, " +
      "or the id of an app already uploaded to the hub."
    );
  }
  const file = accepted ? `a ${FILE_TYPE_LIST.format(accepted)} file` : "an app file";
  return withFileHint(provider, `Pass ${file}, or the id of an app already uploaded to the hub.`);
}

/** Refuses what the provider cannot upload: a missing path, a folder, or an unreadable file. */
async function uploadableFile(provider: WebDriverProvider, path: string): Promise<Stats> {
  const info = await stat(path).catch(() => null);
  if (!info) throw appPathFailure(`File not found: ${path} (\`${APP_CAPABILITY}\`).`, "not_found");
  if (info.isDirectory()) {
    throw appPathFailure(
      `\`${APP_CAPABILITY}\` is a folder (${path}). ${folderAdvice(provider)}`,
      "validation"
    );
  }
  if (!info.isFile())
    throw appPathFailure(`${path} is not a file (\`${APP_CAPABILITY}\`).`, "validation");
  await access(path, constants.R_OK).catch((err: unknown) => {
    throw appPathFailure(
      `Cannot read ${path} (\`${APP_CAPABILITY}\`): ${errorMessage(err)}`,
      "validation"
    );
  });
  return info;
}

interface SharedUpload {
  result: Promise<string>;
  controller: AbortController;
  waiting: number;
}

/**
 * Uploads by provider, hub, credentials, path, size, and mtime, so a retried
 * boot-device sends a file once.
 */
const uploads = new Map<string, SharedUpload>();

function uploadKey(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  path: string,
  file: Stats
): string {
  return [provider.id, hub.url, JSON.stringify(hub.headers), path, file.size, file.mtimeMs].join(
    "\0"
  );
}

function forgetUpload(key: string, upload: SharedUpload): void {
  if (uploads.get(key) === upload) uploads.delete(key);
}

function startUpload(key: string, upload: (signal: AbortSignal) => Promise<string>): SharedUpload {
  const controller = new AbortController();
  const shared: SharedUpload = {
    controller,
    waiting: 0,
    result: upload(controller.signal).catch((err: unknown) => {
      forgetUpload(key, shared);
      throw err;
    }),
  };
  shared.result.catch(() => {});
  uploads.set(key, shared);
  return shared;
}

function abortedWith(signal: AbortSignal | undefined): { promise: Promise<never>; stop(): void } {
  if (!signal) return { promise: new Promise<never>(() => {}), stop: () => {} };
  let onAbort = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, stop: () => signal.removeEventListener("abort", onAbort) };
}

/** Waits for the shared upload; it is cancelled only once every caller waiting for it was. */
async function uploadOnce(
  key: string,
  upload: (signal: AbortSignal) => Promise<string>,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const shared = uploads.get(key) ?? startUpload(key, upload);
  const aborted = abortedWith(signal);
  shared.waiting += 1;
  try {
    return await Promise.race([shared.result, aborted.promise]);
  } finally {
    aborted.stop();
    shared.waiting -= 1;
    if (shared.waiting === 0 && signal?.aborted) {
      forgetUpload(key, shared);
      shared.controller.abort(signal.reason);
    }
  }
}

function refuseFileType(provider: WebDriverProvider, path: string): void {
  const accepted = provider.appFileTypes;
  if (!accepted || accepted.includes(extname(path).toLowerCase())) return;
  throw appPathFailure(
    withFileHint(
      provider,
      `${provider.name} installs ${FILE_TYPE_LIST.format(accepted)} files, not ${basename(path)}.`
    ),
    "validation"
  );
}

interface LocalApp {
  capabilities: Capabilities;
  /** Set when `appium:app` is an upload this tool-server may reuse. */
  uploadKey?: string;
}

async function uploadLocalApp(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  capabilities: Capabilities,
  signal?: AbortSignal
): Promise<LocalApp> {
  const app = capabilities[APP_CAPABILITY];
  const uploadApp = provider.uploadApp?.bind(provider);
  if (!uploadApp || typeof app !== "string" || !isAbsolutePath(app)) return { capabilities };
  const file = await uploadableFile(provider, app);
  refuseFileType(provider, app);
  const key = uploadKey(provider, hub, app, file);
  const uploaded = await uploadOnce(
    key,
    (uploadSignal) =>
      uploadApp(hub, app, uploadSignal).catch((err: unknown) => {
        const changed = fileChangedDuringUpload(err);
        if (changed) throw appPathFailure(changed.message, "validation");
        const rejected = uploadAuthRejected(err);
        if (rejected)
          throw credentialsRejected(provider, rejected.message, "webdriver_app_upload_auth");
        if (err instanceof FailureError || uploadSignal.aborted) throw err;
        throw failure(
          `Uploading ${app} to ${provider.name} failed: ${errorMessage(err)}`,
          FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
          "webdriver_app_upload"
        );
      }),
    signal
  );
  return { capabilities: { ...capabilities, [APP_CAPABILITY]: uploaded }, uploadKey: key };
}

/**
 * The device a session runs on: the requested one, or the one the hub reported
 * (XCUITest reports `udid`, UiAutomator2 `deviceUDID`).
 */
function sessionUdid(device: WebDriverDevice): string | undefined {
  return (
    stringCapability(device.request, UDID_CAPABILITY) ??
    stringCapability(device.capabilities, UDID_CAPABILITY, "udid", "deviceUDID")
  );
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
    (device) => device.provider.id === provider.id && sessionUdid(device) === udid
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
    (device) => device.provider.id === provider.id && device.providerHub.url === hub.url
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
function claimDevice(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  capabilities: Capabilities,
  session: string | undefined
): () => void {
  const udid = stringCapability(capabilities, UDID_CAPABILITY);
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

/** Gives back the reserved device, which ends its session, or else ends the session on the hub. */
function endSession(
  hub: WebDriverHub,
  sessionId: string,
  reservation?: WebDriverReservation
): Promise<unknown> {
  if (reservation) return reservation.release();
  return wireCommand(hub, "DELETE", `/session/${sessionId}`, undefined, RELEASE_TIMEOUT_MS);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function keepAliveIntervalMs(provider: WebDriverProvider, capabilities: Capabilities): number {
  const idleMs = provider.idleTimeoutSeconds(capabilities) * 1000;
  return Math.min(60_000, Math.max(5_000, Math.floor(idleMs / 3)));
}

function startKeepAlive(device: WebDriverDevice, intervalMs: number): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (Date.now() - device.lastUsedAt > KEEP_ALIVE_LIMIT_MS || device.recovering) return;
    wireCommand(
      device.hub,
      "GET",
      `/session/${device.sessionId}/timeouts`,
      undefined,
      COMMAND_TIMEOUT_MS
    ).catch(() => {});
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
  const providerHub = provider.hub();
  if (!providerHub) {
    throw failure(
      `${provider.name} is not set up. ${provider.setupHint} ${RESTART_HINT}`,
      FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      "webdriver_hub_config",
      "validation"
    );
  }
  const merged = await resolveAppPath(
    mergeCapabilities(provider.defaultCapabilities?.() ?? {}, capabilities, [
      APP_CAPABILITY,
      ...(provider.appCapabilities ?? []),
    ])
  );
  if (!osOf(merged)) {
    throw failure(
      'The session needs the `platformName` capability, "Android" or "iOS". Pass it in ' +
        "`capabilities`, or set it in the provider's configured capabilities.",
      FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
      "webdriver_platform_name",
      "validation"
    );
  }
  if (shutdown.signal.aborted) throw stoppingFailure();
  const release = claimDevice(provider, providerHub, merged, session);
  const start = startSession(provider, providerHub, merged, { signal, session });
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
    if (!isAuthRejected(err)) throw err;
    throw credentialsRejected(provider, errorMessage(err), "webdriver_hub_auth");
  }
}

function credentialsRejected(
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

/**
 * Whether the provider recognizes the refusal as a missing app, or the hub's
 * refusal names the uploaded app (its reference, its id, or an app
 * capability): the hub may have deleted the upload or let it expire.
 */
function refusesApp(provider: WebDriverProvider, app: Capabilities, err: unknown): boolean {
  if (provider.isAppRefused?.(errorMessage(err))) return true;
  const message = hubError(err)?.message;
  if (!message) return false;
  const uploaded = stringCapability(app, APP_CAPABILITY);
  const uploadId = uploaded?.replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, "");
  const names = [uploaded, uploadId, APP_CAPABILITY, ...(provider.appCapabilities ?? [])];
  return names.some((name) => name && message.includes(name));
}

interface OpenedSession {
  hub: WebDriverHub;
  session: NewSessionResult;
  reservation?: WebDriverReservation;
}

/** A session on the provider's hub, or on a device the provider reserves for it. */
async function openSession(
  provider: WebDriverProvider,
  providerHub: WebDriverHub,
  request: Capabilities,
  signal?: AbortSignal
): Promise<OpenedSession> {
  if (!provider.reserveDevice) {
    // Not aborted with the call: the hub opens the session anyway, and only its answer has the id to end it.
    return { hub: providerHub, session: await requestSession(provider, providerHub, request) };
  }
  const untilStopped = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
  const reservation = await provider
    .reserveDevice(providerHub, request, untilStopped)
    .catch((err: unknown) => {
      throw shutdown.signal.aborted ? stoppingFailure() : err;
    });
  return { hub: reservation.hub, session: await sessionOn(provider, reservation), reservation };
}

/** A session on a reserved device. Gives the device back when the session does not open. */
async function sessionOn(
  provider: WebDriverProvider,
  reservation: WebDriverReservation
): Promise<NewSessionResult> {
  reservedForStart.add(reservation);
  try {
    return await requestSession(provider, reservation.hub, reservation.capabilities);
  } catch (err) {
    await reservation.release().catch(() => {});
    throw err;
  } finally {
    reservedForStart.delete(reservation);
  }
}

async function linksOf(
  provider: WebDriverProvider,
  { hub, session, reservation }: OpenedSession
): Promise<WebDriverSessionLinks | undefined> {
  if (reservation) return reservation.links;
  return provider.sessionLinks?.(hub, session.sessionId).catch(() => undefined);
}

async function startSession(
  provider: WebDriverProvider,
  providerHub: WebDriverHub,
  merged: Capabilities,
  { signal, session: openedBy }: Pick<OpenWebDriverSessionOptions, "signal" | "session">
): Promise<WebDriverDevice> {
  const app = await uploadLocalApp(provider, providerHub, merged, signal);
  const request = provider.prepareCapabilities(app.capabilities);
  const opened = await openSession(provider, providerHub, request, signal).catch((err: unknown) => {
    if (app.uploadKey && refusesApp(provider, app.capabilities, err)) uploads.delete(app.uploadKey);
    throw err;
  });
  const { hub, session, reservation } = opened;
  const links = await linksOf(provider, opened);
  if (signal?.aborted || shutdown.signal.aborted) {
    await endSession(hub, session.sessionId, reservation).catch(() => {});
    signal?.throwIfAborted();
    throw stoppingFailure();
  }
  const effective = { ...request, ...session.capabilities };
  const os = osOf(effective) ?? osOf(merged)!;
  const id = `${WEBDRIVER_ID_PREFIX}${provider.id}-${randomBytes(3).toString("hex")}`;
  const device: WebDriverDevice = {
    id,
    provider,
    providerHub,
    hub,
    reservation,
    os,
    name: deviceName(os, effective),
    sessionId: session.sessionId,
    ...(openedBy ? { openedBy } : {}),
    request,
    capabilities: effective,
    lastUsedAt: Date.now(),
    recoveries: 0,
    restartUnreported: false,
    recovering: null,
    links,
  };
  device.keepAlive = startKeepAlive(device, keepAliveIntervalMs(provider, request));
  devices.set(id, device);
  return device;
}

export function listWebDriverDevices(): WebDriverDevice[] {
  return [...devices.values()];
}

/** The device behind `id`, or a not-found error that says how to get a new one. */
export function requireWebDriverDevice(id: string): WebDriverDevice {
  const device = devices.get(id);
  if (device) return device;
  const provider = id.slice(WEBDRIVER_ID_PREFIX.length).split("-", 1)[0] ?? "";
  throw failure(
    `No WebDriver session is open for ${id}: it was released, or the tool-server restarted. ` +
      `Open a new one with boot-device \`${WEBDRIVER_BOOT_PREFIX}${provider}\`.`,
    FAILURE_CODES.WEBDRIVER_SESSION_NOT_FOUND,
    "webdriver_device_lookup",
    "not_found"
  );
}

/** A new session on the device the cloud still reserves, or null after giving the device back. */
async function sessionOnReservedDevice(device: WebDriverDevice): Promise<OpenedSession | null> {
  const reservation = device.reservation;
  if (!reservation) return null;
  if (!(await reservation.ended?.().catch(() => true))) {
    const session = await sessionOn(device.provider, reservation).catch(() => null);
    if (session) return { hub: reservation.hub, session, reservation };
  }
  await reservation.release().catch(() => {});
  return null;
}

async function reopen(device: WebDriverDevice): Promise<void> {
  const opened =
    (await sessionOnReservedDevice(device)) ??
    (await openSession(device.provider, device.providerHub, device.request));
  device.hub = opened.hub;
  device.reservation = opened.reservation;
  device.sessionId = opened.session.sessionId;
  device.capabilities = { ...device.request, ...opened.session.capabilities };
  device.name = deviceName(device.os, device.capabilities);
  device.recoveries += 1;
  device.restartUnreported = true;
  device.links = await linksOf(device.provider, opened);
  process.stderr.write(`[webdriver] ${device.id}: the hub lost the session, opened a new one\n`);
}

function recover(device: WebDriverDevice): Promise<void> {
  device.recovering ??= reopen(device).finally(() => {
    device.recovering = null;
  });
  return device.recovering;
}

/**
 * The note for the first tool result after the hub lost the session of
 * `deviceId` and Argent opened a new one, or null. Reported once.
 */
export function takeWebDriverRestartNote(deviceId: string): string | null {
  const device = devices.get(deviceId);
  if (!device?.restartUnreported) return null;
  device.restartUnreported = false;
  return (
    `The hub ended the session of ${device.id}, so Argent opened a new one. ` +
    "The app may have restarted and lost its state: describe the screen before you continue."
  );
}

function sessionGone(device: WebDriverDevice, err: unknown): boolean {
  if (isSessionGone(err)) return true;
  const answer = hubError(err);
  return answer !== null && device.provider.isSessionGone?.(answer) === true;
}

/** The hub lost the session, or the cloud ended the reservation its endpoint belonged to. */
async function sessionLost(device: WebDriverDevice, err: unknown): Promise<boolean> {
  if (sessionGone(device, err)) return true;
  const reservation = device.reservation;
  if (!reservation?.ended || isW3cError(err)) return false;
  return reservation.ended().catch(() => false);
}

/** A W3C error such as `no such element`: the session answered, so it still runs. */
function isW3cError(err: unknown): boolean {
  const error = hubError(err)?.error;
  return error !== undefined && !error.startsWith("http ") && error !== "invalid response";
}

export interface CommandOptions {
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Sends a command on the device's session. `path` is relative to the session
 * (`/screenshot`). When the hub no longer knows the session (its idle timeout
 * ended it, or the device crashed), opens a new one with the same capabilities
 * and sends the command again once.
 */
export async function webDriverCommand(
  device: WebDriverDevice,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: CommandOptions = {}
): Promise<unknown> {
  device.lastUsedAt = Date.now();
  if (device.recovering) await device.recovering;
  const send = () =>
    wireCommand(
      device.hub,
      method,
      `/session/${device.sessionId}${path}`,
      options.body,
      options.timeoutMs ?? COMMAND_TIMEOUT_MS,
      options.signal
    );
  try {
    return await send();
  } catch (err) {
    if (!devices.has(device.id) || !(await sessionLost(device, err))) throw err;
    await recover(device);
    return send();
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
  await device.recovering?.catch(() => {});
  const errors: string[] = [];
  await device.provider
    .beforeRelease?.(device.hub, device.sessionId)
    .catch((err: unknown) => errors.push(errorMessage(err)));
  await endSession(device.hub, device.sessionId, device.reservation).catch((err: unknown) => {
    if (!sessionGone(device, err)) errors.push(errorMessage(err));
  });
  if (errors.length === 0) return { id };
  const problem = device.reservation
    ? `Released ${id} in Argent. ${errors.join(" ")}`
    : `Ending session ${device.sessionId} of ${id} on ${device.provider.name} failed: ` +
      `${errors.join("; ")}. It may keep the device until the hub's idle timeout ends it.`;
  process.stderr.write(`[webdriver] ${problem}\n`);
  return { id, problem };
}

function waitAtMost(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms).unref())]);
}

/**
 * For tool-server shutdown: ends every session, and those boot-device is still
 * opening when the hub answers within the release timeout.
 */
export async function releaseAllWebDriverDevices(): Promise<void> {
  shutdown.abort();
  const started = Promise.all([...starting].map((start) => start.catch(() => {})));
  await Promise.all([
    ...[...devices.keys()].map((id) => releaseWebDriverDevice(id)),
    ...[...reservedForStart].map((reservation) => reservation.release().catch(() => {})),
    waitAtMost(started, RELEASE_TIMEOUT_MS),
  ]);
}
