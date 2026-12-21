import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { isProcessAlive } from "@argent/device-providers";
import { argentHomeDir } from "@argent/configuration-core";
import { withKeyedLock } from "../keyed-lock";
import {
  refreshCloudAndroidSerial,
  registerCloudAndroidSerial,
  unregisterCloudAndroidSerial,
} from "../cloud-android/config";
import { RemoteAdbCloudError, type RemoteAdbCloud, type RemoteAdbInstance } from "./adapter";
import { REMOTE_ADB_CLOUDS } from "./clouds";
import {
  answersOverAdb,
  assertLocalAdbServer,
  attachOverAdb,
  defaultRemoteAdb,
  remoteAdbFailure,
  untilAborted,
  type RemoteAdb,
  type RemoteAdbFailures,
} from "./connection";

/**
 * Devices this tool-server started on a remote-adb cloud
 * ({@linkcode RemoteAdbCloud}), by adb serial.
 *
 * `boot-device` with `<cloud id>:<target>` starts a device, opens its adb
 * endpoint, connects adb, and waits for the boot. The serial gets the same
 * marker as an Argent Cloud emulator, so every other tool-server of this OS
 * account treats it as absent.
 *
 * Each session gets its own device: a session never reuses or replaces one
 * that another session booted. A boot that its caller cancels still runs, and
 * the session's next `boot-device` for the same target gets its device;
 * `release-device` from the session cancels it.
 *
 * Argent stops a device:
 *
 * - when the session that booted it, or released its claim, calls
 *   `release-device`,
 * - after {@linkcode IDLE_STOP_MS} without a tool call that names it,
 * - when `boot-device` with `force` replaces it, or finds it no longer
 *   answering over adb, and
 * - when the tool-server stops.
 *
 * A device the cloud stopped on its own is noticed by the next status check.
 * One a crashed tool-server left running is stopped by the next tool-server
 * of the same host and Argent home that boots a device on that cloud. One
 * whose start answer failed or came too late is stopped by the next boot on
 * that cloud, or when the tool-server stops.
 */

const STATUS_INTERVAL_MS = 30_000;
const IDLE_STOP_MS = 15 * 60_000;
/** The tool-server's launcher kills it 6 s after asking it to stop. */
const SHUTDOWN_BUDGET_MS = 4_500;
const END_REASON_KEPT_MS = 60 * 60_000;
const RELEASED_REASON = "released with release-device";

export const REMOTE_ADB_IDLE_NOTE =
  "Argent stops it on release-device, after 15 minutes without a tool call that names it, when boot-device with force replaces it, " +
  "and when the tool server stops. The cloud bills it until then.";

interface Lease {
  cloud: RemoteAdbCloud;
  target: string;
  instance: RemoteAdbInstance;
  serial: string;
  /** The session that last booted or reused it. */
  session: string | undefined;
  /** When Argent asked the cloud to start it. */
  startedAt: number;
  inFlight: number;
  lastUsed: number;
  /** Released while a call was in flight: stopped when the last call ends. */
  released: boolean;
  ended: boolean;
  endReason: string | null;
}

export interface RemoteAdbDevice {
  serial: string;
  instanceId: string;
  cloud: string;
  reused: boolean;
  /** The cloud stops the device this many minutes after its boot. */
  runLimitMinutes?: number;
}

const leases = new Map<string, Lease>();
/** Serials of ended leases that adb may still list, with the instance that held each. */
const endedSerials = new Map<string, string>();
const endReasons = new Map<string, { reason: string; at: number }>();
const bootLocks = new Map<string, Promise<unknown>>();
interface PendingBoot {
  udid: string;
  session: string | undefined;
  lease: Promise<Lease>;
  cancel: AbortController;
  progress: BootProgress;
}

interface BootProgress {
  /** Argent asked the cloud to start the device. */
  startSent: boolean;
}

/** Boots by target and session, which run on when their caller gives up. */
const pendingBoots = new Map<string, PendingBoot>();
/** Boots and stops that run on after their caller, which a shutdown waits for. */
const background = new Set<Promise<void>>();
/** The random parts of the names of devices whose start still runs. */
const starting = new Set<string>();
/** Clouds this process started devices on, to sweep at shutdown. */
const usedClouds = new Set<RemoteAdbCloud>();
let statusTimer: ReturnType<typeof setInterval> | null = null;
let checking = false;
let closing = false;
let shutdown = new AbortController();

let adb: RemoteAdb = defaultRemoteAdb;
let clouds: readonly RemoteAdbCloud[] = REMOTE_ADB_CLOUDS;
const DEFAULT_TIMING = { statusMs: STATUS_INTERVAL_MS, idleMs: IDLE_STOP_MS };
let timing = DEFAULT_TIMING;

function failuresOf(cloud: RemoteAdbCloud): RemoteAdbFailures {
  return {
    device: `The ${cloud.label} device`,
    stage: "remote_adb",
    connectFailed: FAILURE_CODES.REMOTE_ADB_CONNECT_FAILED,
    adbServerRemote: FAILURE_CODES.REMOTE_ADB_ADB_SERVER_REMOTE,
  };
}

function inBackground<T>(work: Promise<T>): Promise<T> {
  const settled = work.then(
    () => {},
    () => {}
  );
  background.add(settled);
  void settled.then(() => background.delete(settled));
  return work;
}

function log(message: string): void {
  process.stderr.write(`[remote-adb] ${message}\n`);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Reads every cloud's credentials out of the environment; called once at start. */
export function captureRemoteAdbCredentials(): void {
  for (const cloud of clouds) cloud.capture();
}

/** The cloud and target a `boot-device` udid names, or null for any other id. */
function parseRemoteAdbDeviceId(udid: string): { cloud: RemoteAdbCloud; target: string } | null {
  const colon = udid.indexOf(":");
  if (colon <= 0) return null;
  const cloud = clouds.find((c) => c.id === udid.slice(0, colon));
  const target = udid.slice(colon + 1);
  return cloud && target ? { cloud, target } : null;
}

export function isRemoteAdbDeviceId(udid: string): boolean {
  return parseRemoteAdbDeviceId(udid) !== null;
}

export function remoteAdbDeviceId(cloud: RemoteAdbCloud, target: string): string {
  return `${cloud.id}:${target}`;
}

let homeId: string | null = null;

/** A random id kept in the Argent home. Two machines can share a host name and a home path. */
function argentHomeId(): string {
  if (homeId) return homeId;
  const file = join(argentHomeDir(), "remote-adb-owner");
  const random = randomBytes(8).toString("hex");
  try {
    mkdirSync(argentHomeDir(), { recursive: true });
    writeFileSync(file, random, { flag: "wx", mode: 0o600 });
  } catch {
    // It exists, or the home is read-only.
  }
  try {
    homeId = readFileSync(file, "utf8") || random;
  } catch {
    homeId = random;
  }
  return homeId;
}

/** A name per host, Argent home, and process, so a later tool-server can tell its orphans. */
function ownerPrefix(): string {
  const owner = createHash("sha256")
    .update(`${hostname()}\u0000${argentHomeId()}`)
    .digest("hex")
    .slice(0, 8);
  return `argent-${owner}-`;
}

function instanceName(tag: string): string {
  return `${ownerPrefix()}${process.pid}-${tag}`;
}

/** The pid and random part of a name this host and Argent home gave, also after a cloud's rename. */
function parseOwnName(name: string): { pid: number; tag: string } | null {
  const prefix = ownerPrefix();
  if (!name.startsWith(prefix)) return null;
  const [pid = "", tag = ""] = name.slice(prefix.length).split(/[-\s]/);
  return /^\d+$/.test(pid) ? { pid: Number(pid), tag } : null;
}

/**
 * A device of this host and Argent home that no tool server drives: one a
 * stopped tool server left running, or one this process started without
 * learning it, after a lost or failed start answer. Once the tool server
 * stops, also one whose start still runs, since no boot can finish then.
 */
function isStray(instance: RemoteAdbInstance, stopping: ReadonlySet<string>): boolean {
  const owner = parseOwnName(instance.name);
  if (!owner) return false;
  if (owner.pid !== process.pid) return !isProcessAlive(owner.pid);
  if ((starting.has(owner.tag) && !closing) || stopping.has(instance.id)) return false;
  return ![...leases.values()].some((lease) => lease.instance.id === instance.id);
}

/** Stops the stray devices on `cloud`, except those in `stopping`, by instance id. */
async function stopStrays(
  cloud: RemoteAdbCloud,
  stopping: ReadonlySet<string> = new Set()
): Promise<void> {
  let running: RemoteAdbInstance[];
  try {
    running = await cloud.running();
  } catch (err) {
    log(`could not list ${cloud.label} devices: ${describe(err)}`);
    return;
  }
  for (const instance of running.filter((i) => isStray(i, stopping))) {
    await cloud
      .stop(instance)
      .then(() => log(`stopped ${instance.name}, which no tool server drives`))
      .catch((err: unknown) => log(`could not stop ${instance.name}: ${describe(err)}`));
  }
}

function rememberEndReason(serial: string, reason: string): void {
  const now = Date.now();
  for (const [known, entry] of endReasons) {
    if (now - entry.at > END_REASON_KEPT_MS) endReasons.delete(known);
  }
  endReasons.set(serial, { reason, at: now });
}

function forgetEndedSerial(serial: string, instanceId: string): void {
  if (endedSerials.get(serial) !== instanceId) return;
  endedSerials.delete(serial);
  unregisterCloudAndroidSerial(serial, instanceId);
}

/** Ends `lease` here and, with `stopOnCloud`, stops the device. */
async function endLease(lease: Lease, reason: string, stopOnCloud: boolean): Promise<void> {
  if (lease.ended) return;
  lease.ended = true;
  lease.endReason = reason;
  if (leases.get(lease.serial) === lease) leases.delete(lease.serial);
  if (leases.size === 0 && statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
  const { serial, instance } = lease;
  endedSerials.set(serial, instance.id);
  rememberEndReason(serial, reason);
  void adb
    .disconnect(serial)
    .catch(() => {})
    .then(() => adb.state(serial))
    .then((state) => {
      if (state === null) forgetEndedSerial(serial, instance.id);
    })
    .catch(() => {});
  if (stopOnCloud) {
    await lease.cloud
      .stop(instance)
      .catch((err: unknown) => log(`could not stop ${instance.name}: ${describe(err)}`));
  }
  log(`${instance.name} (${serial}) ended: ${reason}`);
}

async function checkStatus(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    await checkLeases();
  } finally {
    checking = false;
  }
}

function cloudStopReason(lease: Lease): string {
  const { cloud, instance, startedAt } = lease;
  const limit = instance.runLimitMinutes;
  if (!limit || Date.now() - startedAt < limit * 60_000) return `${cloud.label} stopped it`;
  return `${cloud.label} stopped it at its run limit, ${limit} min after its boot. ${cloud.runLimitHint}`;
}

async function checkLeases(): Promise<void> {
  for (const lease of [...leases.values()]) {
    try {
      refreshCloudAndroidSerial(lease.serial, lease.instance.id);
    } catch (err) {
      log(`could not refresh the marker of ${lease.serial}: ${describe(err)}`);
    }
    if (lease.inFlight === 0 && Date.now() - lease.lastUsed >= timing.idleMs) {
      void inBackground(endLease(lease, "15 minutes without a tool call that named it", true));
      continue;
    }
    const status = await lease.cloud.status(lease.instance).catch(() => "unknown" as const);
    if (status === "gone" && leases.get(lease.serial) === lease) {
      void endLease(lease, cloudStopReason(lease), false);
    }
  }
}

function track(
  cloud: RemoteAdbCloud,
  target: string,
  instance: RemoteAdbInstance,
  serial: string,
  session: string | undefined,
  startedAt: number
) {
  registerCloudAndroidSerial(serial, instance.id);
  const lease: Lease = {
    cloud,
    target,
    instance,
    serial,
    session,
    startedAt,
    inFlight: 0,
    lastUsed: Date.now(),
    released: false,
    ended: false,
    endReason: null,
  };
  endedSerials.delete(serial);
  leases.set(serial, lease);
  if (!statusTimer) {
    statusTimer = setInterval(() => void checkStatus(), timing.statusMs);
    statusTimer.unref?.();
  }
  return lease;
}

/** The session's devices for `target`, last used first, then those booted without a session. */
function leasesFor(cloud: RemoteAdbCloud, target: string, session: string | undefined): Lease[] {
  const forTarget = [...leases.values()].filter((l) => l.cloud === cloud && l.target === target);
  const own = forTarget
    .filter((l) => l.session === session)
    .sort((a, b) => b.lastUsed - a.lastUsed);
  const sessionless = session === undefined ? [] : forTarget.filter((l) => l.session === undefined);
  return [...own, ...sessionless];
}

/** Whether another session holds a claim on a serial. */
export type HeldElsewhere = (serial: string) => Promise<boolean>;

async function freeLeaseFor(
  cloud: RemoteAdbCloud,
  target: string,
  session: string | undefined,
  heldElsewhere: HeldElsewhere
): Promise<Lease | undefined> {
  for (const lease of leasesFor(cloud, target, session)) {
    if (!(await heldElsewhere(lease.serial))) return lease;
  }
  return undefined;
}

function inUse(lease: Lease): FailureError {
  return remoteAdbFailure(
    `${lease.serial} is in use by a tool call that is still running. Call boot-device with force again when it finishes.`,
    FAILURE_CODES.REMOTE_ADB_DEVICE_IN_USE,
    "remote_adb_force",
    "unsupported"
  );
}

function startFailure(cloud: RemoteAdbCloud, err: unknown): FailureError {
  if (err instanceof FailureError) return err;
  const kind = err instanceof RemoteAdbCloudError ? err.kind : "network";
  switch (kind) {
    case "dependency_missing":
      return remoteAdbFailure(
        describe(err),
        FAILURE_CODES.REMOTE_ADB_CLIENT_MISSING,
        "remote_adb_client",
        "dependency_missing"
      );
    case "no_device":
      return remoteAdbFailure(
        `${cloud.label} has no device free: ${describe(err)}. Call boot-device again later.`,
        FAILURE_CODES.REMOTE_ADB_NO_DEVICE,
        "remote_adb_start",
        "timeout"
      );
    case "not_found":
      return remoteAdbFailure(
        `${describe(err)}. Call list-devices for the targets ${cloud.label} offers.`,
        FAILURE_CODES.REMOTE_ADB_START_FAILED,
        "remote_adb_start",
        "not_found"
      );
    default:
      return remoteAdbFailure(
        `${cloud.label} could not start a device: ${describe(err)}`,
        FAILURE_CODES.REMOTE_ADB_START_FAILED,
        "remote_adb_start",
        kind === "refused" ? "unsupported" : "network"
      );
  }
}

/** Starts a device on `cloud`, opens adb to it, and waits for the boot. */
async function startDevice(
  cloud: RemoteAdbCloud,
  target: string,
  deadline: number,
  signal: AbortSignal,
  session: string | undefined,
  progress: BootProgress
): Promise<Lease> {
  usedClouds.add(cloud);
  await stopStrays(cloud);
  signal.throwIfAborted();
  const tag = randomBytes(3).toString("hex");
  starting.add(tag);
  progress.startSent = true;
  try {
    return await startTagged(cloud, target, instanceName(tag), deadline, signal, session);
  } finally {
    starting.delete(tag);
  }
}

async function startTagged(
  cloud: RemoteAdbCloud,
  target: string,
  name: string,
  deadline: number,
  signal: AbortSignal,
  session: string | undefined
): Promise<Lease> {
  const startedAt = Date.now();
  let instance: RemoteAdbInstance;
  try {
    instance = await cloud.start(target, name, signal);
  } catch (err) {
    signal.throwIfAborted();
    throw startFailure(cloud, err);
  }
  log(`started ${instance.name} (${instance.id}) from ${target}`);
  const stopNow = () =>
    cloud
      .stop(instance)
      .catch((err: unknown) => log(`could not stop ${instance.name}: ${describe(err)}`));
  let serial: string;
  try {
    signal.throwIfAborted();
    serial = await cloud.connect(instance, signal);
  } catch (err) {
    await stopNow();
    signal.throwIfAborted();
    throw err instanceof RemoteAdbCloudError
      ? startFailure(cloud, err)
      : remoteAdbFailure(
          `Argent could not open adb to the ${cloud.label} device: ${describe(err)}`,
          FAILURE_CODES.REMOTE_ADB_CONNECT_FAILED,
          "remote_adb_tunnel",
          "network"
        );
  }
  let lease: Lease;
  try {
    lease = track(cloud, target, instance, serial, session, startedAt);
  } catch (err) {
    await stopNow();
    throw remoteAdbFailure(
      `${describe(err)} Argent stopped the device.`,
      FAILURE_CODES.REMOTE_ADB_CONNECT_FAILED,
      "remote_adb_marker",
      "unsupported"
    );
  }
  try {
    await attachOverAdb(adb, serial, {
      deadline,
      signal,
      endReason: () => (lease.ended ? lease.endReason : null),
      failures: failuresOf(cloud),
    });
  } catch (err) {
    await endLease(lease, closing ? "the tool server stopped" : "it could not be connected", true);
    throw err;
  }
  return lease;
}

/**
 * Starts a device for a `<cloud id>:<target>` udid, or returns the one this
 * tool-server already holds for that target unless `force` asks for a fresh
 * one. Null for any other udid.
 */
export async function bootRemoteAdbDevice(
  udid: string,
  options: {
    force?: boolean;
    timeoutMs: number;
    signal?: AbortSignal;
    session?: string;
    heldElsewhere?: HeldElsewhere;
  }
): Promise<RemoteAdbDevice | null> {
  const parsed = parseRemoteAdbDeviceId(udid);
  if (!parsed) return null;
  const { cloud, target } = parsed;
  if (!cloud.configured()) {
    throw remoteAdbFailure(
      `${cloud.label} is not configured for this tool server. ${cloud.setupHint}`,
      FAILURE_CODES.REMOTE_ADB_NOT_CONFIGURED,
      "remote_adb_config",
      "dependency_missing"
    );
  }
  if (closing) throw shutdown.signal.reason as Error;
  const deadline = Date.now() + options.timeoutMs;
  const timeout = AbortSignal.timeout(Math.max(0, options.timeoutMs));
  const signal = AbortSignal.any([
    shutdown.signal,
    timeout,
    ...(options.signal ? [options.signal] : []),
  ]);
  try {
    return await bootWithin(cloud, target, udid, deadline, signal, {
      force: options.force ?? false,
      session: options.session,
      heldElsewhere: options.heldElsewhere ?? (async () => false),
    });
  } catch (err) {
    if (timeout.aborted && !options.signal?.aborted && !closing && !(err instanceof FailureError)) {
      throw remoteAdbFailure(
        `${cloud.label} did not start and connect a device within the boot timeout (${Math.round(options.timeoutMs / 1000)} s).`,
        FAILURE_CODES.REMOTE_ADB_NO_DEVICE,
        "remote_adb_boot_timeout",
        "timeout"
      );
    }
    throw err;
  }
}

function bootKey(udid: string, session: string | undefined): string {
  return `${udid}\u0000${session ?? ""}`;
}

/**
 * Boots a device apart from the caller's signal, so a client that gives up
 * on a slow boot does not waste it. Only the deadline and a shutdown end it.
 */
function startPendingBoot(
  cloud: RemoteAdbCloud,
  target: string,
  udid: string,
  deadline: number,
  session: string | undefined
): Promise<Lease> {
  const key = bootKey(udid, session);
  const cancel = new AbortController();
  const signal = AbortSignal.any([
    shutdown.signal,
    cancel.signal,
    AbortSignal.timeout(Math.max(0, deadline - Date.now())),
  ]);
  const progress: BootProgress = { startSent: false };
  const lease = inBackground(startDevice(cloud, target, deadline, signal, session, progress));
  const boot: PendingBoot = { udid, session, lease, cancel, progress };
  pendingBoots.set(key, boot);
  void lease
    .catch(() => {})
    .finally(() => {
      if (pendingBoots.get(key) === boot) pendingBoots.delete(key);
    });
  return lease;
}

/**
 * Cancels the session's boots that still run, the one `device` names or
 * every one, and waits until each has stopped the device it started.
 * Returns their `<cloud id>:<target>` ids, and whether each had asked the
 * cloud to start a device.
 */
export async function cancelRemoteAdbBoots(
  session: string | undefined,
  device: string | undefined
): Promise<Array<{ udid: string; startSent: boolean }>> {
  const cancelled = [...pendingBoots.values()].filter(
    (boot) => boot.session === session && (device === undefined || boot.udid === device)
  );
  for (const boot of cancelled) boot.cancel.abort(new Error("release-device cancelled the boot"));
  await Promise.all(cancelled.map((boot) => boot.lease.catch(() => {})));
  return cancelled.map((boot) => ({ udid: boot.udid, startSent: boot.progress.startSent }));
}

function bootWithin(
  cloud: RemoteAdbCloud,
  target: string,
  udid: string,
  deadline: number,
  signal: AbortSignal,
  {
    force,
    session,
    heldElsewhere,
  }: { force: boolean; session: string | undefined; heldElsewhere: HeldElsewhere }
): Promise<RemoteAdbDevice> {
  const device = (lease: Lease, reused: boolean): RemoteAdbDevice => ({
    serial: lease.serial,
    instanceId: lease.instance.id,
    cloud: cloud.label,
    reused,
    ...(lease.instance.runLimitMinutes ? { runLimitMinutes: lease.instance.runLimitMinutes } : {}),
  });
  const key = bootKey(udid, session);
  return withKeyedLock(bootLocks, key, async () => {
    const pending = pendingBoots.get(key)?.lease.catch(() => null);
    if (pending) await untilAborted(pending, signal);
    const held = await freeLeaseFor(cloud, target, session, heldElsewhere);
    if (held && !force && (await answersOverAdb(adb, held.serial, () => held.ended, signal))) {
      held.lastUsed = Date.now();
      held.session = session;
      held.released = false;
      return device(held, true);
    }
    signal.throwIfAborted();
    if (held) {
      if (held.inFlight > 0) throw inUse(held);
      await endLease(
        held,
        force
          ? "replaced by a fresh device (boot-device with force)"
          : "it no longer answered over adb",
        true
      );
    }
    assertLocalAdbServer(failuresOf(cloud), `A ${cloud.label} device`);
    const boot = startPendingBoot(cloud, target, udid, deadline, session);
    return device(await untilAborted(boot, signal), false);
  });
}

/** What `list-devices` shows for each configured cloud: its targets and held devices. */
export async function remoteAdbListing(budgetMs: number): Promise<
  Array<{
    cloud: RemoteAdbCloud;
    targets: Awaited<ReturnType<RemoteAdbCloud["targets"]>>;
    /** Why the targets could not be listed. */
    targetsError?: string;
    held: Array<{ serial: string; instanceId: string; target: string }>;
  }>
> {
  const configured = clouds.filter((c) => c.configured());
  return Promise.all(
    configured.map(async (cloud) => {
      const held = [...leases.values()]
        .filter((l) => l.cloud === cloud)
        .map((l) => ({ serial: l.serial, instanceId: l.instance.id, target: l.target }));
      try {
        return { cloud, targets: await cloud.targets(AbortSignal.timeout(budgetMs)), held };
      } catch (err) {
        return { cloud, targets: [], targetsError: describe(err), held };
      }
    })
  );
}

/** Whether `serial` is a device this tool-server started on a remote-adb cloud. */
export function isRemoteAdbSerial(serial: string): boolean {
  return leases.has(serial) || endedSerials.has(serial);
}

export function hasRemoteAdbLease(): boolean {
  return leases.size > 0;
}

/** Why a serial of this tool-server's stopped being a device, for a later call that names it. */
export function endedRemoteAdbReason(serial: string): string | undefined {
  if (leases.has(serial)) return undefined;
  const entry = endReasons.get(serial);
  return entry && Date.now() - entry.at <= END_REASON_KEPT_MS ? entry.reason : undefined;
}

/**
 * Marks a tool call against `serial` as running, so neither `force` nor the
 * idle stop ends the device under it. Returns the call's end.
 */
export function noteRemoteAdbCall(serial: string): () => void {
  const lease = leases.get(serial);
  if (!lease) return () => {};
  lease.inFlight++;
  lease.lastUsed = Date.now();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    lease.inFlight--;
    lease.lastUsed = Date.now();
    if (lease.inFlight === 0 && lease.released) {
      void inBackground(endLease(lease, RELEASED_REASON, true));
    }
  };
}

/**
 * The serials `device` names: itself, or the session's devices of the
 * `<cloud id>:<target>` it is, or those booted without a session when the
 * session has none.
 */
function heldSerials(device: string, session: string | undefined): string[] {
  const parsed = parseRemoteAdbDeviceId(device);
  if (!parsed) return [device];
  const candidates = leasesFor(parsed.cloud, parsed.target, session);
  const own = candidates.filter((lease) => lease.session === session);
  return (own.length > 0 ? own : candidates).map((lease) => lease.serial);
}

/**
 * The devices `session` is done with: the one `device` names, or every one.
 * A session holds the devices it booted and those whose claim it `released`.
 * A device booted without a session is also held by any session that names it.
 */
export function remoteAdbSerialsHeldBy(
  session: string | undefined,
  device: string | undefined,
  released: readonly string[]
): string[] {
  const named = device === undefined ? undefined : heldSerials(device, session);
  return [...leases.values()]
    .filter((lease) => named === undefined || named.includes(lease.serial))
    .filter(
      (lease) =>
        lease.session === session ||
        (named !== undefined && lease.session === undefined) ||
        released.includes(lease.serial)
    )
    .map((lease) => lease.serial);
}

/** Stops the device at `serial`, once the calls that run on it end. */
export async function stopReleasedRemoteAdbDevice(
  serial: string,
  reason = RELEASED_REASON
): Promise<void> {
  const lease = leases.get(serial);
  if (!lease) return;
  if (lease.inFlight > 0) {
    lease.released = true;
    return;
  }
  await endLease(lease, reason, true);
}

/** Which of `listed` belong to ended leases, so a listing can leave them out. */
export function endedRemoteAdbSerials(listed: readonly string[]): Set<string> {
  const listedSet = new Set(listed);
  const hidden = new Set<string>();
  for (const [serial, instanceId] of endedSerials) {
    if (!listedSet.has(serial)) {
      forgetEndedSerial(serial, instanceId);
      continue;
    }
    hidden.add(serial);
    void adb.disconnect(serial).catch(() => {});
  }
  return hidden;
}

/** Waits for the boots and stops in flight, also those they start, until `budget` resolves. */
async function drainBackground(budget: Promise<void>): Promise<void> {
  let timedOut = false;
  void budget.then(() => (timedOut = true));
  while (background.size > 0 && !timedOut) {
    await Promise.race([Promise.all([...background]), budget]);
  }
}

/** Stops every device of this tool-server; waits at most `SHUTDOWN_BUDGET_MS`. */
export async function releaseRemoteAdbLeases(): Promise<void> {
  closing = true;
  shutdown.abort(new Error("the tool server is stopping"));
  const stopping = new Set([...leases.values()].map((lease) => lease.instance.id));
  for (const lease of [...leases.values()]) {
    void inBackground(endLease(lease, "the tool server stopped", true));
  }
  for (const cloud of usedClouds) void inBackground(stopStrays(cloud, stopping));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SHUTDOWN_BUDGET_MS);
  });
  await drainBackground(budget);
  clearTimeout(timer);
}

export function __setRemoteAdbForTesting(options: {
  adb?: RemoteAdb | null;
  clouds?: readonly RemoteAdbCloud[] | null;
  timing?: Partial<typeof DEFAULT_TIMING> | null;
}): void {
  if (options.adb !== undefined) adb = options.adb ?? defaultRemoteAdb;
  if (options.clouds !== undefined) clouds = options.clouds ?? REMOTE_ADB_CLOUDS;
  if (options.timing !== undefined) timing = { ...DEFAULT_TIMING, ...options.timing };
}

export function __resetRemoteAdbForTesting(): void {
  closing = false;
  shutdown = new AbortController();
  leases.clear();
  pendingBoots.clear();
  background.clear();
  endedSerials.clear();
  endReasons.clear();
  starting.clear();
  usedClouds.clear();
  homeId = null;
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = null;
}
