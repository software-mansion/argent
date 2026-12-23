import type { Platform } from "@argent/registry";
import {
  argentHomeRefusal,
  formatToolsServerUrl,
  healthCheckHost,
  isToolsServerProcessAlive,
  readAllToolsServerStates,
  UnsafeArgentHomeError,
  type ToolsServerState,
} from "./launcher.js";

/** One entry of `GET /device-usage`. */
export interface DeviceUsage {
  id: string;
  /** The platform the shape of `id` names. Absent from older tool-servers. */
  platform?: Platform;
  lastUsedAt: number;
  busy: boolean;
  /** The session that holds the device with `claim-device` `hold`, and when that hold lapses (ms since epoch). */
  heldBy?: { session: string; until: number };
}

/** A running tool-server whose devices are unknown, because it did not list them. */
export interface UnreadToolServer {
  url: string;
  pid: number;
  /** The tool-server's bundle, which names the install it runs from. */
  bundlePath: string;
  /** Why, such as `HTTP 500`, or a tool-server too old to have the route. */
  reason: string;
}

export interface DeviceUsageReport {
  /** Merged by id across the tool-servers that answered. */
  devices: DeviceUsage[];
  unread: UnreadToolServer[];
}

const DEVICE_USAGE_TIMEOUT_MS = 2_000;

/**
 * Why a tool-server answered `404`: its Argent version predates the route. Its
 * devices can still be in use, so it is unread rather than skipped.
 */
const OLD_TOOL_SERVER_REASON =
  "HTTP 404: the tool-server runs an Argent version without GET /device-usage";

/**
 * `GET /device-usage` of every tool-server recorded in this Argent home, merged
 * by id, plus the running tool-servers that did not list their devices. Starts
 * no tool-server, and the route is not activity, so polling this keeps none
 * alive. Throws `UnsafeArgentHomeError` for a home that is not private.
 */
export async function readDeviceUsageReport(homeDir?: string): Promise<DeviceUsageReport> {
  // Unlike assertPrivateArgentHome, creates no home.
  const refusal = argentHomeRefusal(homeDir);
  if (refusal) throw new UnsafeArgentHomeError(refusal);
  // Two records can name one URL. A stale one has a token the server refuses.
  const readsByUrl = new Map<string, Array<ReturnType<typeof readServer>>>();
  for (const { state } of await readAllToolsServerStates(homeDir)) {
    if (!isToolsServerProcessAlive(state.pid)) continue;
    const url = formatToolsServerUrl(healthCheckHost(state.host ?? "127.0.0.1"), state.port);
    readsByUrl.set(url, [...(readsByUrl.get(url) ?? []), readServer(url, state)]);
  }

  const devices: DeviceUsage[] = [];
  const unread: UnreadToolServer[] = [];
  for (const reads of readsByUrl.values()) {
    const results = await Promise.all(reads);
    const lists = results.filter((result): result is DeviceUsage[] => Array.isArray(result));
    const failures = results.filter(
      (result): result is UnreadToolServer => result !== null && !Array.isArray(result)
    );
    // The server refuses the token of a stale record, whose pid is not the server's.
    const failure = failures.find(({ reason }) => reason !== "HTTP 401") ?? failures[0];
    if (lists.length > 0) devices.push(...lists.flat());
    else if (failure !== undefined) unread.push(failure);
  }

  const byId = new Map<string, DeviceUsage>();
  for (const device of devices) {
    const key = device.id.toLowerCase();
    const seen = byId.get(key);
    const heldBy = seen?.heldBy ?? device.heldBy;
    const platform = seen?.platform ?? device.platform;
    // The key order of `GET /device-usage`.
    byId.set(key, {
      id: seen && seen.lastUsedAt > device.lastUsedAt ? seen.id : device.id,
      ...(platform ? { platform } : {}),
      lastUsedAt: Math.max(seen?.lastUsedAt ?? 0, device.lastUsedAt),
      busy: (seen?.busy ?? false) || device.busy,
      ...(heldBy ? { heldBy } : {}),
    });
  }
  return { devices: [...byId.values()], unread };
}

/**
 * `readDeviceUsageReport`, rejecting when a running tool-server does not list
 * its devices, which are then unknown.
 */
export async function fetchDeviceUsage(homeDir?: string): Promise<DeviceUsage[]> {
  const { devices, unread } = await readDeviceUsageReport(homeDir);
  if (unread.length > 0) {
    const list = unread.map(({ url, reason }) => `${url} (${reason})`).join(", ");
    throw new Error(
      `Could not read GET /device-usage of these tool-servers, so their devices are unknown: ${list}`
    );
  }
  return devices;
}

/** The devices, why the tool-server did not list them, or `null` when nothing listens at `url`. */
async function readServer(
  url: string,
  { token, pid, bundlePath }: ToolsServerState
): Promise<DeviceUsage[] | UnreadToolServer | null> {
  const unread = (reason: string): UnreadToolServer => ({ url, pid, bundlePath, reason });
  try {
    const init = {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: AbortSignal.timeout(DEVICE_USAGE_TIMEOUT_MS),
    };
    const res = await fetch(`${url}/device-usage`, init);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status !== 404) return unread(`HTTP ${res.status}`);
      // Another program can hold a stale record's port, and answer 404 too. Every
      // tool-server has this route. Unlike `/tools`, it resets no idle timer.
      const probe = await fetch(`${url}/registry/snapshot`, init);
      await probe.body?.cancel().catch(() => {});
      return unread(probe.ok ? OLD_TOOL_SERVER_REASON : "HTTP 404");
    }
    const body = (await res.json()) as { devices?: unknown } | null;
    return Array.isArray(body?.devices)
      ? (body.devices as DeviceUsage[])
      : unread("no device list");
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
    // The record outlived its tool-server, and another process got its pid.
    if (cause?.code === "ECONNREFUSED") return null;
    if (typeof cause?.message === "string") return unread(cause.message);
    return unread(error instanceof Error ? error.message : String(error));
  }
}
