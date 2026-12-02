import { z } from "zod";
import {
  isLiveServiceState,
  type DeviceInfo,
  type Registry,
  type ToolCapability,
} from "@argent/registry";
import type { DebuggerNotConnectedReason } from "@argent/telemetry";
import { metroPortField } from "../../utils/debugger/metro-port";
import { deviceKeyOf } from "../../utils/native-network-record";
import { withKeyedLock } from "../../utils/keyed-lock";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";
import { settleWithin } from "../../utils/timing";
import { classifyDevice } from "../../utils/device-info";
import { reverseStart } from "../../utils/sim-remote";
import type { JsRuntimeDebuggerApi } from "../../blueprints/js-runtime-debugger";
import { macosAppRef, type MacosAppApi } from "../../blueprints/macos-app";
import { resolveDebuggerService } from "../debugger/not-connected";
import { requireMacosAppOfBundle } from "../native-devtools/macos-view-hierarchy";

export const captureSchema = z.object({
  udid: z
    .string()
    .describe(
      "Device ID from `list-devices`<flag:macos-apps> (external Mac builds: `macos-app-<bundle id>`)</flag:macos-apps>."
    ),
  bundleId: z
    .string()
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .describe(
      "Bundle ID (iOS) / package (Android)<flag:macos-apps> / Mac bundle ID</flag:macos-apps> / placeholder on Chromium (e.g. `argent.capture`)."
    ),
  port: metroPortField.describe(
    "Metro port for JS capture and native filtering (omit for device default, usually 8081; ignored on Chromium)."
  ),
  layer: z
    .enum(["js", "native"])
    .optional()
    .describe("Control one layer only (default: both; ignored on Chromium)."),
  logicalDeviceId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Shared-Metro logical ID for iOS/Android if requested (reuse for start/stop/JS reads)<flag:macos-apps>; omit on Mac apps</flag:macos-apps>."
    ),
});

export type CaptureParams = z.infer<typeof captureSchema>;

/** The layers a call acts on: both when it names none. */
export function requestedLayers(layer: CaptureParams["layer"]): { js: boolean; native: boolean } {
  return { js: layer !== "native", native: layer !== "js" };
}

/** The Mac app a start or stop names; the bundle id must be the one the device id names. */
export async function macosAppOfCall(
  registry: Registry,
  device: DeviceInfo,
  toolId: string,
  bundleId: string
): Promise<MacosAppApi> {
  const ref = macosAppRef(device);
  return requireMacosAppOfBundle(
    { macosApp: await registry.resolveService<MacosAppApi>(ref.urn, ref.options) },
    device,
    toolId,
    bundleId
  );
}

/** Why an Apple app has no JS layer: Apple builds load no React Native JS. */
export function appleAppNoJs(bundleId: string, macos: boolean): string {
  return `${bundleId} is an Apple ${macos ? "app" : "system app"}, which runs no React Native JS`;
}

/** The capture a call acts on, as its interaction messages name it. */
export function captureName(layer: CaptureParams["layer"]): string {
  return layer === "js"
    ? "JS network capture"
    : layer === "native"
      ? "native network capture"
      : "network capture";
}

/**
 * The layers as a call with `layer` returns them: a reason that tells to call
 * network-capture-start or network-capture-stop again also tells to pass the same
 * layer, so that call leaves the other layer as it is.
 */
export function withLayerInRetries<L extends { reason?: string }>(
  layers: L[],
  layer: CaptureParams["layer"]
): L[] {
  if (layer === undefined) return layers;
  return layers.map((entry) =>
    // A reason that already names the layer to pass is left as it is.
    entry.reason &&
    /network-capture-(start|stop)/.test(entry.reason) &&
    !/layer "(js|native)"/.test(entry.reason)
      ? {
          ...entry,
          reason: `${entry.reason}; pass layer "${layer}" to that call, so it leaves the other layer as it is`,
        }
      : entry
  );
}

/**
 * The devices native-network-logs reads, where every layer start covers can run, and
 * Chromium, whose one layer a start marks.
 */
export const CAPTURE_CAPABILITY: ToolCapability = {
  apple: { simulator: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true },
  macos: { app: true, catalyst: true },
  chromium: { app: true },
};

type CaptureLayer = "js" | "ios-native" | "android-native" | "macos-native" | "chromium";

export interface StartedLayer {
  layer: CaptureLayer;
  armed: boolean;
  /** Why the layer is not armed. */
  reason?: string;
  /** Nothing arms the layer without a change the caller must make. */
  unavailable?: true;
}

export interface StoppedLayer {
  layer: CaptureLayer;
  /** True only when the layer did not confirm the stop. */
  armed: boolean;
  /**
   * The requests the layer keeps for the app, as its listing counts them, or 0
   * when the stop could not count them, as on a JS runtime it did not reach.
   */
  total: number;
  /** What kept the stop from reaching the layer, or what it left as it was. */
  reason?: string;
}

export interface CaptureResult<L> {
  status: "ok";
  layers: L[];
}

/** One start or stop at a time per device and app; their layers run in parallel. */
const captureLocks = new Map<string, Promise<unknown>>();

/**
 * The stop-all-simulator-servers teardowns under way: the devices each covers,
 * or undefined for every device, and when it ends.
 */
const captureSweeps = new Set<{ devices?: ReadonlySet<string>; done: Promise<void> }>();

function lockDevice(udid: string): string {
  return deviceKeyOf(udid).toLowerCase();
}

/**
 * Why the last network-capture-start of an app found the native layer unavailable before that
 * layer's service turned capture on, by device and app, so native-network-logs can say why it has
 * no capture. An Android inspector that started keeps its own reason. A start that turns capture
 * on, and a teardown of the device, drop it.
 */
const nativeUnavailable = new Map<string, string>();

function appKey(udid: string, bundleId: string): string {
  return `${lockDevice(udid)}:${bundleId}`;
}

/** Keeps why a start found the app's native layer unavailable, or drops it without a reason. */
export function setNativeUnavailable(udid: string, bundleId: string, reason?: string): void {
  if (reason === undefined) nativeUnavailable.delete(appKey(udid, bundleId));
  else nativeUnavailable.set(appKey(udid, bundleId), reason);
}

/** Why the last start of the app found its native layer unavailable, if it did. */
export function nativeUnavailableReason(udid: string, bundleId: string): string | undefined {
  return nativeUnavailable.get(appKey(udid, bundleId));
}

/**
 * What the last network-capture-start of an app that did not fail marked, by device and app:
 * the layers it started, and the native record number when it began. await-network-request
 * reads the JS layer only when that start named it, and a native layer only after that number,
 * so a layer the start left as it was gives no request from before it.
 */
export interface CaptureStart {
  layers: ReadonlySet<CaptureLayer>;
  nativeFloor: number;
  /**
   * The layers seen armed since the start: by the start or a wait's read. A stop keeps a layer
   * here only if it was armed at the stop. A stopped layer is armed no more, so only this tells
   * whether it recorded the window.
   */
  armed: Set<CaptureLayer>;
  /**
   * Why a native layer may have missed requests since the start: the start or a wait's read found
   * it not armed. Armed later, it still did not record the time before, and a stop does not change
   * that. Only a start that names the layer clears it.
   */
  missed: Map<CaptureLayer, string>;
}

const lastStarts = new Map<string, CaptureStart>();

export function noteCaptureStart(
  udid: string,
  bundleId: string,
  layers: readonly StartedLayer[],
  nativeFloor: number
): void {
  const named = new Set(layers.filter((entry) => !entry.unavailable).map((entry) => entry.layer));
  // A layer the start left as it was keeps what earlier reads saw of it.
  const previous = lastStarts.get(appKey(udid, bundleId));
  const kept = [...(previous?.armed ?? [])].filter((layer) => !named.has(layer));
  const missed = new Map([...(previous?.missed ?? [])].filter(([layer]) => !named.has(layer)));
  for (const entry of layers) {
    // The JS layer keeps what it missed in its own capture entry.
    if (entry.unavailable || entry.armed || entry.layer === "js") continue;
    missed.set(
      entry.layer,
      `it was not armed at network-capture-start${entry.reason ? ` (${entry.reason})` : ""}, so it may have missed requests until it armed; call network-capture-start again once it is armed`
    );
  }
  lastStarts.set(appKey(udid, bundleId), {
    layers: named,
    nativeFloor,
    armed: new Set([...kept, ...layers.filter((entry) => entry.armed).map((entry) => entry.layer)]),
    missed,
  });
}

/** Notes that a layer of the app's last start was seen armed. */
export function noteLayerArmed(udid: string, bundleId: string, layer: CaptureLayer): void {
  lastStarts.get(appKey(udid, bundleId))?.armed.add(layer);
}

/** Notes that a wait's read found a started native layer of the app's last start not armed. */
export function noteLayerUnarmed(udid: string, bundleId: string, layer: CaptureLayer): void {
  const missed = lastStarts.get(appKey(udid, bundleId))?.missed;
  if (missed && !missed.has(layer)) {
    missed.set(
      layer,
      "a read since network-capture-start found it not armed, so it may have missed requests; call network-capture-start again once it is armed"
    );
  }
}

/**
 * Notes whether a native layer was armed when network-capture-stop stopped it. A layer that was
 * not may have missed requests before the stop, also after argent saw it armed.
 */
export function noteArmedAtStop(
  udid: string,
  bundleId: string,
  layer: CaptureLayer,
  armed: boolean
): void {
  const start = lastStarts.get(appKey(udid, bundleId));
  if (armed) start?.armed.add(layer);
  else start?.armed.delete(layer);
}

/** What the last start of the app marked, or undefined before its first start. */
export function lastCaptureStart(udid: string, bundleId: string): CaptureStart | undefined {
  return lastStarts.get(appKey(udid, bundleId));
}

/** Forgets why a start found the native layer unavailable on the devices, or on every device. */
export function forgetNativeUnavailableOf(devices?: readonly string[]): void {
  const covered = devices && new Set(devices.map(lockDevice));
  for (const key of nativeUnavailable.keys()) {
    // A key is `<device>:<bundleId>`, and a bundle id has no colon.
    if (!covered || covered.has(key.slice(0, key.lastIndexOf(":")))) nativeUnavailable.delete(key);
  }
}

/** A stop-all-simulator-servers teardown that covers the device is under way. */
export function captureSweepUnderWay(udid: string): boolean {
  const device = lockDevice(udid);
  return [...captureSweeps].some((sweep) => !sweep.devices || sweep.devices.has(device));
}

export function withCaptureLock<T>(
  udid: string,
  bundleId: string,
  fn: () => Promise<T>
): Promise<T> {
  const device = lockDevice(udid);
  // A teardown of the device that began before this call ends first.
  const sweeps = [...captureSweeps]
    .filter((sweep) => !sweep.devices || sweep.devices.has(device))
    .map((sweep) => sweep.done);
  return withKeyedLock(captureLocks, `${device}:${bundleId}`, async () => {
    await Promise.all(sweeps);
    return fn();
  });
}

/**
 * Runs `fn`, a teardown of the devices (every device without them), once each
 * start and stop of their apps under way has ended, or once `signal` aborts,
 * which `fn` then checks, or once `maxMs` has passed. A start or stop of their
 * apps called meanwhile waits until `fn` ends.
 */
export async function withCaptureSweep<T>(
  devices: readonly string[] | undefined,
  wait: { signal?: AbortSignal; maxMs?: number },
  fn: () => Promise<T>
): Promise<T> {
  const covered = devices && new Set(devices.map(lockDevice));
  // A key is `<device>:<bundleId>`, and a bundle id has no colon.
  const underWay = [...captureLocks]
    .filter(([key]) => !covered || covered.has(key.slice(0, key.lastIndexOf(":"))))
    .map(([, held]) => held);
  let end!: () => void;
  const sweep = { devices: covered, done: new Promise<void>((resolve) => (end = resolve)) };
  captureSweeps.add(sweep);
  try {
    await settleWithin(Promise.all(underWay), wait.maxMs, wait.signal);
    return await fn();
  } finally {
    captureSweeps.delete(sweep);
    end();
  }
}

/**
 * Runs every layer to the end, so one that throws never cuts another short,
 * then throws the first error.
 */
export async function runLayers<L>(layers: Array<Promise<L>>): Promise<L[]> {
  const settled = await Promise.allSettled(layers);
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
  if (failed) throw failed.reason;
  return settled.map((s) => (s as PromiseFulfilledResult<L>).value);
}

export function isLiveService(registry: Pick<Registry, "getSnapshot">, urn: string): boolean {
  const state = registry.getSnapshot().services.get(urn)?.state;
  return state !== undefined && isLiveServiceState(state);
}

/**
 * The debugger of the app's JS runtime. With `logicalDeviceId`, Metro's target
 * goes by that id, while the device itself still goes by its udid: a
 * provider's grant and socket, and a remote simulator's sim-remote tunnel to
 * Metro. The debugger opens that tunnel only for an id of a remote simulator,
 * so it is opened here.
 */
export async function resolveJsRuntime(
  registry: Registry,
  udid: string,
  logicalDeviceId: string | undefined,
  port: number
): Promise<JsRuntimeDebuggerApi> {
  if (logicalDeviceId !== undefined && classifyDevice(udid) === "ios-remote") {
    await reverseStart(udid, port);
  }
  return resolveDebuggerService(
    registry,
    { port, device_id: logicalDeviceId ?? udid },
    { physicalDeviceId: udid }
  );
}

/** Why the app's JS runtime was not reached, in a few words the caller can act on. */
export function jsNotReached(
  reason: DebuggerNotConnectedReason | undefined,
  port: number,
  err: unknown
): string {
  const detail = errorMessage(err);
  switch (reason) {
    case "metro_not_running":
      return `Metro is not running on port ${port}; start it, or pass the port of the app's Metro`;
    case "device_mismatch": {
      // The detail lists each device with its logicalDeviceId in parentheses.
      const listed = /connected to Metro on port \d+: (.+?)\. Re-target/.exec(detail)?.[1];
      return `several devices are connected to Metro on port ${port}, so the JS layer cannot tell which runtime is this device's; pass this device's logicalDeviceId (${listed ? `in parentheses: ${listed}` : detail}), or give each device its own Metro port`;
    }
    case "no_app_connected":
      return `no app is connected to Metro on port ${port} yet`;
    case undefined:
      return `the JS debugger could not connect: ${detail}`;
    default:
      return `the app's JS runtime did not answer (${reason}: ${detail})`;
  }
}

/** Names the port where the app's JS capture is, for a call that named another one. */
export function otherPortHint(bundleId: string, port: number): string {
  return `this device has network capture for ${bundleId} on Metro port ${port}: pass port ${port}`;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
