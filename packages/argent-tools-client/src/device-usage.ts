import {
  argentHomeRefusal,
  formatToolsServerUrl,
  healthCheckHost,
  isToolsServerProcessAlive,
  readAllToolsServerStates,
  UnsafeArgentHomeError,
} from "./launcher.js";

/** One entry of `GET /device-usage`. */
export interface DeviceUsage {
  id: string;
  lastUsedAt: number;
  busy: boolean;
  /** The session that holds the device with `claim-device` `hold`, and when that hold lapses (ms since epoch). */
  heldBy?: { session: string; until: number };
}

const DEVICE_USAGE_TIMEOUT_MS = 2_000;

/**
 * `GET /device-usage` of every tool-server recorded in this Argent home, merged
 * by id. Starts no tool-server, and the route is not activity, so polling this
 * keeps none alive. Rejects when a running tool-server does not list its
 * devices, which are then unknown.
 */
export async function fetchDeviceUsage(homeDir?: string): Promise<DeviceUsage[]> {
  // Unlike assertPrivateArgentHome, creates no home.
  const refusal = argentHomeRefusal(homeDir);
  if (refusal) throw new UnsafeArgentHomeError(refusal);
  // Two records can name one URL. A stale one has a token the server refuses.
  const readsByUrl = new Map<string, Array<Promise<DeviceUsage[] | string | null>>>();
  for (const { state } of await readAllToolsServerStates(homeDir)) {
    if (!isToolsServerProcessAlive(state.pid)) continue;
    const url = formatToolsServerUrl(healthCheckHost(state.host ?? "127.0.0.1"), state.port);
    readsByUrl.set(url, [...(readsByUrl.get(url) ?? []), readDeviceUsage(url, state.token)]);
  }

  const devices: DeviceUsage[] = [];
  const unread: string[] = [];
  for (const [url, reads] of readsByUrl) {
    const results = await Promise.all(reads);
    const lists = results.filter((result): result is DeviceUsage[] => Array.isArray(result));
    const failure = results.find((result) => typeof result === "string");
    if (lists.length > 0) devices.push(...lists.flat());
    else if (failure !== undefined) unread.push(`${url} (${failure})`);
  }
  if (unread.length > 0) {
    throw new Error(
      `Could not read GET /device-usage of these tool-servers, so their devices are unknown: ${unread.join(", ")}`
    );
  }

  const byId = new Map<string, DeviceUsage>();
  for (const device of devices) {
    const key = device.id.toLowerCase();
    const seen = byId.get(key);
    const heldBy = seen?.heldBy ?? device.heldBy;
    byId.set(key, {
      id: seen && seen.lastUsedAt > device.lastUsedAt ? seen.id : device.id,
      lastUsedAt: Math.max(seen?.lastUsedAt ?? 0, device.lastUsedAt),
      busy: (seen?.busy ?? false) || device.busy,
      ...(heldBy ? { heldBy } : {}),
    });
  }
  return [...byId.values()];
}

/** The devices, why the tool-server did not list them, or `null` when nothing listens at `url`. */
async function readDeviceUsage(
  url: string,
  token: string | undefined
): Promise<DeviceUsage[] | string | null> {
  try {
    const res = await fetch(`${url}/device-usage`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(DEVICE_USAGE_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return `HTTP ${res.status}`;
    }
    const body = (await res.json()) as { devices?: unknown } | null;
    return Array.isArray(body?.devices) ? (body.devices as DeviceUsage[]) : "no device list";
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
    // The record outlived its tool-server, and another process got its pid.
    if (cause?.code === "ECONNREFUSED") return null;
    if (typeof cause?.message === "string") return cause.message;
    return error instanceof Error ? error.message : String(error);
  }
}
