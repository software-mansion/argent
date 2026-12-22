import { FAILURE_CODES, type FailureCode } from "./failure-codes";

export const FAILURE_AREAS = ["cli", "http", "registry", "tool_server", "installer"] as const;

export type FailureArea = (typeof FAILURE_AREAS)[number];

export const FAILURE_KINDS = [
  "validation",
  "not_found",
  "dependency_missing",
  "unsupported",
  "not_implemented",
  "timeout",
  "network",
  "subprocess",
  "crash",
  "cancelled",
  "unknown",
] as const;

export type FailureKind = (typeof FAILURE_KINDS)[number];

export const FAILURE_COMMANDS = [
  "adb",
  "emulator",
  "vega",
  // The Vega SDK's adb-protocol client, used when `adb` is not installed.
  "vda",
  "hdc",
  "deveco_emulator",
  "xcrun_simctl",
  // The `sim-remote` CLI, which stands in for simctl (and more) against a
  // remote simulator.
  "sim_remote",
  "xctrace",
  "native_devtools",
  "android_devtools",
  "ax_service",
  "simulator_server",
  "ffmpeg",
  "afconvert",
  "cdp",
  "electron",
  "npm",
  "npx",
  "unknown",
  "devicectl",
  "xcodebuild",
  "swiftc",
  // The host-side helper that captures a cabled iPhone's screen.
  "ios_screen_stream",
  // `xcrun xcresulttool`, which reads an XCTest result bundle.
  "xcresulttool",
  // The host helper that starts a simulator app with a URL.
  "sim_launcher",
] as const;

export type FailureCommand = (typeof FAILURE_COMMANDS)[number];

export const FAILURE_SIGNAL_NAMES = [
  "SIGABRT",
  "SIGHUP",
  "SIGINT",
  "SIGKILL",
  "SIGQUIT",
  "SIGTERM",
] as const;

export type FailureSignalName = (typeof FAILURE_SIGNAL_NAMES)[number];

export const FAILURE_SPAWN_CODES = ["EACCES", "ENOENT", "EPERM", "ETIMEDOUT"] as const;

export type FailureSpawnCode = (typeof FAILURE_SPAWN_CODES)[number];

export const NETWORK_FAILURES = [
  "timeout",
  "connection_refused",
  "connection_reset",
  "invalid_response",
  "other",
] as const;

export type NetworkFailure = (typeof NETWORK_FAILURES)[number];

export interface FailureSignal {
  /** Static code; never derive it from an Error message. */
  error_code: FailureCode;
  /** Static source-location hint, e.g. `http_zod_validation`. */
  failure_stage: string;
  failure_area: FailureArea;
  error_kind: FailureKind;
  /** Coarse command category; never a command line or argv. */
  failure_command?: FailureCommand;
  /** Process exit code; kept only when it is an integer in 0-255. */
  failure_exit_code?: number;
  failure_signal?: FailureSignalName;
  failure_spawn_code?: FailureSpawnCode;
  /** Coarse network failure class; never a URL, host, or port. */
  network_failure?: NetworkFailure;
}

const FAILURE_SIGNAL = Symbol("argent.failure_signal");

const FALLBACK_SIGNAL: FailureSignal = {
  error_code: FAILURE_CODES.ARGENT_UNCLASSIFIED_FAILURE,
  failure_stage: "unclassified",
  failure_area: "registry",
  error_kind: "unknown",
};

export class FailureError extends Error {
  constructor(message: string, signal: FailureSignal, options?: { cause?: Error }) {
    super(message, options);
    this.name = "FailureError";
    withFailureSignal(this, signal);
  }
}

export function failureSignal(
  error_code: FailureCode,
  failure_stage: string,
  failure_area: FailureArea,
  error_kind: FailureKind
): FailureSignal {
  return { error_code, failure_stage, failure_area, error_kind };
}

export function withFailureSignal<T extends Error>(error: T, signal: FailureSignal): T {
  Object.defineProperty(error, FAILURE_SIGNAL, {
    value: signal,
    enumerable: false,
    configurable: true,
  });
  return error;
}

export function getFailureSignal(error: unknown): FailureSignal | null {
  // Breadth-first so the outermost signal wins; also descends into
  // AggregateError.errors. `seen` guards against cyclic `.cause`/`.errors`.
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  for (let visited = 0; visited < 16 && queue.length > 0; visited++) {
    const current = queue.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    const signal = (current as Error & { [FAILURE_SIGNAL]?: FailureSignal })[FAILURE_SIGNAL];
    if (signal) return signal;
    if (current.cause !== undefined) queue.push(current.cause);
    if (current instanceof AggregateError) {
      for (const aggregated of current.errors) queue.push(aggregated);
    }
  }
  return null;
}

export function getFailureSignalOrFallback(
  error: unknown,
  fallback: FailureSignal = FALLBACK_SIGNAL
): FailureSignal {
  return getFailureSignal(error) ?? fallback;
}

export function wrapFailure(
  error: unknown,
  fallback: FailureSignal,
  message?: string
): FailureError {
  const cause = error instanceof Error ? error : new Error(String(error));
  return new FailureError(message ?? cause.message, getFailureSignalOrFallback(cause, fallback), {
    cause,
  });
}

// Symbol.for, so a second copy of this module still reads the mark.
const CALLER_DEADLINE = Symbol.for("argent.caller_deadline");

/**
 * The abort reason of a call whose caller hung up at the deadline it declared
 * in `CALLER_DEADLINE_HEADER`. Tools match an abort by the AbortError name and
 * the "aborted" in its message, so both stay; the registry reads the mark to
 * class the failure as a timeout.
 */
export function callerDeadlineReason(): DOMException {
  const reason = new DOMException(
    "This operation was aborted at the caller's deadline",
    "AbortError"
  );
  Object.defineProperty(reason, CALLER_DEADLINE, { value: true });
  return reason;
}

export function isCallerDeadlineReason(reason: unknown): boolean {
  return reason instanceof DOMException && CALLER_DEADLINE in reason;
}

const FAILURE_SIGNAL_NAME_SET = new Set<FailureSignalName>(FAILURE_SIGNAL_NAMES);

const FAILURE_SPAWN_CODE_SET = new Set<FailureSpawnCode>(FAILURE_SPAWN_CODES);

export function subprocessFailureMetadata(
  error: unknown,
  failure_command: FailureCommand
): Pick<
  FailureSignal,
  "failure_command" | "failure_exit_code" | "failure_signal" | "failure_spawn_code"
> {
  const metadata: Pick<
    FailureSignal,
    "failure_command" | "failure_exit_code" | "failure_signal" | "failure_spawn_code"
  > = { failure_command };
  const err = error as {
    code?: string | number | null;
    // execFileSync reports the exit code here; execFile in `code`.
    status?: number | null;
    signal?: string | null;
  };
  if (typeof err.code === "string") {
    // A string code wins over `status`: an execFileSync timeout whose child
    // traps SIGTERM carries both ETIMEDOUT and the child's exit status.
    if (FAILURE_SPAWN_CODE_SET.has(err.code as FailureSpawnCode)) {
      metadata.failure_spawn_code = err.code as FailureSpawnCode;
    }
  } else {
    const exitCode = typeof err.code === "number" ? err.code : err.status;
    if (
      typeof exitCode === "number" &&
      Number.isInteger(exitCode) &&
      exitCode >= 0 &&
      exitCode <= 255
    ) {
      metadata.failure_exit_code = exitCode;
    }
  }
  if (
    typeof err.signal === "string" &&
    FAILURE_SIGNAL_NAME_SET.has(err.signal as FailureSignalName)
  ) {
    metadata.failure_signal = err.signal as FailureSignalName;
  }
  return metadata;
}

export class ServiceNotFoundError extends Error {
  constructor(serviceId: string) {
    super(`Service "${serviceId}" not found`);
    this.name = "ServiceNotFoundError";
    withFailureSignal(this, {
      error_code: FAILURE_CODES.REGISTRY_SERVICE_NOT_FOUND,
      failure_stage: "registry_resolve_service",
      failure_area: "registry",
      error_kind: "not_found",
    });
  }
}

export class ServiceInitializationError extends Error {
  constructor(serviceId: string, message: string, options?: { cause?: Error }) {
    super(`[${serviceId}] ${message}`, options);
    this.name = "ServiceInitializationError";
    withFailureSignal(
      this,
      getFailureSignalOrFallback(options?.cause, {
        error_code: FAILURE_CODES.REGISTRY_SERVICE_INITIALIZATION_FAILED,
        failure_stage: "registry_initialize_service",
        failure_area: "registry",
        error_kind: "unknown",
      })
    );
  }
}

export class ToolNotFoundError extends Error {
  public readonly toolId: string;
  constructor(toolId: string) {
    super(`Tool "${toolId}" not found`);
    this.name = "ToolNotFoundError";
    this.toolId = toolId;
    withFailureSignal(this, {
      error_code: FAILURE_CODES.REGISTRY_TOOL_NOT_FOUND,
      failure_stage: "registry_lookup_tool",
      failure_area: "registry",
      error_kind: "not_found",
    });
  }
}

export class ToolExecutionError extends Error {
  constructor(toolId: string, message: string, options?: { cause?: Error }) {
    super(`[Tool:${toolId}] ${message}`, options);
    this.name = "ToolExecutionError";
    withFailureSignal(
      this,
      getFailureSignalOrFallback(options?.cause, {
        error_code: FAILURE_CODES.REGISTRY_TOOL_EXECUTION_FAILED,
        failure_stage: "registry_execute_tool",
        failure_area: "registry",
        error_kind: "unknown",
      })
    );
  }
}
