import * as net from "node:net";
import type { Duplex } from "node:stream";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import { disconnectOrphanedCloudSerial, runAdb } from "../adb";
import { adbServerAddress } from "../adb-server";
import { withKeyedLock } from "../keyed-lock";
import { cloudAndroidAccess, cloudAndroidConfigKey, forgetCloudAndroidAccess } from "./access";
import {
  cloudAndroidConfig,
  forgetOrphanedCloudAndroidSerial,
  orphanedCloudAndroidSerials,
  registerCloudAndroidSerial,
  unregisterCloudAndroidSerial,
  type CloudAndroidConfig,
} from "./config";
import * as router from "./router";

/**
 * Argent Cloud Android emulators leased by this tool-server.
 *
 * `boot-device` with {@linkcode CLOUD_ANDROID_DEVICE_ID} leases one. Each lease
 * gets a loopback port that adb connects to as an ordinary network device,
 * `127.0.0.1:<port>`; every adb connection to it becomes one upgraded HTTPS
 * connection to the router, which splices it to the emulator's adbd. Every
 * Android tool then drives that serial like a phone on Wi-Fi.
 *
 * Only a credential's own tool-server leases (see `config.ts`), so every lease
 * here belongs to that one credential. Other tool-servers see a marker for
 * each serial and treat it as absent.
 *
 * A lease bills per started minute until it ends, so it never outlives its
 * use for long. It is kept alive by a heartbeat every
 * {@linkcode HEARTBEAT_INTERVAL_MS} while it is in use: a tool call naming its
 * serial is running, or ended less than {@linkcode CLOUD_ANDROID_IDLE_RELEASE_MS}
 * ago (`activity.ts` says which calls count). It is released:
 *
 * - once it has been idle that long (the same idle release an Argent Cloud
 *   iOS machine has),
 * - when the tool-server stops,
 * - when `boot-device` is asked with `force` for a fresh one, or finds the
 *   held one no longer answers over adb,
 * - when the access check a heartbeat runs (from a minute-long cache) is
 *   refused, and
 * - when the router has refused every adb tunnel for
 *   {@linkcode UNUSABLE_AFTER_MS}, so an emulator nobody can reach stops
 *   billing.
 *
 * A refused tunnel is never final on its own: a `401` renews the token, and a
 * `403` or `lease_not_found` asks the router about the lease at once.
 *
 * The release is sent to the router first and never waits for adb. Should
 * the tool-server die without stopping cleanly, the heartbeat stops and the
 * router ends the lease after its own idle timeout.
 *
 * Cancelling an acquire, by an abort, the boot timeout or a shutdown, aborts
 * the request itself: the router then drops the ask from its queue, or
 * unreserves the emulator it was assigning, and bills nothing. A grant whose
 * answer already arrived is released. One race remains: the router can commit
 * the lease just before it notices the request is gone, or a proxy in between
 * may not pass the disconnect on. That lease is unknown here, so it bills
 * until the router's idle timeout ends it (two minutes by default).
 *
 * Leases live in this process only. One acquired elsewhere (`sim-remote
 * android acquire`, the hosted viewer, another tool-server) is not adopted,
 * nor guessed from the tenant's lease list.
 */

/** The `udid` that `boot-device` takes to lease an emulator. */
export const CLOUD_ANDROID_DEVICE_ID = "argent-cloud:android";

export const CLOUD_ANDROID_IDLE_RELEASE_MS = 15 * 60_000;

/**
 * For notes shown only with a confirmed grant: a credential's tool-server is
 * joined only by a client with the same two variables, so a shell without
 * them sees no leased emulator.
 */
export const CLOUD_ANDROID_SHELL_HINT =
  "To drive it from a shell (`argent run`, `argent e2e run`), the user exports the same ARGENT_CLOUD_URL and ARGENT_CLOUD_API_KEY there; without them that shell's Argent does not see it.";
const HEARTBEAT_INTERVAL_MS = 30_000;
const RELEASE_TIMEOUT_MS = 4_000;
/** The tool-server's launcher kills it 6 s after asking it to stop. */
const SHUTDOWN_BUDGET_MS = 4_500;
const ATTACH_POLL_MS = 2_000;
const ADB_TIMEOUT_MS = 5_000;
/** The most one access check from a boot or a heartbeat may take. */
const ACCESS_BUDGET_MS = 8_000;
/** The access check `list-devices` waits for, at most once a minute. */
const LISTING_ACCESS_BUDGET_MS = 2_500;
/** Room left after an acquire's wait for the router to assign the emulator. */
const ACQUIRE_ANSWER_MARGIN_MS = 5_000;
/** An answer quicker than this did not wait in the queue; the next ask backs off. */
const QUICK_ANSWER_MS = 1_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 10_000;
/** Tunnels that may fail in a row before an attach gives up or new ones pause. */
const MAX_TUNNEL_FAILURES = 3;
const TUNNEL_COOLDOWN_MS = 10_000;
/** How long every tunnel may fail before the lease is released as unusable. */
const UNUSABLE_AFTER_MS = 60_000;
/** How long a held emulator may take to answer over adb before `boot-device` replaces it. */
const REUSE_CHECK_MS = 10_000;
/** How often `list-devices` disconnects serials whose tool-server is gone. */
const ORPHAN_SWEEP_MS = 30_000;

/** The adb calls a lease needs, swappable in tests. */
export interface CloudAndroidAdb {
  /** The adb public key the emulator is authorized for. */
  readPublicKey(): Promise<string>;
  connect(serial: string): Promise<void>;
  disconnect(serial: string): Promise<void>;
  /** The serial's state in `adb devices`, or null when it is not listed. */
  state(serial: string): Promise<string | null>;
  bootCompleted(serial: string): Promise<boolean>;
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
};

let adb: CloudAndroidAdb = defaultAdb;
const DEFAULT_TIMING = {
  heartbeatMs: HEARTBEAT_INTERVAL_MS,
  idleMs: CLOUD_ANDROID_IDLE_RELEASE_MS,
  cooldownMs: TUNNEL_COOLDOWN_MS,
  unusableMs: UNUSABLE_AFTER_MS,
};
let timing = DEFAULT_TIMING;

export function __setCloudAndroidAdbForTesting(replacement: CloudAndroidAdb | null): void {
  adb = replacement ?? defaultAdb;
}

export function __setCloudAndroidTimingForTesting(
  replacement: Partial<typeof DEFAULT_TIMING> | null
): void {
  timing = { ...DEFAULT_TIMING, ...replacement };
}

interface TunnelHealth {
  /** Tunnels the router upgraded over the lease's life. */
  opened: number;
  /** Failures since the last tunnel that opened. */
  failures: number;
  lastError: string | null;
  /** When the current run of failures began, or 0 while tunnels open. */
  failingSince: number;
  /** No tunnel is tried before this, after a run of failures. */
  pausedUntil: number;
  /** A check of the lease the last refusal asked for, while it runs. */
  checking: Promise<void> | null;
}

interface Lease {
  config: CloudAndroidConfig;
  configKey: string;
  /** Refreshed when the router refuses an expired one. */
  token: string;
  leaseId: string;
  instanceId: string;
  serial: string;
  server: net.Server;
  listening: boolean;
  listenerErrorReported: boolean;
  sockets: Set<net.Socket | Duplex>;
  timer: ReturnType<typeof setInterval> | null;
  ticking: boolean;
  lastActivityAt: number;
  inFlight: number;
  ended: boolean;
  /** The release under way, once the lease ends. */
  ending: Promise<void> | null;
  /** Why the lease ended, for an attach that was still waiting on it. */
  endReason: string | null;
  tunnel: TunnelHealth;
}

/** By adb serial. */
const leases = new Map<string, Lease>();
/** Serials of ended leases that adb may still list, with the lease that held each. */
const endedSerials = new Map<string, string>();
let lastOrphanSweep = 0;
const acquireLocks = new Map<string, Promise<unknown>>();
/** Granted leases not yet in {@linkcode leases}: listening for adb, or before. */
const starting = new Set<Lease>();

/** Set once the tool-server stops: nothing new is leased, and late grants go back. */
let closing = false;
let shutdown = new AbortController();
/** Releases of grants that arrived after their caller gave up, for the shutdown to wait on. */
const lateReleases = new Set<Promise<void>>();

export interface CloudAndroidEmulator {
  serial: string;
  instanceId: string;
  /** True when the emulator was already leased by this tool-server. */
  reused: boolean;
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

/** Only the key itself: the `user@host` comment adb writes after it stays on this host. */
function publicKeyBlob(line: string): string {
  return line.trim().split(/\s+/)[0] ?? "";
}

/** Why a tunnel failed, worded for the agent. */
function tunnelFailureMessage(err: unknown): string {
  if (err instanceof router.CloudRouterError) {
    // Not the router's JSON: something in front of it answered instead.
    const front =
      err.code === ""
        ? " The router's HTTPS front may not pass `Upgrade: radon-adb` through to it."
        : "";
    return `the router refused the adb tunnel with HTTP ${err.status}: ${err.message}.${front}`;
  }
  return `the adb tunnel to the router failed: ${describe(err)}.`;
}

function bridge(lease: Lease, local: net.Socket): void {
  local.on("error", () => local.destroy());
  if (lease.ended || Date.now() < lease.tunnel.pausedUntil) {
    local.destroy();
    return;
  }
  local.pause();
  lease.sockets.add(local);
  local.once("close", () => lease.sockets.delete(local));
  router.openAdbTunnel(lease.config, lease.token, lease.leaseId).then(
    (remote) => {
      lease.tunnel.opened++;
      lease.tunnel.failures = 0;
      lease.tunnel.failingSince = 0;
      lease.tunnel.pausedUntil = 0;
      if (lease.ended || local.destroyed) {
        remote.destroy();
        return;
      }
      lease.sockets.add(remote);
      remote.once("close", () => {
        lease.sockets.delete(remote);
        local.destroy();
      });
      remote.on("error", () => remote.destroy());
      local.once("close", () => remote.destroy());
      local.pipe(remote);
      remote.pipe(local);
      local.resume();
    },
    (err: unknown) => {
      local.destroy();
      tunnelFailed(lease, err);
    }
  );
}

/**
 * Books a refused tunnel. A run of failures pauses new tunnels for a while;
 * one the router explains (an expired token, a refused grant, a lease it does
 * not know) has the lease checked at once, and a run that lasts
 * {@linkcode UNUSABLE_AFTER_MS} ends the lease.
 */
function tunnelFailed(lease: Lease, err: unknown): void {
  const health = lease.tunnel;
  const message = tunnelFailureMessage(err);
  if (message !== health.lastError) log(`${lease.instanceId}: ${message}`);
  health.lastError = message;
  health.failures++;
  health.failingSince ||= Date.now();
  if (health.failures >= MAX_TUNNEL_FAILURES) {
    health.pausedUntil = Date.now() + timing.cooldownMs;
  }
  if (lease.ended) return;
  if (
    health.opened > 0 &&
    health.failures >= MAX_TUNNEL_FAILURES &&
    Date.now() - health.failingSince >= timing.unusableMs
  ) {
    void endLease(lease, `the router refused every adb tunnel for a minute: ${message}`, true);
    return;
  }
  if (
    err instanceof router.CloudRouterError &&
    (err.status === 401 || err.status === 403 || err.code === "lease_not_found")
  ) {
    void checkLease(lease, err.status === 401 ? "renew" : "verify");
  }
}

/**
 * Asks the router about a lease a tunnel refusal cast doubt on: renews the
 * token after a `401`, and otherwise checks the grant and the lease itself.
 * Ends the lease only on a definite answer; an outage keeps it. Unpauses the
 * tunnels when the lease is fine, so adb's next dial gets through.
 */
function checkLease(lease: Lease, kind: "renew" | "verify"): Promise<void> {
  lease.tunnel.checking ??= (async () => {
    if (kind === "renew") forgetCloudAndroidAccess(lease.config);
    const access = await cloudAndroidAccess({ config: lease.config, fresh: kind === "renew" });
    if (lease.ended) return;
    if (!access.granted && access.denied) {
      await endLease(lease, "the API key no longer has Android access", true);
      return;
    }
    if (access.granted) lease.token = access.token;
    try {
      await router.heartbeat(lease.config, lease.token, lease.leaseId);
    } catch (err) {
      if (err instanceof router.CloudRouterError && err.code === "lease_not_found") {
        await endLease(lease, "the router no longer holds the lease", false);
      }
      return;
    }
    lease.tunnel.pausedUntil = 0;
  })().finally(() => {
    lease.tunnel.checking = null;
  });
  return lease.tunnel.checking;
}

function listen(lease: Lease): Promise<number> {
  return new Promise((resolve, reject) => {
    // Kept for the lease's life: a failed accept (EMFILE) must not become an
    // uncaught exception.
    lease.server.on("error", (err) => {
      if (!lease.listening) return reject(err);
      if (lease.listenerErrorReported) return;
      lease.listenerErrorReported = true;
      log(`adb listener for ${lease.instanceId} failed: ${describe(err)}`);
    });
    lease.server.listen(0, "127.0.0.1", () => {
      lease.listening = true;
      const address = lease.server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("the adb tunnel got no local port"));
    });
  });
}

/**
 * Ends a lease: the router is told first, and adb is cleaned up beside it
 * without holding the release up. The serial's marker stays until adb no
 * longer lists it, so other tool-servers keep hiding the dead row. Idempotent;
 * resolves once the release was sent or gave up.
 */
function endLease(lease: Lease, reason: string, releaseOnRouter: boolean): Promise<void> {
  if (lease.ending) return lease.ending;
  lease.ended = true;
  lease.endReason = reason;
  starting.delete(lease);
  if (lease.timer) clearInterval(lease.timer);
  if (leases.get(lease.serial) === lease) leases.delete(lease.serial);
  for (const socket of lease.sockets) socket.destroy();
  lease.server.close();
  if (lease.serial) {
    const { serial, leaseId } = lease;
    endedSerials.set(serial, leaseId);
    void adb
      .disconnect(serial)
      .catch(() => {})
      .then(() => adb.state(serial))
      .then((state) => {
        if (state === null) forgetEndedSerial(serial, leaseId);
      })
      .catch(() => {});
  }
  const release = releaseOnRouter
    ? router
        .release(lease.config, lease.token, lease.leaseId, { timeoutMs: RELEASE_TIMEOUT_MS })
        .catch((err: unknown) => {
          if (err instanceof router.CloudRouterError && err.code === "lease_not_found") return;
          log(
            `could not release ${lease.instanceId}; the router ends it after its idle timeout: ${describe(err)}`
          );
        })
    : Promise.resolve();
  lease.ending = release.then(() =>
    log(`${lease.instanceId} (${lease.serial || "not connected"}) ended: ${reason}`)
  );
  return lease.ending;
}

/** Drops an ended serial once adb no longer lists it, unless a new lease took it since. */
function forgetEndedSerial(serial: string, leaseId: string): void {
  if (endedSerials.get(serial) !== leaseId) return;
  endedSerials.delete(serial);
  if (!leases.has(serial)) unregisterCloudAndroidSerial(serial, leaseId);
}

/** Hands back a lease whose grant arrived after its caller gave up. */
function releaseLateGrant(
  config: CloudAndroidConfig,
  token: string,
  grant: { leaseId: string; instanceId: string }
): void {
  log(`releasing ${grant.instanceId}: it was granted after the request was given up`);
  const release = router
    .release(config, token, grant.leaseId, { timeoutMs: RELEASE_TIMEOUT_MS })
    .catch(() => {});
  lateReleases.add(release);
  void release.finally(() => lateReleases.delete(release));
}

async function tick(lease: Lease): Promise<void> {
  if (lease.ended || lease.ticking) return;
  lease.ticking = true;
  try {
    if (lease.inFlight === 0 && Date.now() - lease.lastActivityAt >= timing.idleMs) {
      await endLease(lease, "idle", true);
      return;
    }
    // Answered from a minute-long cache. An unknown answer keeps the lease:
    // an outage must not take an emulator away mid-task.
    const access = await cloudAndroidAccess({ config: lease.config });
    if (lease.ended) return;
    if (!access.granted && access.denied) {
      await endLease(lease, "the API key no longer has Android access", true);
      return;
    }
    if (access.granted) lease.token = access.token;
    try {
      await router.heartbeat(lease.config, lease.token, lease.leaseId);
    } catch (err) {
      if (err instanceof router.CloudRouterError && err.code === "lease_not_found") {
        await endLease(lease, "the router no longer holds the lease", false);
        return;
      }
      if (err instanceof router.CloudRouterError && err.status === 401) {
        forgetCloudAndroidAccess(lease.config);
        const again = await cloudAndroidAccess({ config: lease.config, fresh: true });
        if (!again.granted && again.denied) {
          await endLease(lease, "the API key no longer has Android access", true);
          return;
        }
        if (again.granted) lease.token = again.token;
        return;
      }
      log(`heartbeat for ${lease.instanceId} failed: ${describe(err)}`);
      return;
    }
    // adb drops a network device whose connection broke and does not dial it
    // again by itself; one it still lists as offline it reports as "already
    // connected", so that one is disconnected first.
    const state = await adb.state(lease.serial).catch(() => null);
    if (state === "device" || lease.ended) return;
    if (state !== null) await adb.disconnect(lease.serial).catch(() => {});
    await adb.connect(lease.serial).catch(() => {});
  } finally {
    lease.ticking = false;
  }
}

/** Waits `ms`, at most until `deadline`, and rejects as soon as `signal` aborts. */
async function pause(ms: number, deadline: number, signal: AbortSignal): Promise<void> {
  const wait = Math.min(ms, deadline - Date.now());
  if (wait > 0) await delay(wait, undefined, { signal });
}

/** Rejects with the abort reason, or the deadline, whichever comes first. */
function giveUp(signal: AbortSignal, deadline: number): { promise: Promise<never>; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
    if (Number.isFinite(deadline)) {
      timer = setTimeout(
        () => reject(new DeadlinePassed("deadline")),
        Math.max(0, deadline - Date.now())
      );
    }
  });
  promise.catch(() => {});
  return {
    promise,
    stop() {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

/** The deadline passed while a step was still waiting. */
class DeadlinePassed extends Error {}

async function attach(lease: Lease, deadline: number, signal: AbortSignal): Promise<void> {
  const { serial, tunnel } = lease;
  const tunnelGaveUp = () => tunnel.opened === 0 && tunnel.failures >= MAX_TUNNEL_FAILURES;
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
    // A refusal the router explains is checked first: it may end the lease.
    if (tunnel.checking) await untilAborted(tunnel.checking, signal);
    if (lease.ended) throw ended();
    if (tunnelGaveUp()) {
      throw connectFailed(
        `The Argent Cloud Android emulator could not be reached over adb: ${tunnel.lastError}`,
        "cloud_android_adb_tunnel",
        "network"
      );
    }
    await adb.connect(serial).catch(() => {});
    const state = await adb.state(serial).catch(() => null);
    if (state === "device") break;
    if (state === "unauthorized") {
      throw connectFailed(
        `${serial} refused this host's adb key. Argent authorized ~/.android/adbkey.pub; check that adb uses that key.`,
        "cloud_android_adb_unauthorized",
        "unknown"
      );
    }
    if (Date.now() + ATTACH_POLL_MS > deadline) {
      throw connectFailed(
        `The Argent Cloud Android emulator did not come online over adb at ${serial} within the boot timeout${
          tunnel.lastError ? `; ${tunnel.lastError}` : "."
        }`,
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

function noEmulator(waiting: router.AcquireAnswer | null, waitedMs: number): FailureError {
  const limit = waiting?.kind === "waiting" ? waiting.instanceLimit : null;
  return cloudFailure(
    limit !== null
      ? `This account already holds the ${limit} Android emulator${
          limit === 1 ? "" : "s"
        } its plan allows at once. Release one, then call boot-device again.`
      : `No Argent Cloud Android emulator became free within ${Math.round(waitedMs / 1000)} s. Call boot-device again later.`,
    FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR,
    "cloud_android_queue",
    "timeout"
  );
}

/**
 * Asks the router's queue until it grants an emulator, the deadline passes
 * or `signal` aborts. Either ends the request itself, so the router drops the
 * ask (see the header); a grant whose answer arrived anyway is released.
 */
async function queue(
  config: CloudAndroidConfig,
  initialToken: string,
  adbPubkey: string,
  deadline: number,
  signal: AbortSignal
): Promise<{ leaseId: string; instanceId: string; token: string }> {
  const started = Date.now();
  let token = initialToken;
  let loggedInAgain = false;
  let ticket: string | null = null;
  let waiting: router.AcquireAnswer | null = null;
  let backoff = BACKOFF_START_MS;
  for (;;) {
    signal.throwIfAborted();
    const left = deadline - Date.now();
    // Not even the router's answer to an ask without a wait fits any more.
    if (left < QUICK_ANSWER_MS) throw noEmulator(waiting, Date.now() - started);
    const waitSecs = Math.max(0, Math.floor((left - ACQUIRE_ANSWER_MARGIN_MS) / 1000));
    const outOfTime = AbortSignal.timeout(left);
    const askSignal = AbortSignal.any([signal, outOfTime]);
    const askedAt = Date.now();
    let answer: router.AcquireAnswer;
    try {
      answer = await router.acquire(config, token, { adbPubkey, waitSecs, ticket }, askSignal);
    } catch (err) {
      signal.throwIfAborted();
      if (outOfTime.aborted) throw noEmulator(waiting, Date.now() - started);
      if (err instanceof router.CloudRouterError && err.status === 401 && !loggedInAgain) {
        loggedInAgain = true;
        forgetCloudAndroidAccess(config);
        const again = await cloudAndroidAccess({
          config,
          fresh: true,
          budgetMs: Math.min(ACCESS_BUDGET_MS, Math.max(0, deadline - Date.now())),
        });
        if (again.granted) {
          token = again.token;
          continue;
        }
        if (again.denied) throw accessDenied();
        throw unreachable("renew the session");
      }
      if (
        err instanceof router.CloudRouterError &&
        (err.code === "android_access_not_enabled" || err.status === 403 || err.status === 401)
      ) {
        forgetCloudAndroidAccess(config);
        throw accessDenied();
      }
      throw cloudFailure(
        `Argent Cloud could not lease an Android emulator: ${describe(err)}`,
        FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
        "cloud_android_acquire",
        "network"
      );
    }
    if (answer.kind === "acquired") {
      if (signal.aborted || closing) {
        releaseLateGrant(config, token, answer);
        signal.throwIfAborted();
        throw shutdown.signal.reason as Error;
      }
      return { leaseId: answer.leaseId, instanceId: answer.instanceId, token };
    }
    ticket = answer.ticket;
    waiting = answer;
    // A router that answers without holding the ask (a plan at its limit, say)
    // would otherwise be asked again at once, for the whole boot timeout.
    if (Date.now() - askedAt < QUICK_ANSWER_MS) {
      await pause(backoff, deadline, signal);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    } else {
      backoff = BACKOFF_START_MS;
    }
  }
}

/** The caller's signal, ended early by a tool-server shutdown. */
function withShutdown(signal: AbortSignal | undefined): AbortSignal {
  return signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
}

/** Rejects when `signal` aborts, leaving `work` to finish on its own. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // A rejection after the caller gave up has nobody to report to.
  work.catch(() => {});
  const stop = giveUp(signal, Number.POSITIVE_INFINITY);
  try {
    return await Promise.race([work, stop.promise]);
  } finally {
    stop.stop();
  }
}

function reuse(lease: Lease): CloudAndroidEmulator {
  lease.lastActivityAt = Date.now();
  return { serial: lease.serial, instanceId: lease.instanceId, reused: true };
}

/**
 * Whether a held emulator still answers over adb, dialing it again when adb
 * lost it. Waits at most {@linkcode REUSE_CHECK_MS}. A lease that ends while it
 * waits is not usable.
 */
async function answers(lease: Lease, signal: AbortSignal): Promise<boolean> {
  const until = Date.now() + REUSE_CHECK_MS;
  for (;;) {
    if (lease.ended) return false;
    if (lease.tunnel.checking) await untilAborted(lease.tunnel.checking, signal);
    if (lease.ended) return false;
    const state = await adb.state(lease.serial).catch(() => null);
    if (state === "device") return true;
    if (Date.now() + ATTACH_POLL_MS > until) return false;
    lease.tunnel.pausedUntil = 0;
    if (state !== null) await adb.disconnect(lease.serial).catch(() => {});
    await adb.connect(lease.serial).catch(() => {});
    await pause(ATTACH_POLL_MS, until, signal);
  }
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
}): Promise<CloudAndroidEmulator | null> {
  const config = cloudAndroidConfig();
  if (!config || closing) return null;
  const deadline = Date.now() + options.timeoutMs;
  // The boot timeout ends every wait below like a cancellation does: the
  // access check, the lock, the queue and the attach. Work it leaves behind
  // (a lock still held by an earlier boot, say) never runs for this call.
  const timeout = AbortSignal.timeout(Math.max(0, options.timeoutMs));
  const signal = AbortSignal.any([withShutdown(options.signal), timeout]);
  try {
    return await leaseWithin(config, deadline, signal, timeout, options.force ?? false);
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
  force: boolean
): Promise<CloudAndroidEmulator | null> {
  const budget = () => Math.min(ACCESS_BUDGET_MS, Math.max(0, deadline - Date.now()));
  let access: Awaited<ReturnType<typeof cloudAndroidAccess>>;
  try {
    access = await untilAborted(cloudAndroidAccess({ config, budgetMs: budget() }), signal);
    if (!access.granted && !access.denied) {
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
  const held = leasesOf(config)[0];
  if (!access.granted) {
    if (access.denied || !held) return null;
    if (force) throw unreachable("lease a fresh emulator");
    if (await answers(held, signal)) return reuse(held);
    throw unreachable("check the leased emulator, which does not answer over adb");
  }
  const granted = access;
  const key = cloudAndroidConfigKey(config);
  return untilAborted(
    withKeyedLock(acquireLocks, key, async () => {
      signal.throwIfAborted();
      let existing: Lease | undefined = leasesOf(config)[0];
      if (existing && !force) {
        if (await answers(existing, signal)) return reuse(existing);
        // Billed and unreachable: hand it back and lease a working one.
        signal.throwIfAborted();
        await endLease(existing, "it no longer answered over adb", true);
        existing = undefined;
      }
      // Another session's call may be driving it right now.
      if (existing && existing.inFlight > 0) throw inUse(existing);

      assertLocalAdbServer();
      let adbPubkey: string;
      try {
        adbPubkey = publicKeyBlob(await adb.readPublicKey());
        if (!adbPubkey) throw new Error("empty key");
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
      if (existing) await endLease(existing, "replaced by a fresh lease", true);

      const acquired = await queue(config, granted.token, adbPubkey, deadline, signal);
      const lease: Lease = {
        config,
        configKey: key,
        token: acquired.token,
        leaseId: acquired.leaseId,
        instanceId: acquired.instanceId,
        serial: "",
        server: net.createServer(),
        listening: false,
        listenerErrorReported: false,
        sockets: new Set(),
        timer: null,
        ticking: false,
        lastActivityAt: Date.now(),
        inFlight: 0,
        ended: false,
        ending: null,
        endReason: null,
        tunnel: {
          opened: 0,
          failures: 0,
          lastError: null,
          failingSince: 0,
          pausedUntil: 0,
          checking: null,
        },
      };
      lease.server.on("connection", (socket) => bridge(lease, socket));
      starting.add(lease);
      try {
        signal.throwIfAborted();
        lease.serial = `127.0.0.1:${await listen(lease)}`;
        signal.throwIfAborted();
        registerCloudAndroidSerial(lease.serial, lease.leaseId);
        endedSerials.delete(lease.serial);
        leases.set(lease.serial, lease);
        starting.delete(lease);
        lease.timer = setInterval(() => void tick(lease), timing.heartbeatMs);
        lease.timer.unref?.();
        log(`leased ${lease.instanceId} at ${lease.serial}`);
        await attach(lease, deadline, signal);
      } catch (err) {
        // Not awaited: a cancelled call answers at once, and the release goes out beside it.
        void endLease(
          lease,
          signal.aborted ? "the call was cancelled" : "it could not be connected",
          true
        );
        throw err;
      }
      lease.lastActivityAt = Date.now();
      return { serial: lease.serial, instanceId: lease.instanceId, reused: false };
    }),
    signal
  );
}

/** The caller's emulators, for `list-devices`. */
export function cloudAndroidLeases(): Array<{ serial: string; instanceId: string }> {
  return leasesOf(cloudAndroidConfig()).map((lease) => ({
    serial: lease.serial,
    instanceId: lease.instanceId,
  }));
}

/**
 * What `list-devices` may show the caller: its leased emulators, and whether
 * to offer leasing one. Both need a grant confirmed within the last minute;
 * when the router cannot be asked, a held emulator stays unlabeled and nothing
 * is offered. (`boot-device` still hands the caller its own held emulator.)
 * The access check waits at most `LISTING_ACCESS_BUDGET_MS`, also when it
 * joins a slower check another call started.
 */
export async function cloudAndroidListing(): Promise<{
  offer: boolean;
  held: Map<string, string>;
}> {
  const config = cloudAndroidConfig();
  if (!config) return { offer: false, held: new Map() };
  // The check itself runs to its normal budget and caches what it learns; the
  // listing waits for it only so long, and answers "unknown" meanwhile.
  const access = await cloudAndroidAccess({ config, waitMs: LISTING_ACCESS_BUDGET_MS });
  if (!access.granted) return { offer: false, held: new Map() };
  const mine = new Map(leasesOf(config).map((lease) => [lease.serial, lease.instanceId]));
  return { offer: mine.size === 0, held: mine };
}

/** Whether `serial` is an emulator this tool-server leased. */
export function isCloudAndroidSerial(serial: string): boolean {
  return leases.has(serial) || endedSerials.has(serial);
}

/** Whether this tool-server holds any lease, for any caller. */
export function hasHeldLease(): boolean {
  return leases.size > 0;
}

/**
 * Marks a tool call against `deviceId` as running, so the lease neither idles
 * out under it nor right after it. Returns the call's end. A no-op for any
 * device that is not one of the caller's leased emulators.
 */
export function noteCloudAndroidCall(deviceId: string | null | undefined): () => void {
  const lease = deviceId ? leases.get(deviceId) : undefined;
  if (!lease) return () => {};
  lease.inFlight++;
  lease.lastActivityAt = Date.now();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    lease.inFlight--;
    lease.lastActivityAt = Date.now();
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
    void disconnectOrphanedCloudSerial(serial)
      .catch(() => {})
      .finally(() => forgetOrphanedCloudAndroidSerial(serial));
  }
}

/**
 * Releases every lease, for the tool-server's shutdown, and makes sure none is
 * granted behind it: acquires under way are cancelled and a grant that comes
 * back later is released. Waits at most `SHUTDOWN_BUDGET_MS`, and never for adb.
 */
export async function releaseCloudAndroidLeases(): Promise<void> {
  closing = true;
  shutdown.abort(new Error("the tool server is stopping"));
  const work = Promise.all([
    ...[...leases.values(), ...starting].map((lease) =>
      endLease(lease, "the tool server stopped", true)
    ),
    ...lateReleases,
  ]).then(() => {});
  await Promise.race([work, delay(SHUTDOWN_BUDGET_MS, undefined, { ref: false })]);
}

/** Lets a test start over after {@linkcode releaseCloudAndroidLeases}. */
export function __reopenCloudAndroidForTesting(): void {
  closing = false;
  shutdown = new AbortController();
  lastOrphanSweep = 0;
}
