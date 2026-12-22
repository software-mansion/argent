import { TypedEventEmitter } from "./event-emitter";
import { z } from "zod";
import type { ArtifactStore } from "./artifacts";
import type { FileInputSpec, ResolvedFileInput } from "./file-inputs";
import type { FailureSignal } from "./errors";

export enum ServiceState {
  IDLE = "IDLE",
  STARTING = "STARTING",
  RUNNING = "RUNNING",
  TERMINATING = "TERMINATING",
  ERROR = "ERROR",
}

/**
 * The request header the argent tools client sets to `1` on every call it
 * sends over `argent link` or `ARGENT_TOOLS_URL`, a link to 127.0.0.1
 * included. The tool-server reads it as {@link InvokeToolOptions.linked}.
 */
export const LINKED_CALL_HEADER = "x-argent-linked";

/**
 * The request header the argent clients set on every tool call: the
 * milliseconds the caller waits for the next byte of the answer, the first
 * included, before it hangs up. The tool-server reads a hang-up at that point
 * as the caller's timeout, not as a cancel.
 */
export const CALLER_DEADLINE_HEADER = "x-argent-deadline-ms";

/**
 * The request header the argent tools client sets to `1` on every call, to say
 * it writes client files under `.argent/e2e/`. The tool-server reads its absence
 * as {@link InvokeToolOptions.legacyE2eDir}. Remove one release after the rename,
 * together with the CLI's `flow-execute` call.
 */
export const E2E_DIR_CLIENT_HEADER = "x-argent-e2e-dir";

/**
 * The request header the argent tools client sets to `1` on each call of a
 * long-running tool, to say it also reads an NDJSON stream in reply to a call
 * it sent without asking for one. A call still running after the keep-alive
 * interval then gets the stream, whose empty lines keep it alive through
 * fetch's and a proxy's idle timeouts.
 */
export const LATE_STREAM_HEADER = "x-argent-late-stream";

/**
 * The request header that carries the secrets an argent client sends with a
 * call: base64 of a JSON object of secret name to value. The tool-server reads
 * it as {@link InvokeToolOptions.clientSecrets}.
 */
export const CLIENT_SECRETS_HEADER = "x-argent-client-secrets";

/**
 * The request header that carries the caller's values of the flags that
 * follow the caller (`perCaller` in the flag registry): comma-separated
 * `name=1` or `name=0`. The tool-server reads it as
 * {@link InvokeToolOptions.clientFlags}.
 */
export const CLIENT_FLAGS_HEADER = "x-argent-client-flags";

/**
 * The request header an argent client sets to `off` on every call while its
 * user has opted out of telemetry. The tool-server then records no telemetry
 * for that call.
 */
export const CLIENT_TELEMETRY_HEADER = "x-argent-client-telemetry";

/**
 * The request header that names the caller's session: one per MCP connection,
 * or `ARGENT_SESSION` for the CLI and the SDK. The tool-server reads it as
 * {@link InvokeToolOptions.session}.
 */
export const SESSION_HEADER = "x-argent-session";

/**
 * Request header set to `1` by post-action auto-describe callers so `describe`
 * may reuse the tree `await-screen-idle` just settled on instead of doing a
 * duplicate live dump. Deliberate agent `describe` calls omit it and always
 * read live.
 */
export const REUSE_SETTLED_TREE_HEADER = "x-argent-reuse-settled-tree";

/**
 * Request header set to `1` on the calls that capture the screen after an
 * action. `await-screen-idle` may then outlast `timeoutMs` on an Android page
 * that still moves.
 */
export const AFTER_ACTION_HEADER = "x-argent-after-action";

/**
 * Request header set to `1` by a caller that shows the tree to an agent:
 * `describe` adds `compact`, the same tree in fewer characters.
 */
export const COMPACT_TREE_HEADER = "x-argent-compact-tree";

/**
 * UI element roles representing opaque graphical surfaces whose contents are not
 * exposed in the accessibility tree (shared by the `describe` formatter and the
 * adaptive post-action screenshot evaluator).
 */
export const OPAQUE_VISUAL_ROLES: ReadonlySet<string> = new Set([
  "Canvas",
  "canvas",
  "iframe",
  "Map",
  "MKMapView",
  "MapView",
  "SurfaceView",
  "TextureView",
  "GLSurfaceView",
  "VideoView",
  "Video",
  "video",
  "XComponent",
]);

/** A usable session id: 1 to 128 printable ASCII characters without spaces. */
export function isValidSession(session: string): boolean {
  return /^[\x21-\x7e]{1,128}$/.test(session);
}

/**
 * The request header in which an argent client on this machine describes the
 * secret sources it looked names up in: base64 of a JSON array of
 * `{ label, kind, present, names, needsPrefix? }`, names only, never values.
 * An unknown-name error lists them in place of the tool-server's own.
 */
export const CLIENT_SECRET_SOURCES_HEADER = "x-argent-client-secret-sources";

/** One secret source of a client, as {@link CLIENT_SECRET_SOURCES_HEADER} carries it. */
export interface ClientSecretSourceSummary {
  label: string;
  kind: "env" | "file" | "client";
  present: boolean;
  names: string[];
  needsPrefix?: boolean;
}

/**
 * The secrets an argent client sent with one call: values by name, from
 * {@link CLIENT_SECRETS_HEADER}. `exclusive` is set on a call that did not come
 * over a link: the client runs on this machine, in the project and environment
 * the call belongs to, so its values are the only ones a placeholder resolves
 * against. The tool-server's own sources are wherever it happened to start,
 * which belongs to no call. `sources` are the client's sources, for the error
 * an unknown name gets.
 */
export interface ClientSecrets extends ReadonlyMap<string, string> {
  readonly exclusive?: boolean;
  readonly sources?: readonly ClientSecretSourceSummary[];
}

/**
 * True when a node holds (or is acquiring) a real process to tear down. ERROR
 * and TERMINATING nodes hold none — a start that threw (e.g. a tvOS UDID the
 * SimulatorServer blueprint rejects) leaves an ERROR node behind — so the stop
 * tools use this to report `stopped` only for servers that were really running.
 */
export function isLiveServiceState(state: ServiceState): boolean {
  return state === ServiceState.RUNNING || state === ServiceState.STARTING;
}

export type ServiceEvents = {
  terminated: (error?: Error) => void;
};

export interface ServiceInstance<T = unknown> {
  api: T;
  dispose(): Promise<void>;
  events: TypedEventEmitter<ServiceEvents>;
}

/** Service instance id, `namespace:payload` (e.g. "SimulatorServer:<udid>"). */
export type URN = string;

/** Template for context-aware service instances; `getDependencies` returns alias → URN. */
export interface ServiceBlueprint<T = unknown, C = unknown> {
  namespace: string;
  getURN(context: C): URN;
  getDependencies?(context: C): Record<string, string>;
  /**
   * `signal` aborts when the service is torn down before the factory resolves,
   * e.g. on tool-server shutdown. A factory that waits on something outside the
   * process should stop waiting then and release what it holds, because the
   * registry has no instance to dispose yet. The signal is never already
   * aborted when the factory is called: a service torn down while its
   * dependencies resolve rejects with the terminating error instead, without
   * calling the factory. It can abort during any `await` in the factory, so a
   * factory that subscribes after one should check `signal.aborted` too.
   */
  factory(
    deps: Record<string, unknown>,
    context: C,
    options?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<ServiceInstance<T>>;
  /**
   * Whether an error thrown by a tool that used this instance means the instance
   * is dead. The registry disposes every resolved service that answers `true` and
   * retries the tool once against fresh instances, so a cached instance whose
   * process is alive but no longer serving (e.g. an un-booted simulator's
   * simulator-server) self-heals instead of failing identically forever.
   *
   * Keep it conservative: only errors that prove the request never took effect,
   * so the retry can't double-apply a side effect.
   */
  recoverable?(error: unknown): boolean;
}

export interface ServiceNode<T = unknown> {
  urn: URN;
  blueprint: ServiceBlueprint<T, unknown>;
  state: ServiceState;
  instance: ServiceInstance<T> | null;
  /** Aborts the factory in flight; set only while the node is STARTING. */
  initAbort: AbortController | null;
  initPromise: Promise<T> | null;
  dependents: Set<string>;
}

export interface ServiceSnapshot {
  state: ServiceState;
  dependents: string[];
  /**
   * Epoch ms a tool call last used this service, or now while one is using it,
   * whatever the state; otherwise absent unless the service is live and a call
   * used it since it last started.
   */
  lastUsedAt?: number;
  /** Set while a tool call is using this service. */
  busy?: true;
}

/** URN, optionally with options forwarded to the blueprint factory. */
export type ServiceRef = string | { urn: string; options?: Record<string, unknown> };

export interface InvokeToolOptions {
  signal?: AbortSignal;
  /**
   * Resolution outcome for each declared {@link ToolDefinition.fileInputs} target
   * the caller sent as a file-input wrapper, keyed by target arg name. Populated
   * by the HTTP layer, which resolves wrappers before validation. Absent for
   * plain-string args (older clients, direct invocations).
   */
  fileInputs?: Record<string, ResolvedFileInput>;
  /** Correlates this call with outer request metadata; the registry mints one when absent. */
  toolInvocationId?: string;
  /**
   * Registers a freshly-minted invocation id against the outer request's
   * telemetry attribution, returning a release fn. Set by the tool-server's HTTP
   * layer; orchestrators (run-sequence, flow-execute, flow-add-step) call it for
   * every sub-tool they dispatch and pass it back down so attribution survives
   * arbitrary nesting.
   *
   * The AI client is inherited unchanged; the platform is re-derived from the
   * sub-tool's own device arg (`udid` / `device_id` / `devices` / `avdName`) and
   * falls back to the outer request's — an orchestrator has no platform of its
   * own and a single flow can target several devices. Opaque to the registry.
   */
  recordChildInvocation?: (toolInvocationId: string, childArgs?: unknown) => () => void;
  /**
   * Fire-and-forget progress events from a long-running tool (e.g. flow-execute
   * streaming one report per completed step). Set only by transports that can
   * deliver increments — the HTTP layer's NDJSON mode. Tools must never behave
   * differently based on its presence; the return value stays the complete,
   * authoritative result.
   */
  emitProgress?: (event: unknown) => void;
  /**
   * True when the call came over HTTP with the header `x-argent-linked: 1`,
   * which the argent client sends on every call over `argent link` or
   * `ARGENT_TOOLS_URL`. Absent for a direct invocation and for a sub-tool call.
   */
  linked?: boolean;
  /**
   * True when an HTTP call lacks the header `x-argent-e2e-dir: 1`: the client
   * predates the rename and writes client files only under `.argent/flows/`.
   * Absent for a direct invocation and for a sub-tool call.
   */
  legacyE2eDir?: boolean;
  /**
   * True when the call came over HTTP with `x-argent-reuse-settled-tree: 1`
   * (post-action auto-describe), permitting `describe` to consume the tree
   * `await-screen-idle` just settled on.
   */
  reuseSettledTree?: boolean;
  /** True when the call came over HTTP with `x-argent-after-action: 1`. */
  afterAction?: boolean;
  /** True when the call came over HTTP with `x-argent-compact-tree: 1`. */
  compactTree?: boolean;
  /**
   * Secret values by name from the header `x-argent-client-secrets`, which
   * `{{secret:NAME}}` resolves against ahead of the tool-server's own sources,
   * or, when `exclusive`, in place of them. Forwarded to every sub-tool call
   * as the same object, so a sub-tool keeps the call's mode.
   */
  clientSecrets?: ClientSecrets;
  /**
   * The caller's values of the flags that follow the caller, from the header
   * `x-argent-client-flags`, limited to the flags this tool-server marks
   * `perCaller`. A flag absent here falls back to the tool-server's own files.
   * Forwarded to every sub-tool call.
   */
  clientFlags?: Readonly<Record<string, boolean>>;
  /**
   * True when the caller opted out of telemetry (header
   * `x-argent-client-telemetry: off`): a tool records no telemetry of its own
   * for the call. Forwarded to every sub-tool call.
   */
  telemetryOff?: boolean;
  /**
   * Internal: the run-stack entries of the flow runs that enclose this call,
   * outermost first, which a sub-tool call passes on to a nested
   * `flow-execute`. The HTTP route never sets it.
   */
  flowStack?: readonly { canonical: string; display: string }[];
  /**
   * Internal: one holder shared by a flow run and every run nested in it, set
   * once a step of any of them types a `{{secret:…}}` value. A sub-tool call
   * passes it on as it does {@link flowStack}. The HTTP route never sets it.
   */
  flowSecret?: { typed?: boolean };
  /** The caller's session from the header `x-argent-session`. Absent for a caller without one. */
  session?: string;
  /**
   * Internal: the output document of a recording, which the recorder shares
   * with an e2e test it runs to record as a `run:` step, so the scripts of
   * that test read and set it as a replay's would. Only the call that sets it
   * carries it: a sub-tool call never passes it on. The run leaves `doc` as
   * its steps left it, since a replay runs that test's `shutdown:` at its own
   * end, and puts the document after its shutdown in `shutdownDoc`. With
   * `deferShutdown`, the run does not run its queued `shutdown:` blocks: it
   * sets `deferredShutdown`, which runs them later, in the call it is given,
   * against the document it is given, and appends their step reports to
   * `reports`, numbered on from those already there.
   */
  flowOutput?: {
    doc: Record<string, unknown>;
    shutdownDoc?: Record<string, unknown>;
    deferShutdown?: boolean;
    deferredShutdown?: (
      ctx: ToolContext | undefined,
      output: { doc: Record<string, unknown> },
      reports: object[]
    ) => Promise<void>;
  };
}

/**
 * Third argument to a tool's `execute`: the caller's {@link InvokeToolOptions}
 * plus registry-owned context — the {@link ArtifactStore}, so any tool producing
 * a host file can register it (`ctx.artifacts.register({ hostPath, kind })`)
 * without declaring a per-tool service. Absent only when `execute` is called
 * directly, bypassing `invokeTool` (e.g. in a unit test).
 */
export interface ToolContext extends InvokeToolOptions {
  artifacts: ArtifactStore;
}

export type Platform = "ios" | "android" | "ios-remote" | "chromium" | "vega" | "harmony" | "macos";

/**
 * `catalyst` is a Mac Catalyst app, an iPad (UIKit) app built for the Mac. It is
 * a `macos` device with a `macos-app-` id, as an AppKit app (`app`) is.
 */
export type DeviceKind =
  "simulator" | "emulator" | "vvd" | "device" | "app" | "catalyst" | "unknown";

/**
 * Universal device handle. Platform-aware tools resolve a `udid` parameter into
 * one and dispatch on it to the right per-platform implementation.
 */
export interface DeviceInfo {
  id: string;
  platform: Platform;
  kind: DeviceKind;
  name?: string;
  state?: string;
  avdName?: string | null;
  sdkLevel?: number | null;
}

/**
 * Per-platform support matrix. A tool with no `apple` block does not run on
 * iOS; a tool with `apple: { simulator: true }` runs on iOS simulators only.
 */
export interface ToolCapability {
  apple?: {
    simulator?: boolean;
    device?: boolean;
  };
  /**
   * Remote-iOS support. A matrix separate from `apple` because remote sims need
   * the `sim-remote` binary instead of `xcrun` and a MoQ transport instead of the
   * local WebSocket + HTTP one.
   */
  appleRemote?: {
    simulator?: boolean;
  };
  android?: {
    emulator?: boolean;
    device?: boolean;
    unknown?: boolean;
  };
  chromium?: {
    app?: boolean;
  };
  /**
   * A native Mac app that argent drives from inside the app. Behind the macos-apps
   * flag. `app` is an AppKit app (also SwiftUI for macOS and react-native-macos),
   * `catalyst` a Mac Catalyst app. A tool with a `macos` block names both.
   */
  macos?: {
    app?: boolean;
    catalyst?: boolean;
  };
  vega?: {
    vvd?: boolean;
    device?: boolean;
  };
  /** `emulator` is a DevEco instance only `boot-device` addresses; interaction tools drive `device`. */
  harmony?: {
    emulator?: boolean;
    device?: boolean;
  };
  supports?: (device: DeviceInfo) => boolean;
}

/**
 * Host binaries (e.g. `xcrun`, `adb`) that a tool — or one platform branch of a
 * tool — cannot run without. `ToolDefinition.requires` is probed by the HTTP
 * dispatcher before any execution, so it fits only tools that need the binary on
 * *every* invocation regardless of the resolved device; `PlatformImpl.requires`
 * is probed inside `dispatchByPlatform` once the device resolves, so an iOS-only
 * environment never trips an `adb` preflight for a tool that merely *could* run
 * on Android.
 *
 * A missing binary answers 424 Failed Dependency with an install hint the agent
 * can surface verbatim.
 */
export type ToolDependency =
  "adb" | "xcrun" | "emulator" | "sim-remote" | "vega" | "harmony-emulator" | "hdc";

export interface ToolDefinition<TParams = void, TResult = unknown> {
  id: string;
  /**
   * Former ids of this tool. Each resolves to this tool in `getTool` and
   * `invokeTool`, and `GET /tools` lists it hidden from MCP, so callers and
   * saved steps that use an old id keep working. Registry events and telemetry
   * name the tool by `id`.
   */
  aliases?: string[];
  interaction?: {
    startedMsg?: (context: { params: TParams }) => string;
    completedMsg?: (context: { params: TParams; result: TResult }) => string;
    failedMsg?: (context: {
      params: TParams;
      error: unknown;
      failureSignal: FailureSignal;
    }) => string;
  };
  description?: string;
  /** Runtime input validation; `inputSchema` is derived from it at registration. */
  zodSchema?: z.ZodObject<any>;
  /**
   * JSON Schema advertised by `GET /tools`. Derived from `zodSchema` and should
   * never need setting by hand: a hand-written top-level `oneOf`/`allOf`/`anyOf`
   * reached clients once (#773), and the Anthropic Messages API rejects those
   * with a 400 that fails the WHOLE request, every tool in it. Express a
   * cross-field rule as a zod `.refine()`/`.superRefine()` plus a sentence in
   * `description` instead; combinators nested inside `properties` (e.g. a
   * `z.union` field) are fine.
   * Enforced by tool-server/test/tool-input-schema-contract.test.ts.
   */
  inputSchema?: Record<string, unknown>;
  /** Hint for adapters (e.g. "image" makes MCP return base64 image content). */
  outputHint?: string;
  /**
   * Sets `_meta["anthropic/alwaysLoad"]` in the MCP adapter, opting the tool out
   * of Claude Code's progressive tool loading (ToolSearch). For the handful of
   * tools the model needs on every turn.
   */
  alwaysLoad?: boolean;
  /**
   * Short phrase forwarded as `_meta["anthropic/searchHint"]`, so Claude Code's
   * ToolSearch BM25 ranker surfaces the tool without its full description in
   * context.
   */
  searchHint?: string;
  /**
   * Marks invocations that may legitimately run for a long time (e.g.
   * orchestrators replaying many sub-tools): the MCP adapter drops its
   * per-request fetch timeout, and the HTTP layer keeps the idle-shutdown timer
   * warm for the call's duration.
   */
  longRunning?: boolean;
  /**
   * Leaves the tool out of the MCP adapter's tool list, so it costs agents no
   * context. It stays in `GET /tools` and callable over HTTP, for programmatic
   * callers such as the Node client and `argent run`.
   */
  hideFromMcp?: boolean;
  /**
   * Sets the MCP `readOnlyHint` annotation. Only for tools that observe state
   * without changing the device, app, files or server in a user-visible way:
   * Claude Code runs them without a prompt in plan mode.
   */
  readOnly?: boolean;
  /**
   * Sets the MCP `destructiveHint` annotation. For tools that, with any of their
   * params, can delete or overwrite data, quit or reload an app, close a tab, shut
   * down a device, or stop a server or another session, and for tools that run
   * recorded steps or scripts. It shouldn't be used together with `readOnly`.
   */
  destructive?: boolean;
  /**
   * Sets the MCP `openWorldHint` annotation. For tools that can reach any
   * destination outside the user's devices and apps, such as any URL, or run
   * code that can.
   */
  openWorld?: boolean;
  /**
   * Gates this tool behind a flag name in @argent/configuration-core's
   * FLAG_REGISTRY. Enforced in TWO places, both re-checked per request so
   * `argent enable/disable <flag>` takes effect without restarting the long-lived
   * tool-server: the HTTP layer (hidden from `GET /tools`, 404 from
   * `POST /tools/:name`) and `Registry.invokeTool` (so flows and run-sequence
   * can't bypass the gate). Registration itself is never gated.
   */
  featureFlag?: string;
  /**
   * Hides the tool even when its feature flag is on, re-checked at the HTTP edge
   * on every `GET /tools` and `POST /tools/:name` so exposure tracks live server
   * state (absent from the list, 404 on invocation). For tools valid only in one
   * server mode: `await_user_selection` is hidden while an `argent lens` CLI
   * session owns the preview window, because picks are relayed into the agent's
   * terminal rather than awaited — better not offered than offered-but-forbidden.
   */
  hideWhen?: () => boolean;
  /** Cross-platform tools assert against this before dispatching. */
  capability?: ToolCapability;
  /**
   * Host binaries needed by *every* invocation, probed by the HTTP dispatcher
   * before `execute` runs (424 on a miss). When the requirement differs per
   * branch (iOS → `xcrun`, Android → `adb`), declare it on each `PlatformImpl`
   * instead, so only the resolved branch's deps are probed.
   */
  requires?: ToolDependency[];
  /**
   * Args that name files/directories on the CALLER's machine. Surfaced through
   * `GET /tools` so the client can wrap them for the file boundary, and resolved
   * back to server-readable paths before zod validation. See `file-inputs.ts`
   * for the wire contract and kind semantics.
   */
  fileInputs?: FileInputSpec[];
  /** Alias → URN or { urn, options }; the registry resolves each, passing alias → API to execute */
  services: (params: TParams) => Record<string, ServiceRef>;
  execute(services: Record<string, unknown>, params: TParams, ctx?: ToolContext): Promise<TResult>;
}

export interface ToolRecord {
  definition: ToolDefinition<any, any>;
}

export type RegistryEvents = {
  serviceStateChange: (serviceId: string, from: ServiceState, to: ServiceState) => void;
  serviceError: (serviceId: string, error: Error) => void;
  serviceRegistered: (serviceId: string) => void;
  toolRegistered: (toolId: string) => void;
  // `toolId` is the tool's own id; `calledAs` is set to the alias when the
  // caller named the tool by one (see `ToolDefinition.aliases`).
  toolInvoked: (toolId: string, toolInvocationId: string, msg: string, calledAs?: string) => void;
  toolCompleted: (
    toolId: string,
    toolInvocationId: string,
    durationMs: number,
    msg: string,
    calledAs?: string
  ) => void;
  toolFailed: (
    toolId: string,
    toolInvocationId: string,
    error: Error,
    durationMs: number | undefined,
    msg: string,
    calledAs?: string
  ) => void;
};
