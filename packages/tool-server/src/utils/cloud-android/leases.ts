import * as net from "node:net";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import { runAdb } from "../adb";
import { adbServerAddress } from "../adb-server";
import { withKeyedLock } from "../keyed-lock";
import { cloudAndroidAccess, forgetCloudAndroidAccess } from "./access";
import type { CloudAndroidConfig } from "./config";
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
 * A lease bills per started minute until it ends, so it never outlives its
 * use for long. It is kept alive by a heartbeat while tool calls name its
 * serial, and released:
 *
 * - {@linkcode CLOUD_ANDROID_IDLE_RELEASE_MS} after the last call that named it
 *   ended (the same idle release an Argent Cloud iOS machine has),
 * - when the tool-server stops, and
 * - when `boot-device` is asked with `force` for a fresh one.
 *
 * - when the router refuses the API key's Android grant, which every
 *   heartbeat re-checks through `access.ts`.
 *
 * Should the tool-server die without stopping cleanly, the heartbeat stops
 * and the router ends the lease after its own idle timeout.
 *
 * adb keeps listing a network device it could not disconnect, offline, until
 * its server restarts. Ended serials are remembered so `list-devices` can
 * hide such a row and disconnect it again; see
 * {@linkcode endedCloudAndroidSerials}.
 *
 * Leases live in this process only. One acquired elsewhere (`sim-remote
 * android acquire`, the hosted viewer, another tool-server) is not adopted.
 */

/** The `udid` that `boot-device` takes to lease an emulator. */
export const CLOUD_ANDROID_DEVICE_ID = "argent-cloud:android";

export const CLOUD_ANDROID_IDLE_RELEASE_MS = 15 * 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const RELEASE_TIMEOUT_MS = 5_000;
/** adb's own wait for a device answers within a few seconds; boot is the long part. */
const ATTACH_MIN_BUDGET_MS = 180_000;
const ATTACH_POLL_MS = 2_000;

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
    const read = () => readFile(path, "utf8").then((key) => key.trim());
    try {
      return await read();
    } catch {
      // adb creates its key pair when its server first starts.
      await runAdb(["start-server"], { timeoutMs: 15_000 }).catch(() => {});
      return read();
    }
  },
  async connect(serial) {
    await runAdb(["connect", serial], { timeoutMs: 10_000 });
  },
  async disconnect(serial) {
    await runAdb(["disconnect", serial], { timeoutMs: 10_000 });
  },
  async state(serial) {
    const { stdout } = await runAdb(["devices"], { timeoutMs: 10_000 });
    for (const line of stdout.split("\n")) {
      const [listed, state] = line.trim().split(/\s+/);
      if (listed === serial) return state ?? null;
    }
    return null;
  },
  async bootCompleted(serial) {
    const { stdout } = await runAdb(["-s", serial, "shell", "getprop", "sys.boot_completed"], {
      timeoutMs: 5_000,
    });
    return stdout.trim() === "1";
  },
};

let adb: CloudAndroidAdb = defaultAdb;
let timing = { heartbeatMs: HEARTBEAT_INTERVAL_MS, idleMs: CLOUD_ANDROID_IDLE_RELEASE_MS };

export function __setCloudAndroidAdbForTesting(replacement: CloudAndroidAdb | null): void {
  adb = replacement ?? defaultAdb;
}

export function __setCloudAndroidTimingForTesting(
  replacement: { heartbeatMs: number; idleMs: number } | null
): void {
  timing = replacement ?? {
    heartbeatMs: HEARTBEAT_INTERVAL_MS,
    idleMs: CLOUD_ANDROID_IDLE_RELEASE_MS,
  };
}

interface Lease {
  config: CloudAndroidConfig;
  /** Refreshed when the router refuses an expired one. */
  token: string;
  leaseId: string;
  instanceId: string;
  serial: string;
  server: net.Server;
  sockets: Set<net.Socket | import("node:stream").Duplex>;
  timer: ReturnType<typeof setInterval> | null;
  ticking: boolean;
  lastActivityAt: number;
  inFlight: number;
  ended: boolean;
  tunnelErrorReported: boolean;
}

/** By adb serial. */
const leases = new Map<string, Lease>();
/** Serials of ended leases that adb may still list. */
const endedSerials = new Set<string>();
const acquireLocks = new Map<string, Promise<unknown>>();

export interface CloudAndroidEmulator {
  serial: string;
  instanceId: string;
  /** True when the emulator was already leased by this tool-server. */
  reused: boolean;
}

function cloudFailure(
  message: string,
  error_code: FailureCode,
  failure_stage: string,
  error_kind: "network" | "not_found" | "timeout" | "unknown" | "unsupported" | "dependency_missing"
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

function bridge(lease: Lease, local: net.Socket): void {
  local.pause();
  lease.sockets.add(local);
  local.once("close", () => lease.sockets.delete(local));
  local.on("error", () => local.destroy());
  router.openAdbTunnel(lease.config, lease.token, lease.leaseId).then(
    (remote) => {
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
      if (!lease.tunnelErrorReported) {
        lease.tunnelErrorReported = true;
        log(
          `adb tunnel to ${lease.instanceId} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      local.destroy();
    }
  );
}

function listen(lease: Lease): Promise<number> {
  return new Promise((resolve, reject) => {
    lease.server.once("error", reject);
    lease.server.listen(0, "127.0.0.1", () => {
      lease.server.off("error", reject);
      const address = lease.server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("the adb tunnel got no local port"));
    });
  });
}

async function endLease(lease: Lease, reason: string, releaseOnRouter: boolean): Promise<void> {
  if (lease.ended) return;
  lease.ended = true;
  if (lease.timer) clearInterval(lease.timer);
  if (leases.get(lease.serial) === lease) leases.delete(lease.serial);
  for (const socket of lease.sockets) socket.destroy();
  lease.server.close();
  if (lease.serial) {
    endedSerials.add(lease.serial);
    await adb.disconnect(lease.serial).catch(() => {});
  }
  if (releaseOnRouter) {
    await router
      .release(lease.config, lease.token, lease.leaseId, { timeoutMs: RELEASE_TIMEOUT_MS })
      .catch((err: unknown) => {
        if (err instanceof router.CloudRouterError && err.code === "lease_not_found") return;
        log(
          `could not release ${lease.instanceId}; the router ends it after its idle timeout: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      });
  }
  log(`${lease.instanceId} (${lease.serial || "not connected"}) ended: ${reason}`);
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
    const access = await cloudAndroidAccess();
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
        forgetCloudAndroidAccess();
        const again = await cloudAndroidAccess({ fresh: true });
        if (!again.granted && again.denied) {
          await endLease(lease, "the API key no longer has Android access", true);
          return;
        }
        if (again.granted) lease.token = again.token;
        return;
      }
      log(
        `heartbeat for ${lease.instanceId} failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }
    // adb drops a network device whose connection broke and does not dial it
    // again by itself. Idempotent while it is attached.
    await adb.connect(lease.serial).catch(() => {});
  } finally {
    lease.ticking = false;
  }
}

async function attach(serial: string, deadline: number, signal?: AbortSignal): Promise<void> {
  for (;;) {
    await adb.connect(serial).catch(() => {});
    const state = await adb.state(serial).catch(() => null);
    if (state === "device") break;
    if (state === "unauthorized") {
      throw cloudFailure(
        `${serial} refused this host's adb key. Argent authorized ~/.android/adbkey.pub; check that adb uses that key.`,
        FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED,
        "cloud_android_adb_unauthorized",
        "unknown"
      );
    }
    if (Date.now() >= deadline) {
      throw cloudFailure(
        `The Argent Cloud Android emulator did not come online over adb at ${serial}.`,
        FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED,
        "cloud_android_adb_connect",
        "timeout"
      );
    }
    await delay(ATTACH_POLL_MS, undefined, { signal });
  }
  for (;;) {
    if (await adb.bootCompleted(serial).catch(() => false)) return;
    if (Date.now() >= deadline) {
      throw cloudFailure(
        `The Argent Cloud Android emulator at ${serial} did not finish booting.`,
        FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED,
        "cloud_android_boot_completed",
        "timeout"
      );
    }
    await delay(ATTACH_POLL_MS, undefined, { signal });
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

/**
 * Leases a freshly wiped emulator and connects adb to it, or returns the one
 * this tool-server already holds unless `force` asks for a fresh one.
 *
 * Resolves to `null` when Argent Cloud Android is not granted here (see
 * `access.ts`), so the caller answers exactly as it would without this
 * integration.
 */
export async function leaseCloudAndroidEmulator(options: {
  force?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CloudAndroidEmulator | null> {
  const access = await cloudAndroidAccess();
  if (!access.granted) return null;
  return withKeyedLock(acquireLocks, "acquire", async () => {
    const existing = leases.values().next().value;
    if (existing && !options.force) {
      existing.lastActivityAt = Date.now();
      return { serial: existing.serial, instanceId: existing.instanceId, reused: true };
    }
    if (existing) await endLease(existing, "replaced by a fresh lease", true);

    assertLocalAdbServer();
    let adbPubkey: string;
    try {
      adbPubkey = await adb.readPublicKey();
    } catch {
      throw cloudFailure(
        `adb has no public key at ${adbKeyPath()}. Run \`adb start-server\` once to create it.`,
        FAILURE_CODES.CLOUD_ANDROID_ADB_KEY_MISSING,
        "cloud_android_adb_key",
        "dependency_missing"
      );
    }

    const { config } = access;
    let token = access.token;
    let loggedInAgain = false;
    let ticket: string | null = null;
    const started = Date.now();
    const deadline = started + options.timeoutMs;
    let acquired: { leaseId: string; instanceId: string };
    for (;;) {
      options.signal?.throwIfAborted();
      const leftSecs = Math.max(0, (deadline - Date.now()) / 1000);
      let answer: router.AcquireAnswer;
      try {
        answer = await router.acquire(config, token, { adbPubkey, waitSecs: leftSecs, ticket });
      } catch (err) {
        if (err instanceof router.CloudRouterError && err.status === 401 && !loggedInAgain) {
          loggedInAgain = true;
          forgetCloudAndroidAccess();
          const again = await cloudAndroidAccess({ fresh: true });
          if (!again.granted) throw accessDenied();
          token = again.token;
          continue;
        }
        if (
          err instanceof router.CloudRouterError &&
          (err.code === "android_access_not_enabled" || err.status === 403 || err.status === 401)
        ) {
          forgetCloudAndroidAccess();
          throw accessDenied();
        }
        throw cloudFailure(
          `Argent Cloud could not lease an Android emulator: ${err instanceof Error ? err.message : String(err)}`,
          FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
          "cloud_android_acquire",
          "network"
        );
      }
      if (answer.kind === "acquired") {
        acquired = answer;
        break;
      }
      ticket = answer.ticket;
      if (Date.now() >= deadline) {
        const waited = Math.round((Date.now() - started) / 1000);
        throw cloudFailure(
          answer.instanceLimit !== null
            ? `This account already holds the ${answer.instanceLimit} Android emulator${
                answer.instanceLimit === 1 ? "" : "s"
              } its plan allows at once. Release one, then call boot-device again.`
            : `No Argent Cloud Android emulator became free within ${waited} s. Call boot-device again later.`,
          FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR,
          "cloud_android_queue",
          "timeout"
        );
      }
    }

    const lease: Lease = {
      config,
      token,
      leaseId: acquired.leaseId,
      instanceId: acquired.instanceId,
      serial: "",
      server: net.createServer(),
      sockets: new Set(),
      timer: null,
      ticking: false,
      lastActivityAt: Date.now(),
      inFlight: 0,
      ended: false,
      tunnelErrorReported: false,
    };
    lease.server.on("connection", (socket) => bridge(lease, socket));
    try {
      lease.serial = `127.0.0.1:${await listen(lease)}`;
      endedSerials.delete(lease.serial);
      leases.set(lease.serial, lease);
      lease.timer = setInterval(() => void tick(lease), timing.heartbeatMs);
      lease.timer.unref?.();
      log(`leased ${lease.instanceId} at ${lease.serial}`);
      await attach(
        lease.serial,
        Math.max(deadline, Date.now() + ATTACH_MIN_BUDGET_MS),
        options.signal
      );
    } catch (err) {
      await endLease(lease, "it could not be connected", true);
      throw err;
    }
    lease.lastActivityAt = Date.now();
    return { serial: lease.serial, instanceId: lease.instanceId, reused: false };
  });
}

/** The emulators this tool-server holds, for `list-devices`. */
export function cloudAndroidLeases(): Array<{ serial: string; instanceId: string }> {
  return [...leases.values()].map((lease) => ({
    serial: lease.serial,
    instanceId: lease.instanceId,
  }));
}

/**
 * Marks a tool call against `deviceId` as running, so the lease neither idles
 * out under it nor right after it. Returns the call's end. A no-op for any
 * device that is not a leased emulator.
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
  for (const serial of endedSerials) {
    if (!listedSet.has(serial)) {
      endedSerials.delete(serial);
      continue;
    }
    hidden.add(serial);
    void adb.disconnect(serial).catch(() => {});
  }
  return hidden;
}

/** Releases every lease, for the tool-server's shutdown. */
export async function releaseCloudAndroidLeases(): Promise<void> {
  await Promise.all(
    [...leases.values()].map((lease) => endLease(lease, "the tool server stopped", true))
  );
}
