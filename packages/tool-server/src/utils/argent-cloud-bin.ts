import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import semver from "semver";
import { commandOnPath } from "./command-on-path";

const execFileAsync = promisify(execFile);

export const MIN_ARGENT_CLOUD_VERSION = "1.1.0";
/** The first client with the lease verbs Argent leases Android emulators through. */
export const MIN_ARGENT_CLOUD_ANDROID_VERSION = "1.3.0";
export const ARGENT_CLOUD_INSTALL_DOCS_URL =
  "https://docs.swmansion.com/argent/docs/cloud/fundamentals/installation/";

const LEGACY_NAME = "sim-remote";
const VERSION_TIMEOUT_MS = 5_000;
const VERSION_TTL_MS = 60_000;

let cachedBin: string | undefined;
const versionCache = new Map<string, { version: string | null; readAt: number }>();

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function onPathOrLocalBin(name: string): Promise<string | null> {
  if (await commandOnPath(name)) return name;
  const local = join(homedir(), ".local", "bin", name);
  return (await isExecutable(local)) ? local : null;
}

/**
 * The Argent Cloud CLI to run: `ARGENT_CLOUD_BIN`, then `argent-cloud`, then the
 * legacy `sim-remote`, each on PATH or in `~/.local/bin` (MCP clients often start
 * with a minimal PATH). A bare name is returned when PATH has it, so it prints
 * the way the user types it. Null when none is installed, or when
 * `ARGENT_CLOUD_BIN` is set but not executable; that is not cached.
 */
export async function findArgentCloudBin(): Promise<string | null> {
  if (cachedBin) return cachedBin;
  const found = await locateArgentCloudBin();
  if (found) cachedBin = found;
  return found;
}

async function locateArgentCloudBin(): Promise<string | null> {
  const fromEnv = envArgentCloudBin();
  if (fromEnv) return (await isExecutable(fromEnv)) ? fromEnv : null;
  return (await onPathOrLocalBin("argent-cloud")) || (await onPathOrLocalBin(LEGACY_NAME));
}

function envArgentCloudBin(): string | undefined {
  return process.env.ARGENT_CLOUD_BIN?.trim() || undefined;
}

/**
 * The binary to spawn. With none found, `ARGENT_CLOUD_BIN` or else the legacy
 * name, so the spawn fails instead of running a different CLI.
 */
export async function argentCloudBin(): Promise<string> {
  return (await findArgentCloudBin()) ?? envArgentCloudBin() ?? LEGACY_NAME;
}

/** Whether `bin` invokes the unified `argent-cloud` CLI surface rather than legacy `sim-remote`. */
export function isArgentCloudBinaryName(bin: string): boolean {
  return basename(bin)
    .replace(/\.exe$/i, "")
    .startsWith("argent-cloud");
}

/** The command to quote to the agent: the last binary resolved, else the legacy name. */
export function argentCloudCommand(): string {
  return cachedBin ?? LEGACY_NAME;
}

export function forgetArgentCloudBin(): void {
  cachedBin = undefined;
  versionCache.clear();
}

export function parseArgentCloudVersion(output: string): string | null {
  const match = /^\S+ v?(\d+\.\d+\.\d+\S*)$/.exec(output.trim().split("\n")[0]?.trim() ?? "");
  return match && semver.valid(match[1]) ? match[1] : null;
}

/** Whether a reported version is below the minimum. Prereleases of the minimum count as recent. */
export function isArgentCloudOutdated(version: string): boolean {
  const coerced = semver.coerce(version);
  return coerced !== null && semver.lt(coerced, MIN_ARGENT_CLOUD_VERSION);
}

/** Whether a reported version predates the Android lease verbs. Prereleases of the minimum count as recent. */
export function isArgentCloudTooOldForAndroid(version: string): boolean {
  const coerced = semver.coerce(version);
  return coerced !== null && semver.lt(coerced, MIN_ARGENT_CLOUD_ANDROID_VERSION);
}

async function readVersion(bin: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], {
      timeout: VERSION_TIMEOUT_MS,
      encoding: "utf8",
    });
    return parseArgentCloudVersion(stdout);
  } catch {
    return null;
  }
}

/**
 * The installed CLI's version, or null when none is installed or it has no
 * `--version` (1.0.x). Read again after a minute, so an upgrade shows up.
 */
export async function argentCloudVersion(): Promise<string | null> {
  const bin = await findArgentCloudBin();
  if (!bin) return null;
  const cached = versionCache.get(bin);
  if (cached && Date.now() - cached.readAt < VERSION_TTL_MS) return cached.version;
  const version = await readVersion(bin);
  versionCache.set(bin, { version, readAt: Date.now() });
  return version;
}
