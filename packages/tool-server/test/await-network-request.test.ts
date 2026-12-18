import { __resetTypedSecretsForTesting, noteTypedSecrets } from "../src/utils/typed-secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createContext, runInContext, type Context } from "node:vm";
import {
  FAILURE_CODES,
  FailureError,
  Registry,
  TypedEventEmitter,
  getFailureSignal,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { createAwaitNetworkRequestTool } from "../src/tools/await-network-request";
import { markedLayers, type LayerRead } from "../src/tools/await-network-request/layers";
import {
  mismatches,
  type RequestCriteria,
  type WaitRecord,
} from "../src/tools/await-network-request/match";
import {
  forgetJsCapturesOf,
  jsCapturePayload,
  pauseJsCapturesOf,
  setJsCapture,
  type JsCaptureMark,
} from "../src/blueprints/network-inspector";
import { nativeDevtoolsRef } from "../src/blueprints/native-devtools";
import {
  createIosNetworkRecords,
  lastIosRecordNumber,
} from "../src/blueprints/ios-network-records";
import { STOPPED_BEFORE_FINISH } from "../src/blueprints/android-network-inspector";
import { chromiumCdpRef } from "../src/blueprints/chromium-cdp";
import { createNetworkManager } from "../src/chromium-server/network";
import {
  isLiveService,
  noteCaptureStart,
  withCaptureLock,
  withCaptureSweep,
} from "../src/tools/network/network-capture";
import { createNetworkCaptureStartTool } from "../src/tools/network/network-capture-start";
import { createNetworkCaptureStopTool } from "../src/tools/network/network-capture-stop";
import { createStopAllSimulatorServersTool } from "../src/tools/simulator/stop-all-simulator-servers";
import type { CDPClient } from "../src/utils/debugger/cdp-client";
import {
  NETWORK_CAPTURE_END_SCRIPT,
  NETWORK_INTERCEPTOR_SCRIPT,
  makeNetworkWaitReadScript,
} from "../src/utils/debugger/scripts/network-interceptor";
import type { NativeNetworkRecord, NativeRecordState } from "../src/utils/native-network-record";
import { resolveDevice } from "../src/utils/device-info";
import { AWAIT_NETWORK_REQUEST_TOOL_ID } from "../src/utils/wait-result";
import { toolResultVerdict } from "../src/utils/tool-result-verdict";

// The sim-remote tunnel that the JS layer of a remote simulator opens to Metro before it connects.
const tunnel = vi.hoisted(() => ({
  open: undefined as ((udid: string, port: number) => Promise<void>) | undefined,
}));
vi.mock("../src/utils/sim-remote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/sim-remote")>()),
  reverseStart: async (udid: string, port: number) => tunnel.open?.(udid, port),
}));

const IOS = "11111111-2222-3333-4444-555555555555";
const REMOTE = "remote:66666666-7777-8888-9999-000000000000";
const CHROMIUM = "chromium-cdp-9222";
const APP = "com.example.shop";
/** The Metro port of the JS capture's payload. */
const PORT = 8081;
/** The Metro port a native start kept with its mark: the store is read with it. */
const MARK_PORT = 8190;
const API = "https://api.test";

interface WaitResult {
  success: boolean;
  elapsed: number;
  match?: WaitRecord;
  values?: Record<string, string>;
  note?: string;
  cause?: string;
  nearMisses?: Array<WaitRecord & { mismatch: string[]; reason?: string }>;
  layers?: Array<{ layer: string; armed: boolean; readable: boolean; stopped?: true }>;
}

// ── The iOS native layer ────────────────────────────────────────────────────

interface RecordSpec {
  url: string;
  status?: number;
  state?: NativeRecordState;
  errorText?: string;
  /** Epoch ms of the app's clock, from the agent's wallTime. */
  startedAt?: number;
  method?: string;
  /** The request body the app sent; none when undefined. */
  postData?: string;
  /** The response body the agent gives; with `cut`, only its start. */
  responseBody?: string;
  cut?: boolean;
  /** The request headers the app set, and the ones the agent saw on the wire. */
  headers?: Record<string, string>;
  wireHeaders?: Record<string, string>;
  /** The layer the agent reports the record for; Android's reports its wire headers in a later event. */
  layer?: NativeNetworkRecord["layer"];
}

/** The simulator's native-devtools service, with one app's records, numbered across the tool-server. */
class FakeIos {
  mark: { lastRecord: number; metroPort: number } | undefined;
  stopped = false;
  armed = true;
  /** The number of the newest record the store evicted. */
  evicted = 0;
  readonly records: NativeNetworkRecord[] = [];
  /** What each read of the records asked for. */
  readonly asked: Array<{ port: number; includeHidden?: boolean }> = [];
  /** The bodies of each record, by id. */
  readonly bodies = new Map<string, { post?: string; response?: string; cut?: boolean }>();
  /** Each body read the wait made, as `<kind> <id>`. */
  readonly bodyReads: string[] = [];

  add(
    n: number,
    {
      url,
      status,
      state = "complete",
      errorText,
      startedAt = 0,
      method = "GET",
      postData,
      responseBody,
      cut,
      headers = {},
      wireHeaders,
      layer = "ios-native",
    }: RecordSpec
  ): void {
    const id = `ios-t7-${n}`;
    this.records.push({
      id,
      layer,
      layerId: String(n),
      connection: 1,
      state,
      request: {
        url: `${API}${url}`,
        method,
        headers,
        ...(wireHeaders ? { wireHeaders } : {}),
        ...(postData !== undefined ? { hasPostData: true } : {}),
      },
      ...(status !== undefined
        ? {
            response: {
              url,
              status,
              statusText: "",
              headers: {},
              mimeType: responseBody?.startsWith("{") ? "application/json" : "text/plain",
            },
          }
        : {}),
      timing: { startedAt },
      ...(errorText !== undefined ? { errorText } : {}),
    });
    this.bodies.set(id, { post: postData, response: responseBody, cut });
  }

  private body(id: string, kind: "post" | "response") {
    this.bodyReads.push(`${kind} ${id}`);
    const kept = this.bodies.get(id);
    const text = kind === "post" ? kept?.post : kept?.response;
    return Promise.resolve(
      text === undefined
        ? { available: false, body: "", base64Encoded: false, truncated: false, reason: "no body" }
        : { available: true, body: text, base64Encoded: false, truncated: kept?.cut === true }
    );
  }

  networkCaptureMark(bundleId: string) {
    return bundleId === APP ? this.mark : undefined;
  }
  isNetworkCaptureStopped(): boolean {
    return this.stopped;
  }
  isNetworkCaptureStarted(): boolean {
    return this.mark !== undefined && !this.stopped;
  }
  /** network-capture-stop: the app records nothing more, and is armed no more. */
  async stopNetworkCapture() {
    this.stopped = true;
    this.armed = false;
    return { confirmed: true };
  }
  networkRecords() {
    return {
      state: () => ({ armed: this.armed, ...(this.armed ? {} : { note: "not connected yet" }) }),
      evictedThrough: () => this.evicted,
      records: (port: number, options?: { includeHidden?: boolean }) => {
        this.asked.push({ port, ...options });
        return this.records;
      },
      record: (id: string) => this.records.find((r) => r.id === id),
      responseBody: (id: string) => this.body(id, "response"),
      requestPostData: (id: string) => this.body(id, "post"),
    };
  }
}

// ── A Chromium tab: the real network manager, fed CDP events ────────────────

class FakeTab {
  private readonly cdp = { events: new EventEmitter(), send: async () => ({}) };
  readonly network = createNetworkManager({ cdp: this.cdp as unknown as CDPClient });

  private emit(method: string, params: Record<string, unknown>): void {
    this.cdp.events.emit("event", method, params);
  }
  /** The tab sends a request, gets a 200 for it, and maybe reads its body to the end. */
  request(requestId: string, path: string, finish = true): void {
    this.emit("Network.requestWillBeSent", {
      requestId,
      request: { method: "GET", url: `${API}${path}` },
      timestamp: 1,
    });
    this.emit("Network.responseReceived", { requestId, response: { status: 200 } });
    if (finish) this.emit("Network.loadingFinished", { requestId, timestamp: 1.25 });
  }
  /**
   * The tab gets a 200 for a request of `type`, no-store unless `headers` say
   * otherwise, and its body in `chunks` of decoded bytes, which the page does not
   * read: Chrome then sends no Network.loadingFinished for a no-store fetch().
   */
  unread(
    requestId: string,
    path: string,
    headers: Record<string, string>,
    chunks: number[],
    type = "Fetch"
  ): void {
    this.emit("Network.requestWillBeSent", {
      requestId,
      request: { method: "GET", url: `${API}${path}` },
      timestamp: 1,
      type,
    });
    this.emit("Network.responseReceived", {
      requestId,
      type,
      response: { status: 200, headers: { "Cache-Control": "no-store", ...headers } },
    });
    chunks.forEach((dataLength, i) =>
      this.emit("Network.dataReceived", { requestId, dataLength, timestamp: 1 + (i + 1) / 100 })
    );
  }
  /** Chrome reports the end of the request's body. */
  finish(requestId: string, timestamp: number): void {
    this.emit("Network.loadingFinished", { requestId, timestamp });
  }
}

// ── The app's JS runtime: argent's scripts run in a real JS context ─────────

/** React Native's XMLHttpRequest, as much of it as the interceptor patches. */
const XHR_BUNDLE = `globalThis.XMLHttpRequest = function XMLHttpRequest() {};
  ['open', 'setRequestHeader', 'send', 'abort', 'addEventListener', 'getAllResponseHeaders']
    .forEach(function(name) { XMLHttpRequest.prototype[name] = function() { return ''; }; });`;

class FakeRuntime {
  context: Context = createContext({});
  /** The app sends a request right after an install, as it goes on between two polls. */
  afterInstall: (() => void) | undefined;
  /** How long each evaluate takes to answer, as on a busy JS thread. */
  latencyMs = 0;

  constructor() {
    runInContext(XHR_BUNDLE, this.context);
    runInContext(NETWORK_INTERCEPTOR_SCRIPT, this.context);
  }

  get token(): string {
    return (this.context as { __argent_network_install: string }).__argent_network_install;
  }

  /** A request the interceptor logged, with the id it gave, and maybe when it started in epoch ms. */
  push(id: number, url: string, status = 200, startedAt?: number): void {
    (this.context as { __argent_network_log: unknown[] }).__argent_network_log.push({
      id,
      requestId: `rn-net-${id}`,
      state: "finished",
      ...(startedAt !== undefined ? { timestamp: startedAt / 1000 } : {}),
      request: { method: "GET", url: `${API}${url}`, headers: {} },
      response: { status, headers: {} },
    });
  }

  /** A request the interceptor logged, whole, as the detail read finds it by its request id. */
  pushEntry(entry: { id: number; requestId: string } & Record<string, unknown>): void {
    const context = this.context as {
      __argent_network_log: unknown[];
      __argent_network_by_id: Record<string, unknown>;
    };
    context.__argent_network_log.push(entry);
    context.__argent_network_by_id[entry.requestId] = entry;
  }

  evaluate(expr: string): Promise<unknown> {
    const answer = runInContext(expr, this.context);
    if (expr === NETWORK_INTERCEPTOR_SCRIPT) this.afterInstall?.();
    if (this.latencyMs === 0) return Promise.resolve(answer);
    return new Promise((resolve) => setTimeout(() => resolve(answer), this.latencyMs));
  }
}

/** What Metro serves per `<port>:<device>`. */
const metro = new Map<string, FakeRuntime>();
let debuggerFactoryCalls = 0;
/** The options each debugger was created with. */
let debuggerOptions: Array<Record<string, unknown> | undefined> = [];

// ── The registry ────────────────────────────────────────────────────────────

let registry: Registry;
let ios: FakeIos;
let tab: FakeTab;

function fakeBlueprint(
  namespace: string,
  api: (payload: string, options?: Record<string, unknown>) => unknown
): ServiceBlueprint<unknown, string> {
  return {
    namespace,
    getURN: (payload) => `${namespace}:${payload}`,
    factory: async (_deps, payload, options) => ({
      api: api(payload, options),
      dispose: async () => {},
      events: new TypedEventEmitter<ServiceEvents>(),
    }),
  };
}

beforeEach(() => {
  registry = new Registry();
  ios = new FakeIos();
  tab = new FakeTab();
  registry.registerBlueprint(fakeBlueprint("NativeDevtools", () => ios));
  registry.registerBlueprint(fakeBlueprint("ChromiumCdp", () => ({ server: tab })));
  registry.registerBlueprint(
    fakeBlueprint("JsRuntimeDebugger", (payload, options) => {
      debuggerFactoryCalls++;
      debuggerOptions.push(options);
      const runtime = metro.get(payload);
      if (!runtime) {
        throw new FailureError(`nothing answers at ${payload}`, {
          error_code: FAILURE_CODES.DEBUGGER_METRO_NOT_RUNNING,
          failure_stage: "test_metro",
          failure_area: "tool_server",
          error_kind: "network",
        });
      }
      const cdp = {
        evaluate: (expr: string) => runtime.evaluate(expr),
        events: new EventEmitter(),
      };
      return { port: PORT, cdp, runtimeApp: { appId: APP } };
    })
  );
  registry.registerTool(createAwaitNetworkRequestTool(registry));
  registry.registerTool(createStopAllSimulatorServersTool(registry));
  metro.clear();
  debuggerFactoryCalls = 0;
  debuggerOptions = [];
  tunnel.open = undefined;
  forgetJsCapturesOf();
});

afterEach(async () => {
  await registry.dispose();
  forgetJsCapturesOf();
});

/** network-capture-start on the iOS native layer: a mark, on a service that runs. */
async function startIos(udid = IOS): Promise<void> {
  ios.mark = { lastRecord: 10, metroPort: MARK_PORT };
  await registry.resolveService(nativeDevtoolsRef(resolveDevice(udid)).urn);
}

/** network-capture-start or -stop on the JS layer: the stored capture, with its mark. */
async function startJs(
  runtime: FakeRuntime,
  mark: JsCaptureMark,
  {
    intent = "started",
    udid = IOS,
    logicalDeviceId,
  }: { intent?: "started" | "stopped"; udid?: string; logicalDeviceId?: string } = {}
): Promise<void> {
  const payload = jsCapturePayload(PORT, logicalDeviceId ?? udid);
  metro.set(payload, runtime);
  setJsCapture(payload, { bundleId: APP, intent, mark, installed: true, physicalDeviceId: udid });
  // A stop pauses the interceptor; a stopped capture is read only while its debugger runs.
  if (intent === "stopped") {
    runInContext("__argent_network_paused = true", runtime.context);
    await registry.resolveService(`JsRuntimeDebugger:${payload}`);
  }
}

function wait(params: Record<string, unknown> & { url: string }, udid = IOS) {
  return registry.invokeTool<WaitResult>(AWAIT_NETWORK_REQUEST_TOOL_ID, {
    udid,
    bundleId: APP,
    pollIntervalMs: 50,
    timeoutMs: 150,
    ...params,
  });
}

/** One read of the JS layer, as a poll of the wait makes it. */
async function readJs(udid = IOS): Promise<LayerRead> {
  const js = (await markedLayers(registry, resolveDevice(udid), APP)).find(
    ({ layer }) => layer === "js"
  );
  if (!js) throw new Error(`no js layer marked for ${udid}`);
  return js.read(1000);
}

/** A reload that kept the CDP connection: a new context, whose bundle ran, without the interceptor. */
function reload(runtime: FakeRuntime): void {
  runtime.context = createContext({});
  runInContext(XHR_BUNDLE, runtime.context);
}

/** A stop's pause in the app's JS context. */
function pause(runtime: FakeRuntime): void {
  runInContext("__argent_network_paused = true", runtime.context);
}

function isPaused(runtime: FakeRuntime): boolean {
  return (
    (runtime.context as { __argent_network_paused?: unknown }).__argent_network_paused === true
  );
}

function hasInterceptor(runtime: FakeRuntime): boolean {
  return (
    typeof (runtime.context as { __argent_network_mark?: unknown }).__argent_network_mark ===
    "function"
  );
}

const criteria = (wanted: Partial<RequestCriteria>): RequestCriteria => ({
  url: "/v1/login",
  urlMatch: "contains",
  outcome: "complete",
  ...wanted,
});
const record = (fields: Partial<WaitRecord>): WaitRecord => ({
  id: "r",
  layer: "ios-native",
  method: "GET",
  url: `${API}/v1/login`,
  state: "complete",
  ...fields,
});

describe("await-network-request", () => {
  it("matches a request after the mark on the native layer, read with the mark's Metro port", async () => {
    await startIos();
    ios.add(9, { url: "/v1/login", status: 200 });
    ios.add(11, { url: "/v1/login", status: 201 });

    const result = await wait({ url: "/v1/login" });

    expect(result.match).toEqual({
      id: "ios-t7-11",
      layer: "ios-native",
      method: "GET",
      url: `${API}/v1/login`,
      status: 201,
      state: "complete",
    });
    // A `clear` of the listing hides nothing from the wait.
    expect(ios.asked[0]).toEqual({ port: MARK_PORT, includeHidden: true });
  });

  it("matches a JS request after the mark's id, by its request id", async () => {
    const runtime = new FakeRuntime();
    runtime.push(1, "/v1/login");
    await startJs(runtime, { install: runtime.token, lastId: 1 });
    runtime.push(2, "/v1/login", 201);

    const result = await wait({ url: "/v1/login" });

    expect(result.match).toMatchObject({ id: "rn-net-2", layer: "js", status: 201 });
  });

  it("matches a Chromium request created after the start, once its body ended", async () => {
    tab.request("before", "/v1/login", false);
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    tab.request("before", "/v1/login");
    tab.request("after", "/v1/login");

    const result = await wait({ url: "/v1/login" }, CHROMIUM);

    expect(result.match).toMatchObject({ id: "after", layer: "chromium", state: "complete" });
  });

  it("matches a Chromium fetch whose body the page never reads, once all of its body arrived", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    tab.unread("whole", "/v1/items?body=whole", { "Content-Length": "58" }, [30, 28]);
    tab.unread("part", "/v1/items?body=part", { "Content-Length": "58" }, [30]);
    // The page gets a coded body decoded, so its bytes say nothing of its Content-Length.
    tab.unread(
      "gzip",
      "/v1/items?body=gzip",
      { "Content-Length": "38", "Content-Encoding": "gzip" },
      [4096]
    );
    tab.unread("chunked", "/v1/items?body=chunked", {}, [58]);
    // A Transfer-Encoding frames the body, so its Content-Length says nothing of it.
    tab.unread(
      "framed",
      "/v1/items?body=framed",
      { "Content-Length": "58", "Transfer-Encoding": "chunked" },
      [58]
    );
    // Chrome reads the body of an XHR itself, and reports its end.
    tab.unread("xhr", "/v1/items?body=xhr", { "Content-Length": "58" }, [58], "XHR");

    const whole = await wait({ url: "body=whole" }, CHROMIUM);
    // Timed to its last byte, as Chrome times the loadingFinished of a body read later.
    expect(whole.match).toMatchObject({
      id: "whole",
      status: 200,
      state: "complete",
      durationMs: 20,
    });
    for (const id of ["part", "gzip", "chunked", "framed", "xhr"]) {
      const open = await wait({ url: `body=${id}`, outcome: "any" }, CHROMIUM);
      expect(open.success).toBe(false);
      expect(open.nearMisses?.[0]).toMatchObject({ id, state: "headers", mismatch: ["outcome"] });
    }
  });

  it("matches a cacheable Chromium fetch only at its loadingFinished, with its duration", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    // Chrome reports the end of a cacheable body itself, a little after its last byte.
    tab.unread(
      "cached",
      "/v1/items?body=cached",
      { "Cache-Control": "max-age=60", "Content-Length": "58" },
      [58]
    );

    const open = await wait({ url: "body=cached", outcome: "any" }, CHROMIUM);
    expect(open.success).toBe(false);
    expect(open.nearMisses?.[0]).toMatchObject({ id: "cached", state: "headers" });

    tab.finish("cached", 1.05);
    const done = await wait({ url: "body=cached" }, CHROMIUM);
    expect(done.match).toMatchObject({ id: "cached", state: "complete", durationMs: 50 });
  });

  it("compares the URL as contains, equals or matches", () => {
    const url = `${API}/v1/Users/42?x=1`;
    const missed = (wanted: Partial<RequestCriteria>) =>
      mismatches(criteria(wanted), record({ url }));
    expect(missed({ url: "/users/42" })).toEqual([]);
    expect(missed({ url: `${API}/v1/users/42`, urlMatch: "equals" })).toEqual(["url"]);
    expect(missed({ url: url.toUpperCase(), urlMatch: "equals" })).toEqual([]);
    expect(missed({ url: "/Users/\\d+", urlMatch: "matches" })).toEqual([]);
    expect(missed({ url: "/users/\\d+", urlMatch: "matches" })).toEqual(["url"]);
  });

  it("matches an exact status or a status class", () => {
    expect(mismatches(criteria({ status: 201 }), record({ status: 201 }))).toEqual([]);
    expect(mismatches(criteria({ status: 200 }), record({ status: 201 }))).toEqual(["status"]);
    expect(mismatches(criteria({ status: "2xx" }), record({ status: 204 }))).toEqual([]);
    expect(mismatches(criteria({ status: "4xx" }), record({ status: 500 }))).toEqual(["status"]);
    expect(mismatches(criteria({ status: "2xx" }), record({}))).toEqual(["status"]);
  });

  it("takes the outcome asked for, and never a request whose end argent lost", async () => {
    await startIos();
    ios.add(11, { url: "/v1/sync", state: "failed", errorText: "timed out" });
    ios.add(12, { url: "/v1/stop", state: "failed", errorText: STOPPED_BEFORE_FINISH });
    ios.add(13, { url: "/v1/stream", state: "headers", status: 200 });

    // A response whose body has not ended is still in flight.
    expect((await wait({ url: "/v1/stream" })).success).toBe(false);
    expect((await wait({ url: "/v1/sync" })).success).toBe(false);
    expect((await wait({ url: "/v1/sync", outcome: "failed" })).match?.id).toBe("ios-t7-11");
    expect((await wait({ url: "/v1/sync", outcome: "any" })).match?.id).toBe("ios-t7-11");
    // The same failed record, but failed by argent's own stop: its end is unknown.
    expect((await wait({ url: "/v1/stop", outcome: "failed" })).success).toBe(false);
    expect((await wait({ url: "/v1/stop", outcome: "any" })).success).toBe(false);
  });

  it("fails with NETWORK_CAPTURE_NOT_STARTED without a mark, and creates no service", async () => {
    const resolve = vi.spyOn(registry, "resolveService");

    const err = await wait({ url: "/v1/login" }).catch((e: unknown) => e);

    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.NETWORK_CAPTURE_NOT_STARTED);
    expect((err as Error).message).toContain(`Call network-capture-start for ${APP}`);
    expect(resolve).not.toHaveBeenCalled();
    expect([...registry.getSnapshot().services.keys()]).toEqual([]);
    expect(debuggerFactoryCalls).toBe(0);
  });

  it("is unmet when an armed layer was read, and unreadable when no layer was armed", async () => {
    await startIos();
    ios.add(11, { url: "/v1/login", status: 500 });

    const unmet = await wait({ url: "/v1/login", status: 200 });
    expect(unmet.success).toBe(false);
    expect(unmet.cause).toBe("unmet");
    expect(unmet.note).toContain(
      'No request since network-capture-start matched within this 150 ms wait (wanted: URL containing "/v1/login", status 200, complete). ' +
        "Requests since the start: ios-native 1."
    );
    expect(unmet.layers).toEqual([
      { layer: "ios-native", armed: true, readable: true, requests: 1 },
    ]);

    ios.armed = false;
    const unreadable = await wait({ url: "/v1/login", status: 200 });
    expect(unreadable.cause).toBe("unreadable");
    expect(unreadable.layers).toEqual([
      { layer: "ios-native", armed: false, readable: true, requests: 1, note: "not connected yet" },
    ]);
  });

  it("returns at once when every marked layer is stopped and holds no open request", async () => {
    await startIos();
    ios.stopped = true;
    ios.add(11, { url: "/v1/login", status: 500 });
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 }, { intent: "stopped" });

    const result = await wait({ url: "/v1/login", status: 200, timeoutMs: 5000 });

    expect(result.cause).toBe("unmet");
    expect(result.elapsed).toBeLessThan(1000);
    expect(result.note).toContain("capture is stopped on every marked layer");
    expect(result.layers?.map(({ layer, stopped }) => ({ layer, stopped }))).toEqual([
      { layer: "ios-native", stopped: true },
      { layer: "js", stopped: true },
    ]);
  });

  it("reads only the layers of the last start: start both, stop both, start js", async () => {
    // A device of its own: the last start's layers stay noted for the file.
    const udid = "33333333-4444-5555-6666-777777777777";
    const runtime = new FakeRuntime();
    await startIos(udid);
    await startJs(runtime, { install: runtime.token, lastId: 0 }, { udid });
    noteCaptureStart(
      udid,
      APP,
      [
        { layer: "js", armed: true },
        { layer: "ios-native", armed: true },
      ],
      10
    );
    ios.add(11, { url: "/v1/login", status: 200 });
    ios.stopped = true;
    await startJs(runtime, { install: runtime.token, lastId: 0 }, { udid });
    noteCaptureStart(udid, APP, [{ layer: "js", armed: true }], 11);

    const result = await wait({ url: "/v1/login" }, udid);

    // The native record is from the first start's window.
    expect(result.success).toBe(false);
    expect(result.layers?.map(({ layer }) => layer)).toEqual(["js"]);
    expect(ios.asked).toEqual([]);
  });

  it("reads a native layer that a js start left running only after that start", async () => {
    const udid = "33333333-4444-5555-6666-000000000001";
    await startIos(udid);
    ios.add(11, { url: "/v1/login", status: 200 });
    // A start with layer js, when the last native record was 11.
    noteCaptureStart(udid, APP, [{ layer: "js", armed: true }], 11);

    expect((await wait({ url: "/v1/login" }, udid)).cause).toBe("unmet");
    ios.add(12, { url: "/v1/login", status: 200 });
    expect((await wait({ url: "/v1/login" }, udid)).match?.id).toBe("ios-t7-12");
  });

  it("reads the JS layer only when the last start named it", async () => {
    const udid = "33333333-4444-5555-6666-000000000002";
    const runtime = new FakeRuntime();
    await startIos(udid);
    await startJs(runtime, { install: runtime.token, lastId: 0 }, { udid });
    runtime.push(1, "/v1/cart");
    noteCaptureStart(udid, APP, [{ layer: "ios-native", armed: true }], 10);

    const result = await wait({ url: "/v1/cart" }, udid);

    expect(result.success).toBe(false);
    expect(result.layers?.map(({ layer }) => layer)).toEqual(["ios-native"]);
  });

  it("keeps no JS mark from a start whose read of the mark failed", async () => {
    const udid = "33333333-4444-5555-6666-000000000003";
    registry.registerTool(createNetworkCaptureStartTool(registry));
    const runtime = new FakeRuntime();
    metro.set(jsCapturePayload(PORT, udid), runtime);
    runtime.push(1, "/v1/login");
    // The runtime does not answer the start's read of the mark, then answers again.
    vi.spyOn(runtime, "evaluate").mockRejectedValueOnce(new Error("timed out after 5000 ms"));
    await registry.invokeTool("network-capture-start", { udid, bundleId: APP, layer: "js" });

    const err = await wait({ url: "/v1/login" }, udid).catch((e: unknown) => e);

    // Without a mark, the request logged before the start does not match.
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.NETWORK_CAPTURE_NOT_STARTED);
  });

  it("tells a reload from the interceptor that the start installed itself", async () => {
    const udid = "33333333-4444-5555-6666-0000000000a3";
    registry.registerTool(createNetworkCaptureStartTool(registry));
    const runtime = new FakeRuntime();
    // The app's JavaScript loaded, but no interceptor runs in it yet.
    reload(runtime);
    metro.set(jsCapturePayload(PORT, udid), runtime);
    registry.registerBlueprint(
      fakeBlueprint("NetworkInspector", (payload) => ({
        cdp: { evaluate: (expr: string) => metro.get(payload)!.evaluate(expr) },
      }))
    );
    await registry.invokeTool("network-capture-start", { udid, bundleId: APP, layer: "js" });
    expect(hasInterceptor(runtime)).toBe(true);
    // The app reloads, and a wait installs the interceptor again.
    reload(runtime);
    await wait({ url: "/v1/config", timeoutMs: 300 }, udid);
    expect(hasInterceptor(runtime)).toBe(true);

    const result = await wait({ url: "/analytics", absent: true }, udid);

    // The requests between the reload and the reinstall are missing.
    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain("reloaded after the start");
  });

  it("keeps the window of the last start when a later start fails", async () => {
    const udid = "33333333-4444-5555-6666-000000000004";
    registry.registerTool(createNetworkCaptureStartTool(registry));
    const runtime = new FakeRuntime();
    await startIos(udid);
    await startJs(runtime, { install: runtime.token, lastId: 0 }, { udid });
    // A start of both layers, after the last native record of the tool-server.
    const floor = lastIosRecordNumber();
    ios.mark = { lastRecord: floor, metroPort: MARK_PORT };
    noteCaptureStart(
      udid,
      APP,
      [
        { layer: "js", armed: true },
        { layer: "ios-native", armed: true },
      ],
      floor
    );
    // The app sends a request, which takes the next native record number of the tool-server.
    const link = { liveConnection: () => 1, request: () => Promise.reject(new Error("no app")) };
    createIosNetworkRecords(() => ({ armed: true }), link).fold(1, "Network.requestWillBeSent", {
      requestId: "1",
      request: { url: `${API}/v1/login` },
    });
    const sent = lastIosRecordNumber();
    ios.add(sent, { url: "/v1/login", status: 200 });
    // A start of the JS layer on a port where no Metro runs.
    const err = await registry
      .invokeTool("network-capture-start", { udid, bundleId: APP, layer: "js", port: PORT + 1 })
      .catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.NETWORK_CAPTURE_UNAVAILABLE);

    const result = await wait({ url: "/v1/login" }, udid);

    expect(result.match?.id).toBe(`ios-t7-${sent}`);
  });

  it("keeps a JS layer armed at the timeout when the deadline cut its last read short", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.push(1, "/v1/other");
    // Reads at 0 and 500 ms answer 300 ms later; the one at 1000 ms has 100 ms left.
    runtime.latencyMs = 300;

    const result = await wait({ url: "/v1/login", pollIntervalMs: 200, timeoutMs: 1100 });

    // The read at 800 ms lies inside the dark tail of 2 poll intervals.
    expect(result.cause).toBe("unmet");
    expect(result.layers).toEqual([{ layer: "js", armed: true, readable: true, requests: 1 }]);
    expect(result.note).not.toContain("did not answer");
  });

  it("reads the native layer at the deadline after a JS read that ran into it", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.evaluate = () => new Promise(() => {});
    // After the last full poll, at 1500 ms, and before the deadline.
    setTimeout(() => ios.add(11, { url: "/v1/login", status: 200 }), 1900);

    const result = await wait({ url: "/v1/login", pollIntervalMs: 500, timeoutMs: 2000 });

    expect(result.match?.id).toBe("ios-t7-11");
  });

  it("is unmet, not unreadable, when the only layer is a JS runtime that answers in 600 ms", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.latencyMs = 600;

    // Reads end at 600 and 1600 ms; the one from 2000 ms runs into the deadline.
    const result = await wait({ url: "/v1/login", pollIntervalMs: 400, timeoutMs: 2600 });

    expect(result.cause).toBe("unmet");
  });

  it("keeps each layer's note on a success, such as a reload that left requests out", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: "a-context-before-the-reload", lastId: 50 });
    runtime.push(1, "/v1/config");

    const result = await wait({ url: "/v1/config" });

    expect(result.match?.id).toBe("rn-net-1");
    expect(result.note).toBe(
      "js: the app's JS runtime reloaded after the start, so its requests between the reload and the interceptor's reinstall are missing"
    );
  });
});

describe("absent: no matching request may be sent", () => {
  it("passes after the whole timeout when an armed layer captured no matching request", async () => {
    await startIos();
    ios.add(11, { url: "/v1/config", status: 200 });

    const result = await wait({ url: "/analytics", absent: true });

    expect(result.success).toBe(true);
    expect(result.elapsed).toBeGreaterThanOrEqual(150);
    expect(result.match).toBeUndefined();
    expect(result.note).toBe(
      'No forbidden request was captured since network-capture-start, watched for 150 ms (forbidden: URL containing "/analytics", sent (in any state)). Requests since the start: ios-native 1.'
    );
    expect(result.layers).toEqual([
      { layer: "ios-native", armed: true, readable: true, requests: 1 },
    ]);
  });

  it("fails at the first matching request, also one sent while it waits", async () => {
    await startIos();
    setTimeout(() => ios.add(11, { url: "/analytics/collect", status: 204 }), 100);

    const result = await wait({ url: "/analytics", absent: true, timeoutMs: 5000 });

    expect(result.success).toBe(false);
    expect(result.cause).toBe("unmet");
    expect(result.elapsed).toBeLessThan(1000);
    expect(result.match).toMatchObject({ id: "ios-t7-11", url: `${API}/analytics/collect` });
    expect(result.note).toBe(
      `A request that must not be sent was captured since network-capture-start (forbidden: URL containing "/analytics", sent (in any state)): GET ${API}/analytics/collect 204 complete [ios-native ios-t7-11].`
    );
  });

  it("counts a request that is still open, failed or lost, unless the outcome narrows it", async () => {
    await startIos();
    ios.add(11, { url: "/a/open", state: "pending" });
    ios.add(12, { url: "/a/failed", state: "failed", errorText: "offline" });
    ios.add(13, { url: "/a/lost", state: "failed", errorText: STOPPED_BEFORE_FINISH });

    for (const url of ["/a/open", "/a/failed", "/a/lost"]) {
      expect((await wait({ url, absent: true })).cause).toBe("unmet");
    }
    expect((await wait({ url: "/a/open", absent: true, outcome: "complete" })).success).toBe(true);
    expect((await wait({ url: "/a/failed", absent: true, outcome: "complete" })).success).toBe(
      true
    );
  });

  it("keeps the other criteria: a request of another method or status breaks nothing", async () => {
    await startIos();
    ios.add(11, { url: "/v1/track", status: 500 });

    expect((await wait({ url: "/v1/track", status: "2xx", absent: true })).success).toBe(true);
    expect((await wait({ url: "/v1/track", method: "POST", absent: true })).success).toBe(true);
    expect((await wait({ url: "/v1/track", status: 500, absent: true })).cause).toBe("unmet");
  });

  it("is unreadable, never a pass, when a marked layer did not record", async () => {
    await startIos();
    ios.armed = false;

    const result = await wait({ url: "/analytics", absent: true });

    expect(result.success).toBe(false);
    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain("so the absence is not proven: ios-native: not connected yet.");
  });

  it("is unreadable when a layer armed only during the wait, as it missed the requests before", async () => {
    await startIos();
    ios.armed = false;
    setTimeout(() => (ios.armed = true), 60);

    const result = await wait({ url: "/analytics", absent: true, timeoutMs: 300 });

    expect(result.cause).toBe("unreadable");
    expect(result.layers?.[0]).toMatchObject({ layer: "ios-native", armed: true });
  });

  it("is unreadable when the JS layer missed requests, though the native layer saw none", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    // The mark is of a context before a reload: the requests up to the reinstall are missing.
    await startJs(runtime, { install: "a-context-before-the-reload", lastId: 50 });

    const result = await wait({ url: "/analytics", absent: true });

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain(
      "js: the app's JS runtime reloaded after the start, so its requests between the reload and the interceptor's reinstall are missing"
    );
  });

  it("passes when the JS layer and the native layer both recorded the whole window", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.push(1, "/v1/config");

    const result = await wait({ url: "/analytics", absent: true });

    expect(result.success).toBe(true);
    expect(result.note).toContain("Requests since the start: ios-native 0, js 1.");
  });

  it("finds a request the JS layer recorded, and only it", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.push(1, "/analytics/collect", 204);

    const result = await wait({ url: "/analytics", absent: true });

    expect(result.cause).toBe("unmet");
    expect(result.match).toMatchObject({ id: "rn-net-1", layer: "js" });
  });

  it("answers at once over the window of a stopped capture", async () => {
    const udid = "33333333-4444-5555-6666-0000000000a0";
    await startIos(udid);
    noteCaptureStart(udid, APP, [{ layer: "ios-native", armed: true }], 10);
    ios.stopped = true;
    ios.add(11, { url: "/v1/config", status: 200 });

    const held = await wait({ url: "/analytics", absent: true, timeoutMs: 5000 }, udid);
    expect(held.success).toBe(true);
    expect(held.elapsed).toBeLessThan(1000);
    expect(held.note).toContain("between network-capture-start and network-capture-stop");

    ios.add(12, { url: "/analytics/collect", status: 204 });
    const broken = await wait({ url: "/analytics", absent: true, timeoutMs: 5000 }, udid);
    expect(broken.cause).toBe("unmet");
    expect(broken.match?.id).toBe("ios-t7-12");
  });

  it("reads the JS layer at the end of the window", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    // After the last poll before the deadline.
    setTimeout(() => runtime.push(1, "/analytics/collect", 204), 900);

    const result = await wait({
      url: "/analytics",
      absent: true,
      timeoutMs: 1000,
      pollIntervalMs: 400,
    });

    expect(result.cause).toBe("unmet");
    expect(result.match?.id).toBe("rn-net-1");
  });

  it("cannot vouch for a JS layer that does not answer at the end of the window", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    setTimeout(() => {
      runtime.latencyMs = 5_000;
    }, 700);

    const result = await wait({
      url: "/analytics",
      absent: true,
      timeoutMs: 1000,
      pollIntervalMs: 400,
    });

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain("js: ");
  });

  it("cannot vouch for a stopped native layer that argent never saw armed", async () => {
    const udid = "33333333-4444-5555-6666-0000000000a1";
    await startIos(udid);
    noteCaptureStart(udid, APP, [{ layer: "ios-native", armed: false }], 10);
    ios.armed = false;
    ios.stopped = true;

    const result = await wait({ url: "/analytics", absent: true, timeoutMs: 5000 }, udid);

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain("not armed when network-capture-stop stopped it");
  });

  it("cannot vouch for a stopped native layer that disarmed before the stop", async () => {
    registry.registerTool(createNetworkCaptureStopTool(registry));
    const udid = "33333333-4444-5555-6666-0000000000a4";
    await startIos(udid);
    noteCaptureStart(udid, APP, [{ layer: "ios-native", armed: true }], 10);
    // The app's connection drops: its requests go unrecorded until the stop.
    ios.armed = false;
    await registry.invokeTool("network-capture-stop", { udid, bundleId: APP, layer: "native" });

    const result = await wait({ url: "/analytics", absent: true, timeoutMs: 5000 }, udid);

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain("not armed when network-capture-stop stopped it");
  });

  it("keeps the requests a wait's install missed out of every later absence", async () => {
    const udid = "33333333-4444-5555-6666-0000000000a5";
    registry.registerTool(createNetworkCaptureStartTool(registry));
    const runtime = new FakeRuntime();
    // The app's JavaScript has not loaded at the start.
    runtime.context = createContext({});
    metro.set(jsCapturePayload(PORT, udid), runtime);
    registry.registerBlueprint(
      fakeBlueprint("NetworkInspector", (payload) => ({
        cdp: { evaluate: (expr: string) => metro.get(payload)!.evaluate(expr) },
      }))
    );
    await registry.invokeTool("network-capture-start", { udid, bundleId: APP, layer: "js" });
    // The JavaScript loads, and a first wait installs the interceptor.
    runInContext(XHR_BUNDLE, runtime.context);
    await wait({ url: "/v1/config", timeoutMs: 300 }, udid);
    expect(hasInterceptor(runtime)).toBe(true);

    const result = await wait({ url: "/analytics", absent: true }, udid);

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain("so the wait installed it");
  });

  it("cannot vouch for a native layer that the start found not armed, also once it armed and stopped", async () => {
    registry.registerTool(createNetworkCaptureStopTool(registry));
    const udid = "33333333-4444-5555-6666-0000000000a2";
    await startIos(udid);
    noteCaptureStart(
      udid,
      APP,
      [{ layer: "ios-native", armed: false, reason: "the app has not connected yet" }],
      10
    );
    // The app connects after the start: its requests before that went unrecorded.
    ios.armed = true;
    const running = await wait({ url: "/analytics", absent: true }, udid);
    expect(running.cause).toBe("unreadable");
    expect(running.note).toContain(
      "ios-native: it was not armed at network-capture-start (the app has not connected yet), so it may have missed requests until it armed"
    );
    expect(running.layers?.[0]).toMatchObject({ layer: "ios-native", armed: true });

    // The stop finds it armed, which the gap outlives.
    await registry.invokeTool("network-capture-stop", { udid, bundleId: APP, layer: "native" });
    const stopped = await wait({ url: "/analytics", absent: true, timeoutMs: 5000 }, udid);
    expect(ios.stopped).toBe(true);
    expect(stopped.cause).toBe("unreadable");
    expect(stopped.elapsed).toBeLessThan(1000);

    // A start that finds it armed opens a window without the gap.
    ios.stopped = false;
    ios.armed = true;
    noteCaptureStart(udid, APP, [{ layer: "ios-native", armed: true }], 10);
    expect((await wait({ url: "/analytics", absent: true }, udid)).success).toBe(true);
  });

  it("keeps a native layer that an earlier wait found not armed out of every later absence", async () => {
    const udid = "33333333-4444-5555-6666-0000000000a6";
    await startIos(udid);
    noteCaptureStart(udid, APP, [{ layer: "ios-native", armed: true }], 10);
    ios.armed = false;
    expect((await wait({ url: "/analytics", absent: true }, udid)).cause).toBe("unreadable");

    ios.armed = true;
    const result = await wait({ url: "/analytics", absent: true }, udid);

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain(
      "ios-native: a read since network-capture-start found it not armed"
    );
  });

  it("cannot vouch for a native layer whose history evicted a request of the window", async () => {
    await startIos();
    ios.add(11, { url: "/v1/config", status: 200 });
    // Every record up to the start's floor is gone, which takes nothing from the window.
    ios.evicted = 10;
    expect((await wait({ url: "/analytics", absent: true })).success).toBe(true);

    ios.evicted = 11;
    const result = await wait({ url: "/analytics", absent: true });

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain(
      "ios-native: its history is full, so it dropped requests sent since the start"
    );
  });

  it("cannot vouch for a Chromium window whose requests the tab's history evicted", async () => {
    for (let i = 0; i < 1000; i++) tab.request(`before-${i}`, "/v1/config");
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    tab.request("forbidden", "/analytics/collect");
    // Evicts requests from before the start only: the forbidden one stays.
    for (let i = 0; i < 999; i++) tab.request(`after-${i}`, "/v1/config");
    expect((await wait({ url: "/analytics", absent: true }, CHROMIUM)).match?.id).toBe("forbidden");
    expect((await wait({ url: "/v1/other", absent: true }, CHROMIUM)).success).toBe(true);

    tab.request("after-999", "/v1/config");
    const result = await wait({ url: "/analytics", absent: true }, CHROMIUM);

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain(
      "chromium: its history is full, so it dropped requests sent since the start"
    );
  });

  it("cannot vouch for a JS layer whose log dropped a request of the window", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 2 });
    runtime.push(3, "/v1/config");
    // The log evicted the records up to id 2, which came before the start.
    runInContext("__argent_network_lost_through = 2", runtime.context);
    expect((await wait({ url: "/analytics", absent: true })).success).toBe(true);

    runInContext("__argent_network_lost_through = 3", runtime.context);
    const result = await wait({ url: "/analytics", absent: true });

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain(
      "js: the app's JS log is full, so it dropped requests sent since the start"
    );
  });

  it("is a failed e2e step and run-sequence step on a request it forbids", async () => {
    await startIos();
    ios.add(11, { url: "/analytics/collect", status: 204 });

    const result = await wait({ url: "/analytics", absent: true });

    expect(toolResultVerdict(AWAIT_NETWORK_REQUEST_TOOL_ID, result)).toEqual({
      status: "fail",
      reason: expect.stringContaining(
        "await-network-request condition not met: A request that must not be sent was captured"
      ),
    });
  });
});

/** A signed-looking JWT with `payload`; the signature is not checked. */
function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part(payload)}.c2lnbmF0dXJl`;
}

/** A token refresh's response, whose access token says whether analytics is allowed. */
function refreshResponse(analytics: boolean): string {
  return JSON.stringify({
    access_token: jwt({ sub: "user-123", consents: { analytics, marketing: true } }),
    expires_in: 3600,
  });
}

const REFRESH = "/identity/v3/token/refresh";

describe("body checks", () => {
  it("waits for the refresh whose response token has the claim, and shows the value it checked", async () => {
    await startIos();
    ios.add(11, { url: REFRESH, method: "POST", status: 200, responseBody: refreshResponse(true) });
    ios.add(12, {
      url: REFRESH,
      method: "POST",
      status: 200,
      responseBody: refreshResponse(false),
    });

    const result = await wait({
      url: REFRESH,
      method: "POST",
      responseBody: { path: "access_token", claim: "consents.analytics", equals: "false" },
    });

    expect(result.success).toBe(true);
    expect(result.match?.id).toBe("ios-t7-12");
    expect(result.values).toEqual({ responseBody: "false" });
  });

  it("lists the claim a near miss had, and why it missed", async () => {
    await startIos();
    ios.add(11, { url: REFRESH, method: "POST", status: 200, responseBody: refreshResponse(true) });

    const result = await wait({
      url: REFRESH,
      responseBody: { path: "access_token", claim: "consents.analytics", equals: false },
    });

    expect(result.cause).toBe("unmet");
    expect(result.nearMisses?.[0]).toMatchObject({
      id: "ios-t7-11",
      mismatch: ["responseBody"],
      reason: 'response body.access_token JWT consents.analytics is "true"',
    });
    expect(result.note).toContain(
      'response body access_token JWT claim consents.analytics equals "false"'
    );
  });

  it("checks a request body field, the whole body text, and a body that is absent", async () => {
    await startIos();
    ios.add(11, {
      url: REFRESH,
      method: "POST",
      status: 200,
      postData: JSON.stringify({ refresh_token: "rt-1", consents: { analytics: false } }),
      responseBody: "plain text answer",
    });
    ios.add(12, { url: "/v1/config", status: 200 });

    expect(
      (await wait({ url: REFRESH, requestBody: { path: "consents.analytics", equals: "false" } }))
        .values
    ).toEqual({ requestBody: "false" });
    expect((await wait({ url: REFRESH, responseBody: { contains: "text ans" } })).match?.id).toBe(
      "ios-t7-11"
    );
    expect((await wait({ url: REFRESH, responseBody: { matches: "^plain" } })).success).toBe(true);
    expect((await wait({ url: "/v1/config", requestBody: { exists: false } })).success).toBe(true);
    const empty = await wait({ url: "/v1/config", requestBody: { contains: "x" } });
    expect(empty.nearMisses?.[0]?.reason).toBe("request body is empty");
  });

  it("explains a body that is not JSON, a path that stops, and a value that is not a JWT", async () => {
    await startIos();
    ios.add(11, { url: "/q1", status: 200, responseBody: "not json" });
    ios.add(12, { url: "/q2", status: 200, responseBody: '{"data":{"items":[]}}' });
    ios.add(13, { url: "/q3", status: 200, responseBody: '{"token":"opaque-123"}' });

    const reason = async (url: string, responseBody: Record<string, unknown>) =>
      (await wait({ url, responseBody })).nearMisses?.[0]?.reason;

    expect(await reason("/q1", { path: "x", exists: true })).toBe("response body is not JSON");
    expect(await reason("/q2", { path: "data.items.0", exists: true })).toBe(
      "response body.data.items is a list of 0 items, with no index 0"
    );
    expect(await reason("/q3", { path: "token", claim: "sub", exists: true })).toBe(
      "response body.token is not a JWT: it has 1 dot-separated part, a signed JWT has 3"
    );
  });

  it("reads each body once, and not before the response finished", async () => {
    await startIos();
    ios.add(11, {
      url: REFRESH,
      state: "headers",
      status: 200,
      responseBody: refreshResponse(false),
    });
    setTimeout(() => (ios.records[0]!.state = "complete"), 120);

    const result = await wait({
      url: REFRESH,
      timeoutMs: 1000,
      responseBody: { path: "access_token", claim: "consents.analytics", equals: "false" },
      outcome: "sent",
    });

    expect(result.match?.id).toBe("ios-t7-11");
    expect(ios.bodyReads).toEqual(["response ios-t7-11"]);
  });

  it("does not judge a body the capture cut, and an absence then is not proven", async () => {
    await startIos();
    ios.add(11, {
      url: "/analytics",
      status: 200,
      responseBody: '{"user":"a',
      cut: true,
    });

    const present = await wait({ url: "/analytics", responseBody: { path: "user", exists: true } });
    expect(present.cause).toBe("unmet");
    expect(present.nearMisses?.[0]?.reason).toBe(
      "response body: the capture kept only the start of the body"
    );

    const absent = await wait({
      url: "/analytics",
      responseBody: { contains: "secret-user" },
      absent: true,
    });
    expect(absent.cause).toBe("unreadable");
    expect(absent.note).toContain(
      "ios-native ios-t7-11: response body: the capture kept only the start of the body"
    );
  });

  it("forbids only the requests whose body matches, with absent", async () => {
    await startIos();
    ios.add(11, {
      url: REFRESH,
      method: "POST",
      status: 200,
      postData: '{"consents":{"analytics":false}}',
    });

    expect(
      (await wait({ url: REFRESH, requestBody: { contains: '"analytics":true' }, absent: true }))
        .success
    ).toBe(true);
    const broken = await wait({
      url: REFRESH,
      requestBody: { contains: '"analytics":false' },
      absent: true,
    });
    expect(broken.cause).toBe("unmet");
    expect(broken.values).toEqual({ requestBody: '{"consents":{"analytics":false}}' });
  });

  it("checks a body the JS layer recorded", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.pushEntry({
      id: 1,
      requestId: "rn-net-1",
      state: "finished",
      request: { method: "POST", url: `${API}${REFRESH}`, headers: {}, postData: '{"a":1}' },
      response: { status: 200, headers: {}, mimeType: "application/json" },
      responseBody: refreshResponse(false),
    });

    const result = await wait({
      url: REFRESH,
      requestBody: { path: "a", equals: 1 },
      responseBody: { path: "access_token", claim: "consents.analytics", equals: "false" },
    });

    expect(result.match).toMatchObject({ id: "rn-net-1", layer: "js" });
    expect(result.values).toEqual({ requestBody: "1", responseBody: "false" });
  });

  it("reads a JS body from the context that recorded it, after a reload reused its id", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    const profile = (name: string) => ({
      id: 1,
      requestId: "rn-net-1",
      state: "finished",
      request: { method: "GET", url: `${API}/v1/profile`, headers: {} },
      response: { status: 200, headers: {}, mimeType: "application/json" },
      responseBody: JSON.stringify({ name }),
    });
    runtime.pushEntry(profile("Alice"));
    // The app reloads; its new context records a new request, numbered from 1 again.
    setTimeout(() => {
      reload(runtime);
      runtime.afterInstall = () => runtime.pushEntry(profile("Bob"));
    }, 150);

    const result = await wait({
      url: "/v1/profile",
      responseBody: { path: "name", equals: "Bob" },
      timeoutMs: 1500,
    });

    expect(result.success).toBe(true);
    expect(result.values).toEqual({ responseBody: "Bob" });
  });

  it("gives a failed request no response body, so an absence over it holds", async () => {
    await startIos();
    ios.add(11, { url: "/v1/track", state: "failed", errorText: "offline" });

    const result = await wait({
      url: "/v1/track",
      responseBody: { contains: "consent=granted" },
      absent: true,
    });

    expect(result.success).toBe(true);
  });

  it("does not take the body of a request that failed after its response began for none", async () => {
    await startIos();
    ios.add(11, { url: "/stream", status: 200, state: "failed", errorText: "connection reset" });
    ios.add(12, { url: "/stream", state: "failed", errorText: "offline" });

    const result = await wait({
      url: "/stream",
      responseBody: { contains: "secret" },
      absent: true,
    });

    expect(result.cause).toBe("unreadable");
    expect(result.note).toContain(
      "ios-t7-11: response body: the request failed after its response began"
    );
    expect(result.note).not.toContain("ios-t7-12");
  });

  it("ends body reads shortly after the deadline", async () => {
    await startIos();
    for (let n = 11; n <= 14; n++) ios.add(n, { url: "/v1/feed", status: 200, responseBody: "x" });
    const records = ios.networkRecords.bind(ios);
    ios.networkRecords = () => ({ ...records(), responseBody: () => new Promise<never>(() => {}) });

    const result = await wait({ url: "/v1/feed", responseBody: { contains: "y" }, timeoutMs: 300 });

    expect(result.elapsed).toBeLessThan(2_000);
    expect(result.nearMisses?.[0]?.reason).toContain("the wait ended before the body was read");
  });

  it("counts only a judgement of a record that still meets the other criteria", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    const emit = (method: string, params: Record<string, unknown>) =>
      (tab as unknown as { emit(m: string, p: Record<string, unknown>): void }).emit(
        method,
        params
      );
    emit("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "GET", url: `${API}/analytics/go` },
      timestamp: 1,
    });
    // The request redirects away from the forbidden URL before its body could be read.
    setTimeout(() => {
      emit("Network.requestWillBeSent", {
        requestId: "r1",
        request: { method: "GET", url: `${API}/landing` },
        redirectResponse: { status: 302 },
        timestamp: 1.1,
      });
      emit("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
      emit("Network.loadingFinished", { requestId: "r1", timestamp: 1.2 });
    }, 60);

    const result = await wait(
      { url: "/analytics", responseBody: { contains: "tracked" }, absent: true, timeoutMs: 400 },
      CHROMIUM
    );

    expect(result.success).toBe(true);
  });

  it("rejects a check with no comparator or two, a bad path, and a bad regex", async () => {
    await startIos();
    const problem = async (responseBody: Record<string, unknown>) =>
      (await wait({ url: "/x", responseBody }).catch((err: Error) => err)) as Error;

    expect((await problem({ path: "a" })).message).toContain(
      "give exactly one of equals, contains, matches, exists"
    );
    expect((await problem({ equals: "a", contains: "b" })).message).toContain(
      "(got equals, contains)"
    );
    expect((await problem({ path: "a..b", exists: true })).message).toContain("path must be");
    expect((await problem({ matches: "(" })).message).toContain("not a valid regular expression");
  });
});

describe("header checks", () => {
  const revoked = jwt({ sub: "user-123", consents: { analytics: false } });

  it("checks a claim of the Authorization token, and shows the claim", async () => {
    await startIos();
    ios.add(11, {
      url: REFRESH,
      method: "POST",
      status: 200,
      headers: { Authorization: `Bearer ${revoked}` },
    });

    const result = await wait({
      url: REFRESH,
      header: { name: "Authorization", claim: "consents.analytics", equals: "false" },
    });

    expect(result.match?.id).toBe("ios-t7-11");
    expect(result.values).toEqual({ header: "false" });
    expect(result.match).not.toHaveProperty("requestHeaders");
  });

  it("never shows a sensitive header's value, matched or not", async () => {
    await startIos();
    ios.add(11, { url: "/v1/me", status: 200, headers: { authorization: `Bearer ${revoked}` } });

    const hit = await wait({
      url: "/v1/me",
      header: { name: "authorization", contains: "Bearer " },
    });
    expect(hit.values).toEqual({ header: "[REDACTED]" });

    const miss = await wait({ url: "/v1/me", header: { name: "authorization", equals: "nope" } });
    expect(miss.nearMisses?.[0]?.reason).toBe(
      "header authorization does not match (the value of the sensitive header authorization stays hidden)"
    );
    expect(JSON.stringify(miss)).not.toContain(revoked);

    // A sensitive header that was not sent has no value to hide.
    const unsent = await wait({ url: "/v1/me", header: { name: "cookie", exists: false } });
    expect(unsent.success).toBe(true);
    expect(unsent.values).toEqual({ header: "" });
  });

  it("refuses a header name that is a number, which could read an indexed pair", async () => {
    await startIos();
    const err = (await wait({ url: "/v1/me", header: { name: "0", contains: "x" } }).catch(
      (e: Error) => e
    )) as Error;
    expect(err.message).toContain("a header name, not a number");
  });

  it("checks a plain header as text, the wire headers first, and a header that was not sent", async () => {
    await startIos();
    ios.add(11, {
      url: "/v1/track",
      status: 200,
      headers: { "X-Consent-State": "granted" },
      wireHeaders: { "x-consent-state": "denied" },
    });

    expect(
      (await wait({ url: "/v1/track", header: { name: "x-consent-state", equals: "denied" } }))
        .values
    ).toEqual({ header: "denied" });
    expect(
      (await wait({ url: "/v1/track", header: { name: "x-missing", exists: false } })).success
    ).toBe(true);
    const missing = await wait({ url: "/v1/track", header: { name: "x-missing", equals: "a" } });
    expect(missing.nearMisses?.[0]).toMatchObject({
      mismatch: ["header"],
      reason: "header x-missing was not sent",
    });
  });

  it("forbids, with absent, only the requests whose header matches", async () => {
    await startIos();
    ios.add(11, { url: "/analytics", status: 204, headers: { "x-consent-state": "granted" } });

    expect(
      (
        await wait({
          url: "/analytics",
          header: { name: "x-consent-state", equals: "denied" },
          absent: true,
        })
      ).success
    ).toBe(true);
    expect(
      (
        await wait({
          url: "/analytics",
          header: { name: "x-consent-state", equals: "granted" },
          absent: true,
        })
      ).cause
    ).toBe("unmet");
  });

  it("reads the JS layer's headers only for a header check, also in whatwg-fetch's pair form", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.pushEntry({
      id: 1,
      requestId: "rn-net-1",
      state: "finished",
      request: {
        method: "GET",
        url: `${API}/v1/me`,
        headers: { "0": `authorization,Bearer ${revoked}` },
      },
      response: { status: 200, headers: {} },
    });
    const scripts: string[] = [];
    const evaluate = runtime.evaluate.bind(runtime);
    runtime.evaluate = (expr: string) => {
      scripts.push(expr);
      return evaluate(expr);
    };

    await wait({ url: "/v1/me" });
    expect(scripts.some((expr) => expr.includes("headers: e.request"))).toBe(false);

    const result = await wait({
      url: "/v1/me",
      header: { name: "authorization", claim: "sub", equals: "user-123" },
    });
    expect(result.match?.id).toBe("rn-net-1");
    expect(scripts.some((expr) => expr.includes("headers: e.request"))).toBe(true);
  });

  it("checks a header Chrome reported, wire headers included", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    const events = (tab as unknown as { cdp: { events: EventEmitter } }).cdp.events;
    events.emit("event", "Network.requestWillBeSent", {
      requestId: "c1",
      request: { method: "GET", url: `${API}/v1/me`, headers: {} },
      timestamp: 1,
    });
    events.emit("event", "Network.requestWillBeSentExtraInfo", {
      requestId: "c1",
      headers: { "x-consent-state": "denied" },
    });
    events.emit("event", "Network.responseReceived", {
      requestId: "c1",
      response: { status: 200 },
    });
    events.emit("event", "Network.loadingFinished", { requestId: "c1", timestamp: 1.5 });

    const result = await wait(
      { url: "/v1/me", header: { name: "x-consent-state", equals: "denied" } },
      CHROMIUM
    );

    expect(result.match?.id).toBe("c1");
  });

  it("waits for Chrome's wire headers before it judges a header", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    const events = (tab as unknown as { cdp: { events: EventEmitter } }).cdp.events;
    const sent = (requestId: string) =>
      events.emit("event", "Network.requestWillBeSent", {
        requestId,
        request: { method: "GET", url: `${API}/v1/${requestId}`, headers: {} },
        timestamp: 1,
      });
    const noCookie = (requestId: string, more: Record<string, unknown> = {}) =>
      wait(
        {
          url: `/v1/${requestId}`,
          outcome: "sent",
          header: { name: "cookie", exists: false },
          ...more,
        },
        CHROMIUM
      );
    const pendingReason = "header cookie: the headers sent on the wire are not known yet";

    const responded = (requestId: string) =>
      events.emit("event", "Network.responseReceived", {
        requestId,
        response: { status: 200 },
        hasExtraInfo: true,
      });

    // The Cookie comes in the ExtraInfo event, after a poll read the request.
    sent("c1");
    const pending = noCookie("c1", { timeoutMs: 400 });
    await new Promise((r) => setTimeout(r, 120));
    events.emit("event", "Network.requestWillBeSentExtraInfo", {
      requestId: "c1",
      headers: { cookie: "session=1" },
    });
    responded("c1");
    const sentCookie = await pending;
    expect(sentCookie.success).toBe(false);
    expect(sentCookie.nearMisses?.[0]).toMatchObject({
      id: "c1",
      mismatch: ["header"],
      reason:
        "header cookie does not match (the value of the sensitive header cookie stays hidden)",
    });

    // Until the wire headers come, the check is not judged, and no absence is proven.
    sent("c2");
    const undecided = await noCookie("c2");
    expect(undecided.success).toBe(false);
    expect(undecided.nearMisses?.[0]?.reason).toBe(pendingReason);
    const absent = await noCookie("c2", { absent: true });
    expect(absent.cause).toBe("unreadable");
    expect(absent.note).toContain(pendingReason);

    // A response that says no ExtraInfo comes, as one from the cache, settles them.
    events.emit("event", "Network.responseReceived", {
      requestId: "c2",
      response: { status: 200 },
      hasExtraInfo: false,
    });
    expect((await noCookie("c2")).match?.id).toBe("c2");

    // An ExtraInfo event may come before its request. Until the response, it may also
    // belong to a hop after this one.
    events.emit("event", "Network.requestWillBeSentExtraInfo", { requestId: "c3", headers: {} });
    sent("c3");
    expect((await noCookie("c3")).nearMisses?.[0]?.reason).toBe(pendingReason);
    responded("c3");
    expect((await noCookie("c3")).match?.id).toBe("c3");

    // A request that failed before it went out gets none.
    sent("c4");
    events.emit("event", "Network.loadingFailed", {
      requestId: "c4",
      errorText: "net::ERR_FAILED",
    });
    expect((await noCookie("c4", { outcome: "any" })).match?.id).toBe("c4");
  });

  it("keeps Chrome's wire headers to their redirect hop", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    const events = (tab as unknown as { cdp: { events: EventEmitter } }).cdp.events;
    const emit = (method: string, params: Record<string, unknown>) =>
      events.emit("event", method, { requestId: "r1", ...params });
    emit("Network.requestWillBeSent", {
      request: { method: "GET", url: "https://a.example/start", headers: { "X-App": "1" } },
      timestamp: 1,
    });
    emit("Network.requestWillBeSentExtraInfo", { headers: { Cookie: "a=1" } });
    emit("Network.requestWillBeSent", {
      request: { method: "GET", url: "https://b.example/landing", headers: {} },
      redirectResponse: { status: 302, headers: { location: "https://b.example/landing" } },
      timestamp: 2,
    });
    emit("Network.requestWillBeSentExtraInfo", { headers: { Host: "b.example" } });
    emit("Network.responseReceived", { response: { status: 200 }, hasExtraInfo: true });

    const landing = (header: Record<string, unknown>) =>
      wait({ url: "b.example/landing", outcome: "sent", header }, CHROMIUM);
    // The Cookie went to a.example only.
    expect((await landing({ name: "cookie", exists: false })).match?.id).toBe("r1");
    expect((await landing({ name: "host", equals: "b.example" })).match?.id).toBe("r1");
    expect((await landing({ name: "x-app", exists: false })).match?.id).toBe("r1");

    // A hop that never reached the network, as an internal HSTS redirect, has no ExtraInfo.
    events.emit("event", "Network.requestWillBeSent", {
      requestId: "r2",
      request: { method: "GET", url: "http://c.example/secure", headers: {} },
      timestamp: 3,
    });
    events.emit("event", "Network.requestWillBeSent", {
      requestId: "r2",
      request: { method: "GET", url: "https://c.example/secure", headers: {} },
      redirectResponse: { status: 307, headers: {} },
      redirectHasExtraInfo: false,
      timestamp: 3,
    });
    const secure = (header: Record<string, unknown>) =>
      wait({ url: "https://c.example/secure", outcome: "sent", header }, CHROMIUM);
    expect((await secure({ name: "cookie", exists: false })).nearMisses?.[0]?.reason).toBe(
      "header cookie: the headers sent on the wire are not known yet"
    );
    events.emit("event", "Network.requestWillBeSentExtraInfo", {
      requestId: "r2",
      headers: { Cookie: "c=1" },
    });
    events.emit("event", "Network.responseReceived", {
      requestId: "r2",
      response: { status: 200 },
      hasExtraInfo: true,
    });
    expect((await secure({ name: "cookie", exists: true })).match?.id).toBe("r2");
  });

  it("pairs Chrome's URL and headers of one hop, in either event order", async () => {
    tab.network.startCapture();
    await registry.resolveService(chromiumCdpRef(resolveDevice(CHROMIUM)).urn);
    const events = (tab as unknown as { cdp: { events: EventEmitter } }).cdp.events;
    const emit = (requestId: string, method: string, params: Record<string, unknown> = {}) =>
      events.emit("event", method, { requestId, ...params });
    const hop = (requestId: string, url: string, more: Record<string, unknown> = {}) =>
      emit(requestId, "Network.requestWillBeSent", {
        request: { method: "GET", url, headers: {} },
        timestamp: 1,
        ...more,
      });
    const redirect = { redirectResponse: { status: 302, headers: {} } };
    const sentTo = (url: string, header: Record<string, unknown>) =>
      wait({ url, outcome: "sent", header }, CHROMIUM);
    const unknown = "the headers sent on the wire are not known yet";
    const responded = (requestId: string) =>
      emit(requestId, "Network.responseReceived", {
        response: { status: 200 },
        hasExtraInfo: true,
      });

    // The destination's ExtraInfo comes before its request event: until that comes,
    // the record names the source and never pairs it with the destination's headers.
    hop("e1", "https://a.example/start");
    emit("e1", "Network.requestWillBeSentExtraInfo", { headers: { Host: "a.example" } });
    emit("e1", "Network.requestWillBeSentExtraInfo", { headers: { Host: "b.example" } });
    const source = await sentTo("a.example/start", { name: "host", equals: "b.example" });
    expect(source.success).toBe(false);
    expect(source.nearMisses?.[0]?.reason).toContain(unknown);
    hop("e1", "https://b.example/landing", redirect);
    responded("e1");
    expect((await sentTo("b.example/landing", { name: "host", equals: "b.example" })).success).toBe(
      true
    );

    // A source hop with no ExtraInfo, and the destination's ExtraInfo before its request event.
    hop("e2", "http://c.example/secure");
    emit("e2", "Network.requestWillBeSentExtraInfo", { headers: { Cookie: "c=1" } });
    // The ExtraInfo may belong to a later hop until a response or a redirect says.
    const early = await sentTo("http://c.example/secure", { name: "cookie", exists: true });
    expect(early.success).toBe(false);
    expect(early.nearMisses?.[0]?.reason).toBe(`header cookie: ${unknown}`);
    hop("e2", "https://c.example/secure", { ...redirect, redirectHasExtraInfo: false });
    responded("e2");
    const secure = await sentTo("https://c.example/secure", { name: "cookie", exists: true });
    expect(secure.success).toBe(true);
    expect(secure.match?.id).toBe("e2");
    emit("e2", "Network.loadingFinished", { timestamp: 2 });
    expect(
      (await sentTo("https://c.example/secure", { name: "cookie", exists: false })).success
    ).toBe(false);
  });

  it("waits for the Android agent's wire headers before it judges a header", async () => {
    await startIos();
    ios.add(11, { url: "/v1/me", state: "pending", layer: "android-native" });
    const noCookie = (url: string) =>
      wait({ url, outcome: "sent", header: { name: "cookie", exists: false } });

    expect((await noCookie("/v1/me")).nearMisses?.[0]?.reason).toBe(
      "header cookie: the headers sent on the wire are not known yet"
    );

    ios.records[0]!.request.wireHeaders = { cookie: "session=1" };
    expect((await noCookie("/v1/me")).nearMisses?.[0]?.reason).toBe(
      "header cookie does not match (the value of the sensitive header cookie stays hidden)"
    );

    // The iOS agent reports no wire headers: the headers the app set are all it has.
    ios.add(12, { url: "/v1/you", state: "pending" });
    expect((await noCookie("/v1/you")).success).toBe(true);
  });
});

describe("secret placeholders in the criteria", () => {
  const TOKEN = "stored-token-0123456789";
  const options = { clientSecrets: new Map([["TOKEN", TOKEN]]) };
  const waitWith = (params: Record<string, unknown> & { url: string }) =>
    registry.invokeTool<WaitResult>(
      AWAIT_NETWORK_REQUEST_TOOL_ID,
      { udid: IOS, bundleId: APP, pollIntervalMs: 50, timeoutMs: 150, ...params },
      options
    );

  it("compares the secret's value, and shows only the placeholder", async () => {
    await startIos();
    ios.add(11, { url: `/v1/users/${TOKEN}`, status: 200, responseBody: `{"t":"${TOKEN}"}` });

    const result = await waitWith({
      url: "/v1/users/{{secret:TOKEN}}",
      responseBody: { path: "t", equals: "{{secret:TOKEN}}" },
    });

    expect(result.success).toBe(true);
    expect(result.match?.url).toBe(`${API}/v1/users/{{secret:TOKEN}}`);
    expect(result.values).toEqual({ responseBody: "{{secret:TOKEN}}" });

    const missed = await waitWith({
      url: "/v1/users/{{secret:TOKEN}}",
      responseBody: { path: "t", contains: "{{secret:TOKEN}}-x" },
    });
    expect(missed.note).toContain('URL containing "/v1/users/{{secret:TOKEN}}"');
    expect(missed.note).toContain('t contains "{{secret:TOKEN}}-x"');
    expect(JSON.stringify(missed)).not.toContain(TOKEN);
  });

  it("matches a secret in a regular expression as literal text", async () => {
    await startIos();
    const dotted = { clientSecrets: new Map([["HOST", "a.b"]]) };
    ios.add(11, { url: "/x/axb", status: 200 });
    ios.add(12, { url: "/x/a.b", status: 200 });

    const result = await registry.invokeTool<WaitResult>(
      AWAIT_NETWORK_REQUEST_TOOL_ID,
      {
        udid: IOS,
        bundleId: APP,
        timeoutMs: 150,
        url: "/x/{{secret:HOST}}$",
        urlMatch: "matches",
      },
      dotted
    );

    expect(result.match?.id).toBe("ios-t7-12");
  });

  it("fails for an unknown secret, naming the ones that exist", async () => {
    await startIos();
    const err = (await waitWith({ url: "/v1/{{secret:NOPE}}" }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('Unknown secret "NOPE"');
    expect(err.message).toMatch(/Available secrets: [^\n]*\bTOKEN\b/);
  });
});

describe("diagnostics: near misses and JS reinstall", () => {
  it("lists the closest requests and the criteria each missed, also in the note", async () => {
    await startIos();
    ios.add(11, { url: "/v1/login", status: 500 });
    ios.add(12, { url: "/v1/other", status: 200 });
    ios.add(13, { url: "/v1/stop", state: "failed", errorText: STOPPED_BEFORE_FINISH });

    const result = await wait({ url: "/v1/login", status: 200 });

    // A matching URL first, then the fewest misses; a lost request shows as lost.
    expect(result.nearMisses?.map(({ id, state, mismatch }) => ({ id, state, mismatch }))).toEqual([
      { id: "ios-t7-11", state: "complete", mismatch: ["status"] },
      { id: "ios-t7-12", state: "complete", mismatch: ["url"] },
      { id: "ios-t7-13", state: "lost", mismatch: ["url", "status", "outcome"] },
    ]);
    expect(result.note).toContain(
      `Nearest: GET ${API}/v1/login 500 complete [ios-native ios-t7-11] (mismatch: status); `
    );
  });

  it("orders the near misses by when each request started, across the layers", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    const at = Date.UTC(2026, 10, 23, 12);
    runtime.push(1, "/v1/login?try=1", 500, at + 100);
    ios.add(11, { url: "/v1/login?try=2", status: 500, startedAt: at + 200 });
    runtime.push(2, "/v1/login?try=3", 500, at + 300);
    ios.add(12, { url: "/v1/login?try=4", status: 500, startedAt: at + 400 });

    const result = await wait({ url: "/v1/login", status: 200 });

    expect(result.nearMisses?.map(({ id }) => id)).toEqual(["ios-t7-12", "rn-net-2", "ios-t7-11"]);
    // The start orders the list and stays out of the result.
    expect(result.nearMisses?.[0]).not.toHaveProperty("startedAt");
  });

  it("lists a request that the JS and native layers both recorded once, and each retry of it", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    const at = Date.UTC(2026, 10, 23, 12);
    // On iOS, the native layer also records an XMLHttpRequest, a little after the JS layer.
    runtime.push(1, "/v1/login", 500, at + 100);
    ios.add(11, { url: "/v1/login", status: 500, startedAt: at + 105 });
    ios.add(12, { url: "/v1/other", status: 200, startedAt: at + 200 });
    // The app retries the login.
    runtime.push(2, "/v1/login", 500, at + 300);
    ios.add(13, { url: "/v1/login", status: 500, startedAt: at + 305 });

    const result = await wait({ url: "/v1/login", status: 200 });

    expect(result.nearMisses?.map(({ id, mismatch }) => ({ id, mismatch }))).toEqual([
      { id: "ios-t7-13", mismatch: ["status"] },
      { id: "ios-t7-11", mismatch: ["status"] },
      { id: "ios-t7-12", mismatch: ["url"] },
    ]);
  });

  it("lists twice a request that the layers recorded with the same fields more than a second apart", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    const at = Date.UTC(2026, 10, 23, 12);
    runtime.push(1, "/v1/login", 500, at + 100);
    ios.add(11, { url: "/v1/login", status: 500, startedAt: at + 1_200 });

    const result = await wait({ url: "/v1/login", status: 200 });

    expect(result.nearMisses?.map(({ id }) => id)).toEqual(["ios-t7-11", "rn-net-1"]);
  });

  it("takes one record of another layer at most as the same request", async () => {
    await startIos();
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    const at = Date.UTC(2026, 10, 23, 12);
    // Two tries of the login, and the native layer recorded only the second.
    runtime.push(1, "/v1/login", 500, at + 100);
    runtime.push(2, "/v1/login", 500, at + 300);
    ios.add(11, { url: "/v1/login", status: 500, startedAt: at + 305 });

    const result = await wait({ url: "/v1/login", status: 200 });

    expect(result.nearMisses?.map(({ id }) => id)).toEqual(["ios-t7-11", "rn-net-1"]);
  });

  it("installs the interceptor in a context that reloaded without it, and reads it next poll", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    reload(runtime);
    runtime.afterInstall = () => runtime.push(1, "/v1/login");

    const result = await wait({ url: "/v1/login", timeoutMs: 2000 });

    expect(result.match?.id).toBe("rn-net-1");
    expect(hasInterceptor(runtime)).toBe(true);
  });

  it("resumes a started capture whose runtime still holds a stop's pause, and says so on the match", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    runtime.push(1, "/v1/login");
    // A stop's pause that the start did not reach.
    pause(runtime);

    const result = await wait({ url: "/v1/login" });

    expect(result.match?.id).toBe("rn-net-1");
    expect(result.note).toBe(
      "js: a stop's pause was still in the app's JS runtime, so the wait resumed the capture: requests sent while it was paused are missing"
    );
    expect(isPaused(runtime)).toBe(false);
  });

  it.each([
    {
      context: "a stop's pause",
      prepare: pause,
      read: {
        readable: true,
        armed: false,
        note: "a stop's pause is still in the app's JS runtime, and the wait could not resume it: unexpected answer: undefined",
      },
    },
    {
      context: "a reload",
      prepare: reload,
      read: {
        readable: false,
        armed: false,
        note: "the interceptor did not install: unexpected answer: undefined",
      },
    },
  ])(
    "keeps the JS layer unarmed when the install after $context fails",
    async ({ prepare, read }) => {
      const runtime = new FakeRuntime();
      await startJs(runtime, { install: runtime.token, lastId: 0 });
      prepare(runtime);
      // The runtime answers the install with nothing the tool-server can read.
      const evaluate = runtime.evaluate.bind(runtime);
      runtime.evaluate = (expr) =>
        expr === NETWORK_INTERCEPTOR_SCRIPT ? Promise.resolve(undefined) : evaluate(expr);

      expect(await readJs()).toMatchObject(read);
    }
  );

  it("reconnects as the start did, through a remote simulator's tunnel, after the debugger session ended", async () => {
    const logical = "a1b2c3d4e5f6";
    const runtime = new FakeRuntime();
    await startJs(
      runtime,
      { install: runtime.token, lastId: 0 },
      { udid: REMOTE, logicalDeviceId: logical }
    );
    const urn = `JsRuntimeDebugger:${jsCapturePayload(PORT, logical)}`;
    await registry.resolveService(urn, { physicalDeviceId: REMOTE });
    // The app relaunched, which ended the CDP session, and with it the service.
    await registry.disposeService(urn);
    const tunnels: Array<[string, number]> = [];
    tunnel.open = async (udid, port) => void tunnels.push([udid, port]);
    runtime.push(1, "/v1/login");

    const result = await wait({ url: "/v1/login" }, REMOTE);

    expect(result.match?.id).toBe("rn-net-1");
    expect(tunnels).toEqual([[REMOTE, PORT]]);
    // A provider's grant and socket go by the udid, not by Metro's logicalDeviceId.
    expect(debuggerOptions.at(-1)).toEqual({ physicalDeviceId: REMOTE });
  });
});

describe("the JS layer and a teardown under way", () => {
  it.each([
    { context: "an interceptor", reloaded: false },
    { context: "a context that reloaded without one", reloaded: true },
  ])(
    "leaves $context as stop-all-simulator-servers paused it during the read",
    async ({ reloaded }) => {
      const runtime = new FakeRuntime();
      const mark = { install: runtime.token, lastId: 0 };
      await startJs(runtime, mark);
      if (reloaded) reload(runtime);
      const evaluate = runtime.evaluate.bind(runtime);
      let sweep: Promise<unknown> | undefined;
      let ended!: () => void;
      const endedFirst = new Promise<void>((resolve) => (ended = resolve));
      runtime.evaluate = (expr) => {
        if (expr === makeNetworkWaitReadScript(mark, PORT) && !sweep) {
          // The teardown begins while the runtime works on the read, and its pause runs first.
          sweep = registry.invokeTool("stop-all-simulator-servers", { devices: [IOS] });
          return endedFirst.then(() => evaluate(expr));
        }
        if (expr === NETWORK_CAPTURE_END_SCRIPT) {
          const answer = evaluate(expr);
          ended();
          // It answers a task later, so the read answers while the capture is not forgotten yet.
          return new Promise((resolve) => setTimeout(() => resolve(answer), 0));
        }
        return evaluate(expr);
      };

      const read = await readJs();
      await sweep;

      // Neither resumed nor installed after the teardown's pause.
      expect(isPaused(runtime)).toBe(true);
      expect(hasInterceptor(runtime)).toBe(!reloaded);
      expect(read).toMatchObject({
        readable: false,
        note: expect.stringContaining("its capture ended after the start"),
      });
    }
  );

  it("disposes the debugger that a read opens as stop-all-simulator-servers begins", async () => {
    const logical = "a1b2c3d4e5f6";
    const runtime = new FakeRuntime();
    await startJs(
      runtime,
      { install: runtime.token, lastId: 0 },
      { udid: REMOTE, logicalDeviceId: logical }
    );
    let sweep: Promise<unknown> | undefined;
    tunnel.open = async () => {
      // The teardown begins while the read opens the remote simulator's tunnel to Metro.
      sweep ??= registry.invokeTool("stop-all-simulator-servers", { devices: [REMOTE, logical] });
      await Promise.race([sweep, new Promise((resolve) => setTimeout(resolve, 50))]);
    };

    await readJs(REMOTE);
    await sweep;

    expect(isLiveService(registry, `JsRuntimeDebugger:${jsCapturePayload(PORT, logical)}`)).toBe(
      false
    );
    expect(isPaused(runtime)).toBe(true);
  });

  it("does not resume an app that the tool-server's exit paused while the read waited for the capture lock", async () => {
    const runtime = new FakeRuntime();
    await startJs(runtime, { install: runtime.token, lastId: 0 });
    await registry.resolveService(`JsRuntimeDebugger:${jsCapturePayload(PORT, IOS)}`);
    // A stop's pause that the start did not reach, which the read resumes.
    pause(runtime);
    // A start or stop of the app that outlasts the exit's wait for it.
    let finish!: () => void;
    const held = withCaptureLock(
      IOS,
      APP,
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    const read = readJs();
    // The read is in the lock's queue.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // As at the exit: a short wait for the starts and stops, then the pause.
    await withCaptureSweep(undefined, { maxMs: 10 }, async () => {
      await pauseJsCapturesOf(registry, undefined, { atExit: true });
      // The start or stop ends while the exit is under way, and the read gets the lock.
      finish();
      await held;
      await read;
    });

    expect(isPaused(runtime)).toBe(true);
    expect(await read).toMatchObject({
      readable: false,
      note: "stop-all-simulator-servers or the tool-server's exit is ending the app's capture",
    });
  });
});

describe("secret values in the result", () => {
  const TOKEN = "stored-token-0123456789";
  /** The number of the records below, so a short secret could break their ids. */
  const REC = "11";
  const options = {
    clientSecrets: new Map([
      ["TOKEN", TOKEN],
      ["REC", REC],
    ]),
  };
  const waitWith = (params: Record<string, unknown> & { url: string }) =>
    registry.invokeTool<WaitResult>(
      AWAIT_NETWORK_REQUEST_TOOL_ID,
      { udid: IOS, bundleId: APP, pollIntervalMs: 50, timeoutMs: 150, ...params },
      options
    );

  it("matches on the record as sent and shows the placeholder in match.url, keeping the id", async () => {
    await startIos();
    ios.add(11, { url: `/v1/login?token=${TOKEN}`, status: 200 });

    // The pattern holds the token as sent, which only the record as sent contains.
    const result = await waitWith({ url: `token=${TOKEN}`, status: 200 });

    expect(result.match).toMatchObject({
      id: "ios-t7-11",
      url: `${API}/v1/login?token={{secret:TOKEN}}`,
    });
    expect(ios.records[0]!.request.url).toBe(`${API}/v1/login?token=${TOKEN}`);
  });

  it("redacts a secret first typed while the wait polls, and one removed from the sources meanwhile", async () => {
    await startIos();
    const typed = "typed-late-secret-42";
    const pending = registry.invokeTool<WaitResult>(
      AWAIT_NETWORK_REQUEST_TOOL_ID,
      { udid: IOS, bundleId: APP, pollIntervalMs: 50, timeoutMs: 3000, url: "/v1/late" },
      options
    );
    // After the first polls: another call types a new secret, and the app sends it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    noteTypedSecrets(IOS, [{ name: "LATE", value: typed }]);
    ios.add(11, { url: `/v1/late?t=${typed}&s=${TOKEN}`, status: 200 });
    options.clientSecrets.delete("TOKEN");

    try {
      const result = await pending;
      expect(result.match?.url).toBe(`${API}/v1/late?t={{secret:LATE}}&s={{secret:TOKEN}}`);
    } finally {
      options.clientSecrets.set("TOKEN", TOKEN);
      __resetTypedSecretsForTesting();
    }
  });

  it("redacts a whole URL typed while the wait polls, though a secret known at the start is part of it", async () => {
    await startIos();
    const hook = `${API}/v1/hook/T0/tok3nLate`;
    const own = { clientSecrets: new Map([["HOST", "api.test"]]) };
    const pending = registry.invokeTool<WaitResult>(
      AWAIT_NETWORK_REQUEST_TOOL_ID,
      { udid: IOS, bundleId: APP, pollIntervalMs: 50, timeoutMs: 3000, url: "/v1/hook" },
      own
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    noteTypedSecrets(IOS, [{ name: "HOOK", value: hook }]);
    ios.add(11, { url: "/v1/hook/T0/tok3nLate", status: 200 });

    try {
      const result = await pending;
      expect(result.match?.url).toBe("{{secret:HOOK}}");
      expect(JSON.stringify(result)).not.toContain("tok3n");
    } finally {
      __resetTypedSecretsForTesting();
    }
  });

  it("redacts a near miss's body value, then cuts it", async () => {
    await startIos();
    // The token spans characters 193 to 215 of the reason, across its 200-character cut.
    const text = `${"a".repeat(175)}${TOKEN}${"b".repeat(1024 * 1024)}`;
    ios.add(11, { url: "/v1/big", status: 200, responseBody: text });

    const result = await waitWith({ url: "/v1/big", responseBody: { equals: "other" } });

    const reason = result.nearMisses?.[0]?.reason ?? "";
    expect(reason.startsWith(`response body is "${"a".repeat(175)}{{secre`)).toBe(true);
    expect(reason.length).toBeLessThanOrEqual(203);
    expect(JSON.stringify(result)).not.toContain("stored-");
  });

  it("redacts a near miss's URL and error before the note cuts them, keeping ids and counts", async () => {
    await startIos();
    // The token spans characters 114 to 137 of the URL, across the note's 120-character cut.
    const url = `/${"p".repeat(90)}?token=${TOKEN}`;
    ios.add(11, { url, status: 500 });
    ios.add(12, { url: "/other", state: "failed", errorText: `refused ${TOKEN}` });

    const result = await waitWith({ url: "/v1/login" });

    expect(result.success).toBe(false);
    expect(result.nearMisses?.map(({ id }) => id)).toEqual(["ios-t7-11", "ios-t7-12"]);
    expect(result.nearMisses?.[0]?.url).toBe(`${API}/${"p".repeat(90)}?token={{secret:TOKEN}}`);
    expect(result.nearMisses?.[1]?.errorText).toBe("refused {{secret:TOKEN}}");
    expect(result.note).toContain("[ios-native ios-t7-11]");
    expect(result.note).toContain("ios-native 2");
    expect(result.note).not.toMatch(/stored|token-0/);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});
