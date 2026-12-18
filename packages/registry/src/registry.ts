import { TypedEventEmitter } from "./event-emitter";
import {
  ServiceState,
  isLiveServiceState,
  ServiceNode,
  ServiceSnapshot,
  ServiceInstance,
  ServiceBlueprint,
  ToolDefinition,
  ToolRecord,
  RegistryEvents,
  URN,
  InvokeToolOptions,
  ToolContext,
} from "./types";
import { ArtifactStore } from "./artifacts";
import {
  ServiceNotFoundError,
  ServiceInitializationError,
  ToolNotFoundError,
  ToolExecutionError,
  FailureError,
  getFailureSignal,
  getFailureSignalOrFallback,
  isCallerDeadlineReason,
  withFailureSignal,
} from "./errors";
import { FAILURE_CODES } from "./failure-codes";
import { canonicalToolArgs, ToolParamAliasError, toolParamAliases } from "./tool-ids";
import { parseURN } from "./urn";
import { zodObjectToJsonSchema } from "./zod-to-json-schema";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { z } from "zod";

type ZodIssue = z.core.$ZodIssue;

/**
 * URNs resolved during a tool invocation, so
 * {@linkcode Registry._recoverFailedServices} sees the services a tool
 * resolved itself as well as the ones it declared. Per-invocation, so
 * concurrent calls cannot dispose each other's services.
 */
const resolvedDuringInvocation = new AsyncLocalStorage<Set<URN>>();

/**
 * The use sets of the running tool call and of every call that dispatched it
 * (run-sequence, flow steps), so a device a step used stays in use until the
 * outermost call ends.
 */
const usedByCallChain = new AsyncLocalStorage<readonly Set<URN>[]>();

export class Registry {
  private services = new Map<string, ServiceNode>();
  private blueprints = new Map<string, ServiceBlueprint>();
  private tools = new Map<string, ToolRecord>();
  /**
   * Teardowns of services that ended themselves without a fault, for example
   * after an idle window. A resolve that arrives during one waits for it and starts the
   * service again, unless `dispose` or `disposeService` is running.
   */
  private selfReleases = new Map<URN, Promise<void>>();
  private disposeCalls = 0;
  private disposingUrns = new Set<URN>();
  /** Alias → the id of the tool that declares it in `aliases`. */
  private toolAliases = new Map<string, string>();
  /**
   * Epoch ms a tool call last used each live service. Background and dependency
   * resolves don't count, and the entry goes when the service stops being live.
   */
  private lastUsedAt = new Map<URN, number>();
  /** The services each in-flight tool call, or a call it dispatched, has resolved so far. */
  private inFlightCalls = new Set<ReadonlySet<URN>>();
  /**
   * Injected so the registry needs no dependency on the flag store; the
   * tool-server wires the real check. The default enables every flag, so a
   * plain `new Registry()` (tests, non-flag deployments) gates nothing.
   */
  private readonly isFlagEnabled: (flag: string) => boolean;
  /**
   * Host files produced by tools, served by the tool-server's `/artifacts/:id`
   * route. Owned per registry rather than as a module singleton, so the tool
   * path and the HTTP route see the same store.
   */
  public readonly artifacts = new ArtifactStore();
  public readonly events = new TypedEventEmitter<RegistryEvents>();

  constructor(options: { isFlagEnabled?: (flag: string) => boolean } = {}) {
    this.isFlagEnabled = options.isFlagEnabled ?? (() => true);
  }

  registerBlueprint<T, C>(blueprint: ServiceBlueprint<T, C>): void {
    const { namespace } = blueprint;
    if (this.blueprints.has(namespace)) {
      throw new Error(`Blueprint namespace "${namespace}" already registered`);
    }
    this.blueprints.set(namespace, blueprint as ServiceBlueprint);
  }

  getBlueprint(namespace: string): ServiceBlueprint | undefined {
    return this.blueprints.get(namespace);
  }

  /** The tool with this id, or the one that declares it as an alias. */
  getTool(id: string): ToolDefinition | undefined {
    return this.tools.get(this.toolAliases.get(id) ?? id)?.definition;
  }

  /**
   * Resolve a service by URN, JIT-instantiating from its blueprint on first use.
   * `options` reach the blueprint factory only on that first instantiation.
   */
  resolveService<T = unknown>(urn: URN, options?: Record<string, unknown>): Promise<T> {
    /**
     * Most tools declare nothing in `services()` and resolve here instead. One
     * of those can be holding just as dead a handle as a declared one.
     */
    resolvedDuringInvocation.getStore()?.add(urn);
    for (const used of usedByCallChain.getStore() ?? []) used.add(urn);
    return this._resolve<T>(urn, [], options);
  }

  registerTool<TParams = void, TResult = unknown>(
    definition: ToolDefinition<TParams, TResult>
  ): void {
    for (const id of [definition.id, ...(definition.aliases ?? [])]) {
      if (this.tools.has(id) || this.toolAliases.has(id)) {
        throw new Error(`Tool "${id}" already registered`);
      }
    }
    // Refuse unknown top-level params, unless the schema sets its own catchall
    // (`.passthrough()`, `.catchall()`).
    const advertised = definition.zodSchema;
    if (definition.zodSchema && definition.zodSchema.def.catchall === undefined) {
      definition.zodSchema = definition.zodSchema.strict();
    }
    if (definition.zodSchema && !definition.inputSchema) {
      // A tool that still takes former param names (renamed before validation)
      // advertises the open schema: the strict one would make a client that
      // validates before sending refuse a former name the tool-server accepts.
      const keepsFormerNames = Object.keys(toolParamAliases(definition.id)).length > 0;
      definition.inputSchema = zodObjectToJsonSchema(
        keepsFormerNames && advertised ? advertised : definition.zodSchema
      );
    }
    this.tools.set(definition.id, { definition });
    for (const alias of definition.aliases ?? []) this.toolAliases.set(alias, definition.id);
    this.events.emit("toolRegistered", definition.id);
  }

  async invokeTool<TResult = unknown>(
    id: string,
    params?: unknown,
    options?: InvokeToolOptions
  ): Promise<TResult> {
    const record = this.tools.get(this.toolAliases.get(id) ?? id);
    if (!record) throw new ToolNotFoundError(id);

    const { definition } = record;
    // Events carry the tool's own id; `calledAs` keeps the alias the caller used.
    const toolId = definition.id;
    const calledAs = id === toolId ? undefined : id;

    // Gated on every dispatch path, not just the HTTP edge: a disabled tool
    // reads as "not found" (mirroring the HTTP 404) so a flow can't smuggle an
    // invocation of it through the registry.
    if (definition.featureFlag && !this.isFlagEnabled(definition.featureFlag)) {
      throw new ToolNotFoundError(id);
    }

    const startTime = performance.now();
    const toolInvocationId = options?.toolInvocationId ?? randomUUID();
    let effectiveParams = params;

    const startedMsg = formatInteractionMessage(
      () => definition.interaction?.startedMsg?.({ params: effectiveParams }),
      `Tool ${toolId} was invoked.`
    );
    this.events.emit("toolInvoked", toolId, toolInvocationId, startedMsg, calledAs);

    try {
      // Validated here, not just at the HTTP layer: internal callers
      // (flow-execute, flow-add-step, run-sequence) would otherwise reach
      // `execute` with raw args, letting a flow YAML smuggle a string into a
      // `z.number()` port or shell metacharacters past a tool's regex.
      // `params ?? {}` mirrors express.json's {} for an empty body.
      try {
        params = canonicalToolArgs(toolId, params);
      } catch (err) {
        if (!(err instanceof ToolParamAliasError)) throw err;
        throw new FailureError(`Invalid params for tool "${toolId}": ${err.message}`, {
          error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
          failure_stage: "tool_params_parse",
          failure_area: "registry",
          error_kind: "validation",
        });
      }
      effectiveParams = params;
      if (definition.zodSchema) {
        const parsed = definition.zodSchema.safeParse(params ?? {});
        if (!parsed.success) {
          throw new FailureError(
            `Invalid params for tool "${toolId}": ${describeParamIssues(parsed.error, params)}`,
            {
              error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
              failure_stage: "tool_params_parse",
              failure_area: "registry",
              error_kind: "validation",
            }
          );
        }
        effectiveParams = parsed.data;
      }

      // Computed up front because the URNs are needed to know which services to
      // recover if the tool fails against a dead-but-cached instance.
      const aliasToRef = definition.services(effectiveParams);
      const refs = Object.entries(aliasToRef).map(([alias, ref]) => ({
        alias,
        urn: typeof ref === "string" ? ref : ref.urn,
        options: typeof ref === "string" ? undefined : ref.options,
      }));

      // `toolInvocationId` falls back to the id minted above, so events a tool
      // emits keyed on it join the toolInvoked/toolCompleted pair on every
      // dispatch path, not only attributed HTTP requests. `artifacts` lets any
      // tool register host files without declaring a per-tool service.
      const ctx: ToolContext = { ...options, toolInvocationId, artifacts: this.artifacts };

      let lazilyResolved = new Set<URN>();
      // Shared by the retry, so a service stays in use while it is disposed for it.
      const used = new Set<URN>();

      const runOnce = async (): Promise<TResult> => {
        const resolved = new Set<URN>();
        lazilyResolved = resolved;

        return usedByCallChain.run([used, ...(usedByCallChain.getStore() ?? [])], () =>
          resolvedDuringInvocation.run(resolved, async () => {
            const resolvedServices: Record<string, unknown> = {};
            for (const { alias, urn, options: resolveOptions } of refs) {
              resolvedServices[alias] = await this.resolveService(urn, resolveOptions);
            }
            return definition.execute(resolvedServices, effectiveParams, ctx) as Promise<TResult>;
          })
        );
      };

      let result: TResult;
      this.inFlightCalls.add(used);
      try {
        try {
          result = await runOnce();
        } catch (execError) {
          // Self-heal a cached-but-dead service: dispose the services that call
          // this error recoverable — the ones the tool declared and the ones it
          // resolved itself — and retry against fresh ones. Bounded to a single
          // retry so a genuinely broken service can't spin.
          const candidates = [...refs, ...[...lazilyResolved].map((urn) => ({ urn }))];
          const recovered = await this._recoverFailedServices(candidates, execError);
          if (!recovered) throw execError;
          result = await runOnce();
        }
      } finally {
        this.inFlightCalls.delete(used);
        const now = Date.now();
        for (const urn of used) {
          const node = this.services.get(urn);
          if (node && isLiveServiceState(node.state)) this.lastUsedAt.set(urn, now);
        }
      }

      const duration = performance.now() - startTime;
      const completedMsg = formatInteractionMessage(
        () =>
          definition.interaction?.completedMsg?.({
            params: effectiveParams,
            result,
          }),
        `Tool ${toolId} completed in ${duration.toFixed(2)} ms.`
      );
      this.events.emit("toolCompleted", toolId, toolInvocationId, duration, completedMsg, calledAs);
      return result as TResult;
    } catch (error) {
      const originalMsg = error instanceof Error ? error.message : String(error);

      const wrappedError =
        error instanceof ServiceInitializationError || error instanceof ServiceNotFoundError
          ? new ToolExecutionError(toolId, `Service dependency failed: ${originalMsg}`, {
              cause: error,
            })
          : new ToolExecutionError(toolId, originalMsg, {
              cause: error instanceof Error ? error : new Error(String(error)),
            });
      // A failure the caller's abort caused (an AbortError, or one carrying the
      // abort's reason) is a cancel. When the caller hung up at the deadline it
      // declared, it keeps the class the tool gave it, or else is a timeout.
      const signal = options?.signal;
      if (
        signal?.aborted &&
        ((error instanceof Error && error.name === "AbortError") || hasCause(error, signal.reason))
      ) {
        if (!isCallerDeadlineReason(signal.reason)) {
          withFailureSignal(wrappedError, CANCELLED_SIGNAL);
        } else if (!getFailureSignal(error)) {
          withFailureSignal(wrappedError, TIMED_OUT_SIGNAL);
        }
      }
      const failureSignal = getFailureSignalOrFallback(wrappedError);
      const failedMsg = formatInteractionMessage(
        () =>
          definition.interaction?.failedMsg?.({
            params: effectiveParams,
            error: wrappedError,
            failureSignal,
          }),
        `Tool ${toolId} failed.`
      );

      this.events.emit(
        "toolFailed",
        toolId,
        toolInvocationId,
        wrappedError,
        performance.now() - startTime,
        failedMsg,
        calledAs
      );
      throw wrappedError;
    }
  }

  getServiceState(urn: URN): ServiceState {
    const node = this.services.get(urn);
    if (!node) throw new ServiceNotFoundError(urn);
    return node.state;
  }

  getSnapshot(): {
    services: Map<string, ServiceSnapshot>;
    namespaces: string[];
    tools: string[];
  } {
    const now = Date.now();
    const inUse = new Set<URN>();
    for (const call of this.inFlightCalls) for (const urn of call) inUse.add(urn);
    const services = new Map<string, ServiceSnapshot>();
    for (const [urn, node] of this.services) {
      const busy = inUse.has(urn);
      const lastUsedAt = busy ? now : this.lastUsedAt.get(urn);
      services.set(urn, {
        state: node.state,
        dependents: [...node.dependents],
        ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
        ...(busy ? { busy: true as const } : {}),
      });
    }
    return {
      services,
      namespaces: [...this.blueprints.keys()],
      tools: [...this.tools.keys()],
    };
  }

  /**
   * Dispose every service in `refs` whose blueprint calls `error` recoverable, so
   * the next `resolveService` re-creates it; returns whether anything was
   * disposed, i.e. whether retrying the tool is worthwhile. Only RUNNING nodes
   * qualify — one that already errored or tore down needs no recovery.
   */
  private async _recoverFailedServices(
    refs: ReadonlyArray<{ urn: URN }>,
    error: unknown
  ): Promise<boolean> {
    let recoveredAny = false;
    for (const { urn } of refs) {
      const node = this.services.get(urn);
      if (!node || node.state !== ServiceState.RUNNING) continue;
      if (node.blueprint.recoverable?.(error) !== true) continue;
      try {
        await this.disposeService(urn);
        recoveredAny = true;
      } catch {
        /* best-effort: if teardown fails, fall through and surface the original error */
      }
    }
    return recoveredAny;
  }

  /** Tear down a service and its dependents; it returns to IDLE and can be re-resolved. */
  async disposeService(urn: URN): Promise<void> {
    const node = this.services.get(urn);
    if (!node) throw new ServiceNotFoundError(urn);
    const selfRelease = this.selfReleases.get(urn);
    if (!selfRelease) return this._teardown(urn);
    this.disposingUrns.add(urn);
    try {
      await selfRelease;
      await this._teardown(urn);
    } finally {
      this.disposingUrns.delete(urn);
    }
  }

  async dispose(): Promise<void> {
    this.disposeCalls++;
    try {
      for (const [urn, node] of this.services) {
        const selfRelease = this.selfReleases.get(urn);
        if (selfRelease) await selfRelease;
        if (node.state === ServiceState.RUNNING || node.state === ServiceState.STARTING) {
          await this._teardown(urn);
        }
      }
    } finally {
      this.disposeCalls--;
    }
  }

  private _resolve<T>(
    urn: URN,
    resolutionPath: string[],
    options?: Record<string, unknown>
  ): Promise<T> {
    let node = this.services.get(urn);
    if (!node) {
      let parsed: { namespace: string; payload: string };
      try {
        parsed = parseURN(urn);
      } catch {
        return Promise.reject(new ServiceNotFoundError(urn));
      }
      const blueprint = this.blueprints.get(parsed.namespace);
      if (!blueprint) {
        return Promise.reject(new ServiceNotFoundError(urn));
      }
      node = {
        urn,
        blueprint: blueprint as ServiceBlueprint<unknown, unknown>,
        state: ServiceState.IDLE,
        instance: null,
        initAbort: null,
        initPromise: null,
        dependents: new Set(),
      };
      this.services.set(urn, node);
    }

    if (resolutionPath.includes(urn)) {
      return Promise.reject(
        new ServiceInitializationError(
          urn,
          `Circular dependency: ${[...resolutionPath, urn].join(" -> ")}`
        )
      );
    }

    const selfRelease = this.selfReleases.get(urn);
    if (selfRelease) {
      if (this._disposing(urn)) return Promise.reject(serviceTerminatingError(urn));
      return selfRelease.then(() => this._resolveAfterSelfRelease<T>(urn, resolutionPath, options));
    }

    if (node.state === ServiceState.TERMINATING) {
      return Promise.reject(serviceTerminatingError(urn));
    }

    if (node.state === ServiceState.RUNNING && node.instance) {
      return Promise.resolve(node.instance.api as T);
    }

    if (node.state === ServiceState.STARTING && node.initPromise) {
      return node.initPromise as Promise<T>;
    }

    this._transition(node, ServiceState.STARTING);
    const initAbort = new AbortController();
    node.initAbort = initAbort;

    const initPromise = this._initialize<T>(
      node,
      [...resolutionPath, urn],
      initAbort.signal,
      options
    );

    node.initPromise = initPromise;
    return initPromise;
  }

  private async _initialize<T>(
    node: ServiceNode,
    resolutionPath: string[],
    signal: AbortSignal,
    options?: Record<string, unknown>
  ): Promise<T> {
    const { urn, blueprint } = node;
    const { payload } = parseURN(urn);
    try {
      const resolvedDeps: Record<string, unknown> = {};
      const depRecord = blueprint.getDependencies ? blueprint.getDependencies(payload) : {};
      for (const [alias, depUrn] of Object.entries(depRecord)) {
        resolvedDeps[alias] = await this._resolve(depUrn, resolutionPath);
        const depNode = this.services.get(depUrn)!;
        depNode.dependents.add(urn);
      }

      /**
       * Torn down while a dependency resolved, so the factory is not called.
       * A factory that awaits before it subscribes to `abort` must still check
       * `signal.aborted` once it does.
       */
      if (signal.aborted) {
        throw new ServiceInitializationError(urn, "Service was terminated during initialization", {
          cause: terminatingSignalCause("Service was terminated during initialization"),
        });
      }

      const instance = await blueprint.factory(resolvedDeps, payload, options, signal);

      if (!signal.aborted) node.initAbort = null;

      // Terminated while the factory was awaited: discard the fresh instance.
      if (node.state !== ServiceState.STARTING) {
        try {
          await instance.dispose();
        } catch {
          /* ignore */
        }
        node.initPromise = null;
        throw new ServiceInitializationError(urn, "Service was terminated during initialization", {
          cause: terminatingSignalCause("Service was terminated during initialization"),
        });
      }

      this._transition(node, ServiceState.RUNNING);
      node.instance = instance as ServiceInstance;

      instance.events.on("terminated", (error?: Error) => {
        const selfRelease = !error && node.state === ServiceState.RUNNING;
        const teardown = this._teardown(urn, error);
        if (selfRelease) this._trackSelfRelease(urn, teardown);
      });

      return instance.api as T;
    } catch (error) {
      /**
       * Torn down while the factory ran, so the factory most likely gave up
       * because `signal` told it to. The teardown already owns the node's
       * state, so report the teardown rather than the factory's own error.
       */
      if (signal.aborted) {
        throw new ServiceInitializationError(urn, "Service was terminated during initialization", {
          cause: terminatingSignalCause("Service was terminated during initialization"),
        });
      }

      node.initAbort = null;

      const cause = error instanceof Error ? error : new Error(String(error));
      this._transition(node, ServiceState.ERROR, cause);
      node.initPromise = null;

      if (error instanceof ServiceInitializationError) {
        throw error;
      }
      throw new ServiceInitializationError(urn, cause.message, { cause });
    }
  }

  private _resolveAfterSelfRelease<T>(
    urn: URN,
    resolutionPath: string[],
    options?: Record<string, unknown>
  ): Promise<T> {
    if (this._disposing(urn)) return Promise.reject(serviceTerminatingError(urn));
    return this._resolve<T>(urn, resolutionPath, options);
  }

  private _disposing(urn: URN): boolean {
    return this.disposeCalls > 0 || this.disposingUrns.has(urn);
  }

  private _trackSelfRelease(urn: URN, teardown: Promise<void>): void {
    this.selfReleases.set(urn, teardown);
    const forget = () => this.selfReleases.delete(urn);
    void teardown.then(forget, forget);
  }

  private _transition(node: ServiceNode, to: ServiceState, cause?: Error): void {
    const from = node.state;
    node.state = to;
    if (!isLiveServiceState(to)) this.lastUsedAt.delete(node.urn);
    this.events.emit("serviceStateChange", node.urn, from, to);
    if (to === ServiceState.ERROR) {
      const err = cause
        ? new Error(`Service "${node.urn}" entered ERROR state: ${cause.message}`, { cause })
        : new Error(`Service "${node.urn}" entered ERROR state`);
      this.events.emit("serviceError", node.urn, err);
    }
  }

  private async _teardown(urn: string, cause?: Error): Promise<void> {
    const node = this.services.get(urn);
    if (!node || node.state === ServiceState.IDLE || node.state === ServiceState.TERMINATING)
      return;

    this._transition(node, ServiceState.TERMINATING);

    node.initAbort?.abort();
    node.initAbort = null;

    for (const depUrn of [...node.dependents]) {
      await this._teardown(depUrn, cause);
    }

    if (node.instance) {
      node.instance.events.removeAllListeners();
      try {
        await node.instance.dispose();
      } catch {
        /* ignore */
      }
    }

    const { payload } = parseURN(urn);
    const depUrns = node.blueprint.getDependencies
      ? Object.values(node.blueprint.getDependencies(payload))
      : [];
    for (const depUrn of depUrns) {
      this.services.get(depUrn)?.dependents.delete(urn);
    }

    node.instance = null;
    node.initPromise = null;
    node.dependents.clear();
    this._transition(node, cause ? ServiceState.ERROR : ServiceState.IDLE, cause);
  }
}

function hasCause(error: unknown, cause: unknown): boolean {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 16; depth++) {
    if (current === cause) return true;
    current = current.cause;
  }
  return false;
}

const CANCELLED_SIGNAL = {
  error_code: FAILURE_CODES.REGISTRY_TOOL_CALL_CANCELLED,
  failure_stage: "registry_tool_cancelled",
  failure_area: "registry",
  error_kind: "cancelled",
} as const;

const TIMED_OUT_SIGNAL = {
  error_code: FAILURE_CODES.REGISTRY_TOOL_CALL_TIMED_OUT,
  failure_stage: "registry_tool_timed_out",
  failure_area: "registry",
  error_kind: "timeout",
} as const;

/**
 * Cause for the ServiceInitializationErrors raised when a resolve races an
 * in-flight teardown. Without it they fall back to the catch-all
 * REGISTRY_SERVICE_INITIALIZATION_FAILED signal, hiding this transient window
 * from telemetry and from callers that classify by code.
 */
function terminatingSignalCause(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.REGISTRY_SERVICE_TERMINATING,
    failure_stage: "registry_service_terminating",
    failure_area: "registry",
    error_kind: "unknown",
  });
}

function serviceTerminatingError(urn: URN): ServiceInitializationError {
  return new ServiceInitializationError(urn, "Service is currently terminating", {
    cause: terminatingSignalCause("Service is currently terminating"),
  });
}

function valueAtPath(root: unknown, path: readonly PropertyKey[]): unknown {
  let current: unknown = root;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    // Own-property only: an omitted field named `toString` or `constructor`
    // must read as absent, not as the inherited prototype member.
    if (!Object.hasOwn(current as object, key)) return undefined;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current;
}

/**
 * Whether `issue` is about a field `params` left out. Decided from the input:
 * Zod reports an omitted enum as `invalid_value` and an omitted string as
 * `invalid_type`, as if a bad value had been sent. A `custom` issue never
 * counts: it states its own rule.
 */
export function isOmittedParamIssue(issue: ZodIssue, params: unknown): boolean {
  return issue.code !== "custom" && valueAtPath(params, issue.path) === undefined;
}

/**
 * Cap on the branch reasons a union's message enumerates. A union branch that
 * is an array yields one issue per element, so the count follows the caller's
 * input, not the schema.
 */
const MAX_UNION_ALTERNATIVES = 12;

export function describeParamIssues(
  error: { issues: readonly ZodIssue[] },
  params: unknown
): string {
  // Key names only, never values: this string reaches logs, telemetry and the
  // agent transcript, and params can carry a secret. Array indices say nothing.
  const allKeys =
    params !== null && typeof params === "object" && !Array.isArray(params)
      ? Object.keys(params as object)
      : [];
  const supplied = allKeys.slice(0, 24);
  const truncated = allKeys.length > supplied.length;
  const parts = error.issues.map((issue) => {
    const at = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    if (issue.code === "custom") {
      return issue.path.length > 0 ? `\`${at}\`: ${issue.message}` : issue.message;
    }
    if (isOmittedParamIssue(issue, params)) {
      const expected = (issue as { expected?: unknown }).expected;
      const kind = typeof expected === "string" ? ` (${expected})` : "";
      return `\`${at}\` is required${kind} and was not provided`;
    }
    if (issue.code === "unrecognized_keys") {
      const keys = (issue as { keys?: readonly string[] }).keys ?? [];
      const at = issue.path.length > 0 ? `${issue.path.join(".")}.` : "";
      return `unknown parameter${keys.length === 1 ? "" : "s"} ${keys.map((k) => `\`${at}${k}\``).join(", ")}`;
    }
    // A union's own message is the bare "Invalid input"; the actionable text
    // (`tv-remote`'s `button` enumerates 16 legal values) sits in the
    // per-branch issue arrays, which the fallback never reads.
    if (issue.code === "invalid_union") {
      const branches = (issue as { errors?: readonly (readonly ZodIssue[])[] }).errors ?? [];
      const alternatives: string[] = [];
      const seen = new Set<string>();
      let moreAlternatives = false;
      for (const branch of branches) {
        for (const inner of branch) {
          // Inner paths are relative to the union's own path; a bare tail
          // would read as a top-level key.
          const innerAt = inner.path.length > 0 ? `${at}.${inner.path.join(".")}: ` : "";
          const text = `${innerAt}${inner.message}`;
          if (seen.has(text)) continue;
          if (alternatives.length >= MAX_UNION_ALTERNATIVES) {
            moreAlternatives = true;
            break;
          }
          seen.add(text);
          alternatives.push(text);
        }
        if (moreAlternatives) break;
      }
      if (alternatives.length > 0) {
        return `\`${at}\`: ${alternatives.join("; or ")}${moreAlternatives ? "; or …" : ""}`;
      }
    }
    return `\`${at}\`: ${issue.message}`;
  });
  const sent =
    supplied.length > 0
      ? ` You sent: ${supplied.map((k) => `\`${k}\``).join(", ")}${truncated ? ", …" : ""}.`
      : "";
  // Guard the empty-issues case so the body never starts with a bare ".", and
  // trim a part's own trailing period: a custom message survives verbatim, so
  // one ending in a period rendered "…yaml.. You sent: …".
  const body = parts.length > 0 ? `${parts.map((p) => p.replace(/\.$/, "")).join("; ")}.` : "";
  return `${body}${sent}`.trim() || "invalid parameters";
}

function formatInteractionMessage(format: () => string | undefined, fallback: string): string {
  try {
    return format() ?? fallback;
  } catch {
    return fallback;
  }
}
