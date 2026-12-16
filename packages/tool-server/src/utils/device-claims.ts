import { setTimeout as sleep } from "node:timers/promises";
import { parse as yamlParse } from "yaml";
import {
  FAILURE_CODES,
  canonicalToolId,
  isValidSession,
  withFailureSignal,
} from "@argent/registry";
import { ensureCdpReachable } from "../chromium-server/cdp-session";
import { adbShell } from "./adb";
import { runEmuConsole } from "./emulator-console";
import { canonicalDeviceId } from "./debugger/device-alias";
import {
  classifyDevice,
  isAndroidEmulatorSerial,
  isIosPhysicalUdid,
  parseChromiumCdpPort,
  stripRemotePrefix,
} from "./device-info";
import { externalNativeId } from "./external-devices";
import { isCloudAndroidDeviceId } from "./cloud-android/leases";

const CLAIM_IDLE_SECONDS = 60;
const CLAIM_IDLE_TIMEOUT_MS = CLAIM_IDLE_SECONDS * 1_000;
const HELD_IDLE_MINUTES = 60;
const HELD_IDLE_TIMEOUT_MS = HELD_IDLE_MINUTES * 60_000;
const BOOT_PROBE_DEADLINE_MS = 3_000;
const CLAIM_RETRY_MS = 500;
const BOOT_RECHECK_MS = 5_000;
export const CAPTURE_HOLD_MS = 30 * 60_000;

/** The hold of a live e2e recording on its device, kept beside the capture holds. */
const RECORDING_HOLD = "e2e-recording";

/** Each stop tool and the start tool whose capture it ends. */
const CAPTURE_STOPS: Readonly<Record<string, string>> = {
  "network-capture-stop": "network-capture-start",
  "screen-recording-stop": "screen-recording-start",
  "react-profiler-stop": "react-profiler-start",
  "native-profiler-stop": "native-profiler-start",
};
const CAPTURE_STARTS = new Set(Object.values(CAPTURE_STOPS));
const RECORDED_STEP_TOOL = "e2e-add-step";

export const RELEASE_DEVICE_TOOL_ID = "release-device";
export const CLAIM_DEVICE_TOOL_ID = "claim-device";

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Scoped teardown matches device ids in any letter case, so claims do too. */
function foldCase(device: string): string {
  return device.toLowerCase();
}

export type ClaimOwner = "this session" | "another session";

/** Tells apart two boots behind one device id; `null` when there is no answer. */
export type BootIdentity = (device: string) => Promise<string | null>;

function androidBootId(serial: string): Promise<string | null> {
  return adbShell(serial, "cat /proc/sys/kernel/random/boot_id", { timeoutMs: 5_000 }).then(
    (out) => out.trim() || null,
    () => null
  );
}

/** The emulator's discovery file names its process, which a snapshot restore does not repeat. */
function emulatorProcessId(serial: string): Promise<string | null> {
  return runEmuConsole(serial, ["avd", "discoverypath"]).then(
    (out) => out.split("\n")[0]?.trim() || null,
    () => null
  );
}

function withinDeadline<T>(read: Promise<T | null>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), BOOT_PROBE_DEADLINE_MS);
  });
  return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

function chromiumBrowserId(port: number): Promise<string | null> {
  return ensureCdpReachable(port, AbortSignal.timeout(2_000)).then(
    (version) => version.webSocketDebuggerUrl ?? null,
    () => null
  );
}

/** Android reuses serials and Chromium reuses ports, so a claim checks which boot it holds. */
function bootIdentity(device: string): Promise<string | null> {
  const port = parseChromiumCdpPort(device);
  if (port !== null) return chromiumBrowserId(port);
  if (isAndroidEmulatorSerial(device)) return emulatorProcessId(device);
  if (classifyDevice(device) === "android") return androidBootId(device);
  return Promise.resolve(null);
}

interface Claim {
  device: string;
  session: string;
  lastUsedAt: number;
  activeCalls: number;
  boot: Promise<string | null>;
  /** When each capture's hold ends: at its stop, or at its limit (at most {@link CAPTURE_HOLD_MS}), after which the idle window starts again. */
  captures: Map<string, number>;
  /** Released while a call was in flight: the claim ends when the last call does. */
  released?: boolean;
  /** Kept past the idle window until the session releases it, or for {@link HELD_IDLE_TIMEOUT_MS} without a call. */
  untilRelease?: boolean;
}

interface Waiter {
  session: string;
}

/** Why a call to a device was refused. */
export type Refusal = "held" | "waited-for" | "busy";

export type ClaimResult =
  | { ok: true; done: (succeeded?: boolean, result?: unknown) => void }
  | { ok: false; device: string };

/**
 * Which session drives each device. A claim lasts while its session keeps
 * calling: it ends on release, or once the device has had no call in flight
 * for {@link CLAIM_IDLE_TIMEOUT_MS} ({@link HELD_IDLE_TIMEOUT_MS} when held
 * until release), or once its id names another boot. Sessions that wait for a
 * device get it in the order they started waiting.
 */
export class DeviceClaims {
  private readonly claims = new Map<string, Claim>();
  private readonly waiters = new Map<string, Waiter[]>();

  constructor(
    private readonly idleTimeoutMs = CLAIM_IDLE_TIMEOUT_MS,
    private readonly now: () => number = () => Date.now(),
    private readonly identify: BootIdentity = bootIdentity
  ) {}

  /**
   * Claims every device for `session` for the length of one call of `toolId`,
   * or names the first one another session holds. Call `done` when the call
   * ends, saying whether it succeeded.
   */
  async claim(
    session: string,
    devices: readonly string[],
    toolId?: string,
    args?: unknown
  ): Promise<ClaimResult> {
    for (const device of devices) {
      const claim = this.liveClaim(device);
      if (claim?.session === session) continue;
      if (claim === undefined) {
        if (this.waitedForByAnother(session, device)) return { ok: false, device };
        continue;
      }
      if (!(await this.isAnotherBoot(claim))) return { ok: false, device };
      this.drop(claim);
      return this.claim(session, devices, toolId, args);
    }

    const held = devices.map((device) => this.hold(device, session));
    return {
      ok: true,
      done: (succeeded = false, result?: unknown) => {
        for (const claim of held) {
          if (toolId !== undefined) this.trackCapture(claim, toolId, args, succeeded, result);
          claim.activeCalls -= 1;
          claim.lastUsedAt = this.now();
          claim.boot = this.reidentify(claim);
          if (claim.released && claim.activeCalls === 0) this.drop(claim);
        }
      },
    };
  }

  /**
   * Like {@link claim}, but while another session holds a device, waits in
   * line for it until `waitMs` has passed. Rejects when `signal` aborts.
   */
  async claimWithin(
    session: string,
    devices: readonly string[],
    waitMs: number,
    signal?: AbortSignal
  ): Promise<ClaimResult> {
    const deadline = this.now() + waitMs;
    let result = await this.claim(session, devices);
    if (result.ok || waitMs <= 0) return this.unlessAborted(result, session, devices, signal);
    const waiter: Waiter = { session };
    this.enqueue(waiter, devices);
    try {
      let checkedAt = this.now();
      while (!result.ok && this.now() < deadline) {
        await sleep(CLAIM_RETRY_MS, undefined, { signal });
        const claimed = this.claimedByAnother(session, devices);
        if (claimed && this.now() - checkedAt < BOOT_RECHECK_MS) continue;
        checkedAt = this.now();
        result = await this.claim(session, devices);
      }
      return this.unlessAborted(result, session, devices, signal);
    } finally {
      this.dequeue(waiter, devices);
    }
  }

  private unlessAborted(
    result: ClaimResult,
    session: string,
    devices: readonly string[],
    signal?: AbortSignal
  ): ClaimResult {
    if (!result.ok || !signal?.aborted) return result;
    result.done(false);
    for (const device of devices) this.release(session, device, { keepHeld: true });
    signal.throwIfAborted();
    return result;
  }

  /** Keeps `session`'s claim on `device` past the idle window, until a release or {@link HELD_IDLE_TIMEOUT_MS} without a call. */
  holdUntilRelease(session: string, device: string): void {
    const claim = this.liveClaim(device);
    if (claim?.session === session) claim.untilRelease = true;
  }

  isHeldUntilRelease(device: string): boolean {
    return this.liveClaim(device)?.untilRelease === true;
  }

  hasHeld(): boolean {
    return [...this.claims.keys()].some((key) => this.isHeldUntilRelease(key));
  }

  /** Why a call from `session` to `device` is refused. */
  refusal(device: string, session?: string): Refusal {
    if (this.isHeldUntilRelease(device)) return "held";
    const waiters = this.waiters.get(foldCase(device)) ?? [];
    return waiters.some((waiter) => waiter.session !== session) ? "waited-for" : "busy";
  }

  /**
   * Releases `session`'s claim on `device`, or on every device it holds. A
   * device with a call in flight stays claimed until that call ends. With
   * `keepHeld`, a claim held until release stays. Returns the released devices.
   */
  release(session: string, device?: string, { keepHeld = false } = {}): string[] {
    const released: string[] = [];
    for (const key of [...this.claims.keys()]) {
      const claim = this.liveClaim(key);
      if (!claim || claim.released || claim.session !== session) continue;
      if (device !== undefined && key !== foldCase(device)) continue;
      if (keepHeld && claim.untilRelease) continue;
      claim.untilRelease = false;
      if (claim.activeCalls > 0) claim.released = true;
      else this.claims.delete(key);
      released.push(claim.device);
    }
    return released;
  }

  /**
   * Ends the capture holds on `devices`, or on every device, once their
   * captures were stopped. A live recording keeps its hold: stopping the
   * captures does not end it.
   */
  endCaptures(devices?: readonly string[]): void {
    const keys = devices && new Set(devices.map((device) => foldCase(claimKey(device))));
    for (const [key, claim] of this.claims) {
      if (keys && !keys.has(key)) continue;
      for (const name of [...claim.captures.keys()]) {
        if (name !== RECORDING_HOLD) claim.captures.delete(name);
      }
    }
  }

  /**
   * Holds `device` for `session` until `until`, as a capture does, while a
   * recording runs on it. Does nothing unless `session` claims the device.
   */
  holdForRecording(session: string, device: string, until: number): void {
    const claim = this.liveClaim(claimKey(device));
    if (claim?.session === session) claim.captures.set(RECORDING_HOLD, until);
  }

  /** Ends the hold of a recording on `device`; the idle window starts again. */
  endRecordingHold(device: string): void {
    const claim = this.liveClaim(claimKey(device));
    if (claim?.captures.delete(RECORDING_HOLD)) claim.lastUsedAt = this.now();
  }

  async ownerOf(device: string, session: string | undefined): Promise<ClaimOwner | undefined> {
    const claim = this.liveClaim(device);
    if (claim) {
      if (claim.session === session) return "this session";
      if (!(await this.isAnotherBoot(claim))) return "another session";
      this.drop(claim);
    }
    return session !== undefined && this.waitedForByAnother(session, device)
      ? "another session"
      : undefined;
  }

  private async isAnotherBoot(claim: Claim): Promise<boolean> {
    if (claim.activeCalls > 0) return false;
    const seen = claim.lastUsedAt;
    const [claimed, current] = await Promise.all([
      withinDeadline(claim.boot),
      withinDeadline(this.identify(claim.device)),
    ]);
    if (claim.activeCalls > 0 || claim.lastUsedAt !== seen) return false;
    return claimed !== null && current !== null && claimed !== current;
  }

  /** A failed read keeps the last known boot, so a restart during an outage is still caught. */
  private reidentify(claim: Claim): Promise<string | null> {
    const known = claim.boot;
    return this.identify(claim.device).then((current) => current ?? known);
  }

  private trackCapture(
    claim: Claim,
    toolId: string,
    args: unknown,
    succeeded: boolean,
    result: unknown
  ): void {
    const recorded = toolId === RECORDED_STEP_TOOL;
    const tool = recorded ? recordedCommand(args) : toolId;
    if (tool === undefined) return;
    const answer = recorded ? (result as { toolResult?: unknown } | undefined)?.toolResult : result;
    // A step line that did not pass answers too, with nothing recorded: its
    // capture did not start.
    const ran = !recorded || (result as { recorded?: unknown } | undefined)?.recorded !== undefined;
    if (succeeded && ran && CAPTURE_STARTS.has(tool)) {
      const holdMs = captureHoldMs(answer);
      if (holdMs !== undefined) claim.captures.set(tool, this.now() + holdMs);
    }
    const start = CAPTURE_STOPS[tool];
    if (start !== undefined) claim.captures.delete(start);
  }

  private claimedByAnother(session: string, devices: readonly string[]): boolean {
    return devices.some((device) => {
      const claim = this.liveClaim(device);
      return claim !== undefined && claim.session !== session;
    });
  }

  private waitedForByAnother(session: string, device: string): boolean {
    const first = this.waiters.get(foldCase(device))?.[0];
    return first !== undefined && first.session !== session;
  }

  private enqueue(waiter: Waiter, devices: readonly string[]): void {
    for (const key of devices.map(foldCase)) {
      this.waiters.set(key, [...(this.waiters.get(key) ?? []), waiter]);
    }
  }

  private dequeue(waiter: Waiter, devices: readonly string[]): void {
    for (const key of devices.map(foldCase)) {
      const rest = (this.waiters.get(key) ?? []).filter((queued) => queued !== waiter);
      if (rest.length > 0) this.waiters.set(key, rest);
      else this.waiters.delete(key);
    }
  }

  private drop(claim: Claim): void {
    const key = foldCase(claim.device);
    if (this.claims.get(key) === claim) this.claims.delete(key);
  }

  private liveClaim(device: string): Claim | undefined {
    const claim = this.claims.get(foldCase(device));
    if (!claim) return undefined;
    const idleSince = Math.max(claim.lastUsedAt, ...claim.captures.values());
    const timeoutMs = claim.untilRelease ? HELD_IDLE_TIMEOUT_MS : this.idleTimeoutMs;
    if (claim.activeCalls === 0 && this.now() - idleSince > timeoutMs) {
      this.claims.delete(foldCase(device));
      return undefined;
    }
    return claim;
  }

  private hold(device: string, session: string): Claim {
    const existing = this.liveClaim(device);
    const claim = existing ?? {
      device,
      session,
      lastUsedAt: this.now(),
      activeCalls: 0,
      boot: this.identify(device),
      captures: new Map<string, number>(),
    };
    claim.activeCalls += 1;
    claim.lastUsedAt = this.now();
    claim.released = false;
    this.claims.set(foldCase(device), claim);
    return claim;
  }
}

/** The tool an e2e-add-step call runs: the tool of a step line that is one `tool:` step. */
function recordedCommand(args: unknown): string | undefined {
  const { step } = (args ?? {}) as { step?: unknown };
  if (typeof step !== "string") return undefined;
  let value: unknown;
  try {
    value = yamlParse(step);
  } catch {
    return undefined;
  }
  if (Array.isArray(value) && value.length === 1) value = value[0];
  const tool = (value as { tool?: unknown } | null)?.tool;
  return typeof tool === "string" ? canonicalToolId(tool) : undefined;
}

/** How long a started capture holds its device: none when it was already running, at most its time limit. */
function captureHoldMs(result: unknown): number | undefined {
  const answer = (result ?? {}) as { already_running?: unknown; timeLimitSeconds?: unknown };
  if (answer.already_running === true) return undefined;
  if (typeof answer.timeLimitSeconds !== "number") return CAPTURE_HOLD_MS;
  return Math.min(answer.timeLimitSeconds * 1_000, CAPTURE_HOLD_MS);
}

/** Refuses a call with `DEVICE_IN_USE`; the HTTP layer answers it with 409. */
export class DeviceInUseError extends Error {
  constructor(device: string, session?: string) {
    super(deviceInUseMessage(device, session));
    this.name = "DeviceInUseError";
    withFailureSignal(this, {
      error_code: FAILURE_CODES.DEVICE_IN_USE,
      failure_stage: "picked_device_claim",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
}

export const deviceClaims = new DeviceClaims();

/** One key per device, whichever of its names the caller used. */
export function claimKey(deviceId: string): string {
  const nativeId = externalNativeId(deviceId);
  const id = canonicalDeviceId(nativeId) ?? nativeId;
  const udid = stripRemotePrefix(id);
  if (!UUID_SHAPE.test(udid) && !isIosPhysicalUdid(udid)) return id;
  return id.slice(0, id.length - udid.length) + udid.toUpperCase();
}

/** The devices a call acts on: `udid`, `device_id`, `devices`, and e2e-execute's `device`. */
export function claimTargets(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const record = args as Record<string, unknown>;
  const ids = [record.udid, record.device_id, record.device];
  if (Array.isArray(record.devices)) ids.push(...record.devices);
  const named = ids.filter(
    (id): id is string => typeof id === "string" && id.length > 0 && !isCloudAndroidDeviceId(id)
  );
  return [...new Set(named.map(claimKey))];
}

/** The session a header names, `undefined` when absent, or `null` for an unusable one. */
export function parseSession(header: string | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  const session = header.trim();
  return isValidSession(session) ? session : null;
}

export function deviceInUseMessage(device: string, session?: string): string {
  const refusal = deviceClaims.refusal(device, session);
  if (refusal === "held") {
    return (
      `Device ${device} is held by another Argent session until that session calls release-device or leaves the device idle for ${HELD_IDLE_MINUTES} min. ` +
      `Pick another device from list-devices or ask the user.`
    );
  }
  if (refusal === "waited-for") {
    return (
      `Another Argent session is waiting for device ${device} and gets it next. ` +
      `Pick another device from list-devices or ask the user.`
    );
  }
  return (
    `Device ${device} is in use by another Argent session. Pick another device from list-devices, ` +
    `retry after ${CLAIM_IDLE_SECONDS} s (the claim ends once the device is idle that long), or ask the user.`
  );
}

export async function heldByAnotherSession(
  session: string | undefined,
  deviceId: string
): Promise<boolean> {
  if (!session) return false;
  return (await deviceClaims.ownerOf(claimKey(deviceId), session)) === "another session";
}

/** Claims a device a tool picked itself, after the HTTP gate saw no device in its arguments. */
export async function claimPickedDevice(
  session: string | undefined,
  deviceId: string
): Promise<() => void> {
  if (!session) return () => {};
  const claim = await deviceClaims.claim(session, [claimKey(deviceId)]);
  if (!claim.ok) {
    throw new DeviceInUseError(claim.device, session);
  }
  return claim.done;
}
