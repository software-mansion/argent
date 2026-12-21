import {
  FAILURE_CODES,
  ServiceState,
  getFailureSignal,
  type Registry,
  type ToolContext,
} from "@argent/registry";
import {
  track,
  type DebuggerNotConnectedReason,
  type DebuggerToolOutcome,
} from "@argent/telemetry";
import { CHROMIUM_ID_PREFIX, MACOS_APP_ID_PREFIX } from "../../utils/device-info";
import { classifyDeviceForTelemetry } from "../../utils/telemetry-platform";
import { canonicalDeviceId } from "../../utils/debugger/device-alias";
import { metroPort } from "../../utils/debugger/metro-port";
import { isWaitingForApp, noAppAttachedError } from "../../utils/debugger/discovery";
import { debuggerServiceRef } from "./debugger-service-ref";
import type { JsRuntimeDebuggerApi } from "../../blueprints/js-runtime-debugger";

/**
 * Structured result debugger-status and debugger-log-registry return instead of
 * failing when the JS debugger cannot be reached. Preconditions (Metro down, no
 * app attached, wrong device id, CDP unreachable) are expected states an agent
 * must handle, not tool malfunctions — reporting them as errors inflated these
 * tools' failure rates and invited agent retry storms.
 */
export interface DebuggerNotConnectedResult {
  status: "not_connected";
  connected: false;
  /** Omitted for Chromium ids — their CDP port lives in the device id and the `port` param is ignored. */
  port?: number;
  reason: DebuggerNotConnectedReason;
  /** Original error message; guidance strings point agents at its text. */
  detail: string;
  guidance: string;
}

/**
 * Guidance for Metro-backed targets (iOS / Android / Vega / Mac apps). Chromium
 * overrides live in CHROMIUM_GUIDANCE: there launch-app is a no-op that
 * re-resolves the CDP service that just failed, so pointing an agent at it only
 * fails again. Mac app overrides live in MACOS_GUIDANCE.
 */
const GUIDANCE: Record<DebuggerNotConnectedReason, string> = {
  metro_not_running:
    "Metro is not running on this port. Do not retry in a loop — the result will not change " +
    "until Metro is started. Start Metro with the project's own start script if it has one " +
    "(else `npx react-native start` or `npx expo start`) or ask the user, wait for it to " +
    "report ready, then retry once.",
  no_app_connected:
    "Metro is running, but no app on the target device is attached to it. Do not retry " +
    "immediately — launch or restart the RN app on the target device (launch-app / " +
    "restart-app), then call debugger-connect: it waits for the app to attach. On Android, if " +
    "the app cannot reach Metro, first run `adb reverse tcp:<port> tcp:<port>`. On a " +
    "physical iPhone, the app needs Local Network access (Settings > Privacy & Security > " +
    "Local Network).",
  device_mismatch:
    "The device_id does not match any debugger target on this Metro. Re-target with the " +
    "logicalDeviceId listed in the detail message, or give the device its own Metro port.",
  cdp_unreachable:
    "The runtime's CDP endpoint could not be reached. Verify the app is running " +
    "(launch-app), then call debugger-connect and retry once.",
  runtime_unresponsive:
    "The runtime accepted the debugger connection but did not answer within the " +
    "timeout — it is likely frozen, or paused at a breakpoint. Do not retry in a " +
    "loop (each attempt waits out the full timeout). Check the app; if it is hung, " +
    "restart it (restart-app), then retry once.",
  stale_connection:
    "The cached debugger connection went stale; it has been discarded. Restart the app " +
    "(restart-app) if it is not running, then call debugger-connect — the next call " +
    "reconnects fresh.",
  reconnecting:
    "The debugger connection is being re-established (the previous one was torn down or a " +
    "tab switch is in progress). Wait a moment and retry once.",
};

const NOT_CONNECTED_CODE_MAP: Record<string, DebuggerNotConnectedReason> = {
  [FAILURE_CODES.DEBUGGER_METRO_NOT_RUNNING]: "metro_not_running",
  [FAILURE_CODES.DEBUGGER_METRO_NO_TARGETS]: "no_app_connected",
  [FAILURE_CODES.DEBUGGER_TARGET_DEVICE_MISMATCH]: "device_mismatch",
  [FAILURE_CODES.DEBUGGER_CDP_CONNECT_FAILED]: "cdp_unreachable",
  [FAILURE_CODES.DEBUGGER_CDP_SOCKET_CLOSED_BEFORE_OPEN]: "cdp_unreachable",
  [FAILURE_CODES.DEBUGGER_CDP_ORIGIN_REJECTED]: "cdp_unreachable",
  [FAILURE_CODES.DEBUGGER_CDP_NOT_CONNECTED]: "cdp_unreachable",
  [FAILURE_CODES.DEBUGGER_CDP_CONNECTION_CLOSED]: "cdp_unreachable",
  // Raised by the connect pipeline's enable/binding sends when the target
  // accepts the socket but its JS runtime never answers. A post-connect hang
  // differs: the OPEN socket still reports status "connected" (see the
  // socket-state gate in debugger-status).
  [FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT]: "runtime_unresponsive",
  [FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE]: "cdp_unreachable",
  // Reached but not CDP: a squatter on the debug port, an HTTP error status, or
  // a non-JSON body — the same precondition class as the Metro arm's non-Metro
  // occupant, so it must not escape as a thrown tool failure.
  [FAILURE_CODES.CHROMIUM_CDP_INVALID_RESPONSE]: "cdp_unreachable",
  [FAILURE_CODES.CHROMIUM_CDP_NO_PAGE_TARGET]: "cdp_unreachable",
  [FAILURE_CODES.REGISTRY_SERVICE_TERMINATING]: "reconnecting",
};

/**
 * Map an error thrown while resolving the debugger service to a not-connected
 * reason, or undefined when the fault is unexpected and must keep failing loudly.
 */
export function classifyNotConnected(err: unknown): DebuggerNotConnectedReason | undefined {
  const code = getFailureSignal(err)?.error_code;
  return code ? NOT_CONNECTED_CODE_MAP[code] : undefined;
}

/** Chromium overrides; reasons without one fall back to GUIDANCE. */
const CHROMIUM_GUIDANCE: Partial<Record<DebuggerNotConnectedReason, string>> = {
  cdp_unreachable:
    "The app's CDP endpoint could not be reached (or did not answer like CDP — see " +
    "detail). launch-app cannot start a Chromium app; make sure the app is running " +
    "with --remote-debugging-port (for an Electron app, boot-device with " +
    "electronAppPath relaunches it), then retry once.",
  runtime_unresponsive:
    "The app accepted the debugger connection but did not answer within the " +
    "timeout — it is likely frozen. Do not retry in a loop (each attempt waits out " +
    "the full timeout). Restart the app (for an Electron app, boot-device with " +
    "electronAppPath and force: true), then retry once.",
};

/**
 * Mac app overrides. A Mac app id never falls back to another runtime on Metro,
 * so a logicalDeviceId the detail lists belongs to another app or device.
 */
const MACOS_GUIDANCE: Partial<Record<DebuggerNotConnectedReason, string>> = {
  device_mismatch:
    "No JavaScript runtime of this Mac app is connected to this Metro. Do not re-target with " +
    "a logicalDeviceId from the detail message: it names another app or device. Start the " +
    "app (launch-app) if it is not running, wait a few seconds for the bundle to load, then " +
    "retry once. If the app loads its bundle from another Metro, pass that port.",
};

export function buildNotConnected(
  reason: DebuggerNotConnectedReason,
  err: unknown,
  params: { port?: number; device_id?: string }
): DebuggerNotConnectedResult {
  const isChromium = params.device_id?.startsWith(CHROMIUM_ID_PREFIX) ?? false;
  const isMacApp = params.device_id?.startsWith(MACOS_APP_ID_PREFIX) ?? false;
  return {
    status: "not_connected",
    connected: false,
    // Resolved through metroPort so the reported port is the one the resolve
    // actually used (caller, then provider-published, then 8081).
    ...(isChromium ? {} : { port: metroPort(params) }),
    reason,
    detail: err instanceof Error ? err.message : String(err),
    guidance:
      (isChromium ? CHROMIUM_GUIDANCE[reason] : undefined) ??
      (isMacApp ? MACOS_GUIDANCE[reason] : undefined) ??
      GUIDANCE[reason],
  };
}

/**
 * Emit debugger:tool_outcome exactly once per invocation, on every returned
 * result. Coded values only; joins tool:invoke/tool:complete via
 * tool_invocation_id.
 */
export function trackDebuggerOutcome(
  tool: "debugger-status" | "debugger-log-registry",
  outcome: DebuggerToolOutcome,
  params: { device_id?: string },
  ctx: ToolContext | undefined
): void {
  if (ctx?.telemetryOff) return;
  let platform;
  try {
    // Classify the id the caller CONNECTED with, not the raw param: a forwarded
    // Metro logicalDeviceId fails the iOS-UDID shape test and would misreport
    // every iOS Metro session as "android".
    const deviceId = canonicalDeviceId(params.device_id);
    platform = deviceId ? classifyDeviceForTelemetry(deviceId) : undefined;
  } catch {
    platform = undefined;
  }
  track("debugger:tool_outcome", {
    tool,
    outcome,
    ...(platform ? { platform } : {}),
    ...(ctx?.toolInvocationId ? { tool_invocation_id: ctx.toolInvocationId } : {}),
  });
}

/**
 * Resolve the shared debugger service for a status-style tool, preserving the
 * connect-on-first-call contract. Passes ref.options through — the Chromium
 * factory hard-fails without the resolved DeviceInfo. `options` reach a Metro
 * debugger's factory on its first connect. Fails at once, rather than join the
 * wait, while another call waits for the app to attach.
 */
export async function resolveDebuggerService(
  registry: Registry,
  params: { port?: number; device_id?: string },
  options?: Record<string, unknown>
): Promise<JsRuntimeDebuggerApi> {
  const ref = debuggerServiceRef(params);
  const port = metroPort(params);
  if (
    typeof ref === "string" &&
    isWaitingForApp(port) &&
    registry.getServiceState(ref) === ServiceState.STARTING
  ) {
    throw noAppAttachedError(port);
  }
  return typeof ref === "string"
    ? registry.resolveService<JsRuntimeDebuggerApi>(ref, options)
    : registry.resolveService<JsRuntimeDebuggerApi>(ref.urn, ref.options);
}

/**
 * A not_connected result is a successful tool return, but a flow step using
 * these tools as a connectivity gate must not green-pass on it. Mirrors
 * isUnmetWaitResult for the wait tools.
 */
export function isDebuggerNotConnectedResult(
  toolId: string,
  result: unknown
): result is DebuggerNotConnectedResult {
  return (
    (toolId === "debugger-status" || toolId === "debugger-log-registry") &&
    typeof result === "object" &&
    result !== null &&
    (result as { status?: unknown }).status === "not_connected"
  );
}
