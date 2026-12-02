import { FAILURE_CODES, isValidSession, withFailureSignal } from "@argent/registry";
import { ensureCdpReachable } from "../chromium-server/cdp-session";
import { adbShell } from "./adb";
import { runEmuConsole } from "./emulator-console";
import { canonicalDeviceId } from "./debugger/device-alias";
import { classifyDevice, isAndroidEmulatorSerial, parseChromiumCdpPort } from "./device-info";
import { externalNativeId } from "./external-devices";
import { CLOUD_ANDROID_DEVICE_ID } from "./cloud-android/leases";

const CLAIM_IDLE_SECONDS = 60;
const CLAIM_IDLE_TIMEOUT_MS = CLAIM_IDLE_SECONDS * 1_000;
const BOOT_PROBE_DEADLINE_MS = 3_000;
const CAPTURE_HOLD_MS = 30 * 60_000;

/** Each stop tool and the start tool whose capture it ends. */
const CAPTURE_STOPS: Readonly<Record<string, string>> = {
  "network-capture-stop": "network-capture-start",
  "screen-recording-stop": "screen-recording-start",
  "react-profiler-stop": "react-profiler-start",
  "native-profiler-stop": "native-profiler-start",
};
const CAPTURE_STARTS = new Set(Object.values(CAPTURE_STOPS));

export const RELEASE_DEVICE_TOOL_ID = "release-device";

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
  /** When each running capture started: the claim lasts until it stops, for at most {@link CAPTURE_HOLD_MS}. */
  captures: Map<string, number>;
  /** Released while a call was in flight: the claim ends when the last call does. */
  released?: boolean;
}

export type ClaimResult =
  { ok: true; done: (succeeded?: boolean) => void } | { ok: false; device: string };

/**
 * Which session drives each device. A claim lasts while its session keeps
 * calling: it ends on release, or once the device has had no call in flight
 * for {@link CLAIM_IDLE_TIMEOUT_MS}, or once its id names another boot.
 */
export class DeviceClaims {
  private readonly claims = new Map<string, Claim>();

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
  async claim(session: string, devices: readonly string[], toolId?: string): Promise<ClaimResult> {
    for (const device of devices) {
      const claim = this.liveClaim(device);
      if (claim === undefined || claim.session === session) continue;
      if (!(await this.isAnotherBoot(claim))) return { ok: false, device };
      this.drop(claim);
      return this.claim(session, devices, toolId);
    }

    const held = devices.map((device) => this.hold(device, session));
    return {
      ok: true,
      done: (succeeded = false) => {
        for (const claim of held) {
          if (toolId !== undefined) this.trackCapture(claim, toolId, succeeded);
          claim.activeCalls -= 1;
          claim.lastUsedAt = this.now();
          claim.boot = this.reidentify(claim);
          if (claim.released && claim.activeCalls === 0) this.drop(claim);
        }
      },
    };
  }

  /**
   * Releases `session`'s claim on `device`, or on every device it holds. A
   * device with a call in flight stays claimed until that call ends. Returns
   * the released devices.
   */
  release(session: string, device?: string): string[] {
    const released: string[] = [];
    for (const key of [...this.claims.keys()]) {
      const claim = this.liveClaim(key);
      if (!claim || claim.released || claim.session !== session) continue;
      if (device !== undefined && key !== foldCase(device)) continue;
      if (claim.activeCalls > 0) claim.released = true;
      else this.claims.delete(key);
      released.push(claim.device);
    }
    return released;
  }

  async ownerOf(device: string, session: string | undefined): Promise<ClaimOwner | undefined> {
    const claim = this.liveClaim(device);
    if (!claim) return undefined;
    if (claim.session === session) return "this session";
    if (!(await this.isAnotherBoot(claim))) return "another session";
    this.drop(claim);
    return undefined;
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

  private trackCapture(claim: Claim, toolId: string, succeeded: boolean): void {
    if (succeeded && CAPTURE_STARTS.has(toolId)) claim.captures.set(toolId, this.now());
    const start = CAPTURE_STOPS[toolId];
    if (start !== undefined) claim.captures.delete(start);
  }

  private drop(claim: Claim): void {
    const key = foldCase(claim.device);
    if (this.claims.get(key) === claim) this.claims.delete(key);
  }

  private liveClaim(device: string): Claim | undefined {
    const claim = this.claims.get(foldCase(device));
    if (!claim) return undefined;
    const capturing = [...claim.captures.values()].some(
      (startedAt) => this.now() - startedAt <= CAPTURE_HOLD_MS
    );
    if (
      claim.activeCalls === 0 &&
      !capturing &&
      this.now() - claim.lastUsedAt > this.idleTimeoutMs
    ) {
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

/** Refuses a call with `DEVICE_IN_USE`; the HTTP layer answers it with 409. */
export class DeviceInUseError extends Error {
  constructor(device: string) {
    super(deviceInUseMessage(device));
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
  return UUID_SHAPE.test(id) ? id.toUpperCase() : id;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The devices a call acts on: `udid`, `device_id`, `devices`, e2e-execute's
 * `device`, and those in e2e-add-step's JSON `args`.
 */
export function claimTargets(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const record = args as Record<string, unknown>;
  const ids = [record.udid, record.device_id, record.device];
  if (Array.isArray(record.devices)) ids.push(...record.devices);
  const named = ids.filter(
    (id): id is string => typeof id === "string" && id.length > 0 && id !== CLOUD_ANDROID_DEVICE_ID
  );
  const stepTargets = typeof record.args === "string" ? claimTargets(parseJson(record.args)) : [];
  return [...new Set([...named.map(claimKey), ...stepTargets])];
}

/** The session a header names, `undefined` when absent, or `null` for an unusable one. */
export function parseSession(header: string | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  const session = header.trim();
  return isValidSession(session) ? session : null;
}

export function deviceInUseMessage(device: string): string {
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
    throw new DeviceInUseError(claim.device);
  }
  return claim.done;
}
