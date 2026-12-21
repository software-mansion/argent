import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SIMCTL_KILL_SIGNAL } from "./simctl-config";
import {
  configuredAdditionalDeviceSets,
  deviceSetForUdid,
  rememberDeviceSet,
  simctlPrefix,
  type DeviceSetPath,
} from "./ios-device-sets";
import { externalNativeId, isExternalId } from "./external-devices";
import { resolveDevice } from "./device-info";
import { XcodeFirstLaunchPendingError } from "./dependency-errors";
import { xcodeInstallInstruction } from "./xcode-first-launch";

const execFileAsync = promisify(execFile);

export interface IosSimulator {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  runtimeKind?: "mobile" | "tv";
  /** Owning CoreSimulator device-set directory; absent for the default set. */
  deviceSet?: string;
  /**
   * Present, and true, for a foldable simulator: one whose device-type profile
   * lists more than one integrated display (the iPhone Duo's cover and inner
   * panels). Absent on every other device, so their listing is unchanged.
   */
  foldable?: true;
}

interface SimctlDevice {
  udid: string;
  name: string;
  state: string;
  deviceTypeIdentifier: string;
  isAvailable: boolean;
}

interface SimctlOutput {
  devices: Record<string, SimctlDevice[]>;
}

const SIMCTL_LIST_TIMEOUT_MS = 10_000;

/** What to tell an agent after a `simctl list` timeout; `retry` names the call to repeat. */
export function simctlListTimeoutAdvice(retry: string): string {
  return (
    `\`xcrun simctl list\` did not answer within ${SIMCTL_LIST_TIMEOUT_MS / 1000}s. ` +
    `CoreSimulatorService is probably still starting, which can take about a minute after a ` +
    `reboot, so call ${retry} again shortly. If it keeps timing out and Xcode was just updated, ` +
    `ask the user to ${xcodeInstallInstruction()}; otherwise restart CoreSimulatorService.`
  );
}

interface IosSimulatorScan {
  simulators: IosSimulator[];
  /** Some set's `simctl list` timed out, so the list is incomplete. */
  timedOut: boolean;
}

/** Undefined for a runtime that is neither iOS nor tvOS, such as watchOS or visionOS (`xrOS`). */
export function simulatorRuntimeKind(runtimeId: string): "mobile" | "tv" | undefined {
  if (runtimeId.includes("tvOS")) return "tv";
  return runtimeId.includes("iOS") ? "mobile" : undefined;
}

/**
 * The listing of each device set that is still running, by set path (`""` for
 * the default set).
 */
const inFlightSetListings = new Map<string, Promise<IosSimulatorScan>>();

/**
 * List one device set's iOS/tvOS simulators; none on any failure but the refusal
 * while Xcode's component install is pending. Read as an empty set, it would
 * make a simulator's type lookup answer "not tvOS, not foldable".
 *
 * Callers that ask for the same set while its listing is still running share
 * that one `simctl` call, such as the foldable checks of several simulators an
 * external provider lends from one set. Each caller gets its own copies.
 *
 * @throws XcodeFirstLaunchPendingError
 */
async function listDeviceSetSimulators(deviceSet: DeviceSetPath): Promise<IosSimulatorScan> {
  const key = deviceSet ?? "";
  let listing = inFlightSetListings.get(key);

  if (!listing) {
    const started = readDeviceSetSimulators(deviceSet).finally(() => {
      if (inFlightSetListings.get(key) === started) inFlightSetListings.delete(key);
    });
    listing = started;
    inFlightSetListings.set(key, listing);
  }

  const { simulators, timedOut } = await listing;
  return { simulators: simulators.map((simulator) => ({ ...simulator })), timedOut };
}

/** @throws XcodeFirstLaunchPendingError */
async function readDeviceSetSimulators(deviceSet: DeviceSetPath): Promise<IosSimulatorScan> {
  // simctl materializes a missing `--set` directory as a side effect, so a
  // config typo would leave a stray directory on disk.
  if (deviceSet && !fs.existsSync(deviceSet)) return { simulators: [], timedOut: false };
  try {
    const { stdout } = await execFileAsync(
      "xcrun",
      [...simctlPrefix(deviceSet), "list", "devices", "--json"],
      { timeout: SIMCTL_LIST_TIMEOUT_MS, killSignal: SIMCTL_KILL_SIGNAL }
    );
    const data: SimctlOutput = JSON.parse(stdout);
    const out: IosSimulator[] = [];
    const deviceTypes: string[] = [];
    for (const [runtimeId, devices] of Object.entries(data.devices)) {
      const runtimeKind = simulatorRuntimeKind(runtimeId);
      if (!runtimeKind) continue;
      for (const d of devices) {
        if (!d.isAvailable) continue;
        out.push({
          udid: d.udid,
          name: d.name,
          state: d.state,
          runtime: runtimeId,
          runtimeKind,
          ...(deviceSet ? { deviceSet } : {}),
        });
        deviceTypes.push(d.deviceTypeIdentifier);
      }
    }
    // A foldable is told from its device-type profile, not from any running
    // service: `list-devices` runs before a simulator-server exists. The
    // per-type verdict is memoized, so the listing pays for it once per type.
    await Promise.all(
      out.map(async (sim, i) => {
        if (sim.runtimeKind !== "mobile") return;
        const foldable = await isFoldableDeviceType(deviceTypes[i]!);
        foldableCache.set(sim.udid, foldable);
        if (foldable) sim.foldable = true;
      })
    );
    return { simulators: out, timedOut: false };
  } catch (err) {
    if (err instanceof XcodeFirstLaunchPendingError) throw err;
    return { simulators: [], timedOut: (err as { killed?: boolean }).killed === true };
  }
}

/**
 * List available iOS and tvOS simulators across the default device set and every
 * configured additional set (`ios.additionalDeviceSets`). Each device is tagged
 * with its owning set and remembered in the UDID → device-set map, so later
 * per-device simctl calls target the right set. Empty when xcrun is missing or
 * every set fails, keeping the rest of the tool surface usable off macOS.
 *
 * @throws XcodeFirstLaunchPendingError
 */
export async function listIosSimulators(): Promise<IosSimulator[]> {
  return (await scanIosSimulators()).simulators;
}

/**
 * {@link listIosSimulators}, plus whether any set's `simctl list` timed out, as it
 * does on a cold CoreSimulatorService (up to about a minute after a reboot).
 *
 * @throws XcodeFirstLaunchPendingError
 */
export async function scanIosSimulators(): Promise<IosSimulatorScan> {
  const sets: DeviceSetPath[] = [null, ...configuredAdditionalDeviceSets()];
  const perSet = await Promise.all(sets.map(listDeviceSetSimulators));
  const out: IosSimulator[] = [];
  const seen = new Set<string>();
  for (const { simulators } of perSet) {
    for (const sim of simulators) {
      // A UDID lives in exactly one set; first sighting wins, guarding against
      // a set listed twice in the config.
      if (seen.has(sim.udid)) continue;
      seen.add(sim.udid);
      rememberDeviceSet(sim.udid, sim.deviceSet ?? null);
      out.push(sim);
    }
  }
  return { simulators: out, timedOut: perSet.some((set) => set.timedOut) };
}

// A simulator's runtime kind is fixed at creation, so memoize per-UDID and keep
// the hot describe/screenshot path off `simctl list`.
const runtimeKindCache = new Map<string, "mobile" | "tv">();
const runtimeKindLookups = new Map<string, Promise<"mobile" | "tv" | undefined>>();

/**
 * Runtime kind of an iOS-shaped simulator UDID, or undefined when it isn't a
 * known available simulator (or xcrun is missing).
 *
 * `resolveDevice` classifies by UDID shape alone — tvOS and iOS sims are both
 * 8-4-4-4-12 UUIDs tagged `platform: "ios"` — so paths that must branch on tvOS
 * (describe, screenshot) call this for the real runtime.
 */
export async function getSimulatorRuntimeKind(udid: string): Promise<"mobile" | "tv" | undefined> {
  const cached = runtimeKindCache.get(udid);
  if (cached) return cached;
  const inFlight = runtimeKindLookups.get(udid);
  if (inFlight) return inFlight;
  const lookup = lookUpRuntimeKind(udid).finally(() => runtimeKindLookups.delete(udid));
  runtimeKindLookups.set(udid, lookup);
  return lookup;
}

async function lookUpRuntimeKind(udid: string): Promise<"mobile" | "tv" | undefined> {
  const kind = (await findIosSimulator(udid))?.runtimeKind;
  if (kind) runtimeKindCache.set(udid, kind);
  return kind;
}

export async function findIosSimulator(udid: string): Promise<IosSimulator | undefined> {
  return (await lookUpIosSimulator(udid)).found;
}

/**
 * {@link findIosSimulator}, plus whether a listing that could have held the
 * UDID timed out, so a miss is not evidence that the simulator is gone.
 */
export async function lookUpIosSimulator(
  udid: string
): Promise<{ found: IosSimulator | undefined; timedOut: boolean }> {
  /**
   * An external provider's simulator is not in any configured set, so the
   * all-sets listing cannot see it. Scope to the set the provider declared and
   * match on the native UDID.
   */
  const { simulators, timedOut } = isExternalId(udid)
    ? await listDeviceSetSimulators(await deviceSetForUdid(udid))
    : await scanIosSimulators();

  const native = externalNativeId(udid);

  return { found: simulators.find((s) => s.udid === native), timedOut };
}

/** True when the given iOS-shaped UDID is actually a tvOS (Apple TV) simulator. */
export async function isTvOsSimulator(udid: string): Promise<boolean> {
  return (await getSimulatorRuntimeKind(udid)) === "tv";
}

/**
 * Memoize a runtime-kind verdict a caller already resolved out-of-band — the
 * tv-control factory holds one from the simulator list it fetches to validate the
 * target — so the synchronous telemetry reader can refine that device without a
 * redundant `simctl` probe. Mirrors how `getAndroidRuntimeKind` warms the Android
 * TV factory's cache.
 */
export function cacheSimulatorRuntimeKind(udid: string, kind: "mobile" | "tv" | undefined): void {
  if (kind) runtimeKindCache.set(udid, kind);
}

/**
 * Cache-only view of a UDID's runtime kind: it NEVER runs `simctl`, so the
 * telemetry hot path can distinguish tvOS from iOS when the kind is already known
 * and fall back to the coarse platform otherwise. Warmed by the
 * describe/screenshot/keyboard/screen-recording and tv-control paths any real
 * tvOS session exercises.
 */
export function getCachedSimulatorRuntimeKind(udid: string): "mobile" | "tv" | undefined {
  return runtimeKindCache.get(udid);
}

/** Test-only: clear the iOS memos and in-flight set listings so cases don't leak verdicts. */
export function __resetSimulatorRuntimeKindCacheForTesting(): void {
  runtimeKindCache.clear();
  inFlightSetListings.clear();
  runtimeKindLookups.clear();
  foldableCache.clear();
  deviceTypeFoldableCache.clear();
  deviceTypeBundlePaths = null;
  deviceTypeReread = null;
}

// ─── Foldable simulators ───────────────────────────────────────────────

/**
 * Whether a device type is foldable, memoized by identifier: the profile is
 * static for the selected Xcode, and `list-devices` is called often.
 */
const deviceTypeFoldableCache = new Map<string, Promise<boolean>>();
/** Device-type identifier → `.simdevicetype` bundle path, from `simctl list devicetypes`. */
let deviceTypeBundlePaths: Promise<Map<string, string>> | null = null;
/** The re-read under way for identifiers the listing did not know. */
let deviceTypeReread: Promise<Map<string, string>> | null = null;
/** Per-UDID verdict, filled by every listing and by {@link isFoldableSimulator}. */
const foldableCache = new Map<string, boolean>();

async function listDeviceTypeBundlePaths(): Promise<Map<string, string>> {
  try {
    const { stdout } = await execFileAsync(
      "xcrun",
      [...simctlPrefix(null), "list", "devicetypes", "--json"],
      { timeout: 10_000, killSignal: SIMCTL_KILL_SIGNAL }
    );
    const data = JSON.parse(stdout) as {
      devicetypes?: Array<{ identifier?: string; bundlePath?: string }>;
    };
    const out = new Map<string, string>();
    for (const t of data.devicetypes ?? []) {
      if (typeof t.identifier === "string" && typeof t.bundlePath === "string") {
        out.set(t.identifier, t.bundlePath);
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * The bundle path of a device type. The listing is memoized for the process,
 * and re-read once for an identifier it does not know — a device type added
 * by an Xcode switch since the first listing — before that type is given up on.
 * Identifiers that miss while a re-read is under way share it.
 */
async function deviceTypeBundlePath(identifier: string): Promise<string | undefined> {
  deviceTypeBundlePaths ??= listDeviceTypeBundlePaths();
  const paths = await deviceTypeBundlePaths;
  if (paths.has(identifier)) return paths.get(identifier);
  if (!deviceTypeReread) {
    const reread = listDeviceTypeBundlePaths();
    deviceTypeReread = reread;
    deviceTypeBundlePaths = reread;
    void reread.finally(() => {
      if (deviceTypeReread === reread) deviceTypeReread = null;
    });
  }
  return (await deviceTypeReread).get(identifier);
}

/**
 * Count the integrated displays a device-type profile declares. The profile's
 * `capabilities.displays` also lists the tvOut, carPlay and resizable-scene
 * surfaces; only `integrated` ones are panels the guest can render to.
 */
async function countIntegratedDisplays(bundlePath: string): Promise<number> {
  const plist = path.join(bundlePath, "Contents", "Resources", "capabilities.plist");
  if (!fs.existsSync(plist)) return 0;
  try {
    const { stdout } = await execFileAsync(
      "plutil",
      ["-extract", "capabilities.displays", "json", "-o", "-", plist],
      { timeout: 5_000 }
    );
    const displays = JSON.parse(stdout) as Array<{ displayType?: string }>;
    if (!Array.isArray(displays)) return 0;
    return displays.filter((d) => d?.displayType === "integrated").length;
  } catch {
    return 0;
  }
}

/**
 * Whether a device type is foldable: its profile lists more than one
 * integrated display. False for any type whose profile cannot be read, so an
 * unreadable profile degrades to the single-panel behaviour every device had
 * before there were foldables. Asked once per type: callers that ask while
 * the answer is on its way wait for the same one.
 */
export function isFoldableDeviceType(identifier: string): Promise<boolean> {
  let foldable = deviceTypeFoldableCache.get(identifier);
  if (!foldable) {
    foldable = deviceTypeBundlePath(identifier).then(async (bundlePath) =>
      bundlePath ? (await countIntegratedDisplays(bundlePath)) > 1 : false
    );
    deviceTypeFoldableCache.set(identifier, foldable);
  }
  return foldable;
}

/**
 * The device types known to be foldable, for a remote simulator. Its profile
 * is on the runner, and the runner's listing does not say whether the type is
 * foldable. This machine's Xcode may not know the type, or not be there at all.
 */
export const KNOWN_FOLDABLE_DEVICE_TYPES: ReadonlySet<string> = new Set([
  "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
]);

/** Whether a remote simulator of this device type is foldable, as far as this machine can tell. */
export async function isRemoteFoldableDeviceType(identifier: string): Promise<boolean> {
  return KNOWN_FOLDABLE_DEVICE_TYPES.has(identifier) || (await isFoldableDeviceType(identifier));
}

/**
 * Whether the simulator behind `udid` is foldable. Memoized per UDID like the
 * runtime kind, and warmed by every listing, so the hot paths that ask
 * (the simulator-server factory, the visual tools) rarely pay for `simctl`.
 * False for a UDID no listing knows.
 */
export async function isFoldableSimulator(udid: string): Promise<boolean> {
  return (await checkFoldableSimulator(udid)) === true;
}

/**
 * {@linkcode isFoldableSimulator} or `"timed-out"` when the UDID was not found
 * because a `simctl list` that could have held it timed out. The answer is
 * then unknown, not "not foldable".
 */
export async function checkFoldableSimulator(udid: string): Promise<boolean | "timed-out"> {
  const device = resolveDevice(udid);
  if (device.platform !== "ios" || device.kind !== "simulator") return false;
  const cached = foldableCache.get(udid);
  if (cached !== undefined) return cached;
  const { found, timedOut } = await lookUpIosSimulator(udid);
  // A listing that did not see the UDID at all is not evidence about it;
  // memoize only what a listing answered.
  if (!found) return timedOut ? "timed-out" : false;
  const foldable = found.foldable === true;
  foldableCache.set(udid, foldable);
  return foldable;
}
