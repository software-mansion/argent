import {
  FAILURE_CODES,
  FailureError,
  TypedEventEmitter,
  getFailureSignal,
  isLiveServiceState,
  type Registry,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import type { CDPClient } from "../utils/debugger/cdp-client";
import {
  JS_RUNTIME_DEBUGGER_NAMESPACE,
  type JsRuntimeDebuggerApi,
  type RuntimeAppMetadata,
} from "./js-runtime-debugger";
import {
  NETWORK_CAPTURE_END_SCRIPT,
  NETWORK_INTERCEPTOR_SCRIPT,
  exitedHolders,
  makeNetworkCaptureControlScript,
  makeNetworkCaptureReleaseScript,
} from "../utils/debugger/scripts/network-interceptor";
import { resolveDevice } from "../utils/device-info";
import { externalNativeId } from "../utils/external-devices";

export const NETWORK_INSPECTOR_NAMESPACE = "NetworkInspector";

export interface NetworkInspectorApi {
  port: number;
  cdp: CDPClient;
}

/**
 * Where "since the last start" begins in the app's JS log: the install's token
 * and the last id it gave, or `install: null` when the context had no
 * interceptor of this script at the start, so every record it holds came after.
 */
export type JsCaptureMark = { install: string; lastId: number } | { install: null };

export interface JsCapture {
  bundleId: string;
  intent: "started" | "stopped";
  /** Set by a start; a stop keeps it. */
  mark?: JsCaptureMark;
  /**
   * An interceptor may record in the app's JS context since the last start: an install was sent
   * there, and the runtime did not answer that it has none. An install whose answer is lost can
   * still take effect, so this holds from the dispatch on.
   */
  installed: boolean;
  /** A stop paused that interceptor; a start clears it. */
  paused?: true;
  /**
   * Why the interceptor missed requests since the start: a wait installed or resumed it. Every
   * later read of the window says so, and a start, which stores a new entry, clears it.
   */
  missed?: string;
  /**
   * The udid that the start or stop gave, which a read gives the debugger it opens again after a
   * disconnect: a provider's grant and socket go by this id, not by a Metro logicalDeviceId.
   */
  physicalDeviceId?: string;
}

/**
 * Capture intent of the JS layer, keyed by the NetworkInspector payload
 * `<port>:<device>`. It lives outside the service because a JS reload or a
 * relaunch ends the CDP session, and with it the service, while the intent has
 * to hold for the app's next JS context. One app on one device has at most one
 * entry: storing an intent forgets the app's entries on the device's other
 * Metro ports.
 */
const jsCaptures = new Map<string, JsCapture>();

/**
 * Why the last network-capture-start of an app found the JS layer unavailable
 * on a port, keyed like {@link jsCaptures}, so a read there can say why it has
 * no capture. Storing a capture there or for the app, and a teardown of the
 * device, drop it.
 */
const jsUnavailable = new Map<string, { bundleId: string; reason: string }>();

function splitPayload(payload: string): { port: number; device: string } {
  const at = payload.indexOf(":");
  return { port: Number(payload.slice(0, at)), device: payload.slice(at + 1) };
}

/**
 * Device ids are compared case-insensitively, as the stop tools compare them,
 * and a provider's `ext:` id names the same device as the id it holds, as the
 * Android native layer keys a device.
 */
function sameDevice(a: string, b: string): boolean {
  return externalNativeId(a).toLowerCase() === externalNativeId(b).toLowerCase();
}

export function jsCapturePayload(port: number, device: string): string {
  return `${port}:${device}`;
}

/** The key of the entry on the payload's Metro port for the payload's device. */
function storedPayload(payload: string): string | undefined {
  const { port, device } = splitPayload(payload);
  return payloadsOf([device]).find((key) => splitPayload(key).port === port);
}

/** The entry on the payload's Metro port, whatever the case of the device id. */
export function jsCapture(payload: string): JsCapture | undefined {
  const key = storedPayload(payload);
  return key === undefined ? undefined : jsCaptures.get(key);
}

/** Forgets the app's entries on the device, on every Metro port, and why a start found none. */
export function forgetJsCapture(device: string, bundleId: string): void {
  for (const [payload, capture] of jsCaptures) {
    if (capture.bundleId === bundleId && sameDevice(splitPayload(payload).device, device)) {
      jsCaptures.delete(payload);
    }
  }
  for (const [payload, found] of jsUnavailable) {
    if (found.bundleId === bundleId && sameDevice(splitPayload(payload).device, device)) {
      jsUnavailable.delete(payload);
    }
  }
}

export function setJsCapture(payload: string, capture: JsCapture): void {
  forgetJsCapture(splitPayload(payload).device, capture.bundleId);
  // A port holds one entry for the device, and that entry can have the device id in another case.
  const held = storedPayload(payload);
  if (held !== undefined) jsCaptures.delete(held);
  const unavailable = unavailablePayload(payload);
  if (unavailable !== undefined) jsUnavailable.delete(unavailable);
  jsCaptures.set(payload, capture);
}

/** The key of the payload's entry in {@link jsUnavailable}, whatever the case of the device id. */
function unavailablePayload(payload: string): string | undefined {
  const { port, device } = splitPayload(payload);
  return [...jsUnavailable.keys()].find((key) => {
    const at = splitPayload(key);
    return at.port === port && sameDevice(at.device, device);
  });
}

/** Keeps why a start of the app found the JS layer unavailable on the payload's port. */
export function setJsUnavailable(payload: string, bundleId: string, reason: string): void {
  const held = unavailablePayload(payload);
  if (held !== undefined) jsUnavailable.delete(held);
  jsUnavailable.set(payload, { bundleId, reason });
}

/** Why the last start on the payload's port found the JS layer unavailable, if it did. */
export function jsUnavailableOn(payload: string): { bundleId: string; reason: string } | undefined {
  const key = unavailablePayload(payload);
  return key === undefined ? undefined : jsUnavailable.get(key);
}

/** The device's entries, with the Metro port each is on. */
export function jsCapturesOn(device: string): Array<JsCapture & { port: number }> {
  const found: Array<JsCapture & { port: number }> = [];
  for (const [payload, capture] of jsCaptures) {
    const { port, device: of } = splitPayload(payload);
    if (sameDevice(of, device)) found.push({ ...capture, port });
  }
  return found;
}

/** The app's entry on the device, whatever its Metro port. */
export function findJsCapture(
  device: string,
  bundleId: string
): (JsCapture & { port: number }) | undefined {
  return jsCapturesOn(device).find((capture) => capture.bundleId === bundleId);
}

/**
 * The app's entry for the device `udid`, with its payload: under that id, or under the
 * logicalDeviceId a start gave on a Metro that several devices share, whose entry keeps the
 * udid as `physicalDeviceId`. An entry under the id itself wins.
 */
export function findJsCaptureOfDevice(
  udid: string,
  bundleId: string
): { payload: string; port: number; capture: JsCapture } | undefined {
  let byPhysical: { payload: string; port: number; capture: JsCapture } | undefined;
  for (const [payload, capture] of jsCaptures) {
    if (capture.bundleId !== bundleId) continue;
    const { port, device } = splitPayload(payload);
    if (sameDevice(device, udid)) return { payload, port, capture };
    if (capture.physicalDeviceId !== undefined && sameDevice(capture.physicalDeviceId, udid)) {
      byPhysical ??= { payload, port, capture };
    }
  }
  return byPhysical;
}

/** The app's entries on the Metro port under any device id but `exceptDevice`. */
export function jsCapturesOfAppOn(
  port: number,
  bundleId: string,
  exceptDevice: string
): JsCapture[] {
  return [...jsCaptures]
    .filter(([payload, capture]) => {
      const { port: on, device } = splitPayload(payload);
      return capture.bundleId === bundleId && on === port && !sameDevice(device, exceptDevice);
    })
    .map(([, capture]) => capture);
}

/** The payloads of the devices' entries, or of every entry without them. */
function payloadsOf(devices?: readonly string[]): string[] {
  return [...jsCaptures.keys()].filter((payload) => {
    const { device } = splitPayload(payload);
    return !devices || devices.some((id) => sameDevice(id, device));
  });
}

/**
 * Forgets every entry of the devices, or every entry at all without them, and
 * why a start found the JS layer unavailable there.
 * `paused` holds the payloads whose runtime a teardown's pause reached. An
 * interceptor that a start installed and that pause did not reach still records
 * in the app, so its entry stays as a stopped capture: the reads then say
 * capture is stopped, and a later network-capture-stop pauses the interceptor.
 */
export function forgetJsCapturesOf(
  devices?: readonly string[],
  paused?: ReadonlySet<string>
): void {
  for (const payload of jsUnavailable.keys()) {
    const { device } = splitPayload(payload);
    if (!devices || devices.some((id) => sameDevice(id, device))) jsUnavailable.delete(payload);
  }
  for (const payload of payloadsOf(devices)) {
    const capture = jsCaptures.get(payload)!;
    if (paused && !paused.has(payload) && capture.installed && !capture.paused) {
      jsCaptures.set(payload, {
        bundleId: capture.bundleId,
        intent: "stopped",
        ...(capture.mark ? { mark: capture.mark } : {}),
        installed: true,
        ...(capture.physicalDeviceId ? { physicalDeviceId: capture.physicalDeviceId } : {}),
      });
    } else {
      jsCaptures.delete(payload);
    }
  }
}

/** Forgets the entries of these payloads. */
export function forgetJsCaptures(payloads: Iterable<string>): void {
  for (const payload of payloads) jsCaptures.delete(payload);
}

/** How long a pause waits for each runtime before its debugger is torn down. */
const PAUSE_BEFORE_FORGET_TIMEOUT_MS = 1_000;

/**
 * Pauses the interceptor in each JS context that an entry of the devices (every
 * entry without them) names, while its debugger still runs, and empties its
 * log. The interceptor lives in the app, so forgetting the entry alone leaves it
 * recording, and the next start would list the old requests again. A runtime
 * that does not answer in time is left as it is, also one whose debugger is
 * still connecting, and so is the JS runtime of an app other than the entry's.
 * With `atExit`, a capture that another tool-server still holds stays as it is,
 * unless that tool-server's process on this host has exited.
 * Returns the payloads whose runtime answered the pause.
 */
export async function pauseJsCapturesOf(
  registry: Pick<Registry, "getSnapshot" | "resolveService">,
  devices?: readonly string[],
  { atExit = false }: { atExit?: boolean } = {}
): Promise<Set<string>> {
  const services = registry.getSnapshot().services;
  const paused = new Set<string>();
  await Promise.all(
    payloadsOf(devices).map(async (payload) => {
      const urn = `${JS_RUNTIME_DEBUGGER_NAMESPACE}:${payload}`;
      const state = services.get(urn)?.state;
      if (state === undefined || !isLiveServiceState(state)) return;
      const { bundleId } = jsCaptures.get(payload)!;
      const pause = (async () => {
        const dbg = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
        // Another app's runtime on the port is left as it is, as network-capture-stop leaves it.
        const appId = dbg.runtimeApp?.appId;
        if (appId !== undefined && appId !== bundleId) return false;
        const options = { timeout: PAUSE_BEFORE_FORGET_TIMEOUT_MS };
        if (!atExit) {
          await dbg.cdp.evaluate(NETWORK_CAPTURE_END_SCRIPT, options);
          return true;
        }
        // A tool-server that exited without its own exit still holds the capture: release it too.
        const left = await dbg.cdp.evaluate(makeNetworkCaptureReleaseScript([]), options);
        const exited = exitedHolders(left);
        if (exited.length > 0) {
          await dbg.cdp.evaluate(makeNetworkCaptureReleaseScript(exited), options);
        }
        return true;
      })();
      // The timeout counts from here, so it also covers a connect in flight.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), PAUSE_BEFORE_FORGET_TIMEOUT_MS);
      });
      try {
        if (await Promise.race([pause, late])) paused.add(payload);
      } catch {
        // The teardown after this closes the connection either way.
      } finally {
        clearTimeout(timer);
      }
    })
  );
  return paused;
}

/** The install script's answer when the app's JS has not set up XMLHttpRequest, so it installed nothing. */
export const NO_XHR_YET = "no XMLHttpRequest yet";

export type InterceptorInstall = { installed: true } | { installed: false; reason: string };

/**
 * Installs the interceptor in the JS context `cdp` reaches, only for a started
 * capture of the runtime's own app, or of a runtime that names no app. It
 * clears a pause an earlier stop left in the context first. A stopped capture
 * stays paused where it is installed and gets no install in a new context, and
 * the runtime of another app, or of an app never started, gets none either.
 * Vega, which network-capture-start does not cover, installs at every call.
 */
export async function installNetworkInterceptor(
  cdp: CDPClient,
  payload: string,
  runtimeApp: RuntimeAppMetadata | undefined
): Promise<InterceptorInstall> {
  const { device } = splitPayload(payload);
  if (resolveDevice(device).platform === "vega") {
    return parseInstall(await cdp.evaluate(NETWORK_INTERCEPTOR_SCRIPT));
  }
  const capture = jsCapture(payload);
  if (capture?.intent !== "started") {
    return { installed: false, reason: `capture is ${capture ? "stopped" : "not started"}` };
  }
  if (runtimeApp?.appId !== undefined && runtimeApp.appId !== capture.bundleId) {
    return { installed: false, reason: `the JS runtime is ${runtimeApp.appId}'s` };
  }
  const before = capture.installed;
  // From the dispatch on, the app may record even if its answer never arrives.
  capture.installed = true;
  try {
    await cdp.evaluate(makeNetworkCaptureControlScript(false));
  } catch (err) {
    // A client that refuses to send reaches nothing in the app.
    if (neverSent(err)) capture.installed = before;
    throw err;
  }
  const install = parseInstall(await cdp.evaluate(NETWORK_INTERCEPTOR_SCRIPT));
  if (install.installed || install.reason === "already installed") return { installed: true };
  // The runtime answered that the script installed nothing in it.
  if (install.reason === NO_XHR_YET) capture.installed = before;
  return install;
}

/** CDPClient rejects these before it sends the request: its socket is not open, or the runtime is paused. */
function neverSent(err: unknown): boolean {
  const code = getFailureSignal(err)?.error_code;
  return (
    code === FAILURE_CODES.DEBUGGER_CDP_NOT_CONNECTED || code === FAILURE_CODES.JS_RUNTIME_PAUSED
  );
}

function parseInstall(raw: unknown): InterceptorInstall {
  try {
    const parsed = JSON.parse(String(raw)) as { installed?: unknown; reason?: unknown };
    if (parsed.installed === true) return { installed: true };
    return {
      installed: false,
      reason: typeof parsed.reason === "string" ? parsed.reason : "unknown",
    };
  } catch {
    return { installed: false, reason: `unexpected answer: ${String(raw).slice(0, 200)}` };
  }
}

export const networkInspectorBlueprint: ServiceBlueprint<NetworkInspectorApi, string> = {
  namespace: NETWORK_INSPECTOR_NAMESPACE,

  // payload is "port:deviceId"
  getURN(payload: string) {
    return `${NETWORK_INSPECTOR_NAMESPACE}:${payload}`;
  },

  getDependencies(payload: string) {
    return { debugger: `JsRuntimeDebugger:${payload}` };
  },

  async factory(deps, payload) {
    const debuggerApi = deps.debugger as JsRuntimeDebuggerApi;
    const cdp = debuggerApi.cdp;

    await installNetworkInterceptor(cdp, payload, debuggerApi.runtimeApp).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[NetworkInspector:${debuggerApi.port}] NETWORK_INTERCEPTOR_SCRIPT failed (non-fatal): ${msg}\n`
      );
    });

    const api: NetworkInspectorApi = { port: debuggerApi.port, cdp };

    const events = new TypedEventEmitter<ServiceEvents>();

    cdp.events.on("disconnected", (error) => {
      events.emit(
        "terminated",
        error ??
          new FailureError("CDP disconnected", {
            error_code: FAILURE_CODES.NETWORK_INSPECTOR_CDP_DISCONNECTED,
            failure_stage: "network_inspector_cdp_lifecycle",
            failure_area: "tool_server",
            error_kind: "network",
          })
      );
    });

    return {
      api,
      dispose: async () => {
        // The CDP connection is owned by JsRuntimeDebugger.
      },
      events,
    };
  },
};
