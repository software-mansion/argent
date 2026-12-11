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
 * Where the lease markers live: one directory per OS account, the same for
 * every process of that account.
 *
 * Leased serials are `127.0.0.1:<port>` devices of the one adb server every
 * tool-server of the account shares, so every tool-server must find the same
 * markers, whatever environment its client passed on. An MCP host often starts
 * servers with a stripped environment (no `TMPDIR`), a sandbox may give one a
 * private `/tmp`, and `HOME` and `ARGENT_HOME_DIR` may be overridden. So the
 * directory hangs off the account's home as the OS records it (the passwd
 * entry on POSIX, the profile directory on Windows), and reads no variable.
 * Only an account without a passwd entry (`docker run --user`) falls back to
 * `os.homedir()`.
 */
export function cloudAndroidMarkersDir(): string {
  if (markersDirOverride) return markersDirOverride;
  let home: string;
  try {
    home = os.userInfo().homedir;
  } catch {
    home = "";
  }
  return path.join(home || os.homedir(), ".argent", "cloud-android-leases");
}

let markersDirOverride: string | null = null;

/** Points the markers at `dir` in this process, or back to the account's directory. */
export function __setCloudAndroidMarkersDirForTesting(dir: string | null): void {
  markersDirOverride = dir;
}

export class UnsafeCloudAndroidMarkersError extends Error {
  override name = "UnsafeCloudAndroidMarkersError";
}

function primaryGid(): number | undefined {
  try {
    return os.userInfo().gid;
  } catch {
    return process.getgid?.();
  }
}

/**
 * Why `dir` cannot hold this account's markers, or null when it can: it must
 * be a real directory (no symlink) that the account owns and that no other
 * account can write, inside a parent no other account can write either. A
 * Linux private primary group may write, as for the Argent home. No check on
 * Windows, where the profile directory is private to the account already.
 */
function untrusted(dir: string): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const otherCanWrite = (stat: fs.Stats) => {
    const ownPrivateGroup = process.platform === "linux" && stat.gid === primaryGid();
    return (stat.mode & 0o002) !== 0 || ((stat.mode & 0o020) !== 0 && !ownPrivateGroup);
  };
  let stat: fs.Stats;
  let parent: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
    parent = fs.statSync(path.dirname(dir));
  } catch {
    return "it cannot be read";
  }
  if (!stat.isDirectory()) return "it is not a directory";
  if (stat.uid !== uid) return "another account owns it";
  if ((stat.mode & 0o077) !== 0) return "other accounts can read or write it";
  if ((parent.uid !== uid && parent.uid !== 0) || otherCanWrite(parent)) {
    return "other accounts can write its parent directory";
  }
  return null;
}

/**
 * The markers directory, created private (0700) if missing, for an owner
 * about to write. Throws when it is not private to this account, so a lease
 * that could not be marked fails rather than go unseen by other servers.
 */
export function prepareCloudAndroidMarkersDir(): string {
  const dir = cloudAndroidMarkersDir();
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const why = untrusted(dir);
  if (why) {
    throw new UnsafeCloudAndroidMarkersError(
      `Argent cannot mark the Argent Cloud emulator in ${dir}: ${why}.`
    );
  }
  return dir;
}

/** The markers directory for a reader, or null when it is missing or not private to this account. */
export function trustedCloudAndroidMarkersDir(): string | null {
  const dir = cloudAndroidMarkersDir();
  return untrusted(dir) ? null : dir;
}

/**
 * How long a marker counts without its owner refreshing it. Owners refresh on
 * every status check (30 s), so a marker this old belongs to a tool-server
 * that died, even if its pid was handed to another process since (after a
 * reboot, say).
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

export function readCloudAndroidMarkers(
  dir: string | null = trustedCloudAndroidMarkersDir()
): CloudAndroidMarker[] {
  if (!dir) return [];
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
export function cloudAndroidLeaseHolders(
  dir: string | null = trustedCloudAndroidMarkersDir()
): Set<number> {
  const now = Date.now();
  return new Set(
    readCloudAndroidMarkers(dir)
      .filter((marker) => isLiveCloudAndroidMarker(marker, now))
      .map((marker) => marker.pid)
  );
}
