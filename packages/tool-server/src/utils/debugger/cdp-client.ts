import WebSocket from "ws";
import { FAILURE_CODES, FailureError, TypedEventEmitter, getFailureSignal } from "@argent/registry";
import * as crypto from "node:crypto";
import { sleep } from "../timing";
import { expoManifestOrigin, metroOriginCandidates } from "./metro-origin";
import { WATCH_PROMISE_FUNCTION, takeSettledScript } from "./scripts/await-promise";

export interface ScriptInfo {
  scriptId: string;
  url: string;
  sourceMapURL?: string;
  startLine: number;
  endLine: number;
}

interface ConsoleCallArg {
  type: string;
  value?: unknown;
  description?: string;
  className?: string;
}

export interface ConsoleAPICalledParams {
  type: string;
  args: ConsoleCallArg[];
  timestamp: number;
  stackTrace?: Record<string, unknown>;
}

export type CDPClientEvents = {
  connected: () => void;
  disconnected: (error?: Error) => void;
  /** `sessionId` names the attached target on a browser-level connection. */
  event: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  bindingCalled: (name: string, payload: string) => void;
  scriptParsed: (script: ScriptInfo) => void;
  paused: (params: Record<string, unknown>) => void;
  resumed: () => void;
  consoleAPICalled: (params: ConsoleAPICalledParams) => void;
  domainEnabled: (domain: string) => void;
};

/**
 * Where a `Debugger.paused` stopped the runtime, reduced to what an error needs.
 */
interface PausedState {
  /** First call frame's source location, when the event carried one. */
  location?: string;
  /** CDP's own word for why: `other` for a breakpoint, `exception`, … */
  reason: string;
}

/**
 * Methods that need the VM running. Everything else is answered while paused,
 * including `Debugger.resume`, so guarding more would break the calls that
 * recover the session.
 */
const BLOCKED_WHILE_PAUSED = new Set(["Runtime.evaluate", "Runtime.callFunctionOn"]);

/**
 * Drop the build configuration Metro appends to a bundle url, about 150
 * characters of `platform`, `dev` and `transform.*` that help nobody find
 * where their app stopped. Keeps the original if trimming leaves nothing.
 */
function trimBundleQuery(url: string): string {
  const trimmed = url.split(/[?&]/)[0]!.replace(/\/+$/, "");
  return trimmed || url;
}

interface CDPExceptionDetails {
  text?: string;
  exception?: { description?: string; value?: unknown };
  stackTrace?: {
    callFrames: Array<{
      functionName: string;
      url: string;
      lineNumber: number;
      columnNumber: number;
    }>;
  };
  lineNumber?: number;
  columnNumber?: number;
  url?: string;
}

function formatExceptionDetails(details: CDPExceptionDetails): string {
  const description =
    details.exception?.description ?? details.text ?? "Script evaluation threw an exception";

  // Append the CDP call frames only when the description lacks its own stack.
  if (description.includes("\n    at ") || description.includes("\n  at ")) {
    return description;
  }

  const frames = details.stackTrace?.callFrames ?? [];
  if (frames.length === 0) return description;

  const frameLines = frames
    .map((f) => {
      const loc = `${f.url || "<anonymous>"}:${f.lineNumber + 1}:${f.columnNumber + 1}`;
      return `  at ${f.functionName || "<anonymous>"} (${loc})`;
    })
    .join("\n");

  return `${description}\n${frameLines}`;
}

interface RuntimeResponse {
  result?: { type?: string; value?: unknown; objectId?: string };
  exceptionDetails?: CDPExceptionDetails;
}

function runtimeException(details: CDPExceptionDetails): FailureError {
  return new FailureError(formatExceptionDetails(details), {
    error_code: FAILURE_CODES.DEBUGGER_CDP_RUNTIME_EXCEPTION,
    failure_stage: "debugger_cdp_evaluate",
    failure_area: "tool_server",
    error_kind: "unknown",
  });
}

interface PendingRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingBinding {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const PROMISE_POLL_INTERVAL_MS = 100;

/**
 * How long a Metro socket must stay open before argent trusts its Origin. Expo
 * terminates a socket it rejects as soon as the upgrade completes, which on
 * loopback lands within a few milliseconds.
 */
const ORIGIN_SETTLE_MS = 100;

/** The Origin each Metro (by `host:port`) last kept a socket open for. */
const acceptedOrigins = new Map<string, string>();

export class CDPClient {
  readonly events = new TypedEventEmitter<CDPClientEvents>();

  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private pendingBindings = new Map<string, PendingBinding>();
  /** Set by addBinding when the runtime rejects the command, or ACKs it but installs nothing. */
  private bindingUnavailable = false;
  private scripts = new Map<string, ScriptInfo>();
  private enabledDomains = new Set<string>();
  /**
   * Where the runtime is stopped, when it is. Argent sets no breakpoints, so a
   * value here means another debugger on this runtime put it there.
   *
   * @see {@linkcode pausedAt}
   */
  private paused: { callFrames: unknown; reason: string } | undefined;
  private wsUrl: string;
  private sendOrigin: boolean;
  /**
   * Hermes ignores `awaitPromise`, so {@linkcode evaluateAwaited} waits for a
   * returned Promise inside the app instead. Set only for Hermes behind the
   * modern inspector: it relies on `Runtime.callFunctionOn`.
   */
  private readonly awaitPromisesInApp: boolean;
  /**
   * Why `method` cannot run now, when something the client does not see blocks
   * the page. {@linkcode send} rejects with it instead of waiting out a timeout.
   */
  blockedReason?: (method: string) => FailureError | undefined;

  constructor(wsUrl: string, options?: { sendOrigin?: boolean; awaitPromisesInApp?: boolean }) {
    this.wsUrl = wsUrl;
    // Default true matches Metro / Expo. Chromium's devtools target rejects an
    // upgrade carrying an Origin header, so those callers pass `sendOrigin: false`.
    this.sendOrigin = options?.sendOrigin !== false;
    this.awaitPromisesInApp = options?.awaitPromisesInApp === true;
  }

  async connect(): Promise<void> {
    if (!this.sendOrigin) {
      await this.open(undefined);
      return;
    }

    // RN >= 0.85 Metro requires an Origin header, and Expo accepts only the one
    // naming its own server URL. Every upgrade with a wrong Origin still evicts
    // the debugger holding the page before Expo drops it, so argent asks first:
    // the Origin that worked last time, then the one Expo's manifest names. Only
    // when Expo drops even that does it fall back to guessing.
    const metro = new URL(this.wsUrl).host;
    const tried: string[] = [];
    const attempt = async (origin: string | undefined) => {
      if (!origin || tried.includes(origin)) return false;
      tried.push(origin);
      if ((await this.open(origin)) === "rejected") return false;
      acceptedOrigins.set(metro, origin);
      return true;
    };

    const remembered = acceptedOrigins.get(metro);
    if (await attempt(remembered)) return;
    if (await attempt(await expoManifestOrigin(this.wsUrl))) return;
    for (const origin of metroOriginCandidates(this.wsUrl)) {
      if (await attempt(origin)) return;
    }

    acceptedOrigins.delete(metro);
    throw new FailureError(
      `Metro at ${metro} refused the debugger connection for every Origin argent tried ` +
        `(${tried.join(", ")}): it answered the upgrade with 401 or 403, or dropped the ` +
        `socket without a close frame right after it. Expo's dev server drops it when the ` +
        `Origin does not match its server URL, which REACT_NATIVE_PACKAGER_HOSTNAME moves ` +
        `to another host. Restart Metro with REACT_NATIVE_PACKAGER_HOSTNAME unset, or set ` +
        `to 127.0.0.1, then retry.`,
      {
        error_code: FAILURE_CODES.DEBUGGER_CDP_ORIGIN_REJECTED,
        failure_stage: "debugger_cdp_connect",
        failure_area: "tool_server",
        error_kind: "network",
      }
    );
  }

  /**
   * Open one socket. Without an Origin this is a plain connect.
   *
   * With one, the socket must then stay open for {@linkcode ORIGIN_SETTLE_MS}
   * (or carry a message) before it counts, since Expo completes the upgrade for
   * any Origin and only then terminates a socket whose Origin it rejects.
   * `rejected` is that termination (close code 1006, no close frame) or a
   * 401/403 for the upgrade, and the socket is discarded without emitting
   * `connected` or `disconnected`. Any other close inside the window, such as
   * React Native's `[PAGE_NOT_FOUND]` or `[NEW_DEBUGGER_OPENED]`, which carry a
   * close frame, is not about the Origin: the socket counts as opened and then
   * lost, as it would without the window.
   */
  private open(origin: string | undefined): Promise<"open" | "rejected"> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, origin ? { headers: { Origin: origin } } : undefined);
      this.ws = ws;

      let state: "opening" | "settling" | "open" | "dropped" = "opening";
      let settle: ReturnType<typeof setTimeout> | undefined;
      const accept = () => {
        cleanup();
        state = "open";
        this.events.emit("connected");
        resolve("open");
      };
      const drop = () => {
        cleanup();
        state = "dropped";
        ws.terminate();
        if (this.ws === ws) this.ws = null;
        resolve("rejected");
      };

      const onOpen = () => {
        clearTimeout(timer);
        if (!origin) return accept();
        state = "settling";
        settle = setTimeout(accept, ORIGIN_SETTLE_MS);
        ws.once("message", accept);
      };
      const onError = (err: Error) => {
        // An error after the upgrade is followed by `close`, which decides.
        if (state === "settling") return;
        if (origin && /Unexpected server response: 40[13]\b/.test(err.message)) return drop();
        cleanup();
        reject(
          new FailureError(
            err.message,
            {
              error_code: FAILURE_CODES.DEBUGGER_CDP_CONNECT_FAILED,
              failure_stage: "debugger_cdp_connect",
              failure_area: "tool_server",
              error_kind: "network",
            },
            { cause: err }
          )
        );
      };
      const onClose = (code: number) => {
        if (state === "settling") return code === 1006 ? drop() : accept();
        cleanup();
        reject(
          new FailureError("WebSocket closed before open", {
            error_code: FAILURE_CODES.DEBUGGER_CDP_SOCKET_CLOSED_BEFORE_OPEN,
            failure_stage: "debugger_cdp_connect",
            failure_area: "tool_server",
            error_kind: "network",
          })
        );
      };
      // `ws` sets no handshake deadline: a target that accepts the TCP connection
      // but never answers the upgrade would leave this pending indefinitely.
      const timer = setTimeout(() => {
        cleanup();
        ws.terminate();
        reject(
          new FailureError(
            `CDP WebSocket handshake with ${this.wsUrl} did not complete within ` +
              `${DEFAULT_TIMEOUT_MS}ms. The host may be unreachable, or the target frozen ` +
              `or not a CDP endpoint.`,
            {
              error_code: FAILURE_CODES.DEBUGGER_CDP_CONNECT_FAILED,
              failure_stage: "debugger_cdp_connect",
              failure_area: "tool_server",
              error_kind: "timeout",
              network_failure: "timeout",
            }
          )
        );
      }, DEFAULT_TIMEOUT_MS);
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(settle);
        ws.removeListener("open", onOpen);
        ws.removeListener("error", onError);
        ws.removeListener("close", onClose);
        ws.removeListener("message", accept);
      };

      ws.on("open", onOpen);
      ws.on("error", onError);
      ws.on("close", onClose);

      // Attached last, so a close the settle window turns into `accept` reports
      // `connected` before `disconnected`. Every failure except a rejected
      // Origin reports `disconnected`, as callers such as a Chromium tab switch
      // rely on to tear a dead session down.
      const ignored = () => state === "settling" || state === "dropped";
      ws.on("message", (raw: WebSocket.RawData) => this.handleMessage(raw));
      ws.on("close", () => {
        if (ignored()) return;
        this.cleanup();
        this.events.emit("disconnected");
      });
      ws.on("error", (err) => {
        if (ignored()) return;
        this.cleanup();
        this.events.emit("disconnected", err as Error);
      });
    });
  }

  async disconnect(): Promise<void> {
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    return new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.close();
      setTimeout(resolve, 1000);
    });
  }

  /**
   * Re-point this client at another CDP target (e.g. a new browser tab) without
   * emitting `disconnected`, which callers treat as a device loss. Object
   * identity is preserved, so existing references need no rewiring. In-flight
   * requests are rejected and per-connection state is reset, so the caller must
   * re-enable any domains it needs.
   */
  async reconnect(newWsUrl: string): Promise<void> {
    const old = this.ws;
    if (old) {
      // Drop our handlers before closing so the impending close/error does not
      // fire `disconnected`.
      old.removeAllListeners();
      this.ws = null;
      try {
        old.close();
      } catch {
        /* already closing */
      }
    }
    this.cleanup();
    this.wsUrl = newWsUrl;
    await this.connect();
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Where the runtime is stopped, or `undefined` when it is running. */
  pausedAt(): PausedState | undefined {
    if (!this.paused) return undefined;

    return {
      ...(this.locateFrames(this.paused.callFrames) ?? {}),
      reason: this.paused.reason,
    };
  }

  /**
   * The first call frame that names a place a person could open. Reading
   * `callFrames[0].url` is not enough, Hermes leaves `url` empty and
   * identifies scripts by `location.scriptId`. The top frame is often a
   * synthetic eval whose script nothing announced. Walking down lands in the
   * app's own bundle.
   */
  private locateFrames(callFrames: unknown): { location: string } | undefined {
    const frames = (callFrames ?? []) as {
      location?: { lineNumber?: number; scriptId?: string };
      url?: string;
    }[];

    for (const frame of frames) {
      const scriptId = frame.location?.scriptId;
      const url = frame.url || (scriptId ? this.scripts.get(scriptId)?.url : undefined);

      if (!url) continue;

      const line = frame.location?.lineNumber;
      const where = trimBundleQuery(url);

      return { location: line === undefined ? where : `${where}:${line + 1}` };
    }

    return undefined;
  }

  /**
   * Why a call cannot run, in terms of what the caller can do about it.
   * Without this the request simply times out, which reads as a broken app and
   * sends whoever is debugging to the wrong place.
   */
  private pausedError(method: string): FailureError {
    const paused = this.pausedAt()!;
    const where = paused.location ? ` at ${paused.location}` : "";
    const why = paused.reason === "exception" ? "on an exception" : "at a breakpoint";

    return new FailureError(
      `The JS runtime is paused ${why}${where}, so ${method} cannot run. Argent does not set ` +
        `breakpoints, so another debugger attached to this runtime stopped it. Resume it there ` +
        `(or clear the breakpoint) and retry.`,
      {
        error_code: FAILURE_CODES.JS_RUNTIME_PAUSED,
        error_kind: "unsupported",
        failure_area: "tool_server",
        failure_stage: "js_runtime_debugger_paused",
      }
    );
  }

  send(
    method: string,
    params?: Record<string, unknown>,
    timeout = DEFAULT_TIMEOUT_MS,
    sessionId?: string
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(
          new FailureError("CDP not connected", {
            error_code: FAILURE_CODES.DEBUGGER_CDP_NOT_CONNECTED,
            failure_stage: "debugger_cdp_send",
            failure_area: "tool_server",
            error_kind: "network",
          })
        );
      }

      if (this.paused && BLOCKED_WHILE_PAUSED.has(method)) {
        return reject(this.pausedError(method));
      }

      const blocked = this.blockedReason?.(method);
      if (blocked) return reject(blocked);

      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          // The message carries its own recovery guidance: agents otherwise read
          // this state as transient and retry-loop, each pass waiting out the
          // full timeout.
          new FailureError(
            `CDP request ${method} (id=${id}) timed out — the runtime accepted the ` +
              `connection but did not answer; it may be frozen, or paused at a breakpoint. ` +
              `debugger-status can still report "connected" in this state (the socket is open). ` +
              `Do not retry in a loop — restart the app, then reconnect and retry once.`,
            {
              error_code: FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT,
              failure_stage: "debugger_cdp_send",
              failure_area: "tool_server",
              error_kind: "timeout",
            }
          )
        );
      }, timeout);

      this.pending.set(id, {
        method,
        resolve: (result) => {
          this.trackDomain(method);
          resolve(result);
        },
        reject,
        timer,
      });

      this.ws.send(JSON.stringify({ id, method, params: params ?? {}, sessionId }));
    });
  }

  /**
   * Settles requests the page will not answer until something else happens.
   * `verdict` gives the error to fail a request with, "delivered" for one that
   * reached the page and needs no answer, or undefined to keep waiting. The
   * page still runs what it was sent.
   */
  settlePending(verdict: (method: string) => FailureError | "delivered" | undefined): void {
    for (const [id, request] of [...this.pending]) {
      const settled = verdict(request.method);
      if (settled === undefined) continue;
      this.pending.delete(id);
      clearTimeout(request.timer);
      if (settled === "delivered") request.resolve({});
      else request.reject(settled);
    }
  }

  async evaluate(
    expression: string,
    options?: { timeout?: number; returnByValue?: boolean; awaitPromise?: boolean }
  ): Promise<unknown> {
    // Both default on: without returnByValue CDP answers a non-primitive with a
    // RemoteObject reference and leaves `result.value` undefined, and without
    // awaitPromise a Promise expression yields a bare Promise handle.
    const returnByValue = options?.returnByValue ?? true;
    const awaitPromise = options?.awaitPromise ?? true;
    const result = await this.runtimeCall(
      "Runtime.evaluate",
      { expression, returnByValue, awaitPromise },
      options?.timeout
    );
    return result?.value;
  }

  /**
   * {@linkcode evaluate}, also on runtimes that ignore `awaitPromise`: a
   * returned Promise yields the value it resolves to, and a rejection throws
   * like an exception. A Promise still pending after {@linkcode DEFAULT_TIMEOUT_MS}
   * fails with DEBUGGER_CDP_REQUEST_TIMEOUT.
   */
  async evaluateAwaited(expression: string): Promise<unknown> {
    if (!this.awaitPromisesInApp) return this.evaluate(expression);

    const result = await this.runtimeCall("Runtime.evaluate", { expression, returnByValue: false });
    const objectId = result?.objectId;
    if (!objectId || (result?.type !== "object" && result?.type !== "function")) {
      return result?.value;
    }

    const slot = `__argentPromise_${crypto.randomUUID().replace(/-/g, "")}`;
    let watched: unknown;
    try {
      const response = await this.runtimeCall("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: WATCH_PROMISE_FUNCTION,
        arguments: [{ value: slot }],
        returnByValue: true,
      });
      watched = response?.value;
    } finally {
      this.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }

    if (watched !== slot) return watched;
    return this.waitForSettled(slot);
  }

  private async runtimeCall(
    method: string,
    params: Record<string, unknown>,
    timeout?: number
  ): Promise<RuntimeResponse["result"]> {
    const response = (await this.send(method, params, timeout)) as RuntimeResponse;
    if (response.exceptionDetails) throw runtimeException(response.exceptionDetails);
    return response.result;
  }

  private async waitForSettled(slot: string): Promise<unknown> {
    const take = takeSettledScript(slot);
    const deadline = Date.now() + DEFAULT_TIMEOUT_MS;

    let taken = await this.evaluate(take);
    while (taken === slot && Date.now() < deadline) {
      await sleep(PROMISE_POLL_INTERVAL_MS);
      taken = await this.evaluate(take);
    }
    if (taken !== slot) return taken;

    this.evaluate(`delete globalThis[${JSON.stringify(slot)}]`).catch(() => {});
    throw new FailureError(
      `The expression returned a Promise that did not settle within ${DEFAULT_TIMEOUT_MS}ms. The ` +
        `expression ran, and running it again repeats its side effects.`,
      {
        error_code: FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT,
        failure_stage: "debugger_cdp_await_promise",
        failure_area: "tool_server",
        error_kind: "timeout",
      }
    );
  }

  /**
   * With `legacyInspector`, a protocol error leaves the binding unavailable
   * instead of failing: that inspector (RN 0.73 - 0.75) has no such method and
   * answers -32601. A modern host answers the same while it has no JS instance
   * (mid-reload), where disabling the binding for the session would be wrong.
   */
  async addBinding(name: string, options?: { legacyInspector?: boolean }): Promise<void> {
    try {
      await this.send("Runtime.addBinding", { name });
    } catch (error) {
      if (
        !options?.legacyInspector ||
        getFailureSignal(error)?.error_code !== FAILURE_CODES.DEBUGGER_CDP_PROTOCOL_ERROR
      ) {
        throw error;
      }
      this.bindingUnavailable = true;
      return;
    }

    // The legacy Hermes inspector of RN <= 0.72 ACKs Runtime.addBinding and never
    // installs the binding: no Runtime.bindingCalled fires, so waiters hang for
    // the full timeout. Probe once here so evaluateWithBinding can fail fast.
    // Only a positive observation of absence disables it — a probe that throws
    // or answers unexpectedly leaves the binding assumed working.
    const probe = await this.evaluate(`typeof ${name}`).catch(() => undefined);
    this.bindingUnavailable = probe === "undefined";
  }

  /**
   * Inject a script that pushes its result over the binding tagged with a
   * requestId; resolves with the payload of the matching binding call.
   */
  evaluateWithBinding(
    expression: string,
    requestId?: string,
    options?: { timeout?: number }
  ): Promise<Record<string, unknown>> {
    const id = requestId ?? crypto.randomUUID();
    const timeout = options?.timeout ?? DEFAULT_TIMEOUT_MS;

    if (this.bindingUnavailable) {
      return Promise.reject(
        new FailureError(
          "This JS runtime has no working Runtime.addBinding (the legacy Hermes inspector " +
            "rejects it or never installs the binding), so it cannot deliver a result over the " +
            "binding channel. Tools that read the React tree this way are unavailable here; " +
            "use `describe` to read on-screen structure.",
          {
            error_code: FAILURE_CODES.DEBUGGER_CDP_BINDING_UNAVAILABLE,
            failure_stage: "debugger_cdp_binding",
            failure_area: "tool_server",
            error_kind: "unsupported",
          }
        )
      );
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBindings.delete(id);
        reject(
          new FailureError(
            `Binding response for requestId=${id} timed out — the runtime took the script ` +
              `but never called back over the binding. It may be paused at a breakpoint ` +
              `(the script is dispatched without awaiting it, so a paused runtime still ` +
              `accepts it and never runs the callback), or frozen. Check the debugger and ` +
              `resume it; if nothing is paused, restart the app. Do not retry in a loop — ` +
              `each attempt waits out the full timeout.`,
            {
              error_code: FAILURE_CODES.DEBUGGER_CDP_BINDING_TIMEOUT,
              failure_stage: "debugger_cdp_binding",
              failure_area: "tool_server",
              error_kind: "timeout",
            }
          )
        );
      }, timeout);

      this.pendingBindings.set(id, { resolve, reject, timer });

      // The payload arrives over the binding, not as the evaluate result — keep
      // returnByValue/awaitPromise off so we neither serialize nor block on it.
      this.evaluate(expression, { timeout, returnByValue: false, awaitPromise: false }).catch(
        (err) => {
          this.pendingBindings.delete(id);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      );
    });
  }

  getLoadedScripts(): Map<string, ScriptInfo> {
    return new Map(this.scripts);
  }

  getEnabledDomains(): ReadonlySet<string> {
    return this.enabledDomains;
  }

  private handleMessage(raw: WebSocket.RawData): void {
    const text = Buffer.isBuffer(raw)
      ? raw.toString()
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString()
        : Buffer.from(raw).toString();
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const req = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(req.timer);
      if (msg.error) {
        req.reject(
          new FailureError(
            ((msg.error as Record<string, unknown>).message as string) ?? JSON.stringify(msg.error),
            {
              error_code: FAILURE_CODES.DEBUGGER_CDP_PROTOCOL_ERROR,
              failure_stage: "debugger_cdp_protocol",
              failure_area: "tool_server",
              error_kind: "unknown",
            }
          )
        );
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    const method = msg.method as string | undefined;
    const params = (msg.params ?? {}) as Record<string, unknown>;

    if (!method) return;

    if (method === "Debugger.scriptParsed") {
      const script: ScriptInfo = {
        scriptId: params.scriptId as string,
        url: params.url as string,
        sourceMapURL: params.sourceMapURL as string | undefined,
        startLine: (params.startLine as number) ?? 0,
        endLine: (params.endLine as number) ?? 0,
      };
      this.scripts.set(script.scriptId, script);
      this.events.emit("scriptParsed", script);
    }

    if (method === "Runtime.bindingCalled") {
      const name = params.name as string;
      const payload = params.payload as string;

      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(payload);
      } catch {
        /* not JSON, emit raw */
      }

      if (parsed && typeof parsed.requestId === "string") {
        const pending = this.pendingBindings.get(parsed.requestId);
        if (pending) {
          this.pendingBindings.delete(parsed.requestId);
          clearTimeout(pending.timer);
          pending.resolve(parsed);
          return;
        }
      }

      this.events.emit("bindingCalled", name, payload);
    }

    if (method === "Runtime.consoleAPICalled") {
      this.events.emit("consoleAPICalled", {
        type: (params.type as string) ?? "log",
        args: (params.args as ConsoleCallArg[]) ?? [],
        timestamp: (params.timestamp as number) ?? Date.now(),
        stackTrace: params.stackTrace as Record<string, unknown> | undefined,
      });
    }

    if (method === "Debugger.paused") {
      /**
       * Kept raw and resolved on demand. A provider replaying this to a client
       * that attached mid-stop delivers it before `Debugger.enable` has
       * re-announced the scripts, so resolving now would find an empty map and
       * lose the location. By the time anyone asks, they have arrived.
       */
      this.paused = {
        callFrames: params.callFrames,
        reason: (params.reason as string) ?? "unknown",
      };

      this.events.emit("paused", params);
    }

    if (method === "Debugger.resumed") {
      this.paused = undefined;
      this.events.emit("resumed");
    }

    this.events.emit("event", method, params, msg.sessionId as string | undefined);
  }

  private trackDomain(method: string): void {
    const dotIdx = method.indexOf(".");
    if (dotIdx < 0) return;
    const domain = method.slice(0, dotIdx);
    const action = method.slice(dotIdx + 1);
    if (action === "enable") {
      this.enabledDomains.add(domain);
      this.events.emit("domainEnabled", domain);
    } else if (action === "disable") {
      this.enabledDomains.delete(domain);
    }
  }

  private cleanup(): void {
    // Pause state belongs to the connection that observed it. A still-stopped
    // runtime re-announces itself on reconnect, so keeping the old value could
    // only make a resumed one look stuck.
    this.paused = undefined;

    // A request rejected here was already delivered and may have taken effect —
    // callers must not blindly retry side-effectful sends.
    const connectionClosed = () =>
      new FailureError("CDP connection closed", {
        error_code: FAILURE_CODES.DEBUGGER_CDP_CONNECTION_CLOSED,
        failure_stage: "debugger_cdp_lifecycle",
        failure_area: "tool_server",
        error_kind: "network",
      });
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(connectionClosed());
    }
    this.pending.clear();

    for (const [, binding] of this.pendingBindings) {
      clearTimeout(binding.timer);
      binding.reject(connectionClosed());
    }
    this.pendingBindings.clear();

    this.scripts.clear();
    this.enabledDomains.clear();
    this.ws = null;
  }
}
