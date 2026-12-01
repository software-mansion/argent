// Argent Cloud Android, the parts the client and the tool-server must agree on:
// how a credential is spelled, and where a leased serial's marker lives.
//
// Android on Argent Cloud is invitation-only. None of this is advertised: a
// client without both variables never reaches it.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CLOUD_URL_ENV = "ARGENT_CLOUD_URL";
const CLOUD_API_KEY_ENV = "ARGENT_CLOUD_API_KEY";

export interface CloudAndroidCredential {
  /** The router's origin and any path prefix, without a trailing slash. */
  baseUrl: string;
  apiKey: string;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The credential in `env`, in its one canonical spelling, or `null` when either
 * variable is missing or the URL is unusable. `https://h` and `https://h/` are
 * the same router, so they name the same credential's tool-server. Plain
 * `http:` is accepted for a loopback router only, so the API key never
 * crosses a network unencrypted.
 */
export function parseCloudAndroidCredential(env: NodeJS.ProcessEnv): CloudAndroidCredential | null {
  const rawUrl = env[CLOUD_URL_ENV]?.trim();
  const apiKey = env[CLOUD_API_KEY_ENV]?.trim();
  if (!rawUrl || !apiKey) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    return null;
  }
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, apiKey };
}

/**
 * Leased serials are `127.0.0.1:<port>` devices of the one adb server every
 * tool-server of this user shares, whatever its `HOME` or Argent home. So
 * their markers live per user, beside that adb server, not per Argent home.
 */
export function cloudAndroidMarkersDir(): string {
  let owner: string;
  try {
    const info = os.userInfo();
    owner = info.uid >= 0 ? String(info.uid) : info.username;
  } catch {
    owner = "user";
  }
  return path.join(os.tmpdir(), `argent-cloud-android-${owner}`);
}

/**
 * How long a marker counts without its owner refreshing it. Owners refresh on
 * every heartbeat, so a marker this old belongs to a tool-server that died,
 * even if its pid was handed to another process since (after a reboot, say).
 */
export const CLOUD_ANDROID_MARKER_TTL_MS = 2 * 60_000;

export interface CloudAndroidMarker {
  serial: string;
  pid: number;
  lease: string;
  /** When the owner last refreshed it. */
  refreshedAt: number;
}

export function cloudAndroidMarkerFile(serial: string, dir = cloudAndroidMarkersDir()): string {
  return path.join(dir, `${serial.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);
}

export function readCloudAndroidMarker(file: string): CloudAndroidMarker | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CloudAndroidMarker>;
    if (typeof raw.pid !== "number" || typeof raw.lease !== "string") return null;
    if (typeof raw.serial !== "string") return null;
    return {
      serial: raw.serial,
      pid: raw.pid,
      lease: raw.lease,
      refreshedAt: fs.statSync(file).mtimeMs,
    };
  } catch {
    return null;
  }
}

export function readCloudAndroidMarkers(dir = cloudAndroidMarkersDir()): CloudAndroidMarker[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => readCloudAndroidMarker(path.join(dir, name)))
    .filter((marker): marker is CloudAndroidMarker => marker !== null);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True while the marker's owner runs and keeps it fresh. */
export function isLiveCloudAndroidMarker(marker: CloudAndroidMarker, now = Date.now()): boolean {
  return now - marker.refreshedAt < CLOUD_ANDROID_MARKER_TTL_MS && pidAlive(marker.pid);
}

/**
 * The tool-servers holding a live lease right now, by pid. The updater and
 * the launcher ask before they restart a server that may hold one.
 */
export function cloudAndroidLeaseHolders(dir = cloudAndroidMarkersDir()): Set<number> {
  const now = Date.now();
  return new Set(
    readCloudAndroidMarkers(dir)
      .filter((marker) => isLiveCloudAndroidMarker(marker, now))
      .map((marker) => marker.pid)
  );
}
