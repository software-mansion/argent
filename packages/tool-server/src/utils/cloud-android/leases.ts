import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import { disconnectOrphanedCloudSerial, runAdb } from "../adb";
import { adbServerAddress } from "../adb-server";
import { withKeyedLock } from "../keyed-lock";
import { settleWithin } from "../timing";
import { cachedCloudAndroidToken, cloudAndroidAccess, cloudAndroidConfigKey } from "./access";
import {
  androidConfigs as routerAndroidConfigs,
  login as routerLogin,
  type AndroidConfigsResult,
} from "./router";
import {
  canonicalAndroidConfigKey,
  isDefaultAndroidConfigRequest,
  rawAndroidConfigRequestKey,
  resolveAndroidConfigRequestKey,
  type AndroidCatalog,
  type AndroidConfig,
  type AndroidConfigRequest,
  type AndroidFolded,
  type AndroidFormFactor,
} from "./types";
import { cloudAndroidLeaseHolders } from "@argent/configuration-core";
import {
  cloudAndroidConfig,
  forgetOrphanedCloudAndroidSerial,
  orphanedCloudAndroidSerials,
  refreshCloudAndroidSerial,
  registerCloudAndroidSerial,
  unregisterCloudAndroidSerial,
  type CloudAndroidConfig,
} from "./config";
import * as realCli from "./cli";
import { ArgentCloudCliError, type CliLease, type UrlInstall } from "./cli";

export type { UrlInstall };

/**
 * Argent Cloud Android emulators leased by this tool-server, through the
 * Argent Cloud client (`cli.ts`).
 *
 * `boot-device` with {@linkcode CLOUD_ANDROID_DEVICE_ID} runs
 * `argent-cloud acquire --platform android` in this tool-server's own client
 * session. The client's daemon holds the lease: it opens a local adb serial,
 * `127.0.0.1:<port>`, tunnels it to the emulator over the same paths as iOS
 * traffic, heartbeats the lease, and releases it after 15 minutes without adb
 * or screen traffic. Argent connects adb to the serial, and every Android
 * tool drives it like a phone on Wi-Fi.
 *
 * Only a credential's own tool-server leases (see `config.ts`), and the
 * session is that tool-server's alone, so every lease of the session is
 * this tool-server's. One a previous tool-server of the session left behind
 * is adopted. Other tool-servers see a marker for each serial and treat it
 * as absent.
 *
 * Argent releases a lease:
 *
 * - when the tool-server stops (every lease of the session),
 * - when `boot-device` is asked with `force` for a fresh one, or finds the
 *   held one no longer answers over adb, and
 * - when the router refuses the API key.
 *
 * A lease the client released on its own (idle, or `argent-cloud release`
 * run by hand) is noticed by the next status check, every
 * {@linkcode STATUS_INTERVAL_MS}.
 *
 * Cancelling an acquire stops the client, which drops its ask from the
 * router's queue. A grant that came back anyway is found by a status check
 * and released.
 */

/** The `udid` that `boot-device` takes to lease an emulator. */
export const CLOUD_ANDROID_DEVICE_ID = "argent-cloud:android";
const CLOUD_ANDROID_PRESET_PREFIX = `${CLOUD_ANDROID_DEVICE_ID}:`;

export type {
  AndroidCatalog,
  AndroidConfig,
  AndroidConfigRequest,
  AndroidFolded,
  AndroidFormFactor,
};

/** Formats a preset id as its `list-devices` / `boot-device` `udid`. */
export function cloudAndroidPresetDeviceId(presetId: string): string {
  return `${CLOUD_ANDROID_PRESET_PREFIX}${presetId}`;
}

/** True for `"argent-cloud:android"` or `"argent-cloud:android:<preset>"`. */
export function isCloudAndroidDeviceId(udid: string): boolean {
  return udid === CLOUD_ANDROID_DEVICE_ID || udid.startsWith(CLOUD_ANDROID_PRESET_PREFIX);
}

/**
 * Parses `"argent-cloud:android"` (returns `{}`) or
 * `"argent-cloud:android:<preset>"` (returns `{ preset }`), or `null` for any
 * other id.
 */
export function parseCloudAndroidDeviceId(udid: string): { preset?: string } | null {
  if (udid === CLOUD_ANDROID_DEVICE_ID) return {};
  if (udid.startsWith(CLOUD_ANDROID_PRESET_PREFIX)) {
    const preset = udid.slice(CLOUD_ANDROID_PRESET_PREFIX.length);
    if (preset.length > 0) return { preset };
  }
  return null;
}

/** For notes shown only with a confirmed grant: when the emulator goes back. */
export const CLOUD_ANDROID_LIFETIME_NOTE =
  "The lease is billed per started minute. The Argent Cloud client releases it after 15 minutes without adb traffic or screen streaming; " +
  "Argent also releases it when the tool server stops, " +
  "when boot-device with force replaces it (for every session using this credential), " +
  "when boot-device finds it no longer answering, " +
  "or when the router refuses the API key.";

export const CLOUD_ANDROID_SHELL_HINT =
  "To drive it from a shell (`argent run`, `argent e2e run`), the user exports the same ARGENT_CLOUD_URL and ARGENT_CLOUD_API_KEY there; without them that shell's Argent does not see it.";
const STATUS_INTERVAL_MS = 30_000;
const RELEASE_TIMEOUT_MS = 10_000;
/** The tool-server's launcher kills it 6 s after asking it to stop. */
const SHUTDOWN_BUDGET_MS = 4_500;
const ATTACH_POLL_MS = 2_000;
const ADB_TIMEOUT_MS = 5_000;
/** The most one access check from a boot or a status check may take. */
const ACCESS_BUDGET_MS = 8_000;
/** The access check `list-devices` waits for, at most once a minute. */
const LISTING_ACCESS_BUDGET_MS = 2_500;
/** How long one Android catalog answer is reused. */
const CATALOG_TTL_MS = 60_000;
const MAX_CACHED_CATALOGS = 32;
/** Time left after the client's queue for adb to connect and the emulator to boot. */
const ATTACH_RESERVE_MS = 30_000;
/** How long a held emulator may take to answer over adb before `boot-device` replaces it. */
const REUSE_CHECK_MS = 10_000;
/** How often `list-devices` disconnects serials whose tool-server is gone. */
const ORPHAN_SWEEP_MS = 30_000;
/** How long the reason a serial ended is kept for a later call that names it. */
const END_REASON_KEPT_MS = 60 * 60_000;

/** The adb calls a lease needs, swappable in tests. */
export interface CloudAndroidAdb {
  /** The adb public key the emulator is authorized for. */
  readPublicKey(): Promise<string>;
  connect(serial: string): Promise<void>;
  disconnect(serial: string): Promise<void>;
  /** The serial's state in `adb devices`, or null when it is not listed. */
  state(serial: string): Promise<string | null>;
  bootCompleted(serial: string): Promise<boolean>;
  /** `adb disconnect` for a serial another tool-server left behind. */
  disconnectOrphan(serial: string): Promise<void>;
}

/** The client calls a lease needs, swappable in tests. */
export interface CloudAndroidCli {
  acquire: typeof realCli.acquire;
  heldAndroidLeases: typeof realCli.heldAndroidLeases;
  release: typeof realCli.release;
  releaseAll: typeof realCli.releaseAll;
  androidConfigs: typeof realCli.androidConfigs;
  fold: typeof realCli.fold;
  reverseStart: typeof realCli.reverseStart;
  installTakesUrl: typeof realCli.installTakesUrl;
  installUrl: typeof realCli.installUrl;
}

function adbKeyPath(): string {
  return join(homedir(), ".android", "adbkey.pub");
}

const defaultAdb: CloudAndroidAdb = {
  async readPublicKey() {
    const path = adbKeyPath();
    const read = () => readFile(path, "utf8");
    try {
      return await read();
    } catch {
      // adb creates its key pair when its server first starts.
      await runAdb(["start-server"], { timeoutMs: 15_000 }).catch(() => {});
      return read();
    }
  },
  async connect(serial) {
    await runAdb(["connect", serial], { timeoutMs: ADB_TIMEOUT_MS });
  },
  async disconnect(serial) {
    await runAdb(["disconnect", serial], { timeoutMs: ADB_TIMEOUT_MS });
  },
  async state(serial) {
    const { stdout } = await runAdb(["devices"], { timeoutMs: ADB_TIMEOUT_MS });
    for (const line of stdout.split("\n")) {
      const [listed, state] = line.trim().split(/\s+/);
      if (listed === serial) return state ?? null;
    }
    return null;
  },
  async bootCompleted(serial) {
    const { stdout } = await runAdb(["-s", serial, "shell", "getprop", "sys.boot_completed"], {
      timeoutMs: ADB_TIMEOUT_MS,
    });
    return stdout.trim() === "1";
  },
  disconnectOrphan: (serial) => disconnectOrphanedCloudSerial(serial),
};

const defaultCli: CloudAndroidCli = {
  acquire: realCli.acquire,
  heldAndroidLeases: realCli.heldAndroidLeases,
  release: realCli.release,
  releaseAll: realCli.releaseAll,
  androidConfigs: realCli.androidConfigs,
  fold: realCli.fold,
  reverseStart: realCli.reverseStart,
  installTakesUrl: realCli.installTakesUrl,
  installUrl: realCli.installUrl,
};

let adb: CloudAndroidAdb = defaultAdb;
let cli: CloudAndroidCli = defaultCli;
const DEFAULT_TIMING = {
  statusMs: STATUS_INTERVAL_MS,
  discoveryBudgetMs: LISTING_ACCESS_BUDGET_MS,
};
let timing = DEFAULT_TIMING;

export function __setCloudAndroidAdbForTesting(replacement: CloudAndroidAdb | null): void {
  adb = replacement ?? defaultAdb;
}

export function __setCloudAndroidCliForTesting(replacement: CloudAndroidCli | null): void {
  cli = replacement ?? defaultCli;
}

export function __setCloudAndroidTimingForTesting(
  replacement: Partial<typeof DEFAULT_TIMING> | null
): void {
  timing = { ...DEFAULT_TIMING, ...replacement };
}

interface Lease {
  config: CloudAndroidConfig;
  leaseId: string;
  instanceId: string;
  serial: string;
  /** Resolved emulator configuration reported by the router/CLI, if known. */
  androidConfig?: AndroidConfig;
  /** Raw request key used when this process acquired the lease, if any. */
  rawRequestKey?: string;
  /** Tool calls naming the serial that are running. */
  inFlight: number;
  /** True once initial `attach()` completed (or the lease was adopted). */
  ready: boolean;
  ended: boolean;
  /** Why the lease ended, for an attach that was still waiting on it. */
  endReason: string | null;
  /** The release under way, once the lease ends. */
  ending: Promise<void> | null;
  /** Set once the client released it, or no longer held it. */
  released: boolean;
}

interface CachedCatalog {
  at: number;
  catalog: AndroidCatalog | null;
}

const catalogCache = new Map<string, CachedCatalog>();
const catalogInFlight = new Map<string, Promise<AndroidCatalog | null>>();

/** By adb serial. */
const leases = new Map<string, Lease>();
/** Serials of ended leases that adb may still list, with the lease that held each. */
const endedSerials = new Map<string, string>();
let lastOrphanSweep = 0;
const acquireLocks = new Map<string, Promise<unknown>>();
/** Active/queued `force: true` boots per account key; disables fast-path reuse while non-zero. */
const forcingConfigs = new Map<string, number>();
/** The adoption of the session's leases, once per credential. */
const adoptions = new Map<string, Promise<void>>();
/** Credentials whose session this process ran `acquire` in, for the shutdown. */
const usedSessions = new Map<string, CloudAndroidConfig>();
/**
 * Credentials with a lease Argent ended but the client may still hold (its
 * release failed, or a grant came back after its caller gave up). Nothing new
 * is leased for one until {@linkcode releaseUntracked} confirms.
 */
const unclean = new Set<string>();
// Only confirmed grants belong to Argent in a shared CLI session.
const pendingReleases = new Map<string, CloudAndroidConfig>();
let statusTimer: ReturnType<typeof setInterval> | null = null;
let checking = false;

/** Set once the tool-server stops: nothing new is leased. */
let closing = false;
let shutdown = new AbortController();

/** Why each recently ended serial ended, for a later call that names it. */
const endReasons = new Map<string, { reason: string; at: number }>();

export interface CloudAndroidEmulator {
  serial: string;
  instanceId: string;
  /** True when the emulator was already leased by this tool-server. */
  reused: boolean;
  /** Resolved emulator configuration, when reported by the router/CLI. */
  config?: AndroidConfig;
}

export interface CloudAndroidHeldEntry {
  instanceId: string;
  config?: AndroidConfig;
}

type CloudFailureKind =
  "network" | "not_found" | "timeout" | "unknown" | "unsupported" | "dependency_missing";

function cloudFailure(
  message: string,
  error_code: FailureCode,
  failure_stage: string,
  error_kind: CloudFailureKind
): FailureError {
  return new FailureError(message, {
    error_code,
    failure_stage,
    failure_area: "tool_server",
    error_kind,
  });
}

function log(message: string): void {
  process.stderr.write(`[cloud-android] ${message}\n`);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sameConfig(a: CloudAndroidConfig, b: CloudAndroidConfig): boolean {
  if ("session" in a || "session" in b)
    return "session" in a && "session" in b && a.session === b.session;
  return a.baseUrl === b.baseUrl && a.apiKey === b.apiKey;
}

/** The caller's leases, in the order they were acquired. */
function leasesOf(config: CloudAndroidConfig | null): Lease[] {
  if (!config) return [];
  return [...leases.values()].filter((lease) => sameConfig(lease.config, config));
}

/** `127.0.0.1:<port>` on this host means nothing to an adb server on another one. */
function assertLocalAdbServer(): void {
  const { host } = adbServerAddress(process.env);
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return;
  throw cloudFailure(
    `An Argent Cloud Android emulator needs the adb server on this host, but adb is configured to use one on ${host}.`,
    FAILURE_CODES.CLOUD_ANDROID_ADB_SERVER_REMOTE,
    "cloud_android_adb_server",
    "unsupported"
  );
}

function rememberEndReason(serial: string, reason: string): void {
  const now = Date.now();
  for (const [known, entry] of endReasons) {
    if (now - entry.at > END_REASON_KEPT_MS) endReasons.delete(known);
  }
  endReasons.set(serial, { reason, at: now });
}

function forgetEndedSerial(serial: string, leaseId: string): void {
  if (endedSerials.get(serial) !== leaseId) return;
  endedSerials.delete(serial);
  unregisterCloudAndroidSerial(serial, leaseId);
}

/**
 * Ends `lease` here and, with `releaseOnClient`, asks the client to release
 * it. `released` says whether the client confirmed.
 */
function endLease(lease: Lease, reason: string, releaseOnClient: boolean): Promise<void> {
  if (lease.ending) return lease.ending;
  lease.ended = true;
  lease.endReason = reason;
  if (leases.get(lease.serial) === lease) leases.delete(lease.serial);
  if (leases.size === 0 && statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
  const { serial, leaseId } = lease;
  endedSerials.set(serial, leaseId);
  rememberEndReason(serial, reason);
  void adb
    .disconnect(serial)
    .catch(() => {})
    .then(() => adb.state(serial))
    .then((state) => {
      if (state === null) forgetEndedSerial(serial, leaseId);
    })
    .catch(() => {});
  const release = releaseOnClient
    ? cli.release(lease.config, leaseId, { timeoutMs: RELEASE_TIMEOUT_MS }).then(
        () => {
          lease.released = true;
        },
        (err: unknown) => {
          if ("session" in lease.config) pendingReleases.set(leaseId, lease.config);
          unclean.add(cloudAndroidConfigKey(lease.config));
          log(`could not release ${lease.instanceId}: ${describe(err)}`);
        }
      )
    : Promise.resolve().then(() => {
        lease.released = true;
      });
  lease.ending = release.then(() => log(`${lease.instanceId} (${serial}) ended: ${reason}`));
  return lease.ending;
}

/** Tracks `held`, a lease of the session, and keeps its marker fresh. */
function track(
  config: CloudAndroidConfig,
  held: CliLease,
  rawRequestKey?: string,
  ready = false
): Lease {
  const serial = held.adb_serial!;
  registerCloudAndroidSerial(serial, held.lease_id);
  const lease: Lease = {
    config,
    leaseId: held.lease_id,
    instanceId: held.instance_id ?? held.lease_id,
    serial,
    ...(held.config ? { androidConfig: held.config } : {}),
    ...(rawRequestKey !== undefined ? { rawRequestKey } : {}),
    inFlight: 0,
    ready,
    ended: false,
    endReason: null,
    ending: null,
    released: false,
  };
  endedSerials.delete(serial);
  leases.set(serial, lease);
  if (!statusTimer) {
    statusTimer = setInterval(() => void checkStatus(), timing.statusMs);
    statusTimer.unref?.();
  }
  return lease;
}

function hasFreshCatalogCache(config: CloudAndroidConfig): boolean {
  const hit = catalogCache.get(cloudAndroidConfigKey(config));
  return hit !== undefined && Date.now() - hit.at < CATALOG_TTL_MS;
}

function cachedCatalogFor(config: CloudAndroidConfig, allowStale = false): AndroidCatalog | null {
  const hit = catalogCache.get(cloudAndroidConfigKey(config));
  if (!hit) return null;
  if (!allowStale && Date.now() - hit.at >= CATALOG_TTL_MS) return null;
  return hit.catalog;
}

async function fetchCatalog(
  config: CloudAndroidConfig,
  budgetMs: number
): Promise<AndroidConfigsResult> {
  if (budgetMs <= 0) return { status: "unavailable" };
  if ("session" in config) {
    try {
      const catalog = await cli.androidConfigs(config, { timeoutMs: budgetMs });
      return catalog ? { status: "ok", catalog } : { status: "unsupported" };
    } catch {
      return { status: "unavailable" };
    }
  }
  const deadline = Date.now() + budgetMs;
  const cachedToken = cachedCloudAndroidToken(config);
  let token = cachedToken;
  if (!token) {
    try {
      ({ token } = await routerLogin(config, { timeoutMs: budgetMs }));
    } catch {
      return { status: "unavailable" };
    }
  }
  const left = () => deadline - Date.now();
  if (left() <= 0) return { status: "unavailable" };
  let res = await routerAndroidConfigs(config, token, { timeoutMs: left() });
  if (res.status === "unauthorized" && cachedToken && left() > 0) {
    try {
      ({ token } = await routerLogin(config, { timeoutMs: left() }));
    } catch {
      return { status: "unavailable" };
    }
    if (left() <= 0) return { status: "unavailable" };
    res = await routerAndroidConfigs(config, token, { timeoutMs: left() });
  }
  return res.status === "unauthorized" ? { status: "unavailable" } : res;
}

async function cloudAndroidCatalog(
  config: CloudAndroidConfig,
  options: { waitMs: number }
): Promise<AndroidCatalog | null> {
  const key = cloudAndroidConfigKey(config);
  const hit = catalogCache.get(key);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) {
    return hit.catalog;
  }
  let pending = catalogInFlight.get(key);
  if (!pending) {
    pending = fetchCatalog(config, Math.max(options.waitMs, ACCESS_BUDGET_MS)).then(
      (outcome) => {
        if (
          catalogInFlight.get(key) === pending &&
          (outcome.status === "ok" || outcome.status === "unsupported")
        ) {
          catalogCache.delete(key);
          catalogCache.set(key, {
            at: Date.now(),
            catalog: outcome.status === "ok" ? outcome.catalog : null,
          });
          while (catalogCache.size > MAX_CACHED_CATALOGS) {
            catalogCache.delete(catalogCache.keys().next().value!);
          }
        }
        return outcome.status === "ok" ? outcome.catalog : null;
      },
      () => null
    );
    catalogInFlight.set(key, pending);
    void pending.finally(() => {
      if (catalogInFlight.get(key) === pending) catalogInFlight.delete(key);
    });
  }
  if (options.waitMs <= 0) return null;
  const settled = await settleWithin(pending, options.waitMs);
  return settled.type === "value" ? settled.value : null;
}

/**
 * Best-effort match for an adopted lease (one whose `rawRequestKey` is absent
 * because another tool-server process acquired it) when no catalog is available
 * to resolve omitted defaults.
 */
function matchesAdoptedConfigWithoutCatalog(
  config: AndroidConfig,
  request: AndroidConfigRequest | undefined
): boolean {
  if (isDefaultAndroidConfigRequest(request)) {
    return !config.custom_screen && !config.foldable && config.form_factor === "phone";
  }
  if (request?.device !== undefined && config.device !== request.device) return false;
  if (request?.api_level !== undefined && config.api_level !== request.api_level) return false;
  const screen = request?.screen;
  const hasScreen =
    screen !== undefined &&
    (screen.width !== undefined || screen.height !== undefined || screen.density !== undefined);
  if (hasScreen) {
    if (screen.width !== undefined && config.width !== screen.width) return false;
    if (screen.height !== undefined && config.height !== screen.height) return false;
    if (screen.density !== undefined && config.density !== screen.density) return false;
  } else if (config.custom_screen) {
    return false;
  }
  if (request?.device === undefined && (config.foldable || config.form_factor !== "phone")) {
    return false;
  }
  return true;
}

function matchingLease(
  config: CloudAndroidConfig,
  request: AndroidConfigRequest | undefined,
  catalog: AndroidCatalog | null,
  options: { allowAdoptedFallback?: boolean } = {}
): Lease | undefined {
  const allowAdoptedFallback = options.allowAdoptedFallback ?? true;
  const held = leasesOf(config);
  const rawTarget = rawAndroidConfigRequestKey(request);
  // Prefer an exact request match across all held leases before falling back
  // to catalog-predicted canonical matching, so an earlier lease matching a
  // prediction cannot shadow a later lease acquired with the exact request.
  const exact = held.find(
    (lease) => lease.rawRequestKey !== undefined && lease.rawRequestKey === rawTarget
  );
  if (exact) return exact;
  const resolvedTarget = resolveAndroidConfigRequestKey(request, catalog);
  return held.find((lease) => {
    if (lease.androidConfig) {
      if (resolvedTarget !== null) {
        return canonicalAndroidConfigKey(lease.androidConfig) === resolvedTarget;
      }
      return (
        allowAdoptedFallback &&
        lease.rawRequestKey === undefined &&
        matchesAdoptedConfigWithoutCatalog(lease.androidConfig, request)
      );
    }
    return lease.rawRequestKey === undefined && isDefaultAndroidConfigRequest(request);
  });
}

/**
 * Refreshes every marker, releases the leases of a key the router refuses,
 * and forgets the leases the client no longer holds.
 */
async function checkStatus(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const configs = new Map<string, CloudAndroidConfig>();
    for (const lease of leases.values()) {
      try {
        refreshCloudAndroidSerial(lease.serial, lease.leaseId);
      } catch (err) {
        log(`could not refresh the marker of ${lease.serial}: ${describe(err)}`);
      }
      configs.set(cloudAndroidConfigKey(lease.config), lease.config);
    }
    for (const config of configs.values()) {
      const access = await cloudAndroidAccess({ config, budgetMs: ACCESS_BUDGET_MS });
      if (!access.granted && access.keyRefused) {
        for (const lease of leasesOf(config)) {
          void endLease(lease, "the router refused the API key", true);
        }
        continue;
      }
      // A force boot can replace a lease while the status command is running.
      const tracked = leasesOf(config);
      let held: CliLease[] | null;
      try {
        held = await cli.heldAndroidLeases(config);
      } catch (err) {
        log(`could not read the client's status: ${describe(err)}`);
        continue;
      }
      const ids = new Set((held ?? []).map((l) => l.lease_id));
      for (const lease of tracked) {
        if (leases.get(lease.serial) === lease && !ids.has(lease.leaseId)) {
          void endLease(
            lease,
            "the Argent Cloud client released it (15 minutes without adb or screen traffic, or released by hand)",
            false
          );
        }
      }
    }
  } finally {
    checking = false;
  }
}

/**
 * Takes over the session's leases a previous tool-server left behind, once
 * per credential. A session nobody logged in to holds none.
 */
function adopt(config: CloudAndroidConfig): Promise<void> {
  if ("session" in config) return Promise.resolve();
  const key = cloudAndroidConfigKey(config);
  let adoption = adoptions.get(key);
  if (!adoption) {
    adoption = cli
      .heldAndroidLeases(config)
      .then((held) => {
        for (const lease of held ?? []) {
          if (leases.has(lease.adb_serial!)) continue;
          track(config, lease, undefined, true);
          usedSessions.set(key, config);
          void adb.connect(lease.adb_serial!).catch(() => {});
          log(`adopted ${lease.instance_id} at ${lease.adb_serial}`);
        }
      })
      .catch((err: unknown) => {
        adoptions.delete(key);
        log(`could not read the client's status: ${describe(err)}`);
      });
    adoptions.set(key, adoption);
  }
  return adoption;
}

/**
 * Releases the session's leases this process does not track: ended ones the
 * client could not release, and grants that came back after their caller
 * gave up. True once the client holds none of them.
 */
async function releaseUntracked(config: CloudAndroidConfig): Promise<boolean> {
  const key = cloudAndroidConfigKey(config);
  if ("session" in config) {
    for (const [id, owner] of pendingReleases) {
      if (!sameConfig(config, owner)) continue;
      try {
        await cli.release(config, id, { timeoutMs: RELEASE_TIMEOUT_MS });
        pendingReleases.delete(id);
      } catch {
        return false;
      }
    }
    unclean.delete(key);
    return true;
  }
  let held: CliLease[] | null;
  try {
    held = await cli.heldAndroidLeases(config);
  } catch {
    unclean.add(key);
    return false;
  }
  let clean = true;
  for (const lease of held ?? []) {
    if (leases.get(lease.adb_serial!)?.leaseId === lease.lease_id) continue;
    try {
      await cli.release(config, lease.lease_id, { timeoutMs: RELEASE_TIMEOUT_MS });
      log(`released ${lease.instance_id}, which this tool server no longer used`);
    } catch {
      clean = false;
    }
  }
  if (clean) unclean.delete(key);
  else unclean.add(key);
  return clean;
}

async function pause(ms: number, deadline: number, signal: AbortSignal): Promise<void> {
  const wait = Math.min(ms, Math.max(0, deadline - Date.now()));
  await delay(wait, undefined, { signal });
}

/** Connects adb to the leased serial and waits for the emulator to finish booting. */
async function attach(lease: Lease, deadline: number, signal: AbortSignal): Promise<void> {
  const { serial } = lease;
  const connectFailed = (message: string, stage: string, kind: CloudFailureKind) =>
    cloudFailure(message, FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED, stage, kind);
  const ended = () =>
    connectFailed(
      `The Argent Cloud Android emulator was released while Argent connected to it: ${lease.endReason}.`,
      "cloud_android_lease_ended",
      "unknown"
    );
  for (;;) {
    signal.throwIfAborted();
    if (lease.ended) throw ended();
    await adb.connect(serial).catch(() => {});
    const state = await adb.state(serial).catch(() => null);
    if (state === "device") break;
    if (state === "unauthorized") {
      throw connectFailed(
        `${serial} refused this host's adb key. Argent authorized ${adbKeyPath()}; check that adb uses that key.`,
        "cloud_android_adb_unauthorized",
        "unknown"
      );
    }
    if (Date.now() + ATTACH_POLL_MS > deadline) {
      throw connectFailed(
        `The Argent Cloud Android emulator did not come online over adb at ${serial} within the boot timeout.`,
        "cloud_android_adb_connect",
        "timeout"
      );
    }
    await pause(ATTACH_POLL_MS, deadline, signal);
  }
  for (;;) {
    signal.throwIfAborted();
    if (lease.ended) throw ended();
    if (await adb.bootCompleted(serial).catch(() => false)) return;
    if (Date.now() + ATTACH_POLL_MS > deadline) {
      throw connectFailed(
        `The Argent Cloud Android emulator at ${serial} did not finish booting within the boot timeout.`,
        "cloud_android_boot_completed",
        "timeout"
      );
    }
    await pause(ATTACH_POLL_MS, deadline, signal);
  }
}

function accessDenied(): FailureError {
  return cloudFailure(
    "Argent Cloud did not lease an Android emulator to this API key.",
    FAILURE_CODES.CLOUD_ANDROID_ACCESS_DENIED,
    "cloud_android_acquire",
    "unsupported"
  );
}

function unreachable(what: string): FailureError {
  return cloudFailure(
    `Argent Cloud could not be reached to ${what}. Call boot-device again later.`,
    FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
    "cloud_android_access",
    "network"
  );
}

/** What a failed `acquire` of the Argent Cloud client means for the agent. */
function acquireFailure(err: unknown): FailureError {
  if (err instanceof ArgentCloudCliError) {
    if (err.kind === "missing" || err.kind === "outdated") {
      return cloudFailure(
        `Argent Cloud cannot lease an Android emulator: ${err.message}.`,
        FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
        "cloud_android_client",
        "dependency_missing"
      );
    }
    if (
      err.kind === "timeout" ||
      /no emulator (is|became) free|simultaneous emulator/.test(err.message)
    ) {
      return cloudFailure(
        `No Argent Cloud Android emulator could be leased: ${err.message}. Call boot-device again later.`,
        FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR,
        "cloud_android_queue",
        "timeout"
      );
    }
  }
  return cloudFailure(
    `Argent Cloud could not lease an Android emulator: ${describe(err)}`,
    FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
    "cloud_android_acquire",
    "network"
  );
}

/** The caller's signal, ended early by a tool-server shutdown. */
function withShutdown(signal: AbortSignal | undefined): AbortSignal {
  return signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
}

/** Rejects when `signal` aborts, leaving `work` to finish on its own. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // A rejection after the caller gave up has nobody to report to.
  work.catch(() => {});
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

function reuse(lease: Lease): CloudAndroidEmulator {
  return {
    serial: lease.serial,
    instanceId: lease.instanceId,
    reused: true,
    ...(lease.androidConfig ? { config: lease.androidConfig } : {}),
  };
}

/**
 * Whether a held emulator still answers over adb, dialing it again when adb
 * lost it. Waits at most {@linkcode REUSE_CHECK_MS}.
 */
async function answers(lease: Lease, signal: AbortSignal): Promise<boolean> {
  const until = Date.now() + REUSE_CHECK_MS;
  for (;;) {
    if (lease.ended) return false;
    const state = await adb.state(lease.serial).catch(() => null);
    if (state === "device") return true;
    if (Date.now() + ATTACH_POLL_MS > until) return false;
    if (state !== null) await adb.disconnect(lease.serial).catch(() => {});
    await adb.connect(lease.serial).catch(() => {});
    await pause(ATTACH_POLL_MS, until, signal);
  }
}

/** What the client says about a held lease: still held, gone, or no answer. */
async function clientHolds(lease: Lease): Promise<"held" | "gone" | "unknown"> {
  try {
    const held = await cli.heldAndroidLeases(lease.config);
    return held?.some((l) => l.lease_id === lease.leaseId) ? "held" : "gone";
  } catch {
    return "unknown";
  }
}

function notAnswering(lease: Lease): FailureError {
  return cloudFailure(
    `The Argent Cloud emulator ${lease.serial} does not answer over adb, and the Argent Cloud client could not be asked about it. ` +
      "Argent keeps the lease and its app state; call boot-device again shortly.",
    FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED,
    "cloud_android_reuse",
    "network"
  );
}

function inUse(lease: Lease): FailureError {
  return cloudFailure(
    `${lease.serial} is in use by a tool call that is still running. Call boot-device with force again when it finishes.`,
    FAILURE_CODES.CLOUD_ANDROID_LEASE_IN_USE,
    "cloud_android_force",
    "unsupported"
  );
}

/**
 * Leases a freshly wiped emulator and connects adb to it, or returns the one
 * the caller already holds unless `force` asks for a fresh one. Everything,
 * the queue and the attach included, fits in `timeoutMs`, and an abort ends
 * the call at once: a lease granted after that is released.
 *
 * Resolves to `null` when Argent Cloud Android is not granted to the caller
 * (see `access.ts`), so the caller answers exactly as it would without this
 * integration. A lease the caller already holds is still returned while the
 * router cannot be asked: it was granted before, and an outage must not take
 * it away.
 */
export async function leaseCloudAndroidEmulator(options: {
  force?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  config?: AndroidConfigRequest;
}): Promise<CloudAndroidEmulator | null> {
  const config = cloudAndroidConfig();
  if (!config || closing) return null;
  const deadline = Date.now() + options.timeoutMs;
  const timeout = AbortSignal.timeout(Math.max(0, options.timeoutMs));
  const signal = AbortSignal.any([withShutdown(options.signal), timeout]);
  try {
    return await leaseWithin(
      config,
      deadline,
      signal,
      timeout,
      options.force ?? false,
      options.config
    );
  } catch (err) {
    if (timeout.aborted && !options.signal?.aborted && !closing && !(err instanceof FailureError)) {
      throw cloudFailure(
        `Argent Cloud did not lease and connect an Android emulator within the boot timeout (${Math.round(options.timeoutMs / 1000)} s).`,
        FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR,
        "cloud_android_boot_timeout",
        "timeout"
      );
    }
    throw err;
  }
}

async function leaseWithin(
  config: CloudAndroidConfig,
  deadline: number,
  signal: AbortSignal,
  timeout: AbortSignal,
  force: boolean,
  androidConfig: AndroidConfigRequest | undefined
): Promise<CloudAndroidEmulator | null> {
  const budget = () => Math.min(ACCESS_BUDGET_MS, Math.max(0, deadline - Date.now()));
  let access: Awaited<ReturnType<typeof cloudAndroidAccess>>;
  try {
    access = await untilAborted(cloudAndroidAccess({ config, budgetMs: budget() }), signal);
    if (!("session" in config) && !access.granted && !access.denied) {
      // An answer cached through a brief outage; ask again before refusing.
      access = await untilAborted(
        cloudAndroidAccess({ config, fresh: true, budgetMs: budget() }),
        signal
      );
    }
  } catch (err) {
    // Out of time before the grant was known: answer as without a grant.
    if (timeout.aborted && !closing) return null;
    throw err;
  }
  // An uninvited or refused key runs no client command at all.
  if (access.granted || !access.denied) await untilAborted(adopt(config), signal);
  const staleCatalog = cachedCatalogFor(config, true);
  const held = matchingLease(config, androidConfig, staleCatalog);
  if (!access.granted) {
    if (access.keyRefused) return null;
    if (!held) {
      if (access.denied || "session" in config) return null;
      // This server has a credential, so its client knows about Argent Cloud:
      // say the router could not be asked rather than answer as for an unknown id.
      throw unreachable("check this API key's Android access");
    }
    // A plan that reads as absent, or no answer: keep the emulator already billed.
    if (force) throw access.denied ? accessDenied() : unreachable("lease a fresh emulator");
    if (await answers(held, signal)) return reuse(held);
    throw notAnswering(held);
  }
  const key = cloudAndroidConfigKey(config);
  const rawRequestKey = rawAndroidConfigRequestKey(androidConfig);
  const allowAdoptedFallback = !force;
  let triedCatalog = false;
  const warmCatalogForMatchOnce = async (): Promise<void> => {
    if (triedCatalog) return;
    if (
      !leasesOf(config).some((l) => l.androidConfig !== undefined) ||
      hasFreshCatalogCache(config) ||
      matchingLease(config, androidConfig, cachedCatalogFor(config), {
        allowAdoptedFallback: false,
      }) ||
      resolveAndroidConfigRequestKey(androidConfig, null) !== null
    ) {
      return;
    }
    triedCatalog = true;
    await untilAborted(
      cloudAndroidCatalog(config, { waitMs: Math.min(timing.discoveryBudgetMs, budget()) }),
      signal
    );
  };
  // Warm the catalog outside the acquire lock when a held lease already exists.
  await warmCatalogForMatchOnce();
  // Fast-path reuse of an already-ready, healthy emulator without waiting
  // behind another configuration's acquire (which may sit in the router queue
  // at the plan limit for minutes). Skipped while a `force` boot is queued or
  // running on this account so callers receive the fresh replacement instead.
  if (!force && !forcingConfigs.has(key)) {
    const fastMatch = matchingLease(config, androidConfig, cachedCatalogFor(config));
    if (fastMatch && fastMatch.ready && !fastMatch.ended) {
      const state = await untilAborted(
        adb.state(fastMatch.serial).catch(() => null),
        signal
      );
      if (
        state === "device" &&
        fastMatch.ready &&
        !fastMatch.ended &&
        !forcingConfigs.has(key) &&
        !signal.aborted
      ) {
        return reuse(fastMatch);
      }
    }
    signal.throwIfAborted();
  }
  if (force) forcingConfigs.set(key, (forcingConfigs.get(key) ?? 0) + 1);
  try {
    return await untilAborted(
      withKeyedLock(acquireLocks, key, async () => {
        signal.throwIfAborted();
        await warmCatalogForMatchOnce();
        let existing: Lease | undefined = matchingLease(
          config,
          androidConfig,
          cachedCatalogFor(config),
          { allowAdoptedFallback }
        );
        if (existing && !force) {
          if (await answers(existing, signal)) return reuse(existing);
          signal.throwIfAborted();
          // Never under a call that is still driving it.
          if (existing.inFlight > 0) throw inUse(existing);
          const verdict = await untilAborted(clientHolds(existing), signal);
          if (verdict === "unknown") throw notAnswering(existing);
          await endLease(existing, "it no longer answered over adb", verdict === "held");
          if (!existing.released) throw unreachable("release the emulator that stopped answering");
          existing = undefined;
        }
        // Another session's call may be driving it right now.
        if (existing && existing.inFlight > 0) throw inUse(existing);

        assertLocalAdbServer();
        try {
          if (!(await adb.readPublicKey()).trim()) throw new Error("empty key");
        } catch {
          throw cloudFailure(
            `adb has no public key at ${adbKeyPath()}. Run \`adb start-server\` once to create it.`,
            FAILURE_CODES.CLOUD_ANDROID_ADB_KEY_MISSING,
            "cloud_android_adb_key",
            "dependency_missing"
          );
        }
        // Last moment a cancelled `force` can leave the current emulator alone.
        signal.throwIfAborted();
        if (existing && existing.inFlight > 0) throw inUse(existing);
        if (existing) {
          await endLease(existing, "replaced by a fresh lease (boot-device with force)", true);
          if (!existing.released) throw unreachable("release the current emulator first");
        }

        // An earlier emulator the client may still bill: release it first, and
        // lease nothing beside it.
        if (unclean.has(key) && !(await untilAborted(releaseUntracked(config), signal))) {
          throw unreachable("release an earlier emulator first");
        }

        usedSessions.set(key, config);
        let granted: CliLease;
        try {
          granted = await cli.acquire(config, {
            adbKeyPath: adbKeyPath(),
            timeoutSecs: Math.max(
              0,
              Math.floor((deadline - Date.now() - ATTACH_RESERVE_MS) / 1000)
            ),
            timeoutMs: Math.max(0, deadline - Date.now()),
            signal,
            ...(androidConfig ? { androidConfig } : {}),
          });
        } catch (err) {
          if (signal.aborted) {
            // The client may have been granted the lease just before it stopped.
            unclean.add(key);
            void releaseUntracked(config);
            throw signal.reason;
          }
          throw acquireFailure(err);
        }
        if (signal.aborted || closing) {
          if ("session" in config) pendingReleases.set(granted.lease_id, config);
          unclean.add(key);
          await releaseUntracked(config);
          signal.throwIfAborted();
          throw shutdown.signal.reason as Error;
        }
        let lease: Lease;
        try {
          lease = track(config, granted, rawRequestKey);
        } catch (err) {
          if ("session" in config) pendingReleases.set(granted.lease_id, config);
          // Unmarked, the emulator would be visible to every other tool-server
          // of this account: give it back instead.
          unclean.add(key);
          void releaseUntracked(config);
          throw cloudFailure(
            `${describe(err)} The lease was given back.`,
            FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED,
            "cloud_android_marker",
            "unsupported"
          );
        }
        log(`leased ${lease.instanceId} at ${lease.serial}`);
        try {
          await attach(lease, deadline, signal);
          lease.ready = true;
        } catch (err) {
          // Not awaited: a cancelled call answers at once, and the release goes out beside it.
          void endLease(
            lease,
            signal.aborted ? "the call was cancelled" : "it could not be connected",
            true
          );
          throw err;
        }
        return {
          serial: lease.serial,
          instanceId: lease.instanceId,
          reused: false,
          ...(lease.androidConfig ? { config: lease.androidConfig } : {}),
        };
      }),
      signal
    );
  } finally {
    if (force) {
      const remaining = (forcingConfigs.get(key) ?? 1) - 1;
      if (remaining <= 0) forcingConfigs.delete(key);
      else forcingConfigs.set(key, remaining);
    }
  }
}

/** The caller's emulators, for `list-devices`. */
export function cloudAndroidLeases(): Array<{
  serial: string;
  instanceId: string;
  config?: AndroidConfig;
}> {
  return leasesOf(cloudAndroidConfig()).map((lease) => ({
    serial: lease.serial,
    instanceId: lease.instanceId,
    ...(lease.androidConfig ? { config: lease.androidConfig } : {}),
  }));
}

/** Active lease ID for `serial`, if this tool-server currently holds it. */
export function cloudAndroidLeaseId(serial: string): string | undefined {
  const lease = leases.get(serial);
  return lease && !lease.ended ? lease.leaseId : undefined;
}

/**
 * Opens a reverse tunnel for `port` on a held cloud Android emulator, through
 * the Argent Cloud client. False when `serial` is not one.
 */
export async function reverseCloudAndroid(serial: string, port: number): Promise<boolean> {
  const lease = leases.get(serial);
  if (!lease || lease.ended) return false;
  await cli.reverseStart(lease.config, lease.leaseId, port);
  return true;
}

/** Moves the hinge of a held foldable cloud Android emulator through the Argent Cloud client. */
export function foldCloudAndroid(
  serial: string,
  target: string,
  options: { expectedLeaseId?: string; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<AndroidFolded> {
  const lease = leases.get(serial);
  if (
    !lease ||
    lease.ended ||
    (options.expectedLeaseId !== undefined && lease.leaseId !== options.expectedLeaseId)
  ) {
    const reason = endedCloudAndroidReason(serial);
    return Promise.reject(
      new Error(
        reason
          ? `${serial} is no longer the same Argent Cloud Android lease: ${reason}`
          : `${serial} is no longer an active Argent Cloud Android lease held by this tool server`
      )
    );
  }
  return cli.fold(lease.config, lease.leaseId, target, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
}

/**
 * Installs on a held cloud Android emulator from an `https://` URL the
 * instance fetches itself, through the Argent Cloud client.
 */
export function cloudAndroidUrlInstaller(
  serial: string,
  expectedLeaseId: string
): {
  /** Whether the bundled client knows the URL form of `install`. */
  supported(signal?: AbortSignal): Promise<boolean>;
  install(url: string, options?: { sha256?: string; signal?: AbortSignal }): Promise<UrlInstall>;
} {
  const held = (): Lease => {
    const lease = leases.get(serial);
    if (!lease || lease.ended || lease.leaseId !== expectedLeaseId) {
      const reason = endedCloudAndroidReason(serial);
      throw new Error(
        reason
          ? `${serial} is no longer the same Argent Cloud Android lease: ${reason}`
          : `${serial} is no longer an active Argent Cloud Android lease held by this tool server`
      );
    }
    return lease;
  };
  return {
    supported: async (signal) => cli.installTakesUrl(held().config, { signal }),
    install: async (url, options = {}) => {
      const lease = held();
      return cli.installUrl(lease.config, lease.leaseId, url, options);
    },
  };
}

/**
 * What `list-devices` may show the caller: its leased emulators, whether to
 * offer leasing more, and the available configuration catalog (when supported
 * by the router/CLI). All need a grant confirmed within the last minute; when
 * the router cannot be asked, held emulators stay unlabeled and nothing is
 * offered. (`boot-device` still hands the caller its own held emulator.)
 * The access check and the parallel adoption + catalog fetch each wait at most
 * `LISTING_ACCESS_BUDGET_MS`.
 */
export async function cloudAndroidListing(): Promise<{
  offer: boolean;
  held: Map<string, CloudAndroidHeldEntry>;
  catalog?: AndroidCatalog;
}> {
  const config = cloudAndroidConfig();
  if (!config) return { offer: false, held: new Map() };
  const access = await cloudAndroidAccess({ config, waitMs: timing.discoveryBudgetMs });
  if (!access.granted) return { offer: false, held: new Map() };
  const [, catalog] = await Promise.all([
    Promise.race([adopt(config), delay(timing.discoveryBudgetMs, undefined, { ref: false })]),
    cloudAndroidCatalog(config, { waitMs: timing.discoveryBudgetMs }),
  ]);
  const mine = new Map<string, CloudAndroidHeldEntry>(
    leasesOf(config).map((lease) => [
      lease.serial,
      {
        instanceId: lease.instanceId,
        ...(lease.androidConfig ? { config: lease.androidConfig } : {}),
      },
    ])
  );
  // Without a catalog only the single generic target exists, so stop offering it once held.
  return {
    offer: catalog !== null || mine.size === 0,
    held: mine,
    ...(catalog ? { catalog } : {}),
  };
}

/** Whether `serial` is an emulator this tool-server leased. */
export function isCloudAndroidSerial(serial: string): boolean {
  return leases.has(serial) || endedSerials.has(serial);
}

/**
 * Whether any tool-server of this user holds a lease, this one or another
 * credential's: the shared server's automatic update replaces every server of
 * the install, so it waits for all of them.
 */
export function hasHeldLease(): boolean {
  return leases.size > 0 || cloudAndroidLeaseHolders().size > 0;
}

/**
 * Why a serial of this tool-server's stopped being an emulator, for a later
 * call that still names it: replaced by another client's `force`, idle, and
 * so on. Undefined for any serial still leased or never leased here.
 */
export function endedCloudAndroidReason(serial: string): string | undefined {
  if (leases.has(serial)) return undefined;
  const entry = endReasons.get(serial);
  return entry && Date.now() - entry.at <= END_REASON_KEPT_MS ? entry.reason : undefined;
}

/**
 * Marks a tool call against `deviceId` as running, so `force` does not
 * replace the emulator under it. Returns the call's end. A no-op for any
 * device that is not one of the caller's leased emulators.
 */
export function noteCloudAndroidCall(deviceId: string | null | undefined): () => void {
  const lease = deviceId ? leases.get(deviceId) : undefined;
  if (!lease) return () => {};
  lease.inFlight++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    lease.inFlight--;
  };
}

/**
 * Which of `listed` (serials `adb devices` reports) belong to leases that
 * ended, so a listing can leave them out. Each is disconnected again, and one
 * adb no longer lists is forgotten.
 */
export function endedCloudAndroidSerials(listed: readonly string[]): Set<string> {
  const listedSet = new Set(listed);
  const hidden = new Set<string>();
  for (const [serial, leaseId] of endedSerials) {
    if (!listedSet.has(serial)) {
      forgetEndedSerial(serial, leaseId);
      continue;
    }
    hidden.add(serial);
    void adb.disconnect(serial).catch(() => {});
  }
  sweepOrphans();
  return hidden;
}

/**
 * Disconnects the serials of a tool-server that died holding them, and drops
 * their markers. adb hides them from every tool-server until then.
 */
function sweepOrphans(): void {
  if (Date.now() - lastOrphanSweep < ORPHAN_SWEEP_MS) return;
  lastOrphanSweep = Date.now();
  for (const serial of orphanedCloudAndroidSerials()) {
    void adb
      .disconnectOrphan(serial)
      .catch(() => {})
      .finally(() => forgetOrphanedCloudAndroidSerial(serial));
  }
}

/**
 * Releases this process's grants by ID in a shared login, or the whole
 * daemon session when the credential belongs exclusively to this server. Waits at most `SHUTDOWN_BUDGET_MS`, and never for adb.
 */
export async function releaseCloudAndroidLeases(): Promise<void> {
  closing = true;
  shutdown.abort(new Error("the tool server is stopping"));
  const held = [...leases.values()];
  const work = Promise.all([
    ...acquireLocks.values(),
    ...held.map((lease) => endLease(lease, "the tool server stopped", "session" in lease.config)),
    ...[...usedSessions.values()].map((config) =>
      "session" in config
        ? releaseUntracked(config)
        : cli
            .releaseAll(config, { timeoutMs: SHUTDOWN_BUDGET_MS })
            .catch((err: unknown) =>
              log(`could not release the session's leases: ${describe(err)}`)
            )
    ),
  ]);
  await Promise.race([work, delay(SHUTDOWN_BUDGET_MS, undefined, { ref: false })]);
}

/** Drops cached Android catalog entries. */
export function __forgetCloudAndroidCatalogForTesting(): void {
  catalogCache.clear();
  catalogInFlight.clear();
  forcingConfigs.clear();
}

/** Lets a test start over after {@linkcode releaseCloudAndroidLeases}. */
export function __reopenCloudAndroidForTesting(): void {
  closing = false;
  shutdown = new AbortController();
  lastOrphanSweep = 0;
  endReasons.clear();
  adoptions.clear();
  usedSessions.clear();
  unclean.clear();
  pendingReleases.clear();
  leases.clear();
  endedSerials.clear();
  catalogCache.clear();
  catalogInFlight.clear();
  forcingConfigs.clear();
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = null;
}
