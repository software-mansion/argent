import {
  formatToolsServerUrl,
  healthCheckHost,
  isToolsServerProcessAlive,
  readAllToolsServerStates,
} from "./launcher.js";

/** One entry of `GET /device-usage`. */
export interface DeviceUsage {
  id: string;
  lastUsedAt: number;
  busy: boolean;
}

const DEVICE_USAGE_TIMEOUT_MS = 2_000;

/**
 * `GET /device-usage` of every tool-server running on this machine, merged by
 * id. Starts no tool-server, and the route is not activity, so polling this
 * keeps none alive. A tool-server that does not answer, or predates the route,
 * adds nothing.
 */
export async function fetchDeviceUsage(): Promise<DeviceUsage[]> {
  // Keyed by URL: the legacy record and a per-bundle one can name one server.
  const servers = new Map<string, string | undefined>();
  for (const { state } of await readAllToolsServerStates()) {
    if (!isToolsServerProcessAlive(state.pid)) continue;
    const url = formatToolsServerUrl(healthCheckHost(state.host ?? "127.0.0.1"), state.port);
    servers.set(url, state.token);
  }
  const reports = await Promise.all(
    [...servers].map(([url, token]) => readDeviceUsage(url, token))
  );

  const byId = new Map<string, DeviceUsage>();
  for (const device of reports.flat()) {
    const key = device.id.toLowerCase();
    const seen = byId.get(key);
    byId.set(key, {
      id: seen && seen.lastUsedAt > device.lastUsedAt ? seen.id : device.id,
      lastUsedAt: Math.max(seen?.lastUsedAt ?? 0, device.lastUsedAt),
      busy: (seen?.busy ?? false) || device.busy,
    });
  }
  return [...byId.values()];
}

async function readDeviceUsage(url: string, token: string | undefined): Promise<DeviceUsage[]> {
  try {
    const res = await fetch(`${url}/device-usage`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(DEVICE_USAGE_TIMEOUT_MS),
    });
    const body = (await res.json()) as { devices?: DeviceUsage[] };
    return body.devices ?? [];
  } catch {
    return [];
  }
}
