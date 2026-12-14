import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { WEBDRIVER_ID_PREFIX } from "../device-info";
import type { WebDriverOs, WebDriverProvider, WebDriverSessionLinks } from "./provider";
import {
  isSessionGone,
  newSession,
  wireCommand,
  type Capabilities,
  type WebDriverHub,
} from "./wire";

/** `webdriver:<provider>`: what boot-device takes to open a session. */
const WEBDRIVER_BOOT_PREFIX = "webdriver:";

const APP_CAPABILITY = "appium:app";
const NEW_SESSION_TIMEOUT_MS = 10 * 60_000;
const COMMAND_TIMEOUT_MS = 90_000;
const RELEASE_TIMEOUT_MS = 15_000;
/** Past this long without a tool call, Argent stops keeping the session alive and the hub's idle timeout ends it. */
const KEEP_ALIVE_LIMIT_MS = 30 * 60_000;

export interface WebDriverDevice {
  id: string;
  provider: WebDriverProvider;
  hub: WebDriverHub;
  os: WebDriverOs;
  name: string;
  sessionId: string;
  /** Sent again to open a new session when the hub loses this one. */
  request: Capabilities;
  capabilities: Capabilities;
  links?: WebDriverSessionLinks;
  lastUsedAt: number;
  /** Sessions the hub lost that Argent replaced. */
  recoveries: number;
  keepAlive?: NodeJS.Timeout;
  recovering: Promise<void> | null;
}

const devices = new Map<string, WebDriverDevice>();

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

async function uploadLocalApp(
  provider: WebDriverProvider,
  hub: WebDriverHub,
  capabilities: Capabilities,
  signal?: AbortSignal
): Promise<Capabilities> {
  const app = capabilities[APP_CAPABILITY];
  if (!provider.uploadApp || typeof app !== "string" || !existsSync(app)) return capabilities;
  const uploaded = await provider.uploadApp(hub, app, signal);
  return { ...capabilities, [APP_CAPABILITY]: uploaded };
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
}

/** Opens a session on the provider's hub and registers its device. */
export async function openWebDriverSession({
  provider,
  capabilities,
  signal,
}: OpenWebDriverSessionOptions): Promise<WebDriverDevice> {
  const hub = provider.hub();
  if (!hub) {
    throw failure(
      `${provider.name} is not set up. ${provider.setupHint}`,
      FAILURE_CODES.WEBDRIVER_NOT_CONFIGURED,
      "webdriver_hub_config",
      "validation"
    );
  }
  const merged = { ...provider.defaultCapabilities?.(), ...capabilities };
  if (!osOf(merged)) {
    throw failure(
      'The session needs the `platformName` capability, "Android" or "iOS". Pass it in ' +
        "`capabilities`, or set it in the provider's configured capabilities.",
      FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
      "webdriver_platform_name",
      "validation"
    );
  }
  const request = provider.prepareCapabilities(await uploadLocalApp(provider, hub, merged, signal));
  const session = await newSession(hub, request, NEW_SESSION_TIMEOUT_MS, signal);
  const effective = { ...request, ...session.capabilities };
  const os = osOf(effective) ?? osOf(merged)!;
  const id = `${WEBDRIVER_ID_PREFIX}${provider.id}-${randomBytes(3).toString("hex")}`;
  const device: WebDriverDevice = {
    id,
    provider,
    hub,
    os,
    name: deviceName(os, effective),
    sessionId: session.sessionId,
    request,
    capabilities: effective,
    lastUsedAt: Date.now(),
    recoveries: 0,
    recovering: null,
  };
  device.keepAlive = startKeepAlive(device, keepAliveIntervalMs(provider, request));
  device.links = await provider.sessionLinks?.(hub, session.sessionId).catch(() => undefined);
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

async function reopen(device: WebDriverDevice): Promise<void> {
  const session = await newSession(device.hub, device.request, NEW_SESSION_TIMEOUT_MS);
  device.sessionId = session.sessionId;
  device.capabilities = { ...device.request, ...session.capabilities };
  device.recoveries += 1;
  device.links = await device.provider
    .sessionLinks?.(device.hub, session.sessionId)
    .catch(() => undefined);
  process.stderr.write(`[webdriver] ${device.id}: the hub lost the session, opened a new one\n`);
}

function recover(device: WebDriverDevice): Promise<void> {
  device.recovering ??= reopen(device).finally(() => {
    device.recovering = null;
  });
  return device.recovering;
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
    if (!isSessionGone(err) || !devices.has(device.id)) throw err;
    await recover(device);
    return send();
  }
}

/** Ends the session on the hub and forgets the device. False when `id` has no session. */
export async function releaseWebDriverDevice(id: string): Promise<boolean> {
  const device = devices.get(id);
  if (!device) return false;
  devices.delete(id);
  clearInterval(device.keepAlive);
  await device.recovering?.catch(() => {});
  await device.provider.beforeRelease?.(device.hub, device.sessionId).catch(() => {});
  await wireCommand(
    device.hub,
    "DELETE",
    `/session/${device.sessionId}`,
    undefined,
    RELEASE_TIMEOUT_MS
  ).catch(() => {});
  return true;
}

export async function releaseAllWebDriverDevices(): Promise<void> {
  await Promise.all([...devices.keys()].map((id) => releaseWebDriverDevice(id)));
}
