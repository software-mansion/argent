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
import { DeviceLeases, type Hold, type LeaseHolder } from "./device-leases";
import { parseWebDriverBootId } from "./webdriver/sessions";

const CLAIM_IDLE_SECONDS = 60;
const CLAIM_IDLE_TIMEOUT_MS = CLAIM_IDLE_SECONDS * 1_000;
const HELD_IDLE_MINUTES = 60;
const HELD_IDLE_TIMEOUT_MS = HELD_IDLE_MINUTES * 60_000;
const BOOT_PROBE_DEADLINE_MS = 3_000;
const CLAIM_RETRY_MS = 500;
const BOOT_RECHECK_MS = 5_000;
export const CAPTURE_HOLD_MS = 30 * 60_000;
/** How long the end of a device's last call stays known, and how many devices are kept. */
export const USAGE_TTL_MS = 24 * 60 * 60_000;
export const USAGE_MAX_DEVICES = 1_024;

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
/** Tools that read what this tool-server clears when it hands a device over. */
const READS_CAPTURED_DATA = new Set([
  "view-network-logs",
  "view-network-request-details",
  "device-logs",
  "device-logs-stop",
  "native-network-logs",
  "await-network-request",
  "network-capture-stop",
  "react-profiler-stop",
  "react-profiler-status",
  "react-profiler-analyze",
  "native-profiler-stop",
  "native-profiler-analyze",
  "profiler-combined-report",
]);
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
  claimedAt: number;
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

/** What the calls that reached a device left behind, kept past any claim for {@link USAGE_TTL_MS}. */
interface DeviceUse {
  /** The id as the latest call spelled it. */
  device: string;
  /** When this entry last changed, for expiry and eviction. */
  touchedAt: number;
  /** When the last call that reached the device ended. */
  endedAt?: number;
  /** When each capture on the device ends: at its stop, or at its limit. Any caller's stop ends it. */
  captures: Map<string, number>;
}

/** A device that tool calls used, as {@link DeviceClaims.used} reports it. */
export interface UsedDevice {
  device: string;
  /** When a call last used the device; now while `busy`. */
  lastUsedAt: number;
  /** A call is in flight on it, or a capture runs on it. */
  busy: boolean;
}

/**
 * Ends a call: whether it succeeded, what it answered, and whether it used the
 * device. A call refused before its tool ran, or one that only claims or
 * releases the device, did not use it.
 */
export type EndCall = (succeeded?: boolean, result?: unknown, used?: boolean) => void;

/** Another session's live claim on a device of this tool-server. */
export interface Holder {
  session: string;
  since: number;
  hold: Hold;
}

/** A device that a session holds with `claim-device` `hold`, and when that hold lapses. */
export interface HeldDevice {
  device: string;
  session: string;
  /** When the session claimed the device. */
  since: number;
  until: number;
}

export type ClaimResult = { ok: true; done: EndCall } | { ok: false; device: string; hold?: Hold };

/**
 * Which session drives each device. A claim lasts while its session keeps
 * calling: it ends on release, or once the device has had no call in flight
 * for {@link CLAIM_IDLE_TIMEOUT_MS} ({@link HELD_IDLE_TIMEOUT_MS} when held
 * until release), or once its id names another boot. Sessions that wait for a
 * device get it in the order they started waiting.
 */
export class DeviceClaims implements LeaseHolder {
  private readonly claims = new Map<string, Claim>();
  private readonly waiters = new Map<string, Waiter[]>();
  /** Devices with a claim under way, which another tool-server may not take meanwhile. */
  private readonly taking = new Map<string, number>();
  /** Devices with a call without a session under way, which another tool-server may not take meanwhile. */
  private readonly withoutSession = new Map<string, number>();
  /** How the latest call without a session under way spelled each of its devices. */
  private readonly spelledInFlight = new Map<string, string>();
  /** When each device was handed over to another tool-server, until a call that reads captured data learns it. */
  private readonly handedOver = new Map<string, number>();
  /**
   * Each device's use and running captures, whoever called. Kept apart from
   * claims, whose lifetime only decides who gets refused.
   */
  private readonly uses = new Map<string, DeviceUse>();
  private leases?: DeviceLeases;

  constructor(
    private readonly idleTimeoutMs = CLAIM_IDLE_TIMEOUT_MS,
    private readonly now: () => number = () => Date.now(),
    private readonly identify: BootIdentity = bootIdentity
  ) {}

  /**
   * Shares the claims with the other tool-servers of this OS user through
   * `dir`. Before another one takes a device, `free` stops what this one runs
   * on it.
   */
  shareAcrossServers(dir: string, free: (device: string) => Promise<void>): void {
    this.leases = new DeviceLeases(dir, this, (device) => {
      this.handedOver.set(device, this.now());
      return free(device);
    });
  }

  /** Hands every device back to the other tool-servers. */
  stopSharing(): void {
    this.leases?.close();
    this.leases = undefined;
  }

  /**
   * Claims every device for `session` for the length of one call of `toolId`,
   * or names the first one another session or tool-server holds. Call `done`
   * when the call ends, saying whether it succeeded.
   */
  async claim(
    session: string,
    devices: readonly string[],
    toolId?: string,
    args?: unknown
  ): Promise<ClaimResult> {
    const keys = devices.map(foldCase);
    this.count(this.taking, keys, 1);
    try {
      const here = await this.firstHeldHere(session, devices);
      if (here !== undefined) return { ok: false, device: here };
      const elsewhere = await this.leases?.take(keys);
      if (elsewhere) {
        const device = devices[keys.indexOf(elsewhere.device)] ?? elsewhere.device;
        return { ok: false, device, hold: elsewhere.hold };
      }
      return await this.claimHere(session, devices, toolId, args);
    } finally {
      this.count(this.taking, keys, -1);
    }
  }

  /** The first of `devices` another session of this tool-server holds. */
  private async firstHeldHere(
    session: string,
    devices: readonly string[]
  ): Promise<string | undefined> {
    for (const device of devices) {
      const claim = this.liveClaim(device);
      if (claim?.session === session) continue;
      if (claim === undefined) {
        if (this.waitedForByAnother(session, device)) return device;
        continue;
      }
      if (!(await this.isAnotherBoot(claim))) return device;
      this.drop(claim);
      return this.firstHeldHere(session, devices);
    }
    return undefined;
  }

  /** Checked right before the hold, with no `await` between, so two sessions never both claim a device. */
  private claimedMeanwhile(session: string, devices: readonly string[]): string | undefined {
    return devices.find((device) => {
      const claim = this.liveClaim(device);
      if (claim === undefined) return this.waitedForByAnother(session, device);
      return claim.session !== session;
    });
  }

  private async claimHere(
    session: string,
    devices: readonly string[],
    toolId?: string,
    args?: unknown
  ): Promise<ClaimResult> {
    const here =
      (await this.firstHeldHere(session, devices)) ?? this.claimedMeanwhile(session, devices);
    if (here !== undefined) return { ok: false, device: here };

    const held = devices.map((device) => this.hold(device, session));
    return {
      ok: true,
      done: (succeeded = false, result?: unknown, used = true) => {
        for (const claim of held) {
          if (toolId !== undefined) {
            this.trackCapture(claim.captures, toolId, args, succeeded, result);
          }
          if (used) this.recordUse(claim.device, toolId, args, succeeded, result);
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
        const heldLonger = holdsPastCall(result) || this.claimedByAnother(session, devices);
        const askedRecently = this.now() - checkedAt < BOOT_RECHECK_MS;
        const lastTry = deadline - this.now() <= CLAIM_RETRY_MS;
        if (heldLonger && askedRecently && !lastTry) continue;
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
    result.done(false, undefined, false);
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

  /** The live claim of a session other than `session` on `device`. */
  holderOf(device: string, session?: string): Holder | undefined {
    const claim = this.liveClaim(device);
    const hold = this.holdOf(device);
    if (!claim || claim.session === session || !hold) return undefined;
    return { session: claim.session, since: claim.claimedAt, hold };
  }

  heldUntilRelease(): HeldDevice[] {
    return [...this.claims.keys()].flatMap((key) => {
      const claim = this.liveClaim(key);
      const hold = this.holdOf(key);
      if (!claim || hold?.until === "call" || !hold?.untilRelease) return [];
      const { device, session, claimedAt } = claim;
      return [{ device, session, since: claimedAt, until: this.now() + hold.inMs }];
    });
  }

  /** The session first in line for `device`, unless it is `session`. */
  waiterFor(device: string, session?: string): string | undefined {
    const first = this.waiters.get(foldCase(device))?.[0];
    return first?.session === session ? undefined : first?.session;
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
   * Holds `devices` against other tool-servers for a call of `toolId` without
   * a session, until the returned function is called. Such a call is never
   * refused.
   */
  async callWithoutSession(
    devices: readonly string[],
    toolId?: string,
    args?: unknown
  ): Promise<EndCall> {
    const keys = devices.map(foldCase);
    this.count(this.withoutSession, keys, 1);
    // Not a use yet: the call may still be refused or abandoned.
    for (const device of devices) this.spelledInFlight.set(foldCase(device), device);
    if (keys.length > 0) await this.leases?.beVisible(keys);
    return (succeeded = false, result?: unknown, used = true) => {
      this.count(this.withoutSession, keys, -1);
      for (const key of keys) if (!this.withoutSession.has(key)) this.spelledInFlight.delete(key);
      if (!used) return;
      for (const device of devices) this.recordUse(device, toolId, args, succeeded, result);
    };
  }

  /**
   * Each device a call is in flight on, a capture or recording runs on, or a
   * call reached in the past {@link USAGE_TTL_MS}. A claim alone is no use.
   * Reads no device.
   */
  used(): UsedDevice[] {
    const now = this.now();
    this.sweepUses();
    const byKey = new Map<string, UsedDevice>();
    const add = (device: string, lastUsedAt: number | undefined, busy: boolean): void => {
      if (lastUsedAt === undefined && !busy) return;
      const key = foldCase(device);
      const seen = byKey.get(key);
      const at = busy ? now : (lastUsedAt ?? 0);
      byKey.set(key, {
        device: seen && seen.lastUsedAt > at ? seen.device : device,
        lastUsedAt: Math.max(seen?.lastUsedAt ?? 0, at),
        busy: (seen?.busy ?? false) || busy,
      });
    };
    for (const use of this.uses.values()) {
      add(use.device, use.endedAt, this.capturing(use.captures, now));
    }
    for (const key of [...this.claims.keys()]) {
      const claim = this.liveClaim(key);
      if (claim && claim.activeCalls > 0) add(claim.device, undefined, true);
    }
    for (const key of this.withoutSession.keys()) {
      add(this.spelledInFlight.get(key) ?? key, undefined, true);
    }
    return [...byKey.values()];
  }

  /** Says once, to a call of `toolId` that reads captured data, which of `devices` another tool-server took. */
  handOverNote(toolId: string, devices: readonly string[]): string | undefined {
    if (!READS_CAPTURED_DATA.has(toolId)) return undefined;
    const lines: string[] = [];
    for (const device of devices) {
      const at = this.handedOver.get(foldCase(device));
      if (at === undefined) continue;
      this.handedOver.delete(foldCase(device));
      lines.push(
        `Another Argent tool-server took device ${device} at ${new Date(at).toISOString()}, ` +
          `so this tool-server cleared its network captures, network logs, device log captures, and profiler sessions on it.`
      );
    }
    return lines.length > 0 ? lines.join("\n") : undefined;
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
    for (const [key, use] of this.uses) {
      if (keys && !keys.has(key)) continue;
      for (const name of [...use.captures.keys()]) {
        if (name !== RECORDING_HOLD) use.captures.delete(name);
      }
    }
  }

  /**
   * Keeps `device` busy until `until`, as a capture does, while a recording
   * runs on it, and holds it for `session` when that session claims it.
   */
  holdForRecording(session: string | undefined, device: string, until: number): void {
    const key = claimKey(device);
    this.touchUse(key).captures.set(RECORDING_HOLD, until);
    const claim = this.liveClaim(key);
    if (session !== undefined && claim?.session === session) {
      claim.captures.set(RECORDING_HOLD, until);
    }
  }

  /** Ends the hold of a recording on `device`; a claim's idle window starts again. */
  endRecordingHold(device: string): void {
    const key = claimKey(device);
    this.uses.get(foldCase(key))?.captures.delete(RECORDING_HOLD);
    const claim = this.liveClaim(key);
    if (claim?.captures.delete(RECORDING_HOLD)) claim.lastUsedAt = this.now();
  }

  async ownerOf(device: string, session: string | undefined): Promise<ClaimOwner | undefined> {
    const claim = this.liveClaim(device);
    if (claim) {
      if (claim.session === session) return "this session";
      if (!(await this.isAnotherBoot(claim))) return "another session";
      this.drop(claim);
    }
    if (session !== undefined && this.waitedForByAnother(session, device)) {
      return "another session";
    }
    return (await this.leases?.peek(foldCase(device))) ? "another session" : undefined;
  }

  async dropStaleBoot(device: string): Promise<void> {
    const claim = this.liveClaim(device);
    if (claim && (await this.isAnotherBoot(claim))) this.drop(claim);
  }

  isTaking(device: string): boolean {
    return this.taking.has(device);
  }

  isClaimed(device: string): boolean {
    return this.liveClaim(device) !== undefined;
  }

  holdOf(device: string): Hold | undefined {
    const claim = this.liveClaim(device);
    if (!claim) return this.withoutSession.has(device) ? { until: "call" } : undefined;
    if (claim.released) return { until: "call" };
    if (claim.untilRelease) {
      const inMs = this.endOf(claim) - this.now();
      return {
        until: "idle",
        inMs: claim.activeCalls > 0 ? Math.max(inMs, HELD_IDLE_TIMEOUT_MS) : inMs,
        untilRelease: true,
      };
    }
    const captureEnd = Math.max(0, ...claim.captures.values());
    if (claim.activeCalls > 0 && captureEnd <= this.now()) return { until: "call" };
    return {
      until: captureEnd > claim.lastUsedAt ? "capture" : "idle",
      inMs: this.endOf(claim) - this.now(),
    };
  }

  private count(counts: Map<string, number>, keys: readonly string[], change: 1 | -1): void {
    for (const key of keys) {
      const count = (counts.get(key) ?? 0) + change;
      if (count > 0) counts.set(key, count);
      else counts.delete(key);
    }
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

  /**
   * Notes the end of a call that reached `device`, and the capture it started
   * or stopped. Only a stop that succeeded ends a capture here.
   */
  private recordUse(
    device: string,
    toolId?: string,
    args?: unknown,
    succeeded = false,
    result?: unknown
  ): void {
    const use = this.touchUse(device);
    use.endedAt = use.touchedAt;
    if (toolId !== undefined) {
      this.trackCapture(use.captures, toolId, args, succeeded, result, { stopMustSucceed: true });
    }
  }

  /** The use entry of `device`, made the newest and spelled as `device`. */
  private touchUse(device: string): DeviceUse {
    const key = foldCase(device);
    const use = this.uses.get(key) ?? { device, touchedAt: 0, captures: new Map() };
    use.device = device;
    use.touchedAt = this.now();
    // Reinserting keeps the map ordered from least to most recently touched.
    this.uses.delete(key);
    this.uses.set(key, use);
    this.sweepUses();
    return use;
  }

  /** Drops uses older than {@link USAGE_TTL_MS}, then the least recent past {@link USAGE_MAX_DEVICES}, sparing running captures. */
  private sweepUses(): void {
    const now = this.now();
    for (const [key, use] of this.uses) {
      if (now - use.touchedAt < USAGE_TTL_MS) break;
      if (this.capturing(use.captures, now)) continue;
      this.uses.delete(key);
    }
    // Past the cap, a device with a running capture goes only once no other is left.
    for (const spareCaptures of [true, false]) {
      for (const [key, use] of this.uses) {
        if (this.uses.size <= USAGE_MAX_DEVICES) return;
        if (spareCaptures && this.capturing(use.captures, now)) continue;
        this.uses.delete(key);
      }
    }
  }

  private capturing(captures: ReadonlyMap<string, number>, now: number): boolean {
    for (const end of captures.values()) if (end > now) return true;
    return false;
  }

  private trackCapture(
    captures: Map<string, number>,
    toolId: string,
    args: unknown,
    succeeded: boolean,
    result: unknown,
    { stopMustSucceed = false } = {}
  ): void {
    const recorded = toolId === RECORDED_STEP_TOOL;
    const step = recorded ? recordedStep(args) : { tool: toolId, args };
    if (step === undefined) return;
    const { tool } = step;
    const answer = recorded ? (result as { toolResult?: unknown } | undefined)?.toolResult : result;
    // A step line that did not pass answers too, with nothing recorded: its
    // capture did not start.
    const ran = !recorded || (result as { recorded?: unknown } | undefined)?.recorded !== undefined;
    if (succeeded && ran && CAPTURE_STARTS.has(tool)) {
      const holdMs = captureHoldMs(answer);
      if (holdMs !== undefined) captures.set(captureKey(tool, step.args), this.now() + holdMs);
    }
    const start = CAPTURE_STOPS[tool];
    if (start === undefined) return;
    if (stopMustSucceed && !(succeeded && ran && !stillRecording(answer))) return;
    captures.delete(captureKey(start, step.args));
  }

  private claimedByAnother(session: string, devices: readonly string[]): boolean {
    return devices.some((device) => {
      const claim = this.liveClaim(device);
      return claim !== undefined && claim.session !== session;
    });
  }

  private waitedForByAnother(session: string, device: string): boolean {
    return this.waiterFor(device, session) !== undefined;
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
    if (claim.activeCalls === 0 && this.now() > this.endOf(claim)) {
      this.claims.delete(foldCase(device));
      return undefined;
    }
    return claim;
  }

  /** When `claim` lapses unless a call comes first. */
  private endOf(claim: Claim): number {
    const idleSince = Math.max(claim.lastUsedAt, ...claim.captures.values());
    const timeoutMs = claim.untilRelease ? HELD_IDLE_TIMEOUT_MS : this.idleTimeoutMs;
    return idleSince + timeoutMs;
  }

  private hold(device: string, session: string): Claim {
    const existing = this.liveClaim(device);
    const claim = existing ?? {
      device,
      session,
      claimedAt: this.now(),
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

/** Another tool-server refused with a claim that outlasts its current call. */
function holdsPastCall(result: ClaimResult): boolean {
  return !result.ok && result.hold !== undefined && result.hold.until !== "call";
}

/** The tool an e2e-add-step call runs, and its arguments: a step line that is one `tool:` step. */
function recordedStep(args: unknown): { tool: string; args: unknown } | undefined {
  const { step } = (args ?? {}) as { step?: unknown };
  if (typeof step !== "string") return undefined;
  let value: unknown;
  try {
    value = yamlParse(step);
  } catch {
    return undefined;
  }
  if (Array.isArray(value) && value.length === 1) value = value[0];
  const { tool, args: stepArgs } = (value ?? {}) as { tool?: unknown; args?: unknown };
  return typeof tool === "string" ? { tool: canonicalToolId(tool), args: stepArgs } : undefined;
}

/** One capture per app where the capture is per app (`bundleId`), else one per tool. */
function captureKey(startTool: string, args: unknown): string {
  const { bundleId } = (args ?? {}) as { bundleId?: unknown };
  return typeof bundleId === "string" ? `${startTool}:${bundleId}` : startTool;
}

/** A stop that answers that a layer may still record did not end the capture. */
function stillRecording(result: unknown): boolean {
  const { layers } = (result ?? {}) as { layers?: unknown };
  return Array.isArray(layers) && layers.some((layer) => layer?.armed === true);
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
  constructor(
    device: string,
    session?: string,
    hold?: Hold,
    message = deviceInUseMessage(device, session, hold)
  ) {
    super(message);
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

/** Ids that open a new device on each boot; boot-device claims the device it opened instead. */
function opensNewDevice(id: string): boolean {
  return isCloudAndroidDeviceId(id) || parseWebDriverBootId(id) !== null;
}

/**
 * The devices a call acts on: `udid`, `device_id`, `devices`, and e2e-execute's
 * `device` and `device_map`.
 */
export function claimTargets(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const record = args as Record<string, unknown>;
  const ids = [record.udid, record.device_id, record.device];
  if (Array.isArray(record.devices)) ids.push(...record.devices);
  const map = record.device_map;
  if (map && typeof map === "object" && !Array.isArray(map)) ids.push(...Object.values(map));
  const named = ids.filter(
    (id): id is string => typeof id === "string" && id.length > 0 && !opensNewDevice(id)
  );
  return [...new Set(named.map(claimKey))];
}

/** The session a header names, `undefined` when absent, or `null` for an unusable one. */
export function parseSession(header: string | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  const session = header.trim();
  return isValidSession(session) ? session : null;
}

export function deviceInUseMessage(device: string, session?: string, hold?: Hold): string {
  if (hold?.until === "idle" && hold.untilRelease) {
    return (
      `Device ${device} is held by a session of another Argent tool-server (a different install or Argent home) ` +
      `until that session calls release-device or leaves the device idle for ${duration(hold.inMs)} more. ` +
      `Pick another device from list-devices or ask the user.`
    );
  }
  if (hold) {
    return (
      `Device ${device} is in use by another Argent tool-server (a different install or Argent home). ` +
      `${holdEnd(hold)} Pick another device from list-devices, retry later, or ask the user.`
    );
  }
  const holder = deviceClaims.holderOf(device, session);
  const waiter = deviceClaims.waiterFor(device, session);
  if (holder) return heldHereMessage(device, holder, waiter);
  if (waiter !== undefined) {
    return (
      `Argent session ${waiter} is waiting for device ${device} and gets it next. ` +
      `Pick another device from list-devices or ask the user.`
    );
  }
  return (
    `Device ${device} is in use by another Argent session. Pick another device from list-devices, ` +
    `retry after ${CLAIM_IDLE_SECONDS} s (the claim ends once the device is idle that long), or ask the user.`
  );
}

function heldHereMessage(
  device: string,
  { session, since, hold }: Holder,
  waiter: string | undefined
): string {
  const by = `Device ${device} has been claimed by Argent session ${session} since ${isoSeconds(since)}`;
  const held = hold.until === "idle" && hold.untilRelease === true;
  const claim = held
    ? `${by}, held with claim-device. It lapses in ${duration(hold.inMs)} unless that session calls release-device sooner or uses the device again.`
    : `${by} through its tool calls. ${holdEnd(hold)}`;
  if (waiter !== undefined) {
    return (
      `${claim} Argent session ${waiter} is waiting for it and gets it next. ` +
      `Pick another device from list-devices or ask the user.`
    );
  }
  if (held) return `${claim} Pick another device from list-devices or ask the user.`;
  return `${claim} Pick another device from list-devices, retry then, or ask the user.`;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function holdEnd(hold: Hold): string {
  if (hold.until === "call")
    return `Its claim ends at most ${CLAIM_IDLE_SECONDS} s after its current call.`;
  if (hold.until === "idle") return `Its claim ends in ${duration(hold.inMs)}.`;
  return (
    `Its claim ends ${CLAIM_IDLE_SECONDS} s after its capture stops, ` +
    `at the latest in ${Math.ceil(hold.inMs / 60_000)} min.`
  );
}

export async function heldByAnotherSession(
  session: string | undefined,
  deviceId: string
): Promise<boolean> {
  if (!session) return false;
  return (await deviceClaims.ownerOf(claimKey(deviceId), session)) === "another session";
}

function duration(ms: number): string {
  return ms < 2 * 60_000 ? `${Math.ceil(ms / 1_000)} s` : `${Math.ceil(ms / 60_000)} min`;
}

/** Claims a device a tool picked itself, after the HTTP gate saw no device in its arguments. */
export function claimPickedDevice(session: string | undefined, deviceId: string): Promise<EndCall> {
  return claimPickedDevices(session, [deviceId]);
}

/** Claims all of `deviceIds` or, when another session holds one, none of them. */
export async function claimPickedDevices(
  session: string | undefined,
  deviceIds: readonly string[]
): Promise<EndCall> {
  const keys = deviceIds.map(claimKey);
  if (!session) return deviceClaims.callWithoutSession(keys);
  const claim = await deviceClaims.claim(session, keys);
  if (!claim.ok) {
    throw new DeviceInUseError(claim.device, session, claim.hold);
  }
  return claim.done;
}
