import * as fs from "node:fs";
import * as path from "node:path";
import { argentHomeDir } from "@argent/configuration-core";

/**
 * Where an invited user's Argent Cloud Android emulators come from: the
 * router's URL and a reusable dashboard API key.
 *
 * Android on Argent Cloud is invitation-only. Nothing here is advertised:
 * without both variables the integration does nothing, makes no request and
 * adds nothing to any tool's output. See `access.ts` for how a configured
 * key is checked before anything is shown.
 *
 * The two variables belong to the client. A client that has them gets a
 * tool-server of its own for that credential (`ensureToolsServer` in
 * `@argent/tools-client`); the shared tool-server never sees them. So a
 * tool-server holds at most one credential, read from its own environment
 * at start ({@linkcode captureCloudAndroidConfig}).
 */

const CLOUD_URL_ENV = "ARGENT_CLOUD_URL";
const CLOUD_API_KEY_ENV = "ARGENT_CLOUD_API_KEY";

export interface CloudAndroidConfig {
  /** The router's origin and any path prefix, without a trailing slash. */
  baseUrl: string;
  apiKey: string;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

function parse(env: NodeJS.ProcessEnv): CloudAndroidConfig | null {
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

/** Set once the tool-server took its credential out of its environment. */
let captured: { config: CloudAndroidConfig | null } | null = null;

/**
 * Reads the tool-server's credential once and removes both variables from its
 * environment, so no child process (adb, simulator-server, a flow's `script`
 * step) inherits the key. Called at start.
 */
export function captureCloudAndroidConfig(): void {
  captured = { config: parse(process.env) };
  delete process.env[CLOUD_URL_ENV];
  delete process.env[CLOUD_API_KEY_ENV];
}

/**
 * The configured router, or `null` when either variable is missing or the URL
 * is unusable. Plain `http:` is accepted for a loopback router only, so the
 * API key never crosses a network unencrypted. Without `env`, the
 * tool-server's own credential (the environment's, before it is captured).
 */
export function cloudAndroidConfig(env?: NodeJS.ProcessEnv): CloudAndroidConfig | null {
  if (env) return parse(env);
  return captured ? captured.config : parse(process.env);
}

/**
 * Which adb serials are leased emulators, across every tool-server of this
 * Argent home: one marker file per serial, naming the process that holds it
 * and the lease, never the credential. Another tool-server (the shared one,
 * or one for another credential) treats a live marker's serial as absent, in
 * `adb devices` and as a command target alike.
 */
function ownersDir(): string {
  return path.join(argentHomeDir(), "cloud-android", "serials");
}

interface Marker {
  pid: number;
  lease: string;
}

function markerFile(serial: string): string {
  return path.join(ownersDir(), `${serial.replace(/[^A-Za-z0-9.-]/g, "_")}.json`);
}

function readMarker(file: string): (Marker & { serial: string }) | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Marker & { serial: string }>;
    if (typeof raw.pid !== "number" || typeof raw.lease !== "string") return null;
    if (typeof raw.serial !== "string") return null;
    return { pid: raw.pid, lease: raw.lease, serial: raw.serial };
  } catch {
    return null;
  }
}

/** Every marker, re-read only when the directory changed. */
let markers: { mtimeMs: number; bySerial: Map<string, Marker> } | null = null;

function allMarkers(): Map<string, Marker> {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(ownersDir()).mtimeMs;
  } catch {
    markers = null;
    return new Map();
  }
  if (markers?.mtimeMs === mtimeMs) return markers.bySerial;
  const bySerial = new Map<string, Marker>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(ownersDir());
  } catch {
    /* gone since the stat */
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const marker = readMarker(path.join(ownersDir(), name));
    if (marker) bySerial.set(marker.serial, { pid: marker.pid, lease: marker.lease });
  }
  markers = { mtimeMs, bySerial };
  return bySerial;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function registerCloudAndroidSerial(serial: string, lease: string): void {
  const file = markerFile(serial);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ serial, pid: process.pid, lease }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Removes the marker, unless a newer lease of this process took the serial since. */
export function unregisterCloudAndroidSerial(serial: string, lease: string): void {
  const file = markerFile(serial);
  const marker = readMarker(file);
  if (!marker || marker.pid !== process.pid || marker.lease !== lease) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/** Serials whose marker names a process that is gone, for the orphan cleanup. */
export function orphanedCloudAndroidSerials(): string[] {
  return [...allMarkers()]
    .filter(([, marker]) => marker.pid !== process.pid && !isAlive(marker.pid))
    .map(([serial]) => serial);
}

/** Drops an orphan's marker once its adb row is gone. */
export function forgetOrphanedCloudAndroidSerial(serial: string): void {
  const marker = readMarker(markerFile(serial));
  if (!marker || isAlive(marker.pid)) return;
  try {
    fs.unlinkSync(markerFile(serial));
  } catch {
    /* already gone */
  }
}

const LOOPBACK_HOST = /^(?:127(?:\.\d{1,3}){3}|localhost)$/;

/**
 * True when `id` names an emulator another tool-server leased, or one whose
 * tool-server is gone. adb also accepts `tcp:<serial>`, `localhost:<port>`
 * and, for a network device, the host alone, so those spellings count too.
 */
export function isForeignCloudAndroidSerial(id: string): boolean {
  let serial = id.startsWith("tcp:") ? id.slice(4) : id;
  if (!serial.includes(":") && !LOOPBACK_HOST.test(serial)) return false;
  serial = serial.replace(/^localhost:/, "127.0.0.1:");
  const all = allMarkers();
  if (all.size === 0) return false;
  const foreign = (marker: Marker) => marker.pid !== process.pid;
  if (LOOPBACK_HOST.test(serial)) return [...all.values()].some(foreign);
  const marker = all.get(serial);
  return marker !== undefined && foreign(marker);
}
