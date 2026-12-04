import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import {
  cloudAndroidMarkerFile,
  isLiveCloudAndroidMarker,
  prepareCloudAndroidMarkersDir,
  trustedCloudAndroidMarkersDir,
  parseCloudAndroidCredential,
  readCloudAndroidMarker,
  readCloudAndroidMarkers,
  type CloudAndroidCredential,
} from "@argent/configuration-core";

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

export type CloudAndroidConfig = CloudAndroidCredential;

/** The launcher spells the credential the same way, so both name the same server. */
function parse(env: NodeJS.ProcessEnv): CloudAndroidConfig | null {
  return parseCloudAndroidCredential(env);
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
 * OS account: one marker file per serial (see `cloudAndroidMarkersDir`), naming the
 * process that holds it and the lease, never the credential. Another
 * tool-server (the shared one, another credential's, or one with another
 * Argent home) treats a marked serial as absent, in `adb devices` and as a
 * command target alike. The owner refreshes its markers on every status check;
 * one it stopped refreshing is an orphan, swept by the next listing.
 */

/** Markers by serial, re-read only when the directory changed. */
let markers: { mtimeMs: number; bySerial: Map<string, { pid: number; lease: string }> } | null =
  null;

function allMarkers(): Map<string, { pid: number; lease: string }> {
  const dir = trustedCloudAndroidMarkersDir();
  let mtimeMs: number;
  try {
    if (!dir) throw new Error("no trusted markers directory");
    mtimeMs = fs.statSync(dir).mtimeMs;
  } catch {
    markers = null;
    return new Map();
  }
  if (markers?.mtimeMs === mtimeMs) return markers.bySerial;
  const bySerial = new Map(
    readCloudAndroidMarkers(dir).map((m) => [m.serial, { pid: m.pid, lease: m.lease }])
  );
  markers = { mtimeMs, bySerial };
  return bySerial;
}

/**
 * Marks `serial` as this process's lease. Throws when the account's markers
 * directory cannot be made private (`prepareCloudAndroidMarkersDir`): the
 * lease is then given back rather than left unseen by other tool-servers.
 */
export function registerCloudAndroidSerial(serial: string, lease: string): void {
  const dir = prepareCloudAndroidMarkersDir();
  const file = cloudAndroidMarkerFile(serial, dir);
  // A fresh name per write, so concurrent writers never share a temp file.
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ serial, pid: process.pid, lease }), {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Keeps a held serial's marker fresh; see `CLOUD_ANDROID_MARKER_TTL_MS`. */
export function refreshCloudAndroidSerial(serial: string, lease: string): void {
  const file = cloudAndroidMarkerFile(serial);
  const marker = readCloudAndroidMarker(file);
  if (!marker || marker.pid !== process.pid || marker.lease !== lease) {
    // Swept by mistake, or never written: put it back.
    registerCloudAndroidSerial(serial, lease);
    return;
  }
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    /* gone since the read; the next status check writes it again */
  }
}

/** Removes the marker, unless a newer lease of this process took the serial since. */
export function unregisterCloudAndroidSerial(serial: string, lease: string): void {
  const file = cloudAndroidMarkerFile(serial);
  const marker = readCloudAndroidMarker(file);
  if (!marker || marker.pid !== process.pid || marker.lease !== lease) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * Serials whose marker another process holds but no longer keeps fresh: its
 * tool-server died, or its pid now belongs to something else.
 */
export function orphanedCloudAndroidSerials(): string[] {
  const now = Date.now();
  return readCloudAndroidMarkers()
    .filter((marker) => marker.pid !== process.pid && !isLiveCloudAndroidMarker(marker, now))
    .map((marker) => marker.serial);
}

/** Drops an orphan's marker, unless its owner refreshed it in the meantime. */
export function forgetOrphanedCloudAndroidSerial(serial: string): void {
  const file = cloudAndroidMarkerFile(serial);
  const marker = readCloudAndroidMarker(file);
  if (!marker || marker.pid === process.pid || isLiveCloudAndroidMarker(marker)) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

const LOOPBACK_HOST = /^(?:127(?:\.\d{1,3}){3}|localhost)$/;

/**
 * True when `id` names an emulator another tool-server leased, or one whose
 * tool-server is gone. adb also accepts `tcp:<serial>`, `udp:<serial>`,
 * `localhost:<port>` and, for a network device, the host alone, so those
 * spellings count too.
 */
export function isForeignCloudAndroidSerial(id: string): boolean {
  let serial = /^(?:tcp|udp):/.test(id) ? id.slice(4) : id;
  if (!serial.includes(":") && !LOOPBACK_HOST.test(serial)) return false;
  serial = serial.replace(/^localhost:/, "127.0.0.1:");
  const all = allMarkers();
  if (all.size === 0) return false;
  const foreign = (marker: { pid: number }) => marker.pid !== process.pid;
  if (LOOPBACK_HOST.test(serial)) return [...all.values()].some(foreign);
  const marker = all.get(serial);
  return marker !== undefined && foreign(marker);
}
