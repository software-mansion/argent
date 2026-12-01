import type { DeviceInfo, Registry } from "@argent/registry";
import { nativeDevtoolsRef, type NativeDevtoolsApi } from "../../blueprints/native-devtools";
import {
  AGENT_GONE_REASON,
  androidNetworkInspectorRef,
  LOST_WHILE_DISCONNECTED,
  STOPPED_BEFORE_FINISH,
  type AndroidNetworkInspectorApi,
} from "../../blueprints/android-network-inspector";
import { MACOS_CONNECTION_DROPPED } from "../../blueprints/ios-network-records";
import { macosAppRef, type MacosAppApi } from "../../blueprints/macos-app";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../blueprints/chromium-cdp";
import {
  findJsCaptureOfDevice,
  installNetworkInterceptor,
  type JsCaptureMark,
} from "../../blueprints/network-inspector";
import {
  JS_RUNTIME_DEBUGGER_NAMESPACE,
  type JsRuntimeDebuggerApi,
} from "../../blueprints/js-runtime-debugger";
import type { NetworkRequestRecord } from "../../chromium-server";
import {
  NOT_RECONNECTED,
  PROCESS_ENDED,
  recordNumber,
  type NativeNetworkRecord,
} from "../../utils/native-network-record";
import { metroPort } from "../../utils/debugger/metro-port";
import {
  makeNetworkDetailReadScript,
  makeNetworkWaitReadScript,
} from "../../utils/debugger/scripts/network-interceptor";
import {
  chromiumBodyText,
  jsBodyText,
  nativeBodyText,
  type BodyKind,
  type BodyText,
  type JsBodyEntry,
  type NativeBodies,
} from "../network/network-request";
import { classifyNotConnected } from "../debugger/not-connected";
import {
  errorMessage,
  isLiveService,
  jsNotReached,
  captureSweepUnderWay,
  lastCaptureStart,
  noteLayerArmed,
  noteLayerUnarmed,
  resolveJsRuntime,
  withCaptureLock,
} from "../network/network-capture";
import type { LayerRecord, WaitLayer, WaitRecord } from "./match";

/** What one read of a marked layer found. */
export interface LayerRead {
  layer: WaitLayer;
  /** The read reached the layer's records. */
  readable: boolean;
  /** The layer captures the app's requests, or captured them until a stop. */
  armed: boolean;
  /** network-capture-stop stopped the layer: nothing after the stop is recorded. */
  stopped: boolean;
  /** The requests after the start's mark, oldest first. */
  records: LayerRecord[];
  /** Why the layer is not armed, or was not read, or what it may have missed. */
  note?: string;
  /** The layer missed requests in the window, as `note` says: their absence proves nothing. */
  gap?: true;
}

/** A layer that network-capture-start marked for the device and the app. */
export interface MarkedLayer {
  layer: WaitLayer;
  /**
   * Reads the layer's requests after its mark. Never rejects. Only the JS layer
   * waits on the app, at most `budgetMs` for its answer.
   */
  read(budgetMs: number): Promise<LayerRead>;
  /**
   * The whole text of a record's request or response body, which this layer
   * read. Never rejects. Only the JS layer waits on the app's JS thread, at
   * most `budgetMs`; a native layer may ask the app's agent for the body.
   */
  body(record: LayerRecord, kind: BodyKind, budgetMs: number): Promise<BodyText>;
}

function unknownBody(reason: string, final = false): BodyText {
  return { kind: "unknown", reason, final };
}

/** A native layer's body read, from the store that holds the record. */
function nativeBody(
  store: (NativeBodies & { record(id: string): NativeNetworkRecord | undefined }) | undefined,
  record: WaitRecord,
  kind: BodyKind
): Promise<BodyText> {
  const held = store?.record(record.id);
  if (!store || !held) return Promise.resolve(unknownBody(CAPTURE_ENDED));
  return nativeBodyText(held, store, kind).catch((err: unknown) => unknownBody(errorMessage(err)));
}

const CAPTURE_ENDED =
  "its capture ended after the start (stop-all-simulator-servers, a stop of the device's services, or a tool-server restart); call network-capture-start again";
const SWEEP_UNDER_WAY =
  "stop-all-simulator-servers or the tool-server's exit is ending the app's capture";
const STOPPED_UNARMED =
  "the layer was not armed when network-capture-stop stopped it, so it may have missed requests in the window";
const EVICTED =
  "its history is full, so it dropped requests sent since the start; call network-capture-start again closer to the action";
const JS_EVICTED = `the app's JS log is full, so it dropped requests sent since the start; call network-capture-start again closer to the action`;
const CAPTURE_CHANGED =
  "the app's capture changed during the read (a network-capture-start or -stop, or a teardown of the device), so the read left the app's JS runtime as it was";

/** The service behind `ref` while it runs: the wait never creates one. */
async function liveService<T>(
  registry: Registry,
  ref: { urn: string; options?: Record<string, unknown> }
): Promise<T | undefined> {
  return isLiveService(registry, ref.urn)
    ? registry.resolveService<T>(ref.urn, ref.options)
    : undefined;
}

function unreadable(layer: WaitLayer, note: string, stopped = false, gap = false): LayerRead {
  return {
    layer,
    readable: false,
    armed: false,
    stopped,
    records: [],
    note,
    ...(gap ? { gap } : {}),
  };
}

/**
 * What argent writes into a native record it fails itself, as its capture
 * lost sight of the request before the request ended: the app may still have
 * got its response.
 */
const LOST_ENDINGS: ReadonlySet<string> = new Set([
  STOPPED_BEFORE_FINISH,
  LOST_WHILE_DISCONNECTED,
  AGENT_GONE_REASON,
  NOT_RECONNECTED,
  PROCESS_ENDED,
  MACOS_CONNECTION_DROPPED,
]);

function fromNative(record: NativeNetworkRecord): LayerRecord {
  const lost =
    record.state === "failed" &&
    record.errorText !== undefined &&
    LOST_ENDINGS.has(record.errorText);
  return {
    id: record.id,
    layer: record.layer,
    method: record.request.method,
    url: record.request.url,
    ...(record.response ? { status: record.response.status } : {}),
    state: lost ? "lost" : record.state,
    ...(record.timing.durationMs !== undefined
      ? { durationMs: Math.round(record.timing.durationMs) }
      : {}),
    ...(record.errorText ? { errorText: record.errorText } : {}),
    // From the agent's wallTime, on the app's clock, as the start of a JS request.
    startedAt: record.timing.startedAt,
    // The headers sent on the wire hold what the app's HTTP stack added, so they come first.
    requestHeaders: record.request.wireHeaders
      ? [record.request.wireHeaders, record.request.headers]
      : [record.request.headers],
    // The Android agent reports them in a later event, before the response or a failure.
    ...(record.layer === "android-native" &&
    record.state === "pending" &&
    !record.request.wireHeaders
      ? { headersPending: true as const }
      : {}),
  };
}

/**
 * What a native read says besides its records: why the layer does not record, or what it missed
 * since the start, which makes the read a gap.
 */
function windowNote(
  armed: boolean,
  stopped: boolean,
  unarmed: () => string,
  missed: string | undefined,
  evicted: boolean
): Pick<LayerRead, "note" | "gap"> {
  const gaps = [missed, evicted ? EVICTED : undefined].filter((note) => note !== undefined);
  const gap = gaps.length > 0 ? { gap: true as const } : {};
  if (!armed) return { note: stopped ? STOPPED_UNARMED : unarmed(), ...gap };
  return gaps.length > 0 ? { note: gaps.join("; "), ...gap } : {};
}

function nativeAfter(records: NativeNetworkRecord[], floor: number): LayerRecord[] {
  return records.filter((r) => recordNumber(r.id) > floor).map(fromNative);
}

/**
 * Every layer network-capture-start marked for the device and the app, the
 * native layer first. Looks the native services up only while they run: the
 * wait never creates one, and a service that stopped took its mark with it.
 */
export async function markedLayers(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  /** The JS layer reads each request's headers too; the other layers always have them. */
  options: { headers?: boolean } = {}
): Promise<MarkedLayer[]> {
  const layers: MarkedLayer[] = [];
  const start = lastCaptureStart(device.id, bundleId);
  // Only the requests after the last start count. A native layer it left as it was is read
  // after the start's native floor, and dropped when stopped, as it then holds none. The JS
  // layer has no such floor, so it is read only when the last start named it.
  const startWindow: Window = {
    current: (layer, stopped) => !start || start.layers.has(layer) || (layer !== "js" && !stopped),
    floor: (mark) => Math.max(mark.lastRecord, start?.nativeFloor ?? 0),
    armed: (layer, stopped, armedNow) => {
      if (!stopped) {
        if (armedNow) noteLayerArmed(device.id, bundleId, layer);
        else noteLayerUnarmed(device.id, bundleId, layer);
        return armedNow;
      }
      // A stop disarms the layer: it recorded the window only if it was armed at the stop.
      return lastCaptureStart(device.id, bundleId)?.armed.has(layer) === true;
    },
    missed: (layer) => lastCaptureStart(device.id, bundleId)?.missed.get(layer),
  };
  const native =
    device.platform === "chromium"
      ? await chromiumLayer(registry, device)
      : device.platform === "android"
        ? await androidLayer(registry, device, bundleId, startWindow)
        : device.platform === "macos"
          ? await macosLayer(registry, device, startWindow)
          : await iosLayer(registry, device, bundleId, startWindow);
  if (native) layers.push(native);
  // Chromium's one layer records the page's JavaScript requests too.
  if (device.platform !== "chromium") {
    const js = jsLayer(registry, device, bundleId, startWindow, options.headers === true);
    if (js) layers.push(js);
  }
  return layers;
}

/** The window of the last start: which marked layers it covers, and where a native one begins. */
interface Window {
  current(layer: WaitLayer, stopped: boolean): boolean;
  /** The record number after which a native layer's requests count. */
  floor(mark: { lastRecord: number }): number;
  /** Whether a native layer records, or recorded until its stop, given whether it is armed now. */
  armed(layer: WaitLayer, stopped: boolean, armedNow: boolean): boolean;
  /** Why a native layer may have missed requests since the start, though armed now. */
  missed(layer: WaitLayer): string | undefined;
}

async function iosLayer(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  startWindow: Window
): Promise<MarkedLayer | undefined> {
  const ref = nativeDevtoolsRef(device);
  const resolve = () => liveService<NativeDevtoolsApi>(registry, ref);
  const found = await resolve();
  if (!found?.networkCaptureMark(bundleId)) return undefined;
  if (!startWindow.current("ios-native", found.isNetworkCaptureStopped(bundleId))) return undefined;
  return {
    layer: "ios-native",
    async body(record, kind) {
      return nativeBody((await resolve())?.networkRecords(bundleId), record, kind);
    },
    async read() {
      const api = await resolve();
      // A later start moves the mark; a new service has none.
      const mark = api?.networkCaptureMark(bundleId);
      if (!api || !mark) return unreadable("ios-native", CAPTURE_ENDED);
      const stopped = api.isNetworkCaptureStopped(bundleId);
      const store = api.networkRecords(bundleId);
      const state = store?.state();
      const armed = startWindow.armed("ios-native", stopped, state?.armed === true);
      const floor = startWindow.floor(mark);
      return {
        layer: "ios-native",
        readable: true,
        armed,
        stopped,
        records: nativeAfter(store?.records(mark.metroPort, { includeHidden: true }) ?? [], floor),
        ...windowNote(
          armed,
          stopped,
          () => state?.note ?? "the app has not connected yet; capture arms when it does",
          startWindow.missed("ios-native"),
          (store?.evictedThrough() ?? 0) > floor
        ),
      };
    },
  };
}

async function androidLayer(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  startWindow: Window
): Promise<MarkedLayer | undefined> {
  // The URN has no port, and the options only reach a service that does not run yet.
  const ref = androidNetworkInspectorRef(device, bundleId, metroPort({ device_id: device.id }));
  const resolve = () => liveService<AndroidNetworkInspectorApi>(registry, ref);
  const found = await resolve();
  if (!found?.captureMark()) return undefined;
  if (!startWindow.current("android-native", found.isStopped())) return undefined;
  return {
    layer: "android-native",
    async body(record, kind) {
      return nativeBody(await resolve(), record, kind);
    },
    async read() {
      const api = await resolve();
      const mark = api?.captureMark();
      if (!api || !mark) return unreadable("android-native", CAPTURE_ENDED);
      const stopped = api.isStopped();
      const state = api.state();
      // An agent that acknowledged Network.enable hooks no client while its capture is unavailable.
      const armed = startWindow.armed(
        "android-native",
        stopped,
        state.armed && state.capture?.state !== "unavailable"
      );
      const floor = startWindow.floor(mark);
      return {
        layer: "android-native",
        readable: true,
        armed,
        stopped,
        records: nativeAfter(api.records(mark.metroPort, { includeHidden: true }), floor),
        ...windowNote(
          armed,
          stopped,
          () =>
            state.note ??
            state.capture?.detail ??
            api.unavailableReason() ??
            "the app's agent has not armed yet",
          startWindow.missed("android-native"),
          api.evictedThrough() > floor
        ),
      };
    },
  };
}

async function macosLayer(
  registry: Registry,
  device: DeviceInfo,
  startWindow: Window
): Promise<MarkedLayer | undefined> {
  const ref = macosAppRef(device);
  const resolve = () => liveService<MacosAppApi>(registry, ref);
  const found = await resolve();
  if (!found?.networkCaptureMark()) return undefined;
  if (!startWindow.current("macos-native", found.isNetworkCaptureStopped())) return undefined;
  return {
    layer: "macos-native",
    async body(record, kind) {
      return nativeBody((await resolve())?.networkRecords(), record, kind);
    },
    async read() {
      const app = await resolve();
      const mark = app?.networkCaptureMark();
      if (!app || !mark) return unreadable("macos-native", CAPTURE_ENDED);
      const stopped = app.isNetworkCaptureStopped();
      const store = app.networkRecords();
      const state = store.state();
      const armed = startWindow.armed("macos-native", stopped, state.armed);
      const floor = startWindow.floor(mark);
      return {
        layer: "macos-native",
        readable: true,
        armed,
        stopped,
        records: nativeAfter(store.records(mark.metroPort, { includeHidden: true }), floor),
        ...windowNote(
          armed,
          stopped,
          () => state.note ?? "the app has not connected to argent yet",
          startWindow.missed("macos-native"),
          store.evictedThrough() > floor
        ),
      };
    },
  };
}

function fromChromium(record: NetworkRequestRecord): LayerRecord {
  return {
    id: record.requestId,
    layer: "chromium",
    method: record.method,
    url: record.url,
    ...(record.status !== undefined ? { status: record.status } : {}),
    state: record.failed
      ? "failed"
      : record.finished
        ? "complete"
        : record.status !== undefined
          ? "headers"
          : "pending",
    ...(record.durationMs !== undefined ? { durationMs: Math.round(record.durationMs) } : {}),
    ...(record.errorText ? { errorText: record.errorText } : {}),
    requestHeaders: [record.requestHeaders ?? {}],
    ...(record.wireHeadersPending ? { headersPending: true as const } : {}),
  };
}

async function chromiumLayer(
  registry: Registry,
  device: DeviceInfo
): Promise<MarkedLayer | undefined> {
  const ref = chromiumCdpRef(device);
  const resolve = () => liveService<ChromiumCdpApi>(registry, ref);
  if (!(await resolve())?.server.network.captureMark()) return undefined;
  return {
    layer: "chromium",
    async body(record, kind) {
      const api = await resolve();
      const rec = api?.server.network.get(record.id);
      if (!api || !rec) return unknownBody("argent no longer holds the request", true);
      return chromiumBodyText(api.cdp, rec, kind).catch((err: unknown) =>
        unknownBody(errorMessage(err))
      );
    },
    async read() {
      const network = (await resolve())?.server.network;
      const mark = network?.captureMark();
      if (!network || !mark) return unreadable("chromium", CAPTURE_ENDED);
      const stopped = mark.stoppedSeq !== undefined;
      // The oldest records go first, so the window lost one when the newest evicted is in it.
      const evicted =
        Math.min(network.evictedThrough(), mark.stoppedSeq ?? Infinity) > mark.lastSeq;
      return {
        layer: "chromium",
        readable: true,
        armed: true,
        stopped,
        records: network
          .requestsAfter(mark.lastSeq)
          .filter(({ seq }) => mark.stoppedSeq === undefined || seq <= mark.stoppedSeq)
          .map(({ record }) => fromChromium(record)),
        ...(evicted ? { note: EVICTED, gap: true as const } : {}),
      };
    },
  };
}

interface WaitReadAnswer {
  installed: boolean;
  xhr?: boolean;
  token?: string | null;
  paused?: boolean;
  /** The log dropped a request of the window: an eviction, or a clear. */
  lost?: boolean;
  entries?: Array<{
    requestId?: string;
    state?: string;
    method?: string;
    url?: string;
    status?: number;
    durationMs?: number;
    errorText?: string;
    /** When the request started, in epoch seconds of the app's clock. */
    timestamp?: number;
    /** The request headers, when the read asked for them. */
    headers?: Record<string, string>;
  }>;
}

function fromJs(
  entry: NonNullable<WaitReadAnswer["entries"]>[number],
  install: string | null | undefined
): LayerRecord {
  const state =
    entry.state === "finished"
      ? "complete"
      : entry.state === "failed"
        ? "failed"
        : entry.status !== undefined
          ? "headers"
          : "pending";
  return {
    id: entry.requestId ?? "",
    layer: "js",
    method: entry.method ?? "",
    url: entry.url ?? "",
    ...(typeof entry.status === "number" ? { status: entry.status } : {}),
    state,
    ...(typeof entry.durationMs === "number" ? { durationMs: Math.round(entry.durationMs) } : {}),
    ...(entry.errorText ? { errorText: entry.errorText } : {}),
    ...(typeof entry.timestamp === "number" ? { startedAt: entry.timestamp * 1000 } : {}),
    ...("headers" in entry ? { requestHeaders: [entry.headers ?? {}] } : {}),
    ...(install ? { install } : {}),
  };
}

/**
 * The JS layer, read through the app's debugger. While the capture is started,
 * a read reconnects to the app's runtime, and installs the interceptor in a
 * context that lost it (a reload) or never had it (a start before the app's
 * JavaScript loaded), as the start asked. A stopped capture is only read where
 * its runtime is still connected, and gets no install.
 */
function jsLayer(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  startWindow: Window,
  withHeaders: boolean
): MarkedLayer | undefined {
  const found = findJsCaptureOfDevice(device.id, bundleId);
  if (!found?.capture.mark) return undefined;
  if (!startWindow.current("js", found.capture.intent === "stopped")) return undefined;
  return {
    layer: "js",
    async body(record: LayerRecord, kind, budgetMs) {
      const found = findJsCaptureOfDevice(device.id, bundleId);
      if (!found?.capture.mark) return unknownBody(CAPTURE_ENDED);
      const physical = found.capture.physicalDeviceId ?? device.id;
      if (captureSweepUnderWay(physical)) return unknownBody(SWEEP_UNDER_WAY);
      // A body read never opens a debugger: the record's read had one.
      const urn = `${JS_RUNTIME_DEBUGGER_NAMESPACE}:${found.payload}`;
      if (!isLiveService(registry, urn)) {
        return unknownBody("the app's JS runtime is not connected");
      }
      try {
        const dbg = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
        // Only the context that recorded the request holds its body under that id.
        const read = makeNetworkDetailReadScript(record.id);
        const script =
          record.install === undefined
            ? read
            : `(globalThis.__argent_network_install === ${JSON.stringify(record.install)} ? ${read} : JSON.stringify({ reloaded: true }))`;
        const answer = JSON.parse(
          String(await dbg.cdp.evaluate(script, { timeout: Math.max(1, budgetMs) }))
        ) as JsBodyEntry | { error: string } | { reloaded: true };
        if ("reloaded" in answer) {
          return unknownBody(
            "the app's JS runtime reloaded since the request, which cleared its body",
            true
          );
        }
        // The interceptor keeps a bounded log, so an old entry can be gone.
        if ("error" in answer) return unknownBody(`the app's JS runtime: ${answer.error}`, true);
        return jsBodyText(answer, kind);
      } catch (err) {
        return unknownBody(`the app's JS runtime did not answer: ${errorMessage(err)}`);
      }
    },
    async read(budgetMs) {
      // A later start replaces the entry, and a teardown forgets it.
      const found = findJsCaptureOfDevice(device.id, bundleId);
      const mark: JsCaptureMark | undefined = found?.capture.mark;
      if (!found || !mark) return unreadable("js", CAPTURE_ENDED);
      const { payload, port, capture } = found;
      let stopped = capture.intent === "stopped";
      const physical = capture.physicalDeviceId ?? device.id;
      // The teardown pauses the interceptor and drops the debugger; a read would undo both.
      if (captureSweepUnderWay(physical)) return unreadable("js", SWEEP_UNDER_WAY, stopped);
      const urn = `${JS_RUNTIME_DEBUGGER_NAMESPACE}:${payload}`;
      const live = isLiveService(registry, urn);
      if (stopped && !live) {
        return unreadable(
          "js",
          "the app's JS runtime is not connected, and a stopped capture does not reconnect to it",
          true
        );
      }
      /**
       * Runs `change` (a reconnect, an install or a resume) under the lock that
       * network-capture-start and -stop take, and only while the capture is
       * still the started one this read found. A teardown that began first
       * ends first, and one that begins meanwhile waits for `change`, then
       * pauses and disposes what it left.
       */
      const whileStarted = <T>(change: () => Promise<T>) =>
        withCaptureLock(physical, bundleId, async (): Promise<{ value: T } | { note: string }> => {
          if (captureSweepUnderWay(physical)) return { note: SWEEP_UNDER_WAY };
          const now = findJsCaptureOfDevice(device.id, bundleId);
          if (!now?.capture.mark) return { note: CAPTURE_ENDED };
          if (now.capture !== capture || capture.intent !== "started") {
            return { note: CAPTURE_CHANGED };
          }
          return { value: await change() };
        });
      const target = payload.slice(payload.indexOf(":") + 1);
      try {
        // A live debugger is used as it is: resolving it creates nothing.
        const opened = live
          ? { value: await registry.resolveService<JsRuntimeDebuggerApi>(urn) }
          : await whileStarted(() =>
              resolveJsRuntime(registry, physical, target !== physical ? target : undefined, port)
            );
        if ("note" in opened) return unreadable("js", opened.note);
        const dbg = opened.value;
        const appId = dbg.runtimeApp?.appId;
        if (appId !== undefined && appId !== bundleId) {
          return unreadable(
            "js",
            `the JS runtime on Metro port ${port} is ${appId}'s, not ${bundleId}'s`,
            stopped
          );
        }
        const answer = JSON.parse(
          String(
            await dbg.cdp.evaluate(makeNetworkWaitReadScript(mark, port, withHeaders), {
              timeout: Math.max(1, budgetMs),
            })
          )
        ) as WaitReadAnswer;
        // A stop whose pause did not reach the runtime: it records still, also after the stop.
        const pauseMissed = stopped && answer.installed && answer.paused === false;
        if (pauseMissed) stopped = false;
        const resume = !stopped && !pauseMissed && (!answer.installed || answer.paused === true);
        if (resume && answer.xhr !== true) {
          return unreadable("js", "the app's JavaScript has not loaded yet", stopped);
        }
        if (!answer.installed) {
          if (stopped) {
            // Nothing records after the stop, and the reload cleared what was recorded.
            return {
              layer: "js",
              readable: true,
              armed: true,
              stopped,
              records: [],
              note: "the app's JS runtime reloaded since the stop, which cleared its requests",
              gap: true,
            };
          }
          const installed = await whileStarted(() =>
            installNetworkInterceptor(dbg.cdp, payload, dbg.runtimeApp)
          );
          if ("note" in installed) return unreadable("js", installed.note);
          const install = installed.value;
          const note = install.installed
            ? "the app's JS runtime had no interceptor (it reloaded, or its JavaScript had not loaded at the start), so the wait installed it: requests from now on are recorded, earlier ones in that runtime are missing"
            : `the interceptor did not install: ${install.reason}`;
          if (install.installed) capture.missed = note;
          return unreadable("js", note, false, install.installed);
        }
        let note: string | undefined;
        let gap = false;
        if (resume) {
          // A stop's pause that the start did not reach: the start asked to record.
          const resumed = await whileStarted(() =>
            installNetworkInterceptor(dbg.cdp, payload, dbg.runtimeApp)
          );
          if ("note" in resumed) return unreadable("js", resumed.note);
          const install = resumed.value;
          note = install.installed
            ? "a stop's pause was still in the app's JS runtime, so the wait resumed the capture: requests sent while it was paused are missing"
            : `a stop's pause is still in the app's JS runtime, and the wait could not resume it: ${install.reason}`;
          gap = install.installed;
          if (install.installed) capture.missed = note;
          if (!install.installed) {
            return {
              layer: "js",
              readable: true,
              armed: false,
              stopped,
              records: (answer.entries ?? []).map((entry) => fromJs(entry, answer.token)),
              note,
            };
          }
        } else if (mark.install !== null && answer.token !== mark.install) {
          note =
            "the app's JS runtime reloaded after the start, so its requests between the reload and the interceptor's reinstall are missing";
          gap = true;
        } else if (capture.missed !== undefined) {
          // An earlier read of this window installed or resumed the interceptor.
          note = capture.missed;
          gap = true;
        } else if (pauseMissed) {
          note =
            "the stop's pause did not reach the app's JS runtime, which still records: requests after the stop count";
        }
        if (answer.lost === true) {
          note = note ? `${note}; ${JS_EVICTED}` : JS_EVICTED;
          gap = true;
        }
        return {
          layer: "js",
          readable: true,
          armed: true,
          stopped,
          records: (answer.entries ?? []).map((entry) => fromJs(entry, answer.token)),
          ...(note ? { note } : {}),
          ...(gap ? { gap: true as const } : {}),
        };
      } catch (err) {
        const reason = classifyNotConnected(err);
        return unreadable(
          "js",
          reason !== undefined
            ? jsNotReached(reason, port, err)
            : `the app's JS runtime did not answer: ${errorMessage(err)}`,
          stopped
        );
      }
    },
  };
}
