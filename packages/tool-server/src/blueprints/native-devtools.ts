import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withKeyedLock } from "../utils/keyed-lock";
import { argentHomeId } from "../utils/argent-home-id";
import {
  attachNdjsonReader,
  createNdjsonCdpRequester,
  reportDroppedFrameToStderr,
  type NdjsonCdpRequester,
} from "../utils/ndjson-socket";
import {
  TypedEventEmitter,
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { assertExternalCapability, externalClaimForAnyId } from "../utils/external-devices";
import { deviceKeyOf } from "../utils/native-network-record";
import { XcodeFirstLaunchPendingError } from "../utils/dependency-errors";
import type { CdpNetworkConditions } from "../utils/network-conditions";
import {
  pickIosHost,
  buildDyldInsertLibraries,
  withdrawDyldInsertLibraries,
  processCarriesInjection,
  type IosEndpoint,
} from "../utils/ios-host";
import {
  createIosNetworkRecords,
  lastIosRecordNumber,
  registerIosNetworkCaptures,
  type IosNetworkCaptureState,
  type IosNetworkRecordStore,
  type IosNetworkRecords,
} from "./ios-network-records";
import { remoteMachineDependency } from "./remote-machine";

// Re-exported for native-devtools-env.test.ts, which imports them from here.
export { buildDyldInsertLibraries, withdrawDyldInsertLibraries };

type NativeDevtoolsTransport = "unix" | "tcp";

export const NATIVE_DEVTOOLS_NAMESPACE = "NativeDevtools";

/**
 * Whether an app is a supported target for the Argent native devtools.
 *
 * Apple system apps (bundle ids under `com.apple.`) are not: they are never the
 * app under test, and the ones seen connected are background-launched processes
 * that may never service their main queue, so a read hangs or describes UI
 * nobody is looking at — and whether one connects at all is
 * runtime-dependent anyway (#453 recorded `connected: false` for
 * `com.apple.Preferences` on iOS 26.5, an E2E run `connected: true` on 18.5).
 * Answering "not injectable" for both gives the native-* tools a terminal
 * signal instead of an unbounded restart-app → retry loop; an app that MIGHT
 * connect is no basis for a retry either.
 *
 * Matched case-insensitively: iOS treats bundle ids case-insensitively and
 * Apple reserves the namespace in every casing, so a re-cased prefix must not
 * slip through as injectable and restart-loop.
 */
export function isInjectableBundleId(bundleId: string): boolean {
  return !bundleId.toLowerCase().startsWith("com.apple.");
}

/**
 * The invariant half of the non-injectable recovery guidance: which tools NOT
 * to fall back to. Shared VERBATIM by the precheck throw, the `describe` iOS
 * fallback hint and the `native-devtools-status` description, so none of them
 * can drift into recommending a dead-end. The flow tree source reports the same
 * terminal state without this text: its reader is authoring a flow, so it names
 * the flow-level remedy (drive by coordinate) instead.
 *
 * Every native-* *feature* tool re-throws this identical error from the same
 * 3-arg precheck, so pointing an agent at another one just loops it back here.
 * `native-devtools-status` is the exception: it runs the 2-arg precheck and
 * *reports* `injectable: false` rather than throwing.
 */
export const NON_INJECTABLE_NATIVE_WARNING =
  "Do not fall back to the native-devtools feature tools (native-find-views, " +
  "native-full-hierarchy, native-network-logs, native-view-at-point): they run the same " +
  "injection precheck and fail with the same non-injectable error.";

/**
 * Full recovery guidance for surfaces reached BEFORE `describe` has been tried
 * (the native-* precheck throw, and the `native-devtools-status` description):
 * `describe` reads these apps via the ax-service without injection, and
 * `screenshot` is always available.
 *
 * The `native-devtools-status` description INLINES this text rather than
 * interpolating the constant: tool descriptions must be plain literals so
 * scripts/extract-tools.mjs can read them statically for the spidershield scan.
 * The verbatim match is pinned by native-devtools-status.test.ts — edit both
 * together.
 *
 * The `describe` iOS fallback hint (`NON_INJECTABLE_HINT`) deliberately does NOT
 * reuse this string: it is reached only after `describe`'s own ax-service path
 * already returned empty, so re-recommending `describe` there would be circular.
 * That hint leads with `screenshot` and appends
 * {@link NON_INJECTABLE_NATIVE_WARNING}.
 */
export const NON_INJECTABLE_RECOVERY =
  "Use the standard `describe` tool (its accessibility path reads the screen without injection) " +
  "or `screenshot` (then interact by coordinate). " +
  NON_INJECTABLE_NATIVE_WARNING;

// Consecutive init failures per service instance before it backs off.
export const MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS = 3;

/**
 * How long a service that has given up waits between background retries of
 * the env setup. Without retries a given-up service stays failed until it is
 * disposed, so fixing the cause (booting the simulator, restarting
 * CoreSimulatorService) changes nothing; with no limit at all, a persistently
 * broken simulator would cost several simctl round-trips on every call and
 * every watcher poll.
 */
export const NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS = 30_000;

/**
 * Why an app has no live devtools connection — and so what, if anything,
 * restarting it would change.
 *
 * `restart-app` relaunches into the simulator's *current* launchd environment,
 * so it only helps a process launched under terms a fresh launch would not
 * repeat: no bootstrap dylib, a stale endpoint, or a listener since rebound —
 * `stale_process`.
 *
 * `unregistered` is the opposite, and the reason this is measured rather than
 * assumed: the process already carries this service's injection and started
 * after the listener came up, so the launch a restart would perform has already
 * happened and left us unconnected. Advising a restart there is the unbounded
 * restart-app loop. A tool-server restart rebinds the listener, which re-reads
 * the same never-dialing process as `stale_process`, from where the states
 * cycle back here — only the second-landing escape in that state's message
 * terminates.
 *
 * `connecting` is that same process within {@link
 * NATIVE_DEVTOOLS_CONNECT_BUDGET_MS} of exec, so its silence is not yet
 * evidence. It is also an injected process older than a listener that came up
 * within {@link NATIVE_DEVTOOLS_RECONNECT_WINDOW_MS}: its agent dials again
 * after a lost connection, so it may still reach the new listener. Kept apart from `indeterminate` because a relaunch resets the age
 * this verdict reads, so obeying "restart" never terminates.
 *
 * `indeterminate` is the absence of a reading — the process could not be
 * inspected at all (ios-remote, an unreadable `ps`).
 */
export type NativeDevtoolsAppState =
  | "connected"
  | "not_running"
  | "stale_process"
  | "unregistered"
  | "connecting"
  | "indeterminate"
  /** Serving a provider's agent, where none of the measured states apply. */
  | "provider_attached";

/**
 * How much younger than the listener a process must be to have plainly started
 * after it: the whole-second resolution of `ps -o etime` plus the round-trips
 * between the two clock readings the comparison subtracts. Leans towards
 * `stale_process`, so an uncertain read costs a wasted relaunch rather than a
 * pointless tool-server restart.
 */
const NATIVE_DEVTOOLS_AGE_SLOP_MS = 3000;

/**
 * How long a process may have been alive before its silence counts as evidence
 * it will never register — the dylib's dial and handshake after exec.
 *
 * A heavy first-ever cold start on a loaded host delays that handshake well past
 * 8s, so the budget is the 15s the `getFullHierarchy` RPC already allows — this
 * codebase's figure for riding out one such stall, shared with the Android
 * client's long-RPC tier.
 *
 * The flow launch gate waits out the same quantity and the two must agree:
 * below it the verdict is `connecting`, whose remedy is to wait; at it
 * `unregistered`, whose remedy is a tool-server restart that drops every
 * service on every device. A shorter budget hands that remedy to an app the
 * gate would still be waiting for — and a cold start can outlast even this one,
 * which is why `unregistered` carries a second-landing escape.
 *
 * A version 3 e2e step that needs the library to tell what covers its target
 * waits as long from its own start (`flow-actions`), then measures the state.
 */
export const NATIVE_DEVTOOLS_CONNECT_BUDGET_MS = 15_000;

const LENT_RELEASE_TIMEOUT_MS = 1_000;

/**
 * How long attach mode waits, after the provider's socket accepts us, for the
 * `Control` frame that names the app it is lending. Until that frame lands
 * nothing is in `connections` and every RPC answers "not connected".
 *
 * A provider re-serving a live agent connection has the bundle id in hand and
 * sends it straight after accept, so this only needs to cover a loaded host's
 * scheduling, not an app's cold start. Past it the factory resolves anyway, so
 * a provider that is slow or has no app on offer yet still attaches, the tool's
 * own not-connected error names the bundle and the app is adopted once the
 * provider names it.
 */
export const NATIVE_DEVTOOLS_ATTACH_HANDSHAKE_TIMEOUT_MS = 2_000;

/**
 * The agent-facing remedy for each measured state. `connected` is excluded at
 * the type level so an unhandled future state is a compile error rather than a
 * silent fall-through to the least specific advice.
 */
export function buildAppStateMessage(
  bundleId: string,
  state: Exclude<NativeDevtoolsAppState, "connected">
): string {
  switch (state) {
    case "not_running":
      // The evidence is a missing `UIKitApplication:<id>` row, which an
      // uninstalled bundle id lacks too — so the message names that second
      // reading, leaving the agent somewhere to go when the launch it prescribes
      // fails outright.
      return (
        `${bundleId} has no running process on this simulator, so there is no injected process to ` +
        `read. Call launch-app (or restart-app) then retry. If that launch fails rather than ` +
        `starting the app, the bundle id is not installed on this device — this state cannot tell ` +
        `the two apart; install it and no relaunch will be needed.`
      );
    case "stale_process":
      return (
        `The running ${bundleId} process cannot reach this simulator's native-devtools endpoint — ` +
        `it was launched either before argent's instrumentation was in place or against an earlier ` +
        `tool-server's listener, and it has not dialed this one. A fresh process picks up the current ` +
        `one: call restart-app then retry.`
      );
    case "unregistered":
      // The escape is what stops the remedies closing into a ring: a
      // tool-server restart rebinds the listener, so the same never-dialing
      // process reads `stale_process` next (it now predates the listener; for
      // the first seconds it reads `connecting`, as one that dials again would), whose
      // remedy is a relaunch, which makes it `connecting`, which becomes this
      // state again. Nothing distinguishes the first landing from the second, so
      // the message has to hand the reader the test.
      return (
        `${bundleId} is running with argent's native devtools injected and pointed at this ` +
        `simulator's devtools endpoint, but the service never registered its connection. ` +
        `Restarting the app cannot change that — it already launched under exactly the terms a ` +
        `restart would recreate. Restart the tool-server ` +
        `(\`argent server stop && argent server start --detach\`) and retry. If you have already ` +
        `restarted the tool-server for this app and it reads this way again, stop: the process is ` +
        `loading argent's dylib but never dialing, which no further restart on either side fixes. ` +
        `Treat native devtools as unavailable — read the screen with describe or screenshot and ` +
        `drive it by coordinate.`
      );
    case "connecting":
      return (
        `${bundleId} is running with argent's native devtools injected and pointed at this ` +
        `simulator's devtools endpoint, and it launched moments ago, or this tool-server started ` +
        `moments ago and the app is reconnecting — its connection has not finished being ` +
        `established. Wait a few seconds and retry the same call. Do NOT restart the app: ` +
        `launching it is what starts the connection, so a relaunch discards the one in progress ` +
        `and returns you to this same state.`
      );
    case "indeterminate":
      return (
        `Native devtools are not connected to ${bundleId}, and its process could not be inspected ` +
        `to tell whether it is injected. Call restart-app then retry. If it is still not connected ` +
        `after that restart, the native-devtools service is stale rather than the app being ` +
        `uninjected — do not keep restarting the app; restart the tool-server ` +
        `(\`argent server stop && argent server start --detach\`) and retry.`
      );
    case "provider_attached":
      // No remedy names a restart: the provider armed the injection and owns
      // the app's lifecycle, so every relaunch this file otherwise prescribes
      // would be argent restarting a process it does not run.
      return (
        `Native devtools here are an external provider's agent, which serves only the app that ` +
        `provider chose to lend. ${bundleId} is either not that app or its connection has not ` +
        `landed yet. argent did not launch this process and cannot re-point it, so restarting ` +
        `anything is the provider's call rather than argent's. Retry if the app has just started; ` +
        `otherwise read the screen with describe or screenshot and drive it by coordinate.`
      );
  }
}

export interface NativeDevtoolsInitFailure {
  attempts: number;
  lastError: string;
  /**
   * The attempts reached {@link MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS}. Until a
   * setup succeeds, calls answer at once and the setup runs in the background,
   * at most once per {@link NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS}.
   */
  givenUp: boolean;
}

export interface NativeDevtoolsInitFailedResult {
  status: "init_failed";
  message: string;
  attempts: number;
}

export function buildInitFailedResult(
  udid: string,
  failure: NativeDevtoolsInitFailure,
  { afterBoot = false }: { afterBoot?: boolean } = {}
): NativeDevtoolsInitFailedResult {
  return {
    status: "init_failed",
    message:
      `Native devtools failed to initialize for ${udid} after ${failure.attempts} attempts. ` +
      `Last error: ${failure.lastError}. ` +
      // boot-device has just booted the simulator and retried, so its own
      // answer must not send the agent back to boot-device: that would loop.
      (afterBoot
        ? `boot-device already retried the setup on the booted simulator, so calling it again does not help on its own. Restart CoreSimulatorService, then call boot-device again.`
        : `Try shutting down and re-booting the simulator, or restart CoreSimulatorService.`) +
      (failure.givenUp
        ? ` Argent retries the setup in the background at most every ${NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS / 1000} s, and a later call picks up a success.`
        : ""),
    attempts: failure.attempts,
  };
}

/** Conditions for one app, and the Metro port its throttle leaves alone. */
export interface NetworkThrottle {
  conditions: CdpNetworkConditions;
  metroPort: number;
}

export type NativeDevtoolsPrecheckBlock =
  | NativeDevtoolsInitFailedResult
  | { status: "restart_required"; message: string }
  | { status: "service_stale"; message: string }
  | { status: "connect_pending"; message: string };

/**
 * Every tool whose handler answers a blocked precheck with one of these status
 * objects instead of doing its work. The seven feature tools run the 3-arg
 * overload and can return any of the four; the rest run the 2-arg one and can
 * only return `init_failed`.
 */
const NATIVE_DEVTOOLS_PRECHECK_TOOLS = new Set([
  "native-describe-screen",
  "native-find-views",
  "native-full-hierarchy",
  "native-network-logs",
  "network-conditions",
  "native-view-at-point",
  "native-user-interactable-view-at-point",
  "native-devtools-status",
  "launch-app",
  "restart-app",
  // With `bundleId` on a simulator: it can start the app.
  "open-url",
]);

const NATIVE_DEVTOOLS_BLOCK_STATUSES = new Set<NativeDevtoolsPrecheckBlock["status"]>([
  "init_failed",
  "restart_required",
  "service_stale",
  "connect_pending",
]);

/**
 * Flow integration: a blocked precheck is a RESOLVED tool result, so a recorded
 * step that runs one of these tools would otherwise report `pass` for a call
 * that never reached its work. Mirrors `isDebuggerNotConnectedResult` and
 * `isUnmetWaitResult`.
 *
 * Keyed on the tool id as well as the shape: the four status strings are
 * unremarkable words, and an unrelated tool that happens to answer
 * `{status: "..."}` must not fail a step it passed.
 */
export function isNativeDevtoolsBlockResult(
  toolId: string,
  result: unknown
): result is NativeDevtoolsPrecheckBlock {
  if (!NATIVE_DEVTOOLS_PRECHECK_TOOLS.has(toolId)) return false;
  if (typeof result !== "object" || result === null) return false;
  const status = (result as { status?: unknown }).status;
  return (
    typeof status === "string" &&
    NATIVE_DEVTOOLS_BLOCK_STATUSES.has(status as NativeDevtoolsPrecheckBlock["status"])
  );
}

/** What the native-* feature tools throw for an Apple system app. */
export function nonInjectableError(bundleId: string): FailureError {
  return new FailureError(
    `${bundleId} is an Apple system app: it is never the app under test, so Argent native devtools refuse to read one — treat it as unavailable rather than retrying. ` +
      NON_INJECTABLE_RECOVERY,
    {
      error_code: FAILURE_CODES.NATIVE_DEVTOOLS_NOT_INJECTABLE,
      failure_stage: "native_devtools_precheck",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/** Past the dylib's 3 s redial ceiling, so one redial lands inside it. */
const CONNECT_PENDING_WAIT_MS = 4_000;
const CONNECT_PENDING_POLL_MS = 100;

async function waitForAppConnection(api: NativeDevtoolsApi, bundleId: string): Promise<boolean> {
  const deadline = Date.now() + CONNECT_PENDING_WAIT_MS;
  while (!api.isConnected(bundleId)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, CONNECT_PENDING_POLL_MS));
  }
  return true;
}

export async function precheckNativeDevtools(
  api: NativeDevtoolsApi,
  udid: string
): Promise<NativeDevtoolsInitFailedResult | null>;
export async function precheckNativeDevtools(
  api: NativeDevtoolsApi,
  udid: string,
  bundleId: string
): Promise<NativeDevtoolsPrecheckBlock | null>;
export async function precheckNativeDevtools(
  api: NativeDevtoolsApi,
  udid: string,
  bundleId?: string
): Promise<NativeDevtoolsPrecheckBlock | null> {
  // Terminal case first: injectability is a static property of the bundle id,
  // knowable without any env state, so this fires before the env plumbing below
  // — a given-up sim or a transient ensureEnvReady failure must not mask the
  // terminal signal behind init_failed's "re-boot the simulator" guidance (a
  // reboot cannot make a system app a supported target), and no env-setup work
  // is spent on an app the gate refuses. Throwing (rather than returning a
  // restart-required block) makes the native-* feature tools surface a hard
  // error instead of an unbounded restart→retry loop. The 2-arg overload
  // (bundleId undefined) must NOT throw: native-devtools-status reports the
  // state instead, and launch-app / restart-app run it too — launching or
  // restarting a system app is legitimate, it just is not a target.
  if (bundleId !== undefined && !isInjectableBundleId(bundleId)) {
    throw nonInjectableError(bundleId);
  }

  const existing = api.getInitFailure();
  if (existing?.givenUp) {
    // Starts the background retry once the cooldown has ended. The call does
    // not wait for it: on a hung simctl that would take up to 20 s.
    void api.ensureEnvReady().catch(() => {});
    return buildInitFailedResult(udid, existing);
  }

  try {
    await api.ensureEnvReady();
  } catch (err) {
    // Not a fault of the simulator, so not recorded as one: let it say what to do.
    if (err instanceof XcodeFirstLaunchPendingError) {
      // A connected app is read over its own socket, which needs no simctl.
      if (bundleId !== undefined && api.isConnected(bundleId)) return null;
      throw err;
    }
    const failure = api.getInitFailure();
    if (failure) return buildInitFailedResult(udid, failure);
    return buildInitFailedResult(udid, {
      attempts: 1,
      lastError: "ensureEnvReady threw without recording state",
      givenUp: false,
    });
  }

  if (bundleId === undefined) return null;

  // `appConnectionState` re-applies the launchd env before it can answer, so a
  // sim that goes away after `ensureEnvReady` rejects here. Degrade like every
  // other consumer rather than letting a raw `Invalid device: <udid>` out: a
  // failure recorded by that re-apply means the sim itself is gone
  // (init_failed's case), anything else leaves the connection unmeasured.
  const state = await api.appConnectionState(bundleId).catch((err: unknown) => {
    // On an armed service `ensureEnvReady` above runs no simctl, so this is where
    // the refusal lands. A connected app answers before it needs simctl.
    if (err instanceof XcodeFirstLaunchPendingError) throw err;
    const failure = api.getInitFailure();
    return failure ? buildInitFailedResult(udid, failure) : ("indeterminate" as const);
  });
  if (typeof state !== "string") return state;
  if (state === "connected") return null;
  // Attach mode has no restart to prescribe and no listener of ours to blame,
  // so let the call through and leave the tool's own not-connected error — the
  // one that names the bundle id — to say what is wrong.
  if (state === "provider_attached") return null;
  if (state === "connecting" && (await waitForAppConnection(api, bundleId))) return null;
  return {
    // Neither `unregistered` (a relaunch provably cannot fix it) nor
    // `connecting` (a relaunch aborts the handshake and resets the age the
    // verdict reads) may be reported as restart_required — obeying that would
    // return here forever.
    status:
      state === "unregistered"
        ? "service_stale"
        : state === "connecting"
          ? "connect_pending"
          : "restart_required",
    message: buildAppStateMessage(bundleId, state),
  };
}

type NativeDevtoolsFactoryOptions = Record<string, unknown> & {
  device: DeviceInfo;
  transport?: NativeDevtoolsTransport;
};

export function nativeDevtoolsRef(
  device: DeviceInfo,
  { transport = "unix" }: { transport?: NativeDevtoolsTransport } = {}
): {
  urn: string;
  options: NativeDevtoolsFactoryOptions;
} {
  const transportSuffix = transport === "tcp" ? ":tcp" : "";
  return {
    // A provider's `ext:` id and its raw udid name one app connection and one
    // capture, so both key the service by the udid, as the simulator watcher does.
    urn: `${NATIVE_DEVTOOLS_NAMESPACE}:${deviceKeyOf(device.id)}${transportSuffix}`,
    options: { device, transport },
  };
}

/** The agent acknowledges Network.enable within this, the blueprint's RPC ceiling. */
const NETWORK_ENABLE_TIMEOUT_MS = 5_000;
/** A stop waits this long for the agent to acknowledge Network.disable. */
const NETWORK_DISABLE_TIMEOUT_MS = 5_000;
/** A dispose gives each app this long, so a teardown never waits on one that does not answer. */
const DISPOSE_DISABLE_TIMEOUT_MS = 1_000;
/** How long a launch waits for its new process to be armed before it says it is not yet. */
const LAUNCH_ARM_WAIT_MS = 5_000;
/**
 * A provider that is lending an app sends its handshake as it accepts us, so
 * one that comes later than this is an agent that arrived after we connected.
 */
const LENT_HANDSHAKE_PROMPT_MS = 1_000;
const WAITING_FOR_ENABLE = "waiting for the agent to acknowledge Network.enable";
const WAITING_FOR_CAPTURE_STATE = "waiting for the agent to say whether capture is on";
export const PROVIDER_CAPTURE_OFF =
  "the device provider has capture off for the app; argent does not turn it on, because that resets the provider's network settings: turn capture on in the provider";

/** simctl's refusal to spawn into a simulator that is shut down or still booting. */
function simulatorNotBooted(message: string): boolean {
  return /device is not booted|current state:\s*(shutdown|booting)/i.test(message);
}

/** How the requester rejects a request on a connection that closed. */
function closedBeforeRequest(bundleId: string, method: string): FailureError {
  return new FailureError(
    `native-devtools ${bundleId}: the connection closed before ${method} was answered`,
    {
      error_code: FAILURE_CODES.NDJSON_CDP_CONNECTION_CLOSED,
      failure_stage: "ndjson_cdp_request",
      failure_area: "tool_server",
      error_kind: "network",
    }
  );
}

type ViewInspectorMethod =
  | "ViewHierarchy.getFullHierarchy"
  | "ViewHierarchy.findViews"
  | "ViewHierarchy.viewAtPoint"
  | "ViewHierarchy.userInteractableViewAtPoint"
  | "ViewHierarchy.describeScreen"
  | "ViewHierarchy.hitTestPoints"
  | "ViewHierarchy.touchesDropped";

type InspectorMethod = ViewInspectorMethod | "Application.getState";

type NativeApplicationState = "active" | "inactive" | "background" | "unknown";

export interface NativeAppState {
  bundleId: string;
  applicationState: NativeApplicationState;
  foregroundActiveSceneCount: number;
  foregroundInactiveSceneCount: number;
  backgroundSceneCount: number;
  unattachedSceneCount: number;
  isFrontmostCandidate: boolean;
}

export interface NativeDevtoolsApi {
  isEnvSetup(): boolean;
  readonly socketPath: string;
  ensureEnvReady(): Promise<void>;
  /**
   * Force a fresh `ensureEnv` pass, bypassing the one-shot `ensureEnvReady`
   * latch, which caches success and so cannot notice that an out-of-band
   * simulator reboot wiped `DYLD_INSERT_LIBRARIES` from launchd. `ensureEnv` is
   * idempotent, so this is a cheap no-op when the env is already correct.
   */
  reverifyEnv(): Promise<void>;
  /**
   * Run an `ensureEnv` pass now and wait for it, even while a given-up
   * service is in its retry cooldown. For boot-device, whose boot is the
   * remedy `init_failed` prescribes.
   */
  retryEnvNow(): Promise<void>;
  /**
   * Whether this service arms the simulator's injection itself. False in attach
   * mode, where a device provider armed it and lends us its agent, so the
   * launchd environment is none of our business.
   */
  readonly armsEnv: boolean;
  /**
   * Take our bootstrap and endpoint back out of the simulator's launchd
   * environment. A no-op in attach mode and it removes only what still names
   * us, so a provider that has already armed over us keeps its own injection.
   *
   * Disposing is not enough on its own. launchd keeps the variables for the
   * rest of the boot, so the next app to launch would load our dylib and dial a
   * socket nothing is listening on.
   */
  withdrawEnv(): Promise<void>;
  getInitFailure(): NativeDevtoolsInitFailure | null;

  isConnected(bundleId: string): boolean;
  isAppRunning(bundleId: string): Promise<boolean>;
  listConnectedBundleIds(): string[];
  /**
   * Why this app has no live devtools connection, and so what would fix it —
   * see {@link NativeDevtoolsAppState}. When not connected it first re-applies
   * the launchd env, covering the simulator reboot that silently cleared
   * DYLD_INSERT_LIBRARIES.
   */
  appConnectionState(bundleId: string): Promise<NativeDevtoolsAppState>;
  /**
   * Starts native network capture for an app: ends a stop, marks where this
   * start begins and is sticky at once, so every later connection of the app
   * is armed at its handshake. Resolves true once the app's live connection
   * acknowledges Network.enable, false when there is no acknowledgement within
   * 5 s. Without a connection it waits `waitForConnectionMs` for one that is
   * armed, and ends the wait early when the app's answer does not arm it.
   * Never rejects. In attach mode nothing is sent that changes the
   * agent: true means the provider has capture on.
   */
  startNetworkCapture(
    bundleId: string,
    metroPort: number,
    waitForConnectionMs?: number
  ): Promise<boolean>;
  /**
   * Stops native network capture for an app and keeps its records: no
   * handshake arms it again until the next start, and no new request of it is
   * recorded. A connected app is sent Network.disable, which it acknowledges
   * within 5 s. In attach mode nothing is sent: the provider owns the agent's
   * setting. Never rejects.
   */
  stopNetworkCapture(bundleId: string): Promise<{ confirmed: boolean; reason?: string }>;
  isNetworkCaptureStarted(bundleId: string): boolean;
  isNetworkCaptureStopped(bundleId: string): boolean;
  /** Where the last start of the app's capture began. */
  networkCaptureMark(bundleId: string): { lastRecord: number; metroPort: number } | undefined;
  /**
   * Attach mode only: reads again whether the provider has capture on for an
   * app whose capture was started, which the provider can change at any time.
   * Changes nothing in the agent; a no-op elsewhere.
   */
  refreshLentNetworkCapture(bundleId: string): Promise<void>;
  /**
   * True once per gap: capture for this app was turned on while it was already
   * running, so the requests before that (its launch among them) were missed.
   * In attach mode the gap is the time before argent connected to the agent
   * of an app that was already running. Reading it clears it, so only the
   * answer that reports the log says so.
   */
  takeCaptureGap(bundleId: string): boolean;
  /** The app's request records, from its first connection on; undefined before that. */
  networkRecords(bundleId: string): IosNetworkRecords | undefined;
  /**
   * The `networkCapture` note of a launch of an app that capture is on for:
   * waits up to 5 s for the launched process to be armed. Undefined when
   * capture is off for the app. Never throws.
   */
  networkCaptureAfterLaunch(bundleId: string): Promise<string | undefined>;
  /**
   * Throttles one app's URL loading, or with `null` removes the throttle, and
   * resolves once a connected app confirms it. Sticky like
   * {@link startNetworkCapture}: re-sent after every Network.enable and
   * reconnect, since both reset the app's conditions.
   */
  setNetworkConditions(bundleId: string, throttle: NetworkThrottle | null): Promise<void>;
  getAppState(bundleId: string): Promise<NativeAppState>;
  detectFrontmostBundleId(): Promise<string | null>;
  queryViewHierarchy(
    bundleId: string,
    method: ViewInspectorMethod,
    params?: Record<string, unknown>
  ): Promise<unknown>;
}

interface AppConnection {
  socket: net.Socket;
  /** Numbers the connections of this service, so records know which one they came in on. */
  index: number;
  cdp: NdjsonCdpRequester;
  /** The agent acknowledged Network.enable on this connection. */
  armed: boolean;
  /** The Network.enable on its way, resolved by the acknowledgement. */
  enabling?: Promise<boolean>;
  /** Why the last Network.enable did not arm this connection. */
  enableFailure?: string;
  /** The app process behind the connection: from the handshake, or once the host read it. */
  pid?: number;
  /** Capture was on at the handshake, so the requests of the process's launch were recorded. */
  launchRecorded?: boolean;
  /**
   * The agent numbers its connections in the handshake and dials again after
   * a close, so the same process can come back on a later connection.
   */
  reconnects: boolean;
}

/**
 * The latest process of an app whose agent dials again: a later handshake
 * with its pid is the same process back, and its records keep their number.
 */
interface ReconnectingProcess {
  pid: number;
  index: number;
  launchRecorded: boolean;
  /** When its connection closed, while it has not dialed back. */
  closedAt?: number;
}

/**
 * Within this long of the unix listener's start, an injected app that ran
 * before it may still be dialling in: its agent dials again at most 3 s after
 * a failed dial, and the ps age slop applies on top. A TCP listener has a new
 * port each run, which an earlier process never dials.
 */
const NATIVE_DEVTOOLS_RECONNECT_WINDOW_MS = 6_000;

/** A positive safe integer from the handshake, or undefined. */
function handshakeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * One per simulator and Argent home, so tool-servers of two homes on one Mac
 * keep their own listeners. Well under the 104-char macOS socket path limit.
 */
export function getNativeDevtoolsSocketPath(udid: string): string {
  return `/tmp/argent-nd-${udid.slice(0, 8)}-${argentHomeId()}.sock`;
}

/**
 * `simctl launch` env that points the new process at this service's socket.
 * The simulator-wide endpoint names whichever tool-server armed it last.
 */
export function nativeDevtoolsLaunchEnv(api: NativeDevtoolsApi | undefined): NodeJS.ProcessEnv {
  if (!api) return process.env;
  return { ...process.env, SIMCTL_CHILD_NATIVE_DEVTOOLS_IOS_CDP_SOCKET: api.socketPath };
}

/**
 * Bind the per-UDID unix socket with the same guarded, self-healing treatment
 * the TCP branch gets. Exported for testing.
 *
 * Without an "error" listener a bind failure — EADDRINUSE from a live/concurrent
 * per-UDID server, or EEXIST from a socket a concurrent server re-created in the
 * window after the caller's pre-unlink — fires an unhandled "error" event, which
 * Node throws as an uncaught exception and crashes the whole tool-server at
 * startup. Here that becomes a rejected promise carrying a coded FailureError,
 * so the factory's retry + failure-telemetry path handles it and only this one
 * service fails.
 *
 * On EADDRINUSE/EEXIST the stale entry is cleared and the bind retried once — a
 * self-heal for the unlink→listen race with a concurrent same-UDID server.
 */
export function bindNativeDevtoolsUnixSocket(
  server: net.Server,
  socketPath: string
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let retried = false;
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    const onError = (err: NodeJS.ErrnoException) => {
      if ((err.code === "EADDRINUSE" || err.code === "EEXIST") && !retried) {
        retried = true;
        try {
          fs.unlinkSync(socketPath);
        } catch {
          /* best-effort */
        }
        server.listen(socketPath);
        return;
      }
      server.off("listening", onListening);
      server.off("error", onError);
      server.close();
      reject(
        new FailureError(
          `native-devtools failed to bind unix socket ${socketPath}: ${err.code ?? err.message}`,
          {
            error_code: FAILURE_CODES.NATIVE_DEVTOOLS_SOCKET_BIND_FAILED,
            failure_stage: "native_devtools_socket_bind",
            failure_area: "tool_server",
            error_kind: "network",
          }
        )
      );
    };
    server.on("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
}

export const nativeDevtoolsBlueprint: ServiceBlueprint<NativeDevtoolsApi, DeviceInfo> = {
  namespace: NATIVE_DEVTOOLS_NAMESPACE,

  getURN(device: DeviceInfo) {
    return nativeDevtoolsRef(device).urn;
  },

  getDependencies: remoteMachineDependency,

  async factory(_deps, _payload, options, signal) {
    const opts = options as unknown as NativeDevtoolsFactoryOptions | undefined;
    if (!opts?.device) {
      throw new FailureError(
        `${NATIVE_DEVTOOLS_NAMESPACE}.factory requires a resolved DeviceInfo via options.device. ` +
          `Use nativeDevtoolsRef(device) when registering the service ref, or pass { device } when calling resolveService directly.`,
        {
          error_code: FAILURE_CODES.NATIVE_DEVTOOLS_FACTORY_OPTIONS_MISSING,
          failure_stage: "native_devtools_factory_options",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }

    const { device } = opts;
    if (device.platform !== "ios" && device.platform !== "ios-remote") {
      throw new FailureError(
        `${NATIVE_DEVTOOLS_NAMESPACE} is iOS-only. The target '${device.id}' classifies as ${device.platform} — native-devtools tools (native-find-views, native-view-at-point, etc.) only drive iOS simulators. Pick an iOS udid from list-devices.`,
        {
          error_code: FAILURE_CODES.NATIVE_DEVTOOLS_WRONG_PLATFORM,
          failure_stage: "native_devtools_factory_options",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }

    /**
     * Mechanism gate for provider-supplied devices. Gating here at the
     * blueprint, rather than per tool is what keeps this bounded. Every tool
     * built on `NATIVE_DEVTOOLS_NAMESPACE`, now and in future, inherits the
     * check without being re-audited. A no-op for every device Argent booted
     * itself.
     */
    await assertExternalCapability(NATIVE_DEVTOOLS_NAMESPACE, device, "native-devtools");

    /**
     * A provider that grants this mechanism lends us the agent it already has
     * in the app. Injecting our own instead would overwrite the simulator-wide
     * `DYLD_INSERT_LIBRARIES` and endpoint it set, so attaching is the only
     * supported shape on a device we did not boot.
     */
    const claim = externalClaimForAnyId(device.id);
    const lentSocketPath = claim?.nativeDevtools?.socketPath;

    if (claim && !lentSocketPath) {
      throw new FailureError(
        `${NATIVE_DEVTOOLS_NAMESPACE} needs a socket to attach to on a provider-supplied device, ` +
          `and this one published none. Argent will not inject its own agent here: that would ` +
          `overwrite the injection its provider already armed.`,
        {
          error_code: FAILURE_CODES.NATIVE_DEVTOOLS_SOCKET_NOT_PUBLISHED,
          failure_stage: "native_devtools_factory_options",
          failure_area: "tool_server",
          error_kind: "unsupported",
        }
      );
    }

    const host = pickIosHost(device);
    // Remote sims can't use unix sockets: the sim-remote tunnel only bridges
    // TCP streams.
    const transport: NativeDevtoolsTransport = host.requiresTcp
      ? "tcp"
      : (opts.transport ?? "unix");

    const udid = device.id;
    const socketPath = getNativeDevtoolsSocketPath(udid);
    // For TCP, `port` starts undefined (ephemeral) and is populated by the
    // listen block below, before ensureEnvReady and dispose read it.
    const endpoint: IosEndpoint =
      transport === "tcp" ? { transport: "tcp" } : { transport: "unix", socketPath };
    const connections = new Map<string, AppConnection>();
    /** Per app, its latest process whose agent dials again. Own listener only. */
    const reconnectingProcesses = new Map<string, ReconnectingProcess>();
    let nextConnectionIndex = 1;
    /** One per app from its first connection until dispose, so history survives relaunches. */
    const networkStores = new Map<string, IosNetworkRecordStore>();
    const pendingRpc = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    let nextRpcId = 1;
    let envSetup = false;
    let initFailure: NativeDevtoolsInitFailure | null = null;
    /**
     * When a given-up service may retry the env setup, on the monotonic clock
     * so a change of the host clock does not stretch or cut the cooldown.
     */
    let initRetryAt = 0;
    let inFlight: Promise<void> | null = null;
    /**
     * Set once {@linkcode NativeDevtoolsApi.withdrawEnv} starts, never cleared.
     *
     * Withdrawal happens because the simulator stopped being ours, so there is
     * no state this service could go back to arming. Latching says that once,
     * where clearing `envSetup` alone would leave every later `ensureEnv` free
     * to put the injection back.
     */
    let envRetired = false;

    const activatedBundleIds = new Set<string>();
    /** Stopped by network-capture-stop: no handshake arms them, and no new request is recorded. */
    const stoppedBundleIds = new Set<string>();
    /**
     * Stopped apps whose connected process did not acknowledge Network.disable.
     * That process intercepts until the agent handles it, so the app stays here
     * until its connection closes, a later Network.disable is acknowledged or a
     * start. New processes are not armed.
     */
    const unconfirmedStopBundleIds = new Set<string>();
    const captureMarks = new Map<string, { lastRecord: number; metroPort: number }>();
    const captureGaps = new Set<string>();
    const networkConditions = new Map<string, NetworkThrottle>();
    /** Attach mode: whether the provider's capture was on before Argent first throttled the app. */
    const providerCapture = new Map<string, boolean>();
    const conditionCalls = new Map<string, Promise<unknown>>();
    /** Apps that a failed call may have left partly throttled, so a reset still clears them. */
    const unconfirmedThrottles = new Set<string>();
    const events = new TypedEventEmitter<ServiceEvents>();
    /** Woken whenever a connection is armed, learns its pid or closes. */
    const connectionWaiters = new Set<() => void>();
    /** Counts the closed connections, so a waiter can tell that one closed. */
    let connectionCloses = 0;
    const wakeConnectionWaiters = (): void => {
      for (const wake of [...connectionWaiters]) wake();
    };

    const noteInitFailure = (err: unknown): void => {
      /**
       * Refused because Xcode's component install is pending. That ends when
       * the user installs the components, so counting it would give up for
       * good on a simulator that then works.
       */
      if (err instanceof XcodeFirstLaunchPendingError) return;
      const lastError = err instanceof Error ? err.message : String(err);
      // A tool call can target a simulator before it boots, and booting it ends this refusal.
      const counted =
        initFailure && !simulatorNotBooted(initFailure.lastError) ? initFailure.attempts : 0;
      const attempts = simulatorNotBooted(lastError) ? 1 : counted + 1;
      const givenUp = attempts >= MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS;
      initFailure = { attempts, lastError, givenUp };
      if (givenUp) initRetryAt = performance.now() + NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS;

      const message = givenUp
        ? `[native-devtools] giving up on ${udid} after ${attempts} attempts, retrying in ${NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS / 1000}s: ${lastError}\n`
        : `[native-devtools] init attempt ${attempts}/${MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS} failed for ${udid}: ${lastError}\n`;
      process.stderr.write(message);
    };

    // No latch check. Overlapping callers collapse onto one in-flight promise,
    // so the watcher's 10s poll cannot spawn an attempt per poll and inflate
    // `attempts`.
    const runEnsureEnv = (): Promise<void> => {
      /**
       * Withdrawal has begun or finished. Either way the endpoint variables
       * this would write are the provider's now.
       */
      if (envRetired) return Promise.resolve();
      if (inFlight) return inFlight;

      inFlight = Promise.resolve()
        .then(() => host.setupNativeDevtoolsEnv(udid, endpoint))
        .then(() => {
          envSetup = true;
          initFailure = null;
        })
        .catch((err) => {
          noteInitFailure(err);
          throw err;
        })
        .finally(() => {
          inFlight = null;
        });

      return inFlight;
    };

    /**
     * A given-up service never makes its caller wait: it starts a background
     * attempt once the cooldown has ended and resolves at once, so the caller
     * reads the failure that is still on record. A later call sees the result.
     */
    const retryInBackground = (): Promise<void> => {
      if (!inFlight && performance.now() >= initRetryAt) void runEnsureEnv().catch(() => {});
      return Promise.resolve();
    };

    // Hot path: skip the simctl round-trips once the env has been applied
    // successfully.
    const ensureEnvReady = (): Promise<void> => {
      if (envSetup) return Promise.resolve();
      if (initFailure?.givenUp) return retryInBackground();
      return runEnsureEnv();
    };

    // Recovery path: re-apply the env even when the latch says it's already
    // set, so a sim reboot that cleared DYLD_INSERT_LIBRARIES is repaired.
    // Still honours the cooldown so a hard-failed sim doesn't spin.
    const reverifyEnv = (): Promise<void> => {
      if (initFailure?.givenUp) return retryInBackground();
      return runEnsureEnv();
    };

    const writeMessage = (socket: net.Socket, type: string, payload: unknown): void => {
      socket.write(JSON.stringify({ type, payload }) + "\n");
    };

    const isAppRunning = async (bundleId: string): Promise<boolean> => {
      const runningBundleIds = await host.listRunningBundleIds(udid);
      return runningBundleIds.has(bundleId);
    };

    function sendRpc(
      targetBundleId: string,
      type: "ViewInspector" | "CDP",
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number
    ): Promise<unknown> {
      const conn = connections.get(targetBundleId);
      if (!conn) {
        return Promise.reject(
          new FailureError("Native devtools not connected for bundleId: " + targetBundleId, {
            error_code: FAILURE_CODES.NATIVE_DEVTOOLS_NOT_CONNECTED,
            failure_stage: "native_devtools_rpc_connection",
            failure_area: "tool_server",
            error_kind: "not_found",
          })
        );
      }
      const id = nextRpcId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
        writeMessage(conn.socket, type, { id, method, params });
        setTimeout(() => {
          if (pendingRpc.has(id)) {
            pendingRpc.delete(id);
            reject(
              new FailureError(`${type} RPC timed out: ${method}`, {
                error_code: FAILURE_CODES.NATIVE_DEVTOOLS_RPC_TIMEOUT,
                failure_stage: "native_devtools_rpc_request",
                failure_area: "tool_server",
                error_kind: "timeout",
              })
            );
          }
        }, timeoutMs);
      });
    }

    /** Resolves when `test` holds, or false once `timeoutMs` passed or the service was disposed. */
    const waitForConnection = (test: () => boolean, timeoutMs: number): Promise<boolean> => {
      if (test()) return Promise.resolve(true);
      return new Promise((resolve) => {
        const finish = (): void => {
          clearTimeout(timer);
          connectionWaiters.delete(check);
          resolve(!disposed && test());
        };
        const check = (): void => {
          if (disposed || test()) finish();
        };
        const timer = setTimeout(finish, timeoutMs);
        timer.unref();
        connectionWaiters.add(check);
      });
    };

    /**
     * Sends Network.enable unless the connection is armed or already waiting
     * for the reply. The reply arms the connection as its frame is read, before
     * the events after it, unless the app was stopped meanwhile. A connection
     * that does not answer in time stays open and unarmed, because the view
     * tools share it and the app does not dial again; the next start asks again.
     *
     * A lent agent's capture is its provider's: Network.enable would replace
     * the agent's whole network config, the provider's throttling with it. So
     * attach mode only reads whether capture is on, on every call, because the
     * provider can turn it off at any time.
     */
    const enableOn = (bundleId: string, conn: AppConnection): Promise<boolean> => {
      if (conn.armed && !lentSocketPath) return Promise.resolve(true);
      if (conn.enabling) return conn.enabling;
      delete conn.enableFailure;
      const enabling = conn.cdp
        .request(
          lentSocketPath ? "NativeDevtoolsIos.getConditions" : "Network.enable",
          {},
          {
            timeoutMs: NETWORK_ENABLE_TIMEOUT_MS,
            onResult: (result) => {
              // An enable that was on its way at a stop does not arm the app again.
              if (stoppedBundleIds.has(bundleId)) return;
              conn.armed =
                !lentSocketPath || (result as { enabled?: unknown } | null)?.enabled === true;
              if (!conn.armed) conn.enableFailure = PROVIDER_CAPTURE_OFF;
              wakeConnectionWaiters();
            },
          }
        )
        .then(
          () => conn.armed,
          (err: unknown) => {
            if (conn.socket.destroyed || disposed) return false;
            const timedOut = getFailureSignal(err)?.error_kind === "timeout";
            const detail = err instanceof Error ? err.message : String(err);
            conn.enableFailure = lentSocketPath
              ? timedOut
                ? `the agent did not say within ${NETWORK_ENABLE_TIMEOUT_MS / 1000} s whether capture is on; the next call asks again`
                : `the agent did not say whether capture is on (${detail}); the next call asks again`
              : timedOut
                ? `the agent did not acknowledge Network.enable within ${NETWORK_ENABLE_TIMEOUT_MS / 1000} s; network-capture-start asks again`
                : `the agent did not enable capture (${detail}); network-capture-start asks again`;
            process.stderr.write(`[native-devtools ${udid.slice(0, 8)}] ${conn.enableFailure}\n`);
            wakeConnectionWaiters();
            return false;
          }
        )
        .finally(() => {
          if (conn.enabling === enabling) conn.enabling = undefined;
        });
      conn.enabling = enabling;
      return enabling;
    };

    const captureState = (bundleId: string): IosNetworkCaptureState => {
      const conn = connections.get(bundleId);
      if (!conn) {
        return {
          armed: false,
          note: activatedBundleIds.has(bundleId)
            ? "the app is not connected; its next process is armed when it connects"
            : "the app is not connected",
        };
      }
      return {
        armed: conn.armed,
        ...(conn.pid !== undefined ? { pid: conn.pid } : {}),
        // A failure is the answer to the request still on its way, which settles just after.
        ...(conn.armed
          ? {}
          : conn.enableFailure
            ? { note: conn.enableFailure }
            : conn.enabling
              ? { note: lentSocketPath ? WAITING_FOR_CAPTURE_STATE : WAITING_FOR_ENABLE }
              : {}),
      };
    };

    /**
     * Reads the pid of the process that just connected. In attach mode the
     * process is the provider's, so it is never probed.
     */
    const readConnectionPid = async (bundleId: string, conn: AppConnection): Promise<void> => {
      if (lentSocketPath) return;
      const inspection = await host.inspectRunningApp(udid, bundleId).catch(() => null);
      const pid = inspection?.process?.pid;
      if (pid === undefined || disposed || connections.get(bundleId) !== conn) return;
      conn.pid = pid;
      wakeConnectionWaiters();
    };

    /**
     * Settles the open requests of a closed connection: with the process-ended
     * reason when one host check finds the process gone or replaced. Otherwise
     * an agent that dials again can bring the same process back, so they stay
     * open to an end that comes later; one that does not fails them as not
     * reconnected. The same check tells a later body read of the connection's
     * requests whether their process ended.
     */
    const settleClosedConnection = async (bundleId: string, conn: AppConnection): Promise<void> => {
      const store = networkStores.get(bundleId);
      if (lentSocketPath || disposed || !store) return;
      // The same process came back, on a connection that took this one's number.
      const reconnected = (): boolean => connections.get(bundleId)?.index === conn.index;
      const superseded = (): boolean => {
        const live = connections.get(bundleId);
        return live !== undefined && live !== conn;
      };
      if (!store.holdsRecordsOf(conn.index)) {
        // No host probe, but the store learns of the connection: its process
        // is newer than that of each earlier connection.
        store.connectionClosed(conn.index, {
          superseded: superseded(),
          reconnects: conn.reconnects,
        });
        return;
      }
      // Before the check: a request can end while the agent is away, and that
      // end is lost, so the request cannot wait as open for the check. A later
      // end completes it.
      if (conn.reconnects) {
        store.connectionClosed(conn.index, { superseded: superseded(), reconnects: true });
      }
      const inspection = await host.inspectRunningApp(udid, bundleId).catch(() => null);
      if (disposed || reconnected()) return;
      store.connectionClosed(conn.index, {
        superseded: superseded(),
        ...(inspection ? { running: inspection.running } : {}),
        ...(inspection?.process ? { runningPid: inspection.process.pid } : {}),
        ...(conn.pid !== undefined ? { connectionPid: conn.pid } : {}),
        reconnects: conn.reconnects,
      });
    };

    const closeConnection = (bundleId: string, conn: AppConnection): void => {
      conn.cdp.close();
      conn.armed = false;
      if (connections.get(bundleId) === conn) {
        connections.delete(bundleId);
        unconfirmedStopBundleIds.delete(bundleId);
      }
      const known = reconnectingProcesses.get(bundleId);
      if (known?.index === conn.index) known.closedAt = Date.now();
      connectionCloses += 1;
      wakeConnectionWaiters();
      void settleClosedConnection(bundleId, conn);
    };

    function sendViewInspectorRpc(
      targetBundleId: string,
      method: InspectorMethod,
      params: Record<string, unknown> = {}
    ): Promise<unknown> {
      // A heavy cold start can stall the app for several seconds, and the flow
      // runner re-reads the hierarchy through exactly that window. Give the
      // flows' workhorse read time to ride the stall out instead of failing the
      // step — mirroring the Android devtools client's 5s default / 15s
      // getHierarchy tiers. Everything else (including the per-read
      // Application.getState probe and the interactive point queries) keeps the
      // 5s ceiling so one-shot agent tools stay snappy on a wedged app. The e2e
      // runner's hit test rides along each tree read, which goes on without its
      // answer, so it waits 1s at most, as does its touch check (a transition,
      // or motion at the points a step presses), which a settle asks once its
      // tree stops changing.
      const timeoutMs =
        method === "ViewHierarchy.getFullHierarchy"
          ? 15_000
          : method === "ViewHierarchy.hitTestPoints" || method === "ViewHierarchy.touchesDropped"
            ? 1_000
            : 5_000;
      return sendRpc(targetBundleId, "ViewInspector", method, params, timeoutMs);
    }

    /** A CDP request over the connection's requester, which also sends Network.enable. */
    const sendCdpRpc = (
      targetBundleId: string,
      method: string,
      params: Record<string, unknown> = {}
    ): Promise<unknown> => {
      const conn = connections.get(targetBundleId);
      if (!conn) {
        return Promise.reject(
          new FailureError("Native devtools not connected for bundleId: " + targetBundleId, {
            error_code: FAILURE_CODES.NATIVE_DEVTOOLS_NOT_CONNECTED,
            failure_stage: "native_devtools_rpc_connection",
            failure_area: "tool_server",
            error_kind: "not_found",
          })
        );
      }
      return conn.cdp.request(method, params, { timeoutMs: 5_000 });
    };

    const readCaptureEnabled = async (bundleId: string): Promise<boolean> => {
      const state = await sendCdpRpc(bundleId, "NativeDevtoolsIos.getConditions").catch(() => null);
      return (state as { enabled?: unknown } | null)?.enabled !== false;
    };

    const noteProviderCapture = async (bundleId: string): Promise<void> => {
      if (!lentSocketPath || providerCapture.has(bundleId)) return;
      providerCapture.set(bundleId, await readCaptureEnabled(bundleId));
    };

    /**
     * Clearing the throttle must not turn off capture that someone else relies on.
     * An activation of a lent agent only reads the provider's capture, so there
     * only the provider's setting counts.
     */
    const keepsCapture = (bundleId: string): boolean =>
      lentSocketPath ? providerCapture.get(bundleId) === true : activatedBundleIds.has(bundleId);

    /** Attach mode: outlives a crashed tool-server, so a later reset clears only a throttle Argent set. */
    const ownedThrottlePath = (bundleId: string): string =>
      path.join(
        os.tmpdir(),
        `argent-throttle-${encodeURIComponent(deviceKeyOf(udid))}-${encodeURIComponent(bundleId)}`
      );

    /** The conditions as the agent reports them back: offline drops the rest, throughput is whole bytes/s. */
    const conditionsKey = (state: Record<string, unknown> | null): string => {
      if (state?.offline === true) return "offline";
      const amount = (key: string) => Math.max(0, Number(state?.[key]) || 0);
      return JSON.stringify([
        Math.round(amount("latency")),
        Math.trunc(amount("downloadThroughput")),
        Math.trunc(amount("uploadThroughput")),
      ]);
    };

    /** Until the agent confirms a change, either the earlier or the new conditions may be live. */
    const readOwnedKeys = (bundleId: string): string[] =>
      fs.existsSync(ownedThrottlePath(bundleId))
        ? fs.readFileSync(ownedThrottlePath(bundleId), "utf8").split("\n")
        : [];

    const recordOwnedKeys = (bundleId: string, keys: string[]): void => {
      if (lentSocketPath) fs.writeFileSync(ownedThrottlePath(bundleId), keys.join("\n"));
    };

    const applyThrottle = async (bundleId: string, throttle: NetworkThrottle): Promise<void> => {
      await noteProviderCapture(bundleId);
      const key = conditionsKey(throttle.conditions);
      recordOwnedKeys(bundleId, [...readOwnedKeys(bundleId), key]);
      await sendCdpRpc(bundleId, "NativeDevtoolsIos.configure", {
        bypassPorts: [throttle.metroPort],
      });
      await sendCdpRpc(bundleId, "Network.emulateNetworkConditions", { ...throttle.conditions });
      recordOwnedKeys(bundleId, [key]);
    };

    const clearThrottle = async (bundleId: string): Promise<void> => {
      await sendCdpRpc(bundleId, "NativeDevtoolsIos.configure", { bypassPorts: [] });
      await sendCdpRpc(bundleId, keepsCapture(bundleId) ? "Network.enable" : "Network.disable");
      providerCapture.delete(bundleId);
      fs.rmSync(ownedThrottlePath(bundleId), { force: true });
    };

    const isEmulating = (state: Record<string, unknown> | null): boolean =>
      state?.offline === true ||
      ["latency", "downloadThroughput", "uploadThroughput"].some((key) => Number(state?.[key]) > 0);

    /** A crashed tool-server leaves its throttle and loses its record of the provider's capture, so keep capture on. */
    const clearLeftoverThrottle = async (bundleId: string): Promise<void> => {
      if (!lentSocketPath || !fs.existsSync(ownedThrottlePath(bundleId))) return;
      const method = "NativeDevtoolsIos.getConditions";
      const state = (await sendCdpRpc(bundleId, method).catch((err: unknown) => {
        if (err instanceof Error && err.message.endsWith(`Unsupported method: ${method}`))
          return null;
        throw err;
      })) as Record<string, unknown> | null;
      if (!isEmulating(state) || !readOwnedKeys(bundleId).includes(conditionsKey(state))) {
        fs.rmSync(ownedThrottlePath(bundleId), { force: true });
        return;
      }
      providerCapture.set(bundleId, true);
      await clearThrottle(bundleId);
    };

    /**
     * Sends the bypass and the conditions together, after the new connection,
     * Network.enable or Network.disable that reset the conditions. The app
     * reads the two in order. A wait for the bypass reply would leave the app
     * unthrottled for that round trip.
     */
    const reapplyThrottle = (bundleId: string, throttle: NetworkThrottle): void => {
      const reapplying = async (): Promise<void> => {
        await noteProviderCapture(bundleId);
        await Promise.all([
          sendCdpRpc(bundleId, "NativeDevtoolsIos.configure", {
            bypassPorts: [throttle.metroPort],
          }),
          sendCdpRpc(bundleId, "Network.emulateNetworkConditions", { ...throttle.conditions }),
        ]);
      };
      reapplying().catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[native-devtools] could not re-apply network conditions to ${bundleId}: ${reason}\n`
        );
      });
    };

    /** A new connection and Network.enable both reset the app's conditions. */
    const reapplyStoredThrottle = (bundleId: string): void => {
      const throttle = networkConditions.get(bundleId);
      if (throttle) reapplyThrottle(bundleId, throttle);
    };

    /**
     * Arms the connection, and sends the app's throttle after the
     * Network.enable that resets it. A lent agent's capture is only read, so
     * its conditions stay.
     */
    const armOn = (bundleId: string, conn: AppConnection): Promise<boolean> => {
      const sendsEnable = !lentSocketPath && !conn.armed && !conn.enabling;
      const arming = enableOn(bundleId, conn);
      if (sendsEnable) reapplyStoredThrottle(bundleId);
      return arming;
    };

    const storeThrottle = (bundleId: string, throttle: NetworkThrottle | null): void => {
      if (throttle) networkConditions.set(bundleId, throttle);
      else networkConditions.delete(bundleId);
    };

    /** A provider keeps the app connected after Argent leaves, so the app would stay throttled. */
    const releaseLentThrottles = async (): Promise<void> => {
      const throttled = new Set([...networkConditions.keys(), ...unconfirmedThrottles]);
      const cleared = [...throttled]
        .filter((bundleId) => connections.has(bundleId))
        .map((bundleId) => clearThrottle(bundleId).catch(() => {}));
      await Promise.race([
        Promise.all(cleared),
        new Promise((resolve) => setTimeout(resolve, LENT_RELEASE_TIMEOUT_MS).unref()),
      ]);
    };

    const updateNetworkConditions = async (
      bundleId: string,
      throttle: NetworkThrottle | null
    ): Promise<void> => {
      const previous = networkConditions.get(bundleId) ?? null;
      storeThrottle(bundleId, throttle);
      if (!connections.has(bundleId)) return;
      if (!throttle && !previous && !unconfirmedThrottles.has(bundleId)) {
        await clearLeftoverThrottle(bundleId);
        return;
      }
      try {
        if (throttle) await applyThrottle(bundleId, throttle);
        else await clearThrottle(bundleId);
        unconfirmedThrottles.delete(bundleId);
      } catch (err) {
        if (throttle) unconfirmedThrottles.add(bundleId);
        if ((networkConditions.get(bundleId) ?? null) === throttle) {
          storeThrottle(bundleId, previous);
        }
        throw err;
      }
    };

    const settleRpc = (payload: { id: number; result?: unknown; error?: { message: string } }) => {
      const pending = pendingRpc.get(payload.id);
      if (!pending) return;
      pendingRpc.delete(payload.id);
      if (payload.error) {
        pending.reject(
          new FailureError(payload.error.message, {
            error_code: FAILURE_CODES.NATIVE_DEVTOOLS_RPC_ERROR,
            failure_stage: "native_devtools_rpc_response",
            failure_area: "tool_server",
            error_kind: "subprocess",
          })
        );
      } else pending.resolve(payload.result);
    };

    // Stale socket file from a crashed previous run (unix-only). Never in
    // attach mode: that path is the provider's live socket, not ours.
    if (transport === "unix" && !lentSocketPath) {
      try {
        fs.unlinkSync(socketPath);
      } catch {
        /* best-effort */
      }
    }

    // Drives one agent connection: the handshake, the network records it feeds
    // and the RPC responses it answers with. Same wire protocol whether our
    // dylib dialled in or we dialled out to a lent socket, so only who connects
    // differs.
    const serveAgentConnection = (socket: net.Socket, onHandshake?: () => void) => {
      let bundleId: string | null = null;
      let conn: AppConnection | null = null;
      attachNdjsonReader(socket, {
        onDropped: reportDroppedFrameToStderr(`native-devtools ${udid.slice(0, 8)}`),
        onMessage: (parsed) => {
          if (socket.destroyed) return;
          const msg = parsed as { type: string; payload: any };

          // Handshake: must be the first message.
          if (bundleId === null) {
            if (msg.type !== "Control") return;
            if (typeof msg.payload !== "object" || msg.payload === null) {
              socket.destroy();
              return;
            }
            const id = msg.payload.bundleId;
            // Simulator launchd can inject the agent into Apple apps too. They
            // aren't targets, and a suspended one won't answer app-state reads.
            if (typeof id !== "string" || !isInjectableBundleId(id)) {
              socket.destroy();
              return;
            }
            bundleId = id;

            // An agent that numbers its connections dials again after a close.
            // A lent agent's connection is its provider's, which keeps today's rules.
            const handshakePid = lentSocketPath ? undefined : handshakeCount(msg.payload.pid);
            const dial = lentSocketPath ? undefined : handshakeCount(msg.payload.dial);
            const reconnects = dial !== undefined && handshakePid !== undefined;
            const earlier = reconnectingProcesses.get(bundleId);
            // The same process back: its records keep their number, so the end
            // of a request from before the drop completes its record. Dial 1 is
            // a launch, also when the system gave it an earlier process's pid.
            const sameProcess =
              reconnects && dial > 1 && earlier?.pid === handshakePid ? earlier : undefined;

            // The same app reconnecting (fast restart) supersedes the old socket.
            const existing = connections.get(bundleId);
            if (existing) {
              closeConnection(bundleId, existing);
              existing.socket.destroy();
            }
            // Another process took the place of one that could have come back:
            // the requests that one left open never end.
            if (earlier && !sameProcess) {
              networkStores.get(bundleId)?.connectionClosed(earlier.index, { superseded: true });
              reconnectingProcesses.delete(bundleId);
            }

            conn = {
              socket,
              index: sameProcess?.index ?? nextConnectionIndex++,
              cdp: createNdjsonCdpRequester(socket, { label: `native-devtools ${bundleId}` }),
              armed: false,
              reconnects,
              ...(handshakePid !== undefined ? { pid: handshakePid } : {}),
              ...(sameProcess?.launchRecorded ? { launchRecorded: true } : {}),
            };
            connections.set(bundleId, conn);
            if (reconnects) {
              reconnectingProcesses.set(bundleId, {
                pid: handshakePid,
                index: conn.index,
                launchRecorded: conn.launchRecorded === true,
              });
            }
            if (!networkStores.has(bundleId)) {
              const app = bundleId;
              networkStores.set(
                app,
                createIosNetworkRecords(
                  () => captureState(app),
                  {
                    liveConnection: () => connections.get(app)?.index,
                    request: (index, method, params, timeoutMs) => {
                      const live = connections.get(app);
                      return live?.index === index
                        ? live.cdp.request(method, params, { timeoutMs })
                        : Promise.reject(closedBeforeRequest(app, method));
                    },
                    canReconnect: (index) =>
                      !disposed && reconnectingProcesses.get(app)?.index === index,
                  },
                  () => !stoppedBundleIds.has(app)
                )
              );
            }

            // A lent agent's events reach us from this handshake on whether or
            // not capture was asked for. A provider that has the app hands it
            // over as it accepts us, so the app was already running and the
            // gap is the time before the handshake. One that hands it over
            // later had no app yet: its agent arrived with the app's launch.
            if (lentSocketPath && performance.now() - lentConnectedAt < LENT_HANDSHAKE_PROMPT_MS) {
              captureGaps.add(bundleId);
            }
            if (activatedBundleIds.has(bundleId)) {
              if (!lentSocketPath) {
                if (dial === undefined || dial === 1) {
                  // Our own listener hears an app at its launch, so nothing was missed.
                  captureGaps.delete(bundleId);
                  conn.launchRecorded = true;
                  const recorded = reconnectingProcesses.get(bundleId);
                  if (recorded?.index === conn.index) recorded.launchRecorded = true;
                } else if (!sameProcess?.launchRecorded) {
                  // A process that ran before this listener heard it, as after
                  // a tool-server restart, or one heard at its launch with
                  // capture off: its launch was not recorded here.
                  captureGaps.add(bundleId);
                }
              }
              void armOn(bundleId, conn);
            } else {
              reapplyStoredThrottle(bundleId);
            }
            if (conn.pid === undefined) void readConnectionPid(bundleId, conn);
            else wakeConnectionWaiters();
            onHandshake?.();
            return;
          }

          if (msg.type === "CDP" && conn) {
            const p = msg.payload;
            if (conn.cdp.handleResponse(p)) return;
            // Unsolicited events have a method and no id.
            if (p && typeof p.method === "string" && p.id === undefined) {
              networkStores.get(bundleId)?.fold(conn.index, p.method, p.params);
            }
          }

          if (msg.type === "ViewInspector") settleRpc(msg.payload);
        },
      });

      socket.on("close", () => {
        // A fast reconnect may have already replaced and closed this one.
        if (bundleId !== null && conn !== null && connections.get(bundleId) === conn) {
          closeConnection(bundleId, conn);
        }
      });

      socket.on("error", () => {
        // handled via the close event
      });
    };

    // In attach mode nothing dials us, so there is no listener to open.
    const server = lentSocketPath ? null : net.createServer(serveAgentConnection);
    let lentSocket: net.Socket | null = null;
    /** When we connected to the provider's socket. */
    let lentConnectedAt = 0;
    /** Our own hang-up must not read as the provider dropping us. */
    let disposed = false;

    if (lentSocketPath) {
      /**
       * The socket we are dialling or waiting on. Shutdown can land in either
       * wait and the registry has no instance to dispose until we return, so
       * hanging up here is what ends the wait. The registry then reports the
       * teardown rather than the error this causes.
       */
      let pending: net.Socket | null = null;
      const hangUp = () => pending?.destroy(new Error("the service was torn down"));
      signal?.addEventListener("abort", hangUp, { once: true });

      /**
       * Dial the provider's socket, which plays the agent's side. Failing here
       * beats degrading, the descriptor advertised it, so a refusal is worth
       * saying out loud rather than surfacing later as empty results.
       */
      lentSocket = await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(lentSocketPath);
        pending = socket;

        const onError = (err: NodeJS.ErrnoException) => {
          socket.destroy();

          reject(
            new FailureError(
              `${NATIVE_DEVTOOLS_NAMESPACE} could not attach to the socket its provider published ` +
                `at ${lentSocketPath}: ${err.code ?? err.message}. The provider may have stopped ` +
                `serving it — run list-devices to see what it is offering now.`,
              {
                error_code: FAILURE_CODES.NATIVE_DEVTOOLS_ATTACH_FAILED,
                error_kind: "network",
                failure_area: "tool_server",
                failure_stage: "native_devtools_attach",
              }
            )
          );
        };

        socket.once("error", onError);

        socket.once("connect", () => {
          socket.off("error", onError);
          resolve(socket);
        });

        /** Torn down during the capability check, before we subscribed. */
        if (signal?.aborted) hangUp();
      });

      const attached = lentSocket;
      lentConnectedAt = performance.now();

      /**
       * Hold the factory until the provider's opening `Control` frame puts the
       * app in `connections`. Accept alone proves only that the provider is
       * listening and the readiness gate passes attach mode straight through
       * (`provider_attached`), so the app has to be there before the first RPC.
       *
       * @see {@linkcode NATIVE_DEVTOOLS_ATTACH_HANDSHAKE_TIMEOUT_MS}
       */
      const hungUpBeforeHandshake = await new Promise<boolean>((resolve) => {
        const finish = (hungUp: boolean) => {
          clearTimeout(timer);
          attached.off("close", onClose);
          resolve(hungUp);
        };

        const onClose = () => finish(true);
        const timer = setTimeout(() => finish(false), NATIVE_DEVTOOLS_ATTACH_HANDSHAKE_TIMEOUT_MS);

        attached.once("close", onClose);
        serveAgentConnection(attached, () => finish(false));
        /** Closed before we got here, so `close` has already fired. */
        if (attached.destroyed) onClose();
      });

      signal?.removeEventListener("abort", hangUp);

      /**
       * Nothing to keep: the registry sets `node.instance` only once the
       * factory resolves, so a rejection here leaves the next call to attach
       * afresh, exactly as a hang-up after resolving does.
       */
      if (hungUpBeforeHandshake) {
        throw new FailureError(
          `${NATIVE_DEVTOOLS_NAMESPACE} lost the agent connection its provider was lending ` +
            `before the provider named the app it serves. Retry the call to attach again; if it ` +
            `keeps failing, run list-devices to see what the provider is offering now.`,
          {
            error_code: FAILURE_CODES.NATIVE_DEVTOOLS_ATTACH_LOST,
            error_kind: "network",
            failure_area: "tool_server",
            failure_stage: "native_devtools_attach",
          }
        );
      }

      /**
       * A provider hangs up when the app it was lending goes away. We are the
       * client here, so nothing re-dials on its own. Terminating lets the
       * registry tear the service down and re-run this factory on the next
       * call, which attaches to whatever the provider is serving then.
       */
      lentSocket.once("close", () => {
        if (disposed) return;

        events.emit(
          "terminated",
          new FailureError(
            `${NATIVE_DEVTOOLS_NAMESPACE} lost the agent connection its provider was lending.`,
            {
              error_code: FAILURE_CODES.NATIVE_DEVTOOLS_ATTACH_LOST,
              error_kind: "network",
              failure_area: "tool_server",
              failure_stage: "native_devtools_attach_lifecycle",
            }
          )
        );
      });
    } else if (endpoint.transport === "tcp") {
      // `endpoint.port` is undefined here — bind ephemeral and write the
      // realized port back so each per-device instance gets its own.
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(endpoint.port ?? 0, "127.0.0.1", () => {
          server!.off("error", reject);
          const addr = server!.address();
          if (addr === null || typeof addr === "string") {
            server!.close();
            reject(new Error("native-devtools server failed to bind a TCP port"));
            return;
          }
          endpoint.port = addr.port;
          resolve();
        });
      });
      // Wire the reverse tunnel (no-op on local) before ensureEnv, so the
      // dylib's first dial — which can happen as soon as the env is written —
      // lands on our listener.
      try {
        await host.startProxy(udid, endpoint.port!);
      } catch (err) {
        // dispose never runs: the registry sets `node.instance` only after
        // factory() resolves.
        server!.close();
        throw err;
      }
    } else {
      await bindNativeDevtoolsUnixSocket(server!, socketPath);
    }
    // A process older than this dialed a listener we no longer hold: it needs
    // relaunching however well-injected it looks, unless its agent dials again
    // (see mayStillDialIn). Stamped after the bind, so no dial can land before it.
    const listeningSince = Date.now();
    /** Whether a process from before this listener may still reach it. */
    const mayStillDialIn = (listenerAgeMs: number): boolean =>
      endpoint.transport === "unix" && listenerAgeMs < NATIVE_DEVTOOLS_RECONNECT_WINDOW_MS;

    // Tolerate ensureEnv failure: throwing here would leak `server` — the
    // registry's `_teardown` skips dispose when `node.instance` is never set.
    // The watcher retries on subsequent polls. Attach mode has no env of ours
    // to arm: the provider owns the injection.
    if (!lentSocketPath) {
      await ensureEnvReady().catch(() => {});
    }

    const api: NativeDevtoolsApi = {
      /**
       * Attach mode: the provider armed the injection, so the env is by
       * definition ready and there is nothing of ours to re-apply.
       */
      isEnvSetup: () => (lentSocketPath ? true : envSetup),
      socketPath: lentSocketPath ?? socketPath,
      ensureEnvReady: lentSocketPath ? () => Promise.resolve() : ensureEnvReady,
      reverifyEnv: lentSocketPath ? () => Promise.resolve() : reverifyEnv,
      retryEnvNow: lentSocketPath ? () => Promise.resolve() : runEnsureEnv,
      armsEnv: !lentSocketPath,
      withdrawEnv: lentSocketPath
        ? () => Promise.resolve()
        : async () => {
            /**
             * Close the door before opening the other one. An `ensureEnv` that
             * is still writing `DYLD_INSERT_LIBRARIES` and the endpoint
             * variable would otherwise land after the withdrawal and re-arm the
             * simulator we are handing back. Its success path sets `envSetup`
             * too, so even the latch would agree it was armed. Retiring first
             * stops the next attempt, awaiting the current one means there is
             * nothing left in flight to undo our undo.
             */
            envRetired = true;
            await inFlight?.catch(() => {});

            await host.withdrawNativeDevtoolsEnv(udid, endpoint);
            /**
             * Drop the latch too: what it recorded is no longer on the device,
             * so a later re-arm must do the work rather than skip it.
             */
            envSetup = false;
          },
      getInitFailure: () => initFailure,

      isConnected: (bundleId) => connections.has(bundleId),
      isAppRunning,
      listConnectedBundleIds: () => [...connections.keys()],

      async appConnectionState(bundleId) {
        if (connections.has(bundleId)) return "connected";
        // Attach mode: every measurement below reads argent's own injection —
        // the launchd env we set, our endpoint, our listener's age. None of it
        // describes a process the provider launched, so the probe would answer
        // about the wrong thing and prescribe restarting somebody else's app.
        if (lentSocketPath) return "provider_attached";
        // Re-apply the env in case a sim reboot cleared DYLD_INSERT_LIBRARIES.
        // Must be reverifyEnv, not ensureEnvReady: the latter latches after the
        // first success and would skip the wiped env. Runs before the probe:
        // it costs several simctl round-trips, and the age comparison below
        // subtracts two clock readings taken either side of the probe, so
        // running it after would read a process that predates the listener as
        // one that never registered.
        await reverifyEnv();

        // Logged, not fatal: a broken probe degrades every app to
        // `indeterminate`, indistinguishable at the tool surface from a
        // genuinely uninspectable one.
        const inspection = await host.inspectRunningApp(udid, bundleId).catch((err: unknown) => {
          process.stderr.write(
            `[native-devtools] app inspection failed for ${bundleId}: ${String(err)}\n`
          );
          return null;
        });
        // The entry check was several simctl round-trips ago; a dial landing
        // since would read as `unregistered` and send the agent to restart a
        // tool-server that had just succeeded. Re-read the live map.
        if (connections.has(bundleId)) return "connected";

        if (inspection === null) return "indeterminate";
        if (!inspection.running) return "not_running";
        if (inspection.process === null) return "indeterminate";

        if (!processCarriesInjection(inspection.process.env, endpoint)) return "stale_process";

        // A process this listener heard, whose connection closed moments ago:
        // its agent is dialing again.
        const known = reconnectingProcesses.get(bundleId);
        if (
          known?.pid === inspection.process.pid &&
          known.closedAt !== undefined &&
          Date.now() - known.closedAt < NATIVE_DEVTOOLS_RECONNECT_WINDOW_MS
        ) {
          return "connecting";
        }

        // Injected, but against which listener? A process older than this
        // service's socket dialed one that no longer exists (a tool-server
        // restart rebinds the same per-udid path to a new inode). Its agent
        // dials again if it is recent enough; else a relaunch dials the live one.
        const listenerAgeMs = Date.now() - listeningSince;
        const processAgeMs = inspection.process.ageMs;
        if (processAgeMs + NATIVE_DEVTOOLS_AGE_SLOP_MS >= listenerAgeMs) {
          if (mayStillDialIn(listenerAgeMs)) return "connecting";
          return "stale_process";
        }
        // Inside the grace the dial is plausibly still in flight; past it, it
        // had its chance.
        if (processAgeMs < NATIVE_DEVTOOLS_CONNECT_BUDGET_MS) return "connecting";
        return "unregistered";
      },

      startNetworkCapture(bundleId, metroPort, waitForConnectionMs = 0) {
        stoppedBundleIds.delete(bundleId);
        unconfirmedStopBundleIds.delete(bundleId);
        // Before the enable, so a request during the arming counts.
        captureMarks.set(bundleId, { lastRecord: lastIosRecordNumber(), metroPort });
        const startedNow = !activatedBundleIds.has(bundleId);
        activatedBundleIds.add(bundleId);
        const conn = connections.get(bundleId);
        if (!conn) {
          // The handshake sends Network.enable for an app in the set above. An
          // answer that does not arm the app ends the wait too.
          return waitForConnection(() => {
            const next = connections.get(bundleId);
            return next?.armed === true || next?.enableFailure !== undefined;
          }, waitForConnectionMs).then(() => connections.get(bundleId)?.armed === true);
        }
        // No gap for a process recorded from its launch: a stop before this start keeps that launch.
        if (startedNow && !lentSocketPath && !conn.launchRecorded) captureGaps.add(bundleId);
        return armOn(bundleId, conn);
      },

      async stopNetworkCapture(bundleId) {
        stoppedBundleIds.add(bundleId);
        activatedBundleIds.delete(bundleId);
        captureGaps.delete(bundleId);
        const conn = connections.get(bundleId);
        if (!conn) return { confirmed: true };
        // The next start sends Network.enable again, whatever became of one on its way now.
        conn.armed = false;
        conn.enabling = undefined;
        delete conn.enableFailure;
        wakeConnectionWaiters();
        if (lentSocketPath) {
          return {
            confirmed: true,
            reason:
              "the device provider keeps its own capture setting for the app; argent records none of its new requests",
          };
        }
        const disabling = conn.cdp.request(
          "Network.disable",
          {},
          { timeoutMs: NETWORK_DISABLE_TIMEOUT_MS }
        );
        // Network.disable also ends the app's throttle, which outlasts the capture.
        // The app reads in order, so the throttle sent now comes after the disable,
        // also when the app answers the disable late or not at all.
        reapplyStoredThrottle(bundleId);
        try {
          await disabling;
          unconfirmedStopBundleIds.delete(bundleId);
          return { confirmed: true };
        } catch (err) {
          // A process whose connection closed sends nothing more, and its next one is not armed.
          if (conn.socket.destroyed || disposed) return { confirmed: true };
          // Not when a start during the wait turned capture on again.
          if (stoppedBundleIds.has(bundleId)) unconfirmedStopBundleIds.add(bundleId);
          const timedOut = getFailureSignal(err)?.error_kind === "timeout";
          const detail = err instanceof Error ? err.message : String(err);
          return {
            confirmed: false,
            reason: `${
              timedOut
                ? `the app did not acknowledge Network.disable within ${NETWORK_DISABLE_TIMEOUT_MS / 1000} s`
                : `the app did not disable capture (${detail})`
            }; argent records none of its new requests, and its next process starts without capture`,
          };
        }
      },

      isNetworkCaptureStarted: (bundleId) => activatedBundleIds.has(bundleId),
      isNetworkCaptureStopped: (bundleId) => stoppedBundleIds.has(bundleId),
      networkCaptureMark: (bundleId) => captureMarks.get(bundleId),

      async refreshLentNetworkCapture(bundleId) {
        if (!lentSocketPath || !activatedBundleIds.has(bundleId)) return;
        const conn = connections.get(bundleId);
        if (conn) await enableOn(bundleId, conn);
      },

      setNetworkConditions: (bundleId, throttle) =>
        withKeyedLock(conditionCalls, bundleId, () => updateNetworkConditions(bundleId, throttle)),

      takeCaptureGap: (bundleId) => captureGaps.delete(bundleId),

      networkRecords: (bundleId) => networkStores.get(bundleId),

      async networkCaptureAfterLaunch(bundleId) {
        if (lentSocketPath) return undefined;
        const stoppedNote = `native network capture is stopped for ${bundleId} (network-capture-stop); this process runs without it until network-capture-start`;
        if (stoppedBundleIds.has(bundleId) && !unconfirmedStopBundleIds.has(bundleId)) {
          return stoppedNote;
        }
        if (!activatedBundleIds.has(bundleId) && !unconfirmedStopBundleIds.has(bundleId)) {
          return undefined;
        }
        let closes = connectionCloses;
        // Without a pid, as when the probe failed, any connection of the app
        // counts.
        const inspection = await host.inspectRunningApp(udid, bundleId).catch(() => null);
        // A dispose during the probe ended the capture, and has already woken the waiters.
        if (disposed) return undefined;
        const pid = inspection?.process?.pid;
        const ofLaunch = (): AppConnection | undefined => {
          const conn = connections.get(bundleId);
          return conn && (pid === undefined || conn.pid === pid) ? conn : undefined;
        };
        // A launch that only brought to the front the process which did not
        // acknowledge the stop leaves that process to intercept.
        const noteWhenStopped = (): string => {
          const conn = unconfirmedStopBundleIds.has(bundleId) ? ofLaunch() : undefined;
          if (!conn) return stoppedNote;
          const pidText = conn.pid !== undefined ? ` (pid ${conn.pid})` : "";
          return `native network capture is stopped for ${bundleId} (network-capture-stop), but its running process${pidText} has not acknowledged Network.disable, so it may still intercept its requests; argent records none of them, and restart-app starts a process without capture`;
        };
        if (stoppedBundleIds.has(bundleId)) return noteWhenStopped();
        const gone = `native network capture is on for ${bundleId}, but no process of it is running after the launch; its next process is armed when it connects`;
        // A launched process that already exited, as after a crash at start,
        // never connects.
        if (inspection?.running === false) return gone;
        // A launch of an app that already runs only brings it to the front.
        // When that process lacks this simulator's injection, or plainly
        // started before this listener and so dialed one we no longer hold,
        // no process will connect, so waiting would only stall the launch,
        // unless the listener is so new that the process may still dial in.
        const running = inspection?.process;
        if (running && !ofLaunch()) {
          if (!processCarriesInjection(running.env, endpoint)) {
            return `native network capture is on for ${bundleId}, but its running process (pid ${running.pid}) was launched without argent's injection for this simulator, so capture cannot be armed in it; call restart-app to start a process that is armed, then network-capture-start again, since a relaunch ends the JS layer's capture`;
          }
          const listenerAgeMs = Date.now() - listeningSince;
          if (
            running.ageMs > listenerAgeMs + NATIVE_DEVTOOLS_AGE_SLOP_MS &&
            !mayStillDialIn(listenerAgeMs)
          ) {
            return `native network capture is on for ${bundleId}, but its running process (pid ${running.pid}) started before this tool-server's native-devtools listener, so it never connects and capture cannot be armed in it; call restart-app to start a process that is armed, then network-capture-start again, since a relaunch ends the JS layer's capture`;
          }
        }
        // A launch is a next call too, so it asks again after a failed ask.
        const asked = ofLaunch();
        if (asked && !asked.armed && !asked.enabling) void enableOn(bundleId, asked);
        // When the app's connection closes and none takes its place, the host
        // tells whether its process exited, as in a crash early in the launch.
        // A close during the probe above counts too.
        let exited = false;
        const watchExit = (): void => {
          if (closes === connectionCloses) return;
          closes = connectionCloses;
          if (connections.has(bundleId)) return;
          void host
            .inspectRunningApp(udid, bundleId)
            .catch(() => null)
            .then((now) => {
              if (now?.running !== false) return;
              exited = true;
              wakeConnectionWaiters();
            });
        };
        connectionWaiters.add(watchExit);
        watchExit();
        try {
          await waitForConnection(() => {
            const conn = ofLaunch();
            return (
              exited || (conn !== undefined && (conn.armed || conn.enableFailure !== undefined))
            );
          }, LAUNCH_ARM_WAIT_MS);
        } finally {
          connectionWaiters.delete(watchExit);
        }
        if (disposed) return undefined;
        // A stop during the wait.
        if (stoppedBundleIds.has(bundleId)) return noteWhenStopped();
        if (exited) return gone;
        let launched = ofLaunch();
        // A process that exits before its first handshake closes no
        // connection, so only the host tells that it is gone.
        if (!launched) {
          const now = await host.inspectRunningApp(udid, bundleId).catch(() => null);
          if (disposed) return undefined;
          // A stop during the lookup.
          if (stoppedBundleIds.has(bundleId)) return noteWhenStopped();
          if (now?.running === false) return gone;
          launched = ofLaunch();
        }
        const shownPid = pid ?? launched?.pid;
        const pidText = shownPid !== undefined ? ` (pid ${shownPid})` : "";
        if (launched?.armed) {
          return `native network capture is armed for ${bundleId}${pidText}; network-capture-stop ends it`;
        }
        if (launched?.enableFailure !== undefined) {
          return `native network capture is on for ${bundleId}, but its process${pidText} is not armed: ${launched.enableFailure}`;
        }
        return launched
          ? `native network capture is on for ${bundleId}, and its new process${pidText} has not acknowledged Network.enable yet; native-network-logs shows when it is armed`
          : `native network capture is on for ${bundleId}, and its new process has not connected yet; native-network-logs shows when it is armed`;
      },

      async getAppState(bundleId) {
        const result = (await sendViewInspectorRpc(bundleId, "Application.getState")) as {
          applicationState?: NativeApplicationState;
          foregroundActiveSceneCount?: number;
          foregroundInactiveSceneCount?: number;
          backgroundSceneCount?: number;
          unattachedSceneCount?: number;
          isFrontmostCandidate?: boolean;
        };
        return {
          bundleId,
          applicationState: result.applicationState ?? "unknown",
          foregroundActiveSceneCount: result.foregroundActiveSceneCount ?? 0,
          foregroundInactiveSceneCount: result.foregroundInactiveSceneCount ?? 0,
          backgroundSceneCount: result.backgroundSceneCount ?? 0,
          unattachedSceneCount: result.unattachedSceneCount ?? 0,
          isFrontmostCandidate: result.isFrontmostCandidate ?? false,
        };
      },

      async detectFrontmostBundleId() {
        const bundleIds = [...connections.keys()];
        if (bundleIds.length === 0) return null;

        const states = await Promise.all(
          bundleIds.map(async (bundleId) => {
            try {
              return await api.getAppState(bundleId);
            } catch {
              return null;
            }
          })
        );

        const appStates = states.filter((state): state is NativeAppState => state !== null);
        const strongCandidates = appStates.filter(
          (state) => state.applicationState === "active" || state.foregroundActiveSceneCount > 0
        );
        if (strongCandidates.length === 1) {
          return strongCandidates[0].bundleId;
        }

        const weakCandidates = appStates.filter(
          (state) => state.applicationState === "inactive" || state.foregroundInactiveSceneCount > 0
        );
        if (strongCandidates.length === 0 && weakCandidates.length === 1) {
          return weakCandidates[0].bundleId;
        }

        return null;
      },

      queryViewHierarchy(bundleId, method, params = {}) {
        return sendViewInspectorRpc(bundleId, method, params);
      },
    };

    const unregisterCaptures = registerIosNetworkCaptures({
      udid,
      // A lent agent's capture is its provider's, so argent has none on there.
      bundleIds: lentSocketPath ? new Set() : activatedBundleIds,
      startedBundleIds: activatedBundleIds,
      stoppedBundleIds,
      unconfirmedStopBundleIds,
      stores: networkStores,
    });

    return {
      api,
      dispose: async () => {
        disposed = true;
        unregisterCaptures();
        wakeConnectionWaiters();
        /**
         * Each app argent started or stopped is asked to turn capture off
         * before its socket closes, so capture ends whatever the agent does
         * when its connection closes. A stopped app is asked again: its stop
         * may have gone unanswered. A lent agent's setting is its provider's.
         */
        if (!lentSocketPath) {
          await Promise.all(
            [...connections]
              .filter(([app]) => activatedBundleIds.has(app) || stoppedBundleIds.has(app))
              .map(([, { cdp }]) =>
                cdp
                  .request("Network.disable", {}, { timeoutMs: DISPOSE_DISABLE_TIMEOUT_MS })
                  .catch(() => undefined)
              )
          );
        }
        if (lentSocketPath) await releaseLentThrottles();
        for (const { socket, cdp } of connections.values()) {
          cdp.close();
          socket.destroy();
        }
        connections.clear();
        activatedBundleIds.clear();
        stoppedBundleIds.clear();
        unconfirmedStopBundleIds.clear();
        captureMarks.clear();
        captureGaps.clear();
        networkStores.clear();
        wakeConnectionWaiters();
        networkConditions.clear();
        unconfirmedThrottles.clear();
        providerCapture.clear();
        /**
         * Attach mode owns only its end of the connection: hang up and leave
         * the provider's socket file and server exactly as they were.
         */
        lentSocket?.destroy();
        server?.close();
        if (transport === "unix" && !lentSocketPath) {
          try {
            fs.unlinkSync(socketPath);
          } catch {
            /* best-effort */
          }
        }
        for (const { reject } of pendingRpc.values()) {
          reject(
            new FailureError("NativeDevtools service disposed", {
              error_code: FAILURE_CODES.NATIVE_DEVTOOLS_SERVICE_DISPOSED,
              failure_stage: "native_devtools_dispose",
              failure_area: "tool_server",
              error_kind: "unknown",
            })
          );
        }
        pendingRpc.clear();
        if (endpoint.transport === "tcp" && !lentSocketPath) {
          await host.stopProxy(udid, endpoint.port!);
        }
      },
      events,
    };
  },
};
