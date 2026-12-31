import { ServiceState } from "@argent/registry";
import type { Platform, Registry, ServiceSnapshot } from "@argent/registry";
import {
  SIMULATOR_SERVER_NAMESPACE,
  type SimulatorServerApi,
} from "../../blueprints/simulator-server";
import { IOS_DEVICE_RUNNER_NAMESPACE } from "../../blueprints/ios-device-runner";
import {
  NATIVE_DEVTOOLS_NAMESPACE,
  type NativeDevtoolsApi,
} from "../../blueprints/native-devtools";
import { ANDROID_DEVTOOLS_NAMESPACE } from "../../blueprints/android-devtools";
import { ANDROID_NETWORK_SHAPER_NAMESPACE } from "../../blueprints/android-network-shaper";
import { ANDROID_CHROME_CDP_NAMESPACE } from "../../blueprints/android-chrome-cdp";
import { CHROMIUM_CDP_NAMESPACE } from "../../blueprints/chromium-cdp";
import { CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE } from "../../blueprints/chromium-js-runtime-debugger";
import { TV_CONTROL_NAMESPACE } from "../../blueprints/tv-control";
import { ANDROID_TV_CONTROL_NAMESPACE } from "../../blueprints/android-tv-control";
import { AX_SERVICE_NAMESPACE } from "../../blueprints/ax-service";
import { AUDIO_RECORDING_SESSION_NAMESPACE } from "../../blueprints/audio-recording-session";
import { SCREEN_RECORDING_SESSION_NAMESPACE } from "../../blueprints/screen-recording-session";
import { IOS_AUDIO_SESSION_NAMESPACE } from "../../blueprints/ios-audio-session";
import { IOS_REMOTE_AUDIO_SESSION_NAMESPACE } from "../../blueprints/ios-remote-audio-session";
import { NATIVE_PROFILER_SESSION_NAMESPACE } from "../../blueprints/native-profiler-session";
import { JS_RUNTIME_DEBUGGER_NAMESPACE } from "../../blueprints/js-runtime-debugger";
import { NETWORK_INSPECTOR_NAMESPACE } from "../../blueprints/network-inspector";
import { REACT_PROFILER_SESSION_NAMESPACE } from "../../blueprints/react-profiler-session";
import { MACOS_APP_NAMESPACE } from "../../blueprints/macos-app";
import { DEVICE_LOG_CAPTURE_NAMESPACE } from "../../blueprints/device-log-capture";
import { ANDROID_NETWORK_INSPECTOR_NAMESPACE } from "../../blueprints/android-network-inspector";
import { isLogicalKeyedDevice } from "../../utils/debugger/device-alias";
import { claimKey, type HeldDevice, type UsedDevice } from "../../utils/device-claims";
import { classifyDevice } from "../../utils/device-info";
import { externalNativeId, isExternalDeviceUrn, isExternalId } from "../../utils/external-devices";

/**
 * The one URN matcher both `stop-simulator-server` and
 * `stop-all-simulator-servers` resolve a device id through — case-insensitively
 * and `:tcp`-aware — so a udid names the same URNs in either tool.
 *
 * Only MATCHING is shared. Each tool picks its own namespace set, and
 * `stop-simulator-server` picks its from `resolveDevice().platform`, whose
 * prefix tests are case-SENSITIVE, so a mis-cased id can still land on the
 * wrong set there.
 */

/**
 * Every discriminator a device-scoped URN appends after the device id. Only
 * `:tcp` exists — `axServiceRef` and `nativeDevtoolsRef` mint it for
 * `transport: "tcp"`, which no call site passes today (the remote host's
 * forced-TCP choice is made inside the factory, after the ref fixed the URN).
 * Matched anyway so the two stop tools cannot drift the moment one does.
 *
 * Enumerated rather than "anything after a colon": a device id can itself end
 * in `:<something>` — an adb-over-wifi serial is `192.168.1.5:5555` — and a
 * wildcard would let a bare `192.168.1.5` claim every device at that address.
 */
const URN_SUFFIXES = ["", ":tcp"] as const;

/**
 * Namespaces whose URN interposes the Metro port between the namespace and the
 * device id: `<Namespace>:<port>:<deviceId>`. Matched as the plain shape, they
 * would report every debugger session as belonging to no device.
 *
 * Only the FIRST colon is consumed, so a wireless adb serial
 * (`JsRuntimeDebugger:8081:192.168.1.5:5555`) still resolves whole.
 */
export const PORT_KEYED_NAMESPACES: readonly string[] = [
  JS_RUNTIME_DEBUGGER_NAMESPACE,
  // Both depend on `JsRuntimeDebugger:<payload>`, so a cascade already reaps
  // them; listed so `stopped` names them instead of leaving the caller to infer
  // them from the debugger line.
  NETWORK_INSPECTOR_NAMESPACE,
  REACT_PROFILER_SESSION_NAMESPACE,
];

/**
 * Namespaces whose URN appends the app after the device id:
 * `<Namespace>:<deviceId>:<package>`. The LAST colon separates them: an
 * Android package name cannot contain one, while a wireless adb serial
 * (`AndroidNetworkInspector:192.168.1.5:5555:com.example`) can. Their device
 * id is the adb serial even when the service was asked for with an `ext:` id.
 */
const APP_KEYED_NAMESPACES: readonly string[] = [ANDROID_NETWORK_INSPECTOR_NAMESPACE];

/**
 * Every namespace whose service belongs to exactly one device. Membership is
 * "does `dispose()` reap a resource that outlives the call", with two
 * exceptions: `AndroidTvControl` is stateless adb shell-outs with a no-op
 * dispose, listed so the snapshot drains fully; and the dependents a cascade
 * would reach anyway (`NetworkInspector`, `ReactProfilerSession`,
 * `ChromiumJsRuntimeDebugger`) are listed so `stopped` names them rather than
 * tearing them down silently. `ChromiumJsRuntimeDebugger` belongs here and not
 * in {@link PORT_KEYED_NAMESPACES} because its URN is the plain
 * `<ns>:<deviceId>` shape.
 *
 * Owning none of these is not a bad id: Vega is driven by shell-outs — the
 * `vega` CLI for boot and launch, adb for describe, screenshot and the remote —
 * so a Vega serial holds a live service only once `debugger-connect` or a
 * network-log tool has run. Ownership is counted regardless of state, and a
 * failed resolve leaves an ERROR node behind: `Registry._resolve` inserts
 * before the factory runs, and nothing is ever removed.
 */
export const DEVICE_OWNED_NAMESPACES: readonly string[] = [
  SIMULATOR_SERVER_NAMESPACE,
  IOS_DEVICE_RUNNER_NAMESPACE,
  NATIVE_DEVTOOLS_NAMESPACE,
  ANDROID_DEVTOOLS_NAMESPACE,
  ANDROID_NETWORK_SHAPER_NAMESPACE,
  ANDROID_CHROME_CDP_NAMESPACE,
  CHROMIUM_CDP_NAMESPACE,
  CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE,
  TV_CONTROL_NAMESPACE,
  ANDROID_TV_CONTROL_NAMESPACE,
  AX_SERVICE_NAMESPACE,
  AUDIO_RECORDING_SESSION_NAMESPACE,
  SCREEN_RECORDING_SESSION_NAMESPACE,
  IOS_AUDIO_SESSION_NAMESPACE,
  IOS_REMOTE_AUDIO_SESSION_NAMESPACE,
  NATIVE_PROFILER_SESSION_NAMESPACE,
  MACOS_APP_NAMESPACE,
  DEVICE_LOG_CAPTURE_NAMESPACE,
  ...PORT_KEYED_NAMESPACES,
  ...APP_KEYED_NAMESPACES,
];

/**
 * The subset `stop-simulator-server` disposes: the device's transport session,
 * plus the TV-control daemons a tvOS udid may own alongside it. On a physical
 * iPhone that transport is `IosDeviceRunner` rather than `SimulatorServer`,
 * whose factory rejects `kind: "device"` outright.
 *
 * Deliberately narrower than {@link DEVICE_OWNED_NAMESPACES}. That tool is the
 * documented recovery for a wedged transport, so widening it to devtools/AX
 * would make a routine retry silently drop the native-devtools connection
 * another agent's in-progress recording depends on. Draining everything is
 * `stop-all-simulator-servers`' job.
 *
 * On CHROMIUM the narrowness cannot hold: `ChromiumJsRuntimeDebugger` declares
 * `ChromiumCdp` as a dependency, so disposing the transport tears the debugger
 * down with its captured console history. `stop-simulator-server`'s description
 * says so outright instead.
 */
export function transportNamespacesForPlatform(platform: string): readonly string[] {
  if (platform === "chromium") return [CHROMIUM_CDP_NAMESPACE];
  if (platform === "macos") return [MACOS_APP_NAMESPACE];
  if (platform === "android") return [SIMULATOR_SERVER_NAMESPACE, ANDROID_TV_CONTROL_NAMESPACE];
  // Shape cannot tell tvOS from iOS or a simulator from a physical device here. Cover all three namespaces.
  return [SIMULATOR_SERVER_NAMESPACE, IOS_DEVICE_RUNNER_NAMESPACE, TV_CONTROL_NAMESPACE];
}

/**
 * The device-id portion of `urn` if it belongs to `namespace`, else undefined.
 * Accounts for the three URN shapes (see {@link PORT_KEYED_NAMESPACES} and
 * {@link APP_KEYED_NAMESPACES}).
 */
function deviceIdPortion(urn: string, namespace: string): string | undefined {
  if (!urn.startsWith(`${namespace}:`)) return undefined;
  const tail = urn.slice(namespace.length + 1);
  if (APP_KEYED_NAMESPACES.includes(namespace)) {
    const beforeApp = tail.lastIndexOf(":");
    return beforeApp < 0 ? undefined : tail.slice(0, beforeApp);
  }
  if (!PORT_KEYED_NAMESPACES.includes(namespace)) return tail;
  const afterPort = tail.indexOf(":");
  return afterPort < 0 ? undefined : tail.slice(afterPort + 1);
}

/**
 * Which entry of `deviceIds` owns `urn` within `namespaces`, if any, in the
 * caller's own spelling — so a tool can report which of the ids it was given
 * matched nothing. The device id is compared whole (never split on ":", see
 * {@link URN_SUFFIXES}). An `ext:` id also owns the URNs keyed by its raw udid /
 * serial: a caller handed that spelling opens services under it.
 *
 * Matching is case-insensitive: iOS UDIDs are conventionally upper-case but
 * agents pass through whatever they were given, and a case mismatch must not
 * silently turn a scoped stop into a no-op. Safe because no two distinct
 * devices can differ by case alone — except in principle for a physical Android
 * serial, which is vendor-defined `ro.serialno`; such a pair would already be
 * indistinguishable to `adb -s`.
 */
export function deviceIdOwningUrn(
  urn: string,
  namespaces: readonly string[],
  deviceIds: readonly string[]
): string | undefined {
  for (const namespace of namespaces) {
    const portion = deviceIdPortion(urn, namespace);
    if (portion === undefined) continue;
    const tail = portion.toLowerCase();
    const owner = deviceIds.find((id) => {
      return [id, externalNativeId(id)].some((spelling) => {
        const lower = spelling.toLowerCase();
        return URN_SUFFIXES.some((suffix) => tail === `${lower}${suffix}`);
      });
    });
    // Namespaces contain no ":", so at most one can prefix a given URN — a
    // miss here is a miss outright, not a reason to keep scanning.
    return owner;
  }
  return undefined;
}

/** The device ids, as callers spelled them, that services in `urns` of `namespaces` run on. */
export function deviceIdsOfServices(
  urns: Iterable<string>,
  namespaces: readonly string[]
): string[] {
  const ids = new Set<string>();
  for (const urn of urns) {
    for (const namespace of namespaces) {
      const portion = deviceIdPortion(urn, namespace);
      if (portion === undefined) continue;
      const suffix = URN_SUFFIXES.find((each) => each && portion.endsWith(each)) ?? "";
      ids.add(portion.slice(0, portion.length - suffix.length));
    }
  }
  return [...ids];
}

/** Whether `urn` belongs to any of `namespaces`, regardless of which device. */
export function isDeviceServiceUrn(urn: string, namespaces: readonly string[]): boolean {
  return namespaces.some((ns) => urn.startsWith(`${ns}:`));
}

/** `portion`, the device id part of a URN, without its {@link URN_SUFFIXES} entry. */
function withoutUrnSuffix(portion: string): string {
  const suffix = URN_SUFFIXES.find((s) => s !== "" && portion.endsWith(s)) ?? "";
  return portion.slice(0, portion.length - suffix.length);
}

/**
 * The device-id portion of `urn` under whichever of `namespaces` owns it, in
 * that namespace's own URN shape — {@link deviceIdOwningUrn}'s reading minus
 * the caller's id list. Undefined when no namespace in the set prefixes it.
 */
function deviceIdOfUrn(urn: string, namespaces: readonly string[]): string | undefined {
  for (const namespace of namespaces) {
    const portion = deviceIdPortion(urn, namespace);
    if (portion !== undefined) return portion;
  }
  return undefined;
}

/**
 * Whether `urn` is a native devtools service that attaches to the agent a
 * provider lends rather than running Argent's own. Its `dispose()` only hangs
 * up Argent's connection: the agent, with any network capture in it, keeps
 * running. So a teardown drops it without listing it as stopped. Every other
 * service of such a device (its accessibility service, TV-control daemons, ...)
 * is Argent's own and a teardown lists it like any other. Its borrowed
 * simulator-server is left out by {@linkcode isBorrowedSimulatorServer}.
 *
 * Read from the running instance (`api.armsEnv`) for the same reasons and under
 * the same rules as {@linkcode isBorrowedSimulatorServer}: the factory chose
 * between attaching and running Argent's own when it built it, and the
 * provider's claim can change in between.
 */
async function isLentNativeDevtools(registry: Registry, urn: string): Promise<boolean> {
  const portion = deviceIdOfUrn(urn, [NATIVE_DEVTOOLS_NAMESPACE]);
  if (portion === undefined) return false;
  if (isExternalId(withoutUrnSuffix(portion))) return true;

  try {
    if (registry.getServiceState(urn) !== ServiceState.RUNNING) return false;
    const api = await registry.resolveService<NativeDevtoolsApi>(urn);
    return api.armsEnv === false;
  } catch {
    return false;
  }
}

/**
 * Of `urns`, the port-keyed sessions no device-scoped teardown could ever name,
 * whatever ids it was given.
 *
 * On a Metro serving two or more devices, `selectTarget` refuses a udid or
 * serial it cannot match to one Metro device by name, and makes the caller
 * re-target with the `logicalDeviceId` Metro echoed — an opaque per-connection handle
 * `list-devices` never mints, which the debugger URN then embeds. A teardown
 * scoped to real device ids leaves that session holding its CDP socket and a log
 * file handle, while the caller's serial still matches the device's OTHER
 * services and so is not reported `unmatched` either.
 *
 * Which ids those are is recorded by the connect that minted the URN, not
 * inferred from it (see {@link isLogicalKeyedDevice}). A session another agent
 * opened with its own serial is NOT reported: a scope could have named that id.
 */
export function unnameableSessionUrns(urns: readonly string[]): string[] {
  return urns.filter((urn) => isLogicalKeyedDevice(deviceIdOfUrn(urn, PORT_KEYED_NAMESPACES)));
}

/**
 * Whether `urn` is a simulator-server Argent borrowed from an external provider
 * rather than spawned itself. Its `dispose()` is a no-op by design, so both
 * stop tools drop the cached handle but never report it as stopped. The
 * device's lent native devtools is left out too (see
 * {@linkcode isLentNativeDevtools}); every other service of it is Argent's own
 * and is reported like any other.
 *
 * Read from the running instance (`api.external`), which the factory set when
 * it built it, rather than from the provider's claim at stop time. The claim
 * can change in between (a provider claims a simulator Argent already drives or
 * withdraws one Argent attached to) and the instance is what `dispose()` will
 * act on. Reading it also makes the answer independent of how the caller
 * spelled the id.
 *
 * An `ext:` URN counts as borrowed by its spelling alone, also while it is
 * still STARTING: Argent reaches an `ext:` device only through its provider.
 * Any other URN is borrowed only when its RUNNING instance says so. A node that
 * is not RUNNING has no instance to read, and this never starts one. Call it
 * BEFORE disposing the URN.
 */
export async function isBorrowedSimulatorServer(registry: Registry, urn: string): Promise<boolean> {
  if (!urn.startsWith(`${SIMULATOR_SERVER_NAMESPACE}:`)) return false;
  if (isExternalDeviceUrn(urn)) return true;

  try {
    if (registry.getServiceState(urn) !== ServiceState.RUNNING) return false;
    const api = await registry.resolveService<SimulatorServerApi>(urn);
    return api.external === true;
  } catch {
    return false;
  }
}

/**
 * Of `urns`, the ones a stop disposes without listing as stopped, because what
 * they run belongs to a device provider and keeps running: borrowed
 * simulator-servers (see {@linkcode isBorrowedSimulatorServer}) and the native
 * devtools connections a provider lends (see {@linkcode isLentNativeDevtools}).
 * Call it right after taking the snapshot the URNs come from, before awaiting
 * any disposal: tool calls are not serialized, so another call can dispose a
 * borrowed server while this one waits. Its node is then IDLE and a later check
 * would count it as Argent's own and report it stopped although it keeps
 * running. A RUNNING node resolves without yielding to another request, so this
 * reads the same moment as the snapshot.
 */
export async function providerOwnedUrns(
  registry: Registry,
  urns: Iterable<string>
): Promise<Set<string>> {
  const owned = new Set<string>();

  for (const urn of urns) {
    if (
      (await isLentNativeDevtools(registry, urn)) ||
      (await isBorrowedSimulatorServer(registry, urn))
    ) {
      owned.add(urn);
    }
  }

  return owned;
}

/**
 * Device-owned services whose use marks the device. The excluded ones stay
 * RUNNING after their device goes away, so their stamp would carry over to the
 * next device that gets the same serial.
 */
const DEVICE_USE_NAMESPACES = DEVICE_OWNED_NAMESPACES.filter(
  (namespace) =>
    namespace !== AUDIO_RECORDING_SESSION_NAMESPACE &&
    namespace !== SCREEN_RECORDING_SESSION_NAMESPACE &&
    namespace !== NATIVE_PROFILER_SESSION_NAMESPACE &&
    namespace !== ANDROID_TV_CONTROL_NAMESPACE &&
    namespace !== ANDROID_NETWORK_INSPECTOR_NAMESPACE &&
    namespace !== ANDROID_NETWORK_SHAPER_NAMESPACE &&
    namespace !== ANDROID_CHROME_CDP_NAMESPACE &&
    namespace !== DEVICE_LOG_CAPTURE_NAMESPACE
);

/**
 * When a tool last used each of `deviceIds` through a service that is still live
 * or that a call is using now, keyed in the caller's spelling. The simulator
 * watcher's own attach is not use.
 */
export function lastDeviceUse(
  services: ReadonlyMap<string, ServiceSnapshot>,
  deviceIds: readonly string[]
): Map<string, number> {
  const lastUse = new Map<string, number>();
  for (const [urn, { lastUsedAt }] of services) {
    if (lastUsedAt === undefined) continue;
    const owner = deviceIdOwningUrn(urn, DEVICE_USE_NAMESPACES, deviceIds);
    if (owner === undefined) continue;
    lastUse.set(owner, Math.max(lastUse.get(owner) ?? 0, lastUsedAt));
  }
  return lastUse;
}

/** A device that a tool call used, as {@link deviceUsage} reports it. */
export interface DeviceUsage {
  /** The id `list-devices` shows; for a provider's `ext:` id, the raw udid / serial. A UDID is upper case. */
  id: string;
  platform: Platform;
  /** Epoch ms of the last use; now while `busy`. */
  lastUsedAt: number;
  busy: boolean;
  /** The session holding the device until release, and the epoch ms its hold lapses without a call. */
  heldBy?: { session: string; until: number };
}

/**
 * {@link lastDeviceUse} for every device that has a stamp, that a tool call
 * used (`used`), or that is in `held`, with no device list to match against. A
 * provider's `ext:` id and its raw udid / serial are one device, and so are ids
 * that differ only in case. A UDID is upper case, as simctl and devicectl list
 * it; any other id keeps the spelling of the latest use. Reads no device.
 */
export function deviceUsage(
  services: ReadonlyMap<string, ServiceSnapshot>,
  held: readonly HeldDevice[] = [],
  used: readonly UsedDevice[] = []
): DeviceUsage[] {
  const byId = new Map<string, Omit<DeviceUsage, "platform">>();
  const add = (id: string, lastUsedAt: number, busy: boolean): void => {
    const key = id.toLowerCase();
    const seen = byId.get(key);
    byId.set(key, {
      id: seen && seen.lastUsedAt > lastUsedAt ? seen.id : id,
      lastUsedAt: Math.max(seen?.lastUsedAt ?? 0, lastUsedAt),
      busy: (seen?.busy ?? false) || busy,
      ...(seen?.heldBy ? { heldBy: seen.heldBy } : {}),
    });
  };
  for (const [urn, { lastUsedAt, busy }] of services) {
    if (lastUsedAt === undefined) continue;
    const portion = deviceIdOfUrn(urn, DEVICE_USE_NAMESPACES);
    if (portion === undefined) continue;
    const deviceId = withoutUrnSuffix(portion);
    // A Metro logicalDeviceId, which names no device.
    if (isLogicalKeyedDevice(deviceId)) continue;
    add(claimKey(deviceId), lastUsedAt, busy === true);
  }
  for (const { device, lastUsedAt, busy } of used) {
    if (!isLogicalKeyedDevice(device)) add(device, lastUsedAt, busy);
  }
  // A held device no call used yet is listed from when the session claimed it.
  for (const { device, session, since, until } of held) {
    if (!byId.has(device.toLowerCase())) add(device, since, false);
    byId.get(device.toLowerCase())!.heldBy = { session, until };
  }
  return [...byId.values()].map(({ id, ...rest }) => ({
    id,
    platform: classifyDevice(id),
    ...rest,
  }));
}
