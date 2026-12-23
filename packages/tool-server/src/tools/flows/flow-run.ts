import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  baselineDirFor,
  baselineKeyFor,
  canonicalFlowPath,
  canonicalToolId,
  classifyOnDiskSpelling,
  e2eFileCandidates,
  e2eShadowWarning,
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  SELECTABLE_PLATFORMS,
  flowMemberKey,
  isLiveServiceState,
  MAX_RUN_DEPTH,
  nestedFlowTarget,
  pickE2eFile,
  ToolNotFoundError,
  wrapFailure,
} from "@argent/registry";
import { getE2eBaselinesDirectory } from "@argent/configuration-core";
import type {
  ClientFileDirective,
  DeviceInfo,
  FailureSignal,
  FileInputSpec,
  Registry,
  ResolvedFileInput,
  ToolContext,
  ToolDefinition,
} from "@argent/registry";
import {
  countSteps,
  appIdForPlatform,
  appLaunchArgs,
  appLaunchUrl,
  authoringPlatform,
  assertSafeFlowName,
  assertValidProjectRoot,
  blockSteps,
  chromiumLaunchSpec,
  E2E_FILE_TEMPLATES,
  PROJECT_ROOT_INPUT,
  escapeInline,
  flowVarsProblem,
  flowNameCasingError,
  flowPathCasingError,
  isBlockStep,
  isBeforeVersion3,
  parseFlow,
  flowFormatVersion,
  recordingOfFile,
  resolveStepReferences,
  type BlockStep,
  type FlowFile,
  type FlowStep,
  type Launch,
  windowsPathRefusal,
  callableToolIds,
  unknownToolMessage,
} from "./flow-utils";
import { resolveScriptEnv } from "./flow-script-step";
import {
  createScriptLogBudget,
  mergeScriptEnv,
  type FlowScriptLogBudget,
} from "./script/flow-script-executor";
import {
  ClientProjectAccess,
  clientBaselineDir,
  HostProjectAccess,
  StagedBaselines,
  type ProjectAccess,
} from "./project-access";
import {
  UPLOAD_STAGE_BY_KIND,
  prepareToolStepInputs,
  toolFilePathHints,
  toolStepUploadIssue,
  uploadUpdateHint,
  withClientPaths,
  type PreparedToolStep,
  type ToolFileFix,
} from "./flow-tool-inputs";
import { RECORDING_TOOL_IDS } from "./flow-add-step";
import { runFlowScriptStep } from "./flow-script-step";
import {
  fragmentLoadRefusal,
  fragmentUnsetVarProblem,
  guardRunHop,
  leadingLaunch,
  leadingLaunchRefusal,
  loadRunHop,
  nestedRunRefusal,
  deviceBlockRefusal,
  devicesFragmentRefusal,
  refusedArgRefusal,
  runDisplayFor,
  walkFlow,
  unrunnableScriptRefusal,
  unsetVarRefusal,
  walkSteps,
  type PreflightRefusal,
  type RunStackEntry,
  type ToolSchemaLookup,
} from "./flow-preflight";
import { describeWhenCondition, settingValueLabel, stepTarget } from "./flow-step-definitions";
import { evaluateOutputCheck, StepReferenceError, type FlowOutput } from "./flow-output";
import type { FlowVars } from "./flow-vars";
import { sleepOrAbort } from "../../utils/timing";
import { invokeSubTool, describeNestedParamError } from "../../utils/sub-invoke";
import { supportsFlowTree } from "./flow-tree";
import { iosDeviceRunnerRef } from "../../blueprints/ios-device-runner";
import {
  bindTestDevices,
  deviceResolutionError,
  resolveFlowDevice,
  assertDeviceMeetsRequires,
  assertPlatformMeetsRequires,
  bindDeviceArgs,
  flowRequiresDevice,
  flowScopesDevice,
  stepRequiresDevice,
  type FlowPlatform,
} from "./flow-device";
import { isNestedOrchestratorTool } from "./flow-nested-outcome";
import { uprightLegacyPoints } from "./flow-legacy-points";
import { inCoordinateSpace } from "../../utils/ios-ui-orientation";
import { toolResultVerdict } from "../../utils/tool-result-verdict";
import { findInCauseChain } from "../../utils/format-error";
import {
  runDirective,
  invokeOnDevice,
  ABORTED_OUTCOME,
  probeWhenCondition,
  actedOnThrow,
  type ActionEnv,
  type DirectiveOutcome,
} from "./flow-actions";
import { isNativeDevtoolsBlockResult } from "../../blueprints/native-devtools";
import {
  NATIVE_READY_POLL_MS,
  NATIVE_READY_TIMEOUT_MS,
  waitForForegroundApp,
} from "./flow-launch-ready";
import { androidDevtoolsRef, type AndroidDevtoolsApi } from "../../blueprints/android-devtools";
import {
  chromiumCdpRef,
  ensureCdpReachable,
  CHROMIUM_CDP_NAMESPACE,
  type ChromiumCdpApi,
} from "../../blueprints/chromium-cdp";
import { bootElectronApp, killChromiumByPortAndWait } from "../devices/boot-electron";
import { untrackChromiumPort } from "../../utils/chromium-discovery";
import { isChromiumWindowHidden } from "../../utils/chromium-visibility";
import {
  isIosPhysicalDevice,
  isIosSimulator,
  isMacosBundleId,
  macosAppIdFromBundleId,
  parseChromiumCdpPort,
  resolveDevice,
} from "../../utils/device-info";
import { assertSupported, InvalidToolInputError, MACOS_APPS_FLAG } from "../../utils/capability";
import { FLAG_ENUM_META_KEY } from "../../utils/flag-gated-text";
import { getTrackedMacosApp, otherWorktreeOfBuild } from "../../utils/macos-apps";
import { createRunFlowTool as createVersion2RunFlowTool } from "./version-2/flow-run";
import {
  runSnapshot,
  warmSnapshotCapture,
  DEFAULT_MAX_MISMATCH,
  type SnapshotArtifacts,
} from "./flow-visual";
import type { ArtifactHandle } from "../../artifacts";
import { SECRET_PLACEHOLDER_MARKER } from "../../utils/secrets";
import { URL_LAUNCH_SUPPORTED, urlLaunchUnsupported } from "../../utils/launch-url";
import { describeVega } from "../describe/platforms/vega";
import { isIosSimulatorAppleAppScheme, isWebScheme, urlScheme } from "../../utils/url-schemes";
import { holdStatusBar, reassertStatusBar } from "../../utils/status-bar-pins";
import {
  claimKey,
  claimPickedDevice,
  claimPickedDevices,
  deviceClaims,
} from "../../utils/device-claims";

// A dual-source call (name + e2e_test_path) must be diagnosed by the schema's
// exactly-one rule, not by whether either unused file happens to exist:
// - unwrapWhenSet: e2e_test_path is caller-authored, so alongside name zod still
//   sees it — dropping it would silently run the saved flow instead.
// - skipWhenSet: e2e_test_file is client-derived, so alongside e2e_test_path it is
//   dropped; the caller never authored it.
export const E2E_TEST_FILE_INPUTS: FileInputSpec[] = [
  {
    target: "e2e_test_path",
    path: "${e2e_test_path}",
    kind: "file",
    optional: true,
    unwrapWhenSet: "name",
    collect: "flow",
  },
  {
    target: "e2e_test_file",
    // A client that predates `paths` reads the legacy dir only.
    path: "${project_root}/.argent/flows/${name}.yaml",
    paths: E2E_FILE_TEMPLATES,
    kind: "file",
    skipWhenSet: "e2e_test_path",
    collect: "flow",
  },
  ...PROJECT_ROOT_INPUT,
];

export type StepStatus = "pass" | "fail" | "skip" | "error";

export interface StepReport {
  index: number;
  kind: FlowStep["kind"];
  status: StepStatus;
  /**
   * Machine-readable explanation of the outcome. Always set when the step did
   * not pass; also set on some passing reports whose result is self-narrating —
   * the `when:` guard marker, snapshot passes, a `script` step carrying an
   * executor note (`scriptVerdict`, in flow-script-step.ts), and a chromium
   * `launch` whose instance the runner booted and owns. An attach to an instance
   * the runner does not own reports no reason.
   */
  reason?: string;
  /**
   * The step passed, but the WAY it passed weakens it as proof. Rendered as a
   * "⚠" suffix by the MCP client, and under the step line by the CLI. Raised by
   * `await: { idle: true }` whenever the screen could not be proved settled, and
   * by a selector-less gesture (coordinate `tap`/`long-press`/`swipe`,
   * centre-anchored `pinch`/`rotate`) that a tree-source outage left unsettled:
   * it is dispatched regardless, and the warning is the only thing separating it
   * from one that waited. Also raised by a launch whose native network
   * capture note differs from the last one reported for that app
   * ({@link networkCaptureWarning}).
   */
  warning?: string;
  /**
   * A step line of a recording that failed after it changed the device: what
   * it did, as "scrolled 3 times". Absent in a replay.
   */
  acted?: string;
  /** Underlying tool id for `tool` steps. */
  tool?: string;
  /** Tool result for `tool` steps. */
  result?: unknown;
  /** The tool's adapter output hint (e.g. "image"), for clients that render it. */
  outputHint?: string;
  /** The args the tool ran with (device id injected). */
  args?: unknown;
  /** Echo message, control characters escaped. */
  message?: string;
  /**
   * The e2e test a step belongs to: the run's own name, or for a fragment (a
   * `run` step and the steps it expands) the target's basename stem; when that
   * stem collides with the top-level test's name, the as-written path minus
   * `.yaml`, control characters escaped (`./<stem>` for a bare spelling).
   * Renderers distinguish fragment steps by this differing from the report's
   * `e2eTest`, which the collision fallback guarantees: both disambiguated
   * shapes contain a `/`, which FLOW_NAME_PATTERN forbids.
   */
  e2eTest?: string;
  /** @deprecated Same value as `e2eTest`, kept for clients that predate it. */
  flow?: string;
  /**
   * Human-readable "what this step acts on" — the selector for directive
   * steps, the snapshot name — so a report line reads `tap "Clear logs"`,
   * not a bare `tap`. Display-only.
   */
  target?: string;
  /**
   * Baseline key stem (`<name>__<platform>-WxH`, plus `-crop-<hash>` for
   * cropOn snapshots) for snapshot steps that carry artifacts — clients
   * exporting them (the CLI's `--output`) name files by it.
   */
  snapshotKey?: string;
  /**
   * Set beside `snapshotKey` when a remote simulator took the capture. The key
   * names a device class, not a host, so a local run of the same class reports
   * the same one, and a client naming files by it needs this to keep the two
   * runs' files apart.
   */
  snapshotRemote?: true;
  /**
   * Snapshot-step artifacts (baseline/current/diff), or `screen` on any other
   * step that failed: the device as it was when the step failed. Materializable
   * handles.
   */
  artifacts?: SnapshotArtifacts | { screen: ArtifactHandle };
  scriptLog?: string;
  scriptLogTruncated?: boolean;
  /**
   * Nesting depth for display: omitted at top level, +1 inside each nesting
   * step's expanded steps. The report is a flat list with no block-end marker,
   * so renderers cannot reconstruct depth downstream.
   */
  depth?: number;
  /**
   * Wall-clock milliseconds the runner spent on this step. Absent on a step
   * that reports `skip`, except an unmet `when:` marker. A `when:` marker times
   * only its guard and a `run:` marker only the fragment load; the steps they
   * expand time themselves.
   */
  durationMs?: number;
  /** When the runner started this step, in epoch ms. Set wherever `durationMs` is. */
  startedAt?: number;
  /**
   * The step is from a `shutdown:` block: the test's own, or a fragment's,
   * which runs after the test's steps whatever their outcome.
   */
  shutdown?: true;
  /**
   * The name, from the test's `devices:`, of the device the step ran on: set
   * on each line of a `device:` block, its own included. Absent elsewhere.
   */
  device?: string;
}

export interface FlowRunResult {
  /** The e2e test's name. */
  e2eTest: string;
  /** @deprecated Same value as `e2eTest`, kept for clients that predate it. */
  flow: string;
  /** The device the run started on; "" for a run with no device or with several. */
  device: string;
  /** A multi-device run's device id for each name of the test's `devices:`. */
  devices?: Record<string, string>;
  executionPrerequisite: string;
  ok: boolean;
  /**
   * The run was cancelled mid-flight — set so a FAIL whose step statuses are
   * all pass/skip is self-explanatory. Absent on completed runs.
   */
  aborted?: boolean;
  /** A `shutdown:` step failed or errored, so the run cleaned up only partly. Absent otherwise. */
  shutdownFailed?: true;
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
  steps: StepReport[];
  startedAt: number;
  durationMs: number;
  /**
   * The snapshot baselines a run over a link wrote, as base64 client-file
   * directives: the client writes each into the run's baseline directory and
   * puts its path, or `{ path, error }`, in its place.
   */
  baselineWrites?: ClientFileDirective[];
  /** A test of the same name that this one hides ({@link e2eShadowWarning}). */
  warning?: string;
}

export interface FlowPrerequisiteNotice {
  /** The e2e test's name. */
  e2eTest: string;
  /** @deprecated Same value as `e2eTest`, kept for clients that predate it. */
  flow: string;
  notice: string;
  executionPrerequisite: string;
  warning?: string;
}

/**
 * The tools a `tool:` step can start a nested `flow-execute` with: itself, and
 * `e2e-add-step`, whose step line can run one live.
 */
const FLOW_STARTING_TOOLS: ReadonlySet<string> = new Set(["e2e-execute", "e2e-add-step"]);

/**
 * The args a nested `flow-execute` is dispatched with: a run that updates its
 * baselines updates those of the flows it runs too, unless the step sets
 * `updateBaselines` itself. Every other tool gets its args as they are.
 */
function nestedRunArgs(
  state: Pick<ExecState, "updateBaselines">,
  tool: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  return canonicalToolId(tool) === "e2e-execute" &&
    state.updateBaselines &&
    args.updateBaselines === undefined
    ? { ...args, updateBaselines: true }
    : args;
}

/** A root e2e test refused at load time, before anything ran. */
function preflightFailure(refusal: PreflightRefusal): FailureError {
  return new FailureError(refusal.message, {
    error_code: refusal.code,
    failure_stage: "flow_run_validate",
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

/**
 * The refusal of a top-level run whose root e2e test is the file of a live
 * recording. Every recorded step is on disk at once, so the run would pass like
 * a saved test while the finish's fragment cleanup, device release, and
 * summary never happen. `e2e-check` reports it too.
 */
export async function openRecordingRefusal(
  root: RootTest,
  ctx: ToolContext | undefined
): Promise<PreflightRefusal | undefined> {
  // A run that a `tool: e2e-execute` step starts, in a recording or a replay,
  // carries the run stack of that step; only a call from outside is refused.
  if (ctx?.flowStack !== undefined) return undefined;
  const files = [root.canonicalPath];
  // Over a link the file is a temp copy here: match the client's paths.
  if (root.viaUpload) {
    const input = ctx?.fileInputs?.e2e_test_path ?? ctx?.fileInputs?.e2e_test_file;
    if (input) files.push(input.clientPath, ...(input.canonical ? [input.canonical] : []));
  }
  const session = recordingOfFile(files);
  if (!session) return undefined;
  const steps = countSteps(session.flow.steps);
  return {
    code: FAILURE_CODES.FLOW_RECORDING_OPEN,
    message:
      `The recording "${session.name}" (${steps} ${steps === 1 ? "step" : "steps"}) of this ` +
      `e2e test is still open, so e2e-execute refuses it and runs no step. Call ` +
      `e2e-finish-recording with name ` +
      `"${session.name}" and project_root "${session.projectRoot}" first: it runs pending ` +
      `fragment cleanup, releases its devices, and returns the summary. Then run the e2e test again.`,
  };
}

/**
 * The directory of a run's baselines ({@link ExecState.baselineDir}). In client
 * mode it keys on the root flow's real file on the client (`clientCanonical`):
 * the stem of the temp copy is the sanitized basename of the client's
 * spelling, which a symlinked root flow does not share with its real file.
 */
export function runBaselineDir(root: RootTest, clientCanonical: string, flowName: string): string {
  if (root.client) {
    const key = baselineKeyFor(clientCanonical, flowName);
    return clientBaselineDir(clientCanonical, key, root.client.input.baselineDir);
  }
  return baselineDirFor(root.canonicalPath, flowName, hostBaselinesDirectory);
}

/** The project's `e2e.baselinesDirectory`, refused as a validation failure when it leaves the repository. */
function hostBaselinesDirectory(projectRoot: string): string | null {
  try {
    return getE2eBaselinesDirectory(projectRoot);
  } catch (err) {
    throw new FailureError(err instanceof Error ? err.message : String(err), {
      error_code: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
      failure_stage: "flow_run_validate",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
}

/** A nested run refused by the cycle or depth guard before anything ran. */
function nestingFailure(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.FLOW_FILE_INVALID,
    failure_stage: "flow_run_validate",
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

/**
 * Grace period to let a freshly (re)launched app settle before the first step
 * runs. A cold start can outlast the first directive's default auto-wait, so the
 * head start goes here rather than inflating every step's timeout.
 */
const POST_LAUNCH_SETTLE_MS = 1500;

export { NATIVE_READY_TIMEOUT_MS };

/**
 * `tool:` steps that can change or relaunch the foreground app — running one
 * spends {@link ActionEnv.treeOutage}. `button` is included for its `home`
 * case; distinguishing button kinds would couple this list to that tool's arg
 * schema. None of them moves {@link ActionEnv.treeTarget}: the pin stays on the
 * launched app, so a read after the app left the foreground fails instead of
 * reading another app's tree. Only `launch-app` and `restart-app` re-pin, to
 * the app their own `bundleId` names, once they return.
 */
const FOREGROUND_CHANGING_TOOLS = new Set([
  "launch-app",
  "restart-app",
  "reinstall-app",
  "open-url",
  "button",
]);

/**
 * Failure stages of a URL launch refused before anything reached the app,
 * because the named app does not take the link as written: the app does not
 * declare the scheme, the launch helper does not take the URL, or no activity
 * of the app accepts the intent. A routed `tool: open-url` step that fails
 * with one runs again as written. Exported for tests.
 */
export const URL_NOT_ACCEPTED_STAGES: ReadonlySet<string> = new Set([
  "ios_launch_url_scheme_undeclared",
  "ios_launch_url_helper_invalid_url",
  "android_launch_url_unresolved",
]);

/**
 * Stages that, with the error kind `not_found`, say the pinned app is not
 * installed, such as after a `tool: uninstall-app` step. The link then goes to
 * the system, as before the app was launched. The iOS stage is also a failed
 * read of an installed app, which is not this case.
 */
const APP_NOT_INSTALLED_STAGES: ReadonlySet<string> = new Set([
  "ios_launch_url_app_container",
  "android_launch_url_not_installed",
]);

/**
 * A routed `open-url` call failed before the link reached the app, so the step
 * runs as written. Exported for tests.
 */
export function sendAsWritten(err: unknown): boolean {
  const signal = getFailureSignal(err);
  const stage = signal?.failure_stage ?? "";
  return (
    URL_NOT_ACCEPTED_STAGES.has(stage) ||
    (signal?.error_kind === "not_found" && APP_NOT_INSTALLED_STAGES.has(stage))
  );
}

/**
 * The app a `tool: open-url` step that names no `bundleId` sends its link to:
 * the launch pin, for a custom scheme, on an iOS or tvOS simulator or Android,
 * where `open-url` checks that the app takes the link (see
 * {@link URL_NOT_ACCEPTED_STAGES}). There the app gets no system prompt and
 * keeps running. An `http(s)` link is left to the system's routing, as a link
 * a user opens. So is an `sms` or `maps` link on an iOS simulator: Messages or
 * Maps takes it there, also from an app that declares the scheme, while a
 * launch would hand it to that app. A physical iPhone cannot check the scheme,
 * and would start the pinned app with any link, so the step runs there as
 * written. Exported for tests.
 */
export function pinnedUrlReceiver(
  toolName: string,
  args: Record<string, unknown>,
  device: DeviceInfo | null | undefined,
  pinned: string | undefined
): string | undefined {
  if (!pinned || toolName !== "open-url" || args.bundleId !== undefined) return undefined;
  const iosSimulator = device?.platform === "ios" && device.kind === "simulator";
  if (!iosSimulator && device?.platform !== "android") return undefined;
  const scheme = typeof args.url === "string" ? urlScheme(args.url) : undefined;
  if (!scheme || isWebScheme(scheme)) return undefined;
  if (iosSimulator && isIosSimulatorAppleAppScheme(scheme)) return undefined;
  return pinned;
}

/**
 * The note of an app start or link that a step shows as its warning, for the
 * `launch` directive and for `tool:` steps alike: news about this start, not
 * advice. A `restart-app` note always tells how the start went: a system alert
 * shows over the app, Android stopped waiting before the first frame, argent
 * quit its own copy of a Mac app, or the new process showed no window.
 * `launch-app` and `open-url` with `bundleId` bring the same news on an iOS or
 * tvOS simulator and on Android. Their notes on a Mac app and a physical
 * iPhone are advice: the app already ran, the iPhone's signing, a link that
 * opens in Safari. An `open-url` result with `pendingAlert` is news on every
 * path, also a step run as written: a system prompt holds the link, so it has
 * not opened. Exported for tests.
 */
export function launchNoteWarning(
  toolName: string,
  args: unknown,
  result: unknown,
  device: DeviceInfo | null | undefined
): string | undefined {
  const note = (result as { note?: unknown } | null)?.note;
  if (typeof note !== "string" || !note) return undefined;
  if (toolName === "restart-app") return note;
  if (toolName !== "launch-app" && toolName !== "open-url") return undefined;
  if (toolName === "open-url" && (result as { pendingAlert?: unknown }).pendingAlert) return note;
  const { bundleId } = (args ?? {}) as { bundleId?: unknown };
  if (typeof bundleId !== "string" || !device) return undefined;
  if (isIosPhysicalDevice(device)) return undefined;
  return device.platform === "ios" || device.platform === "android" ? note : undefined;
}

/**
 * Poll until the Vega automation toolkit — the only tree source on Vega —
 * serves a page source. Like iOS's injected dylib it attaches asynchronously at
 * app launch, and `describeVega` degrades to an empty tree + relaunch hint until
 * it does; gating the launch keeps that window from eating the first directive's
 * auto-wait (or silently confirming a `hidden` assert against a blind read).
 */
async function waitForVegaAutomation(
  device: DeviceInfo,
  signal?: AbortSignal
): Promise<{ ready: boolean; reason?: string }> {
  const deadline = Date.now() + NATIVE_READY_TIMEOUT_MS;
  let reason: string | undefined;
  for (;;) {
    if (signal?.aborted) return { ready: false };
    try {
      const data = await describeVega(device.id);
      if (!data.hint) return { ready: true };
      reason = undefined;
    } catch (err) {
      // Discovery fails transiently too (a VVD still registering with adb, a `ps`
      // probe timing out), so keep polling and report what still fails at the deadline.
      reason = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) return { ready: false, reason };
    if (!(await sleepOrAbort(NATIVE_READY_POLL_MS, signal))) return { ready: false };
  }
}

/**
 * Probe whether the android-devtools helper — the full-hierarchy source flows
 * resolve testIDs against (`flow-android-tree.ts`) — is usable.
 *
 * Unlike the iOS accessibility tree (which names the launched app only once
 * it is in the foreground), the Android helper is a separate
 * `am instrument` process the registry spawns synchronously on first
 * `resolveService`: one resolution either brings it up (install + spawn + ping
 * handshake in the factory) or it can't run on this device. Hence a one-shot
 * probe, not a poll.
 */
async function androidDevtoolsReady(
  registry: Registry,
  device: DeviceInfo
): Promise<{ ready: boolean; reason?: string }> {
  try {
    const ref = androidDevtoolsRef(device);
    const api = await registry.resolveService<AndroidDevtoolsApi>(ref.urn, ref.options);
    return { ready: api.isReady() };
  } catch (err) {
    // The factory's own message says whether the helper is missing, could not
    // be installed or refused to start; a boolean throws all three away.
    return { ready: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Gate a launch on the platform's flow tree source serving the launched app.
 * If it never does, every selector read would fail — `fetchFlowTree` has no
 * other source — so the launch step fails outright with an actionable,
 * platform-specific reason instead of letting the first directive surface a
 * raw tree-source error.
 *
 * Returns null when ready, when the platform needs no gate, and when the run
 * was aborted. Otherwise the reason to report.
 *
 * A successful iOS simulator launch pins later tree reads to this bundle
 * ({@link FlowTreeTarget}): a read that finds another app in the foreground
 * then fails with that fact instead of a selector miss.
 */
async function treeSourceGate(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (isIosPhysicalDevice(device) && !signal?.aborted) {
    // Physical devices read the XCUITest runner, not native devtools.
    // Resolve it here. Cold start must not eat the next step's auto-wait.
    try {
      const ref = iosDeviceRunnerRef(device);
      await registry.resolveService(ref.urn, ref.options);
      return null;
    } catch (err) {
      return (
        `the on-device XCUITest runner did not become ready for ${device.id}: ` +
        `${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  // Both iOS simulator platforms gate the same way: the ax-service blueprint
  // serves a remote sim over TCP.
  if ((device.platform === "ios" || device.platform === "ios-remote") && !signal?.aborted) {
    const reason = await waitForForegroundApp(registry, device, bundleId, signal);
    if (reason !== null && !signal?.aborted) return reason;
  }
  if (device.platform === "android" && !signal?.aborted) {
    const { ready, reason } = await androidDevtoolsReady(registry, device);
    if (!ready && !signal?.aborted) {
      return reason
        ? `the argent android helper is unavailable: ${reason}`
        : `the argent android helper is unavailable (full-hierarchy source for testID selectors).`;
    }
  }
  if (device.platform === "vega" && !signal?.aborted) {
    const { ready, reason } = await waitForVegaAutomation(device, signal);
    if (!ready && !signal?.aborted) {
      if (reason) return `Vega device discovery failed: ${reason}`;
      return (
        `the Vega automation toolkit never served a page source for ${bundleId} (the runner tree source). ` +
        `The toolkit attaches at app launch — re-run to relaunch; if it keeps failing, confirm the app was built with automation support and the VVD is reachable over adb.`
      );
    }
  }
  // A Mac app needs no gate: restart-app returns once its library has connected.
  return null;
}

/**
 * The `networkCapture` note a launch-app or restart-app result carries once
 * `network-capture-start` started native network capture for the app: whether
 * the capture followed the app into the new process, or, after
 * `network-capture-stop`, that it is stopped. Reported as a step warning: the
 * step passed, but the app may run instrumented. A flow that relaunches the
 * same app repeats a note only when it differs from the last one reported for
 * that app, so a later launch that attached is not hidden behind an earlier one
 * that did not, and the first launch after a stop says so once. Numbers are
 * ignored in that comparison, so a new pid alone does not make a note differ.
 */
function networkCaptureWarning(
  state: ExecState,
  bundleId: unknown,
  result: unknown
): string | undefined {
  if (typeof bundleId !== "string" || typeof result !== "object" || result === null) {
    return undefined;
  }
  const note = (result as { networkCapture?: unknown }).networkCapture;
  if (typeof note !== "string" || note === "") return undefined;
  const key = note.replace(/\d+/g, "#");
  if (state.networkCaptureNoted.get(bundleId) === key) return undefined;
  state.networkCaptureNoted.set(bundleId, key);
  return note;
}

/**
 * Re-resolve a Mac app device after a start of the app. Its kind, AppKit or Mac
 * Catalyst, is the one that start recorded: the run resolved the device before
 * it, possibly before the app's first start.
 */
function refreshMacosDeviceKind(state: ExecState): void {
  if (state.device?.platform === "macos") state.device = resolveDevice(state.device.id);
}

/**
 * How a launch step names a platform that refuses a `url` (see
 * urlLaunchUnsupported), and the edit of the launch map that runs the test
 * there. A refused platform with no entry is left to restart-app's refusal.
 */
const URL_LAUNCH_REFUSAL: Partial<Record<string, { name: string; fix: string }>> = {
  "macos": { name: "a Mac app", fix: "Give `macos` its own launch entry without url" },
  "vega": { name: "Vega", fix: "Give `vega` its own launch entry without url" },
  // The launch map has no `harmony` key: a HarmonyOS run reads `native`.
  "harmony": { name: "HarmonyOS", fix: "A HarmonyOS run reads the `native` entry: remove its url" },
  // An Argent Cloud simulator reads the `ios` entry, which a local simulator shares.
  "ios-remote": {
    name: "an Argent Cloud simulator",
    fix: "Run this e2e test on a local simulator",
  },
};

/**
 * Stages of the `FailureError`s that restart-app with `url` raises before it
 * stops the app (utils/ios-url-launch.ts, utils/ios-launch-helper.ts,
 * tools/launch-app/platforms/android.ts). Its pre-stop `InvalidToolInputError`s
 * and the apksim refusal need no entry. An app that is not installed had
 * nothing to stop, before or after the stop. The launch helper's own stages
 * listed here are the exits it reports before it acts on the app; a failed
 * launch or a timeout may come after it stopped the app. On an Apple TV,
 * restart-app stops the app before it runs the helper, so there the scheme
 * approval and the helper's stages come after the stop; e2e tests do not run
 * on an Apple TV.
 */
const RESTART_STAGES_BEFORE_STOP: ReadonlySet<string> = new Set([
  "ios_launch_url_app_container",
  "ios_launch_url_info_plist",
  "ios_launch_url_scheme_approval",
  "ios_launch_url_helper_arguments",
  "ios_launch_url_helper_device_not_found",
  "ios_launch_url_helper_device_not_booted",
  "ios_launch_url_helper_device_set_not_found",
  "android_restart_url_not_taken",
  "android_launch_url_not_installed",
  "android_launch_url_several_activities",
]);

/**
 * A sub-tool failed before it acted, anywhere in the cause chain: it refused
 * its input (`InvalidToolInputError`), refused a `url` on apksim, or failed at
 * one of {@link RESTART_STAGES_BEFORE_STOP}.
 */
export function failedBeforeActing(err: unknown): boolean {
  return (
    findInCauseChain(err, (e) => {
      if (e instanceof InvalidToolInputError) return true;
      if (!(e instanceof FailureError)) return false;
      const signal = getFailureSignal(e);
      return (
        signal?.error_code === FAILURE_CODES.APKSIM_TOOL_UNSUPPORTED ||
        RESTART_STAGES_BEFORE_STOP.has(signal?.failure_stage ?? "")
      );
    }) !== undefined
  );
}

/**
 * Execute a `launch` step: start the app from a clean state — terminate and
 * relaunch via `restart-app`, so a copy left running by a prior run can't leak
 * state in — then settle and wait for the platform's flow tree source to serve
 * it ({@link treeSourceGate}). Failures are reported as step outcomes, not thrown,
 * so the run still returns a structured report; a run cancelled mid-launch
 * returns the shared aborted outcome (reported as a skip).
 *
 * Chromium can't relaunch in place — see {@link runChromiumLaunch}.
 */
async function runLaunch(state: ExecState, app: Launch): Promise<DirectiveOutcome> {
  const env = deviceEnv(state);
  const { registry, device, signal } = env;

  // Relaunching is the repair the tree source asks for by name, so a verdict
  // recorded before it is spent. Cleared up front rather than on success:
  // nothing past this point leaves the source in the state the memo describes,
  // and a gesture can follow a launch with no read in between to clear it.
  if (state.treeOutage) state.treeOutage.proven = undefined;

  if (device.platform === "chromium") return runChromiumLaunch(state, app);

  const bundleId = appIdForPlatform(app, device.platform);
  if (!bundleId) {
    // Name the platform the AUTHOR can write: "ios-remote" is not a launch-map
    // key, so quoting it would send the reader to a key the parser rejects.
    return {
      ok: false,
      reason: `no app id declared for platform "${authoringPlatform(device.platform)}" — add a launch entry for it`,
    };
  }
  const key = authoringPlatform(device.platform);
  // A `native` entry can carry a URL to a platform that cannot start an app
  // with one, and an Argent Cloud simulator reads the `ios` entry. restart-app
  // refuses these too; this names the launch entry to change instead of the
  // tool's parameter. Nothing is stopped yet.
  const url = appLaunchUrl(app, device.platform);
  const noUrlOn =
    url !== undefined && urlLaunchUnsupported(device.platform)
      ? URL_LAUNCH_REFUSAL[device.platform]
      : undefined;
  if (noUrlOn !== undefined) {
    return {
      ok: false,
      reason:
        `launch with a url is not supported on ${noUrlOn.name}. ${URL_LAUNCH_SUPPORTED} ` +
        noUrlOn.fix,
    };
  }
  // The previous app is terminating and the new one has not started, so a
  // failed or aborted launch must not leave the old target behind.
  const before = { treeTarget: state.treeTarget, appStarted: state.appStarted };
  state.treeTarget = undefined;
  state.appStarted = true;
  // An `{ app, args }` entry's args reach only its own platform. A Mac app
  // declared without args gets none, not the arguments of its last start.
  const launchArgs =
    key === "ios"
      ? appLaunchArgs(app, "ios")
      : key === "macos"
        ? (appLaunchArgs(app, "macos") ?? [])
        : undefined;
  let restart: unknown;
  try {
    restart = await invokeOnDevice(env, "restart-app", {
      bundleId,
      ...(launchArgs ? { launchArgs } : {}),
      ...(url !== undefined ? { url } : {}),
    });
  } catch (err) {
    // A cancellation makes the sub-tool reject; that rejection is the abort,
    // not an app failure, so it must not be attributed to restart-app.
    if (signal?.aborted) return ABORTED_OUTCOME;
    // restart-app failed before it stopped anything, so the app in front is
    // the one before.
    if (failedBeforeActing(err)) {
      state.treeTarget = before.treeTarget;
      state.appStarted = before.appStarted;
      return { ok: false, reason: `restart-app failed: ${errMsg(err)}` };
    }
    // It may have stopped the app before it failed.
    return {
      ok: false,
      reason: `restart-app failed: ${errMsg(err)}`,
      acted: `may have stopped ${bundleId}`,
    };
  }
  // A blocked precheck is RESOLVED rather than thrown, and returns before the
  // terminate and the launch — so the app was never started, and the gate
  // would wait the whole budget for it.
  if (isNativeDevtoolsBlockResult("restart-app", restart)) {
    // Nothing was stopped, so the app in front is the one before.
    state.treeTarget = before.treeTarget;
    state.appStarted = before.appStarted;
    return { ok: false, reason: `restart-app did not start ${bundleId}: ${restart.message}` };
  }
  refreshMacosDeviceKind(state);
  if (!(await sleepOrAbort(POST_LAUNCH_SETTLE_MS, signal))) return ABORTED_OUTCOME;
  const gate = await treeSourceGate(registry, device, bundleId, signal);
  // The gate returns null (ready) on abort — check the signal before trusting
  // it, or a cancelled gate would read as a launch that verified readiness.
  if (signal?.aborted) return ABORTED_OUTCOME;
  if (gate) return { ok: false, reason: gate, acted: `restarted ${bundleId}` };
  state.treeTarget = { bundleId };
  // The launch worked; its note says how (see launchNoteWarning).
  const warnings = [
    launchNoteWarning("restart-app", { bundleId, url }, restart, device),
    networkCaptureWarning(state, bundleId, restart),
  ];
  // Host mode only: in client mode `projectRoot` is a path on the client, which
  // git on this host cannot compare with the build's worktree.
  if (device.platform === "macos" && state.project.mode === "host") {
    // restart-app starts the build argent recorded last for the bundle id,
    // whoever booted it: in one worktree that can be another worktree's build.
    const appPath = getTrackedMacosApp(bundleId)?.appPath;
    const other = appPath ? await otherWorktreeOfBuild(appPath, state.projectRoot) : null;
    if (other) {
      warnings.push(
        `launch started ${bundleId} from ${appPath}, a build of another worktree (${other}), ` +
          `so this e2e test may run that worktree's code. argent does not replace a copy of ` +
          `another build: quit that copy if it is yours (menu-bar can choose its Quit command), ` +
          `then boot this worktree's build with boot-device. Give each worktree's build a ` +
          `bundle id of its own when several run at once.`
      );
    }
  }
  const warning = warnings.filter(Boolean).join(" ");
  return warning ? { ok: true, warning } : { ok: true };
}

/**
 * Execute a `launch` step on a Chromium device. A chromium "device" IS the
 * booted process (its id is the CDP port), so there is no in-place relaunch:
 * only the run's FIRST launch can be satisfied without booting — settling the
 * boot {@link resolveRunDevice} hoisted, or attaching to an instance the runner
 * does not own. Later launches boot their own ({@link bootChromiumForLaunch}).
 */
async function runChromiumLaunch(state: ExecState, app: Launch): Promise<DirectiveOutcome> {
  const { registry, device, signal } = deviceEnv(state);

  if (state.chromiumLaunched) {
    // The instance would go down at the end of the call, and the recording
    // would lose its device.
    if (state.recordingLine) {
      return { ok: false, reason: "A recording cannot boot a second Chromium instance." };
    }
    return bootChromiumForLaunch(state, app);
  }
  state.chromiumLaunched = true;

  const spec = chromiumLaunchSpec(app);
  if (!spec) return { ok: false, reason: noChromiumAppReason(device) };

  const owned = ownedInstance(state);
  if (owned) {
    // The hoist booted what an EARLIER read of the flow declared, and a leading
    // run: chain re-reads the file at execution — so settling is only valid
    // while this step still names the booted app.
    const declared = await resolveAppPath(spec.path, state.flowsDir);
    if (declared !== owned.appPath) {
      return {
        ok: false,
        reason: `launch declares "${declared}" but the instance booted for this run is "${owned.appPath}" — the e2e test file changed after the run started`,
      };
    }
    // Seconds old and already fronted; just settle. Reported as a boot all the
    // same — a reason's presence is how a consumer tells an instance the run
    // owns (and will kill) from one it merely attached to.
    if (!(await sleepOrAbort(POST_LAUNCH_SETTLE_MS, signal))) return ABORTED_OUTCOME;
    return { ok: true, reason: `booted chromium instance ${device.id}` };
  }
  // Attach over CDP, not via `launch-app`: a chromium launch value is an app
  // path, which launch-app's bundleId grammar rejects.
  try {
    const ref = chromiumCdpRef(device);
    const api = await registry.resolveService<ChromiumCdpApi>(ref.urn, ref.options);
    await api.refreshViewport();
  } catch (err) {
    return {
      ok: false,
      reason: `could not attach to chromium instance "${device.id}": ${errMsg(err)}`,
    };
  }
  // The launch just named what the attached instance runs. Record the canonical
  // path as its capture identity — a later boot of this same app must compare
  // equal in the snapshot guard — and fold captures already attributed to the
  // anonymous attached identity into it: attaching restarts nothing.
  state.attachedAppPath = await resolveAppPath(spec.path, state.flowsDir);
  const anonymous = laneIdentity(state, `attached:${device.id}`);
  const named = laneIdentity(state, state.attachedAppPath);
  for (const [key, appId] of state.snapshotApps) {
    if (appId === anonymous) state.snapshotApps.set(key, named);
  }
  if (!(await sleepOrAbort(POST_LAUNCH_SETTLE_MS, signal))) return ABORTED_OUTCOME;
  return { ok: true };
}

/**
 * Boot a fresh Chromium instance for a `launch` step and move the run onto it —
 * steps read `state.device` per call, so reassigning it is all the plumbing a
 * new id needs. An instance of the same app that this run owns is killed first:
 * an Electron app holding a single-instance lock makes the second process quit
 * on startup, so its CDP endpoint would never come up. Instances the run does
 * not own are never killed.
 */
async function bootChromiumForLaunch(state: ExecState, app: Launch): Promise<DirectiveOutcome> {
  // The device the run is on now — read before the boot below moves it.
  const { registry, device, signal } = deviceEnv(state);

  const spec = chromiumLaunchSpec(app);
  if (!spec) return { ok: false, reason: noChromiumAppReason(device) };
  const appPath = await resolveAppPath(spec.path, state.flowsDir);
  // Captured before the run moves: the success reason marks the step where the
  // run left this instance.
  const prevId = device.id;

  // Path equality, so two app directories shipping one Electron `name` (a v1/v2
  // build pair) are not recognized as one app: the first stays alive, its lock
  // quits this boot, and the failure lands on {@link singleInstanceLockHint} —
  // which is why that hint has to name the instances this run owns.
  // In a multi-device test, never the instance another device is on.
  const otherLanes = new Set(
    [...(state.lanes ?? [])]
      .filter(([name]) => name !== state.activeLane)
      .map(([, lane]) => lane.device.id)
  );
  const retiring = state.owned.findIndex(
    (o) => o.appPath === appPath && !otherLanes.has(o.deviceId)
  );
  let retiredId: string | undefined;
  if (retiring !== -1) {
    const [prev] = state.owned.splice(retiring, 1);
    retiredId = prev!.deviceId;
    await retireOwned(state, prev!);
  }

  let booted: BootedChromium;
  try {
    booted = await bootChromiumForFlow(spec, state.flowsDir, state.viaUpload);
  } catch (err) {
    return { ok: false, reason: await chromiumBootFailureReason(state, err) };
  }
  // Recorded before the next await so a cancelled run still reclaims it.
  state.owned.push(booted);
  state.endClaims.set(
    booted.deviceId,
    await claimPickedDevice(state.ctx?.session, booted.deviceId)
  );
  state.device = resolveDevice(booted.deviceId);

  await frontChromiumPage(registry, state.device);
  if (!(await sleepOrAbort(POST_LAUNCH_SETTLE_MS, signal))) return ABORTED_OUTCOME;
  // "retired" only for the instance actually killed: the one the run leaves
  // stays alive unless the relaunch is of its own app. A relaunch of a
  // different owned app kills an older instance the run is not on — named
  // alongside the move, since nothing else in the report accounts for it.
  const move =
    retiredId === prevId ? `retired ${prevId} (same app relaunched)` : `run moved off ${prevId}`;
  const alsoRetired =
    retiredId !== undefined && retiredId !== prevId
      ? `, retired ${retiredId} (same app relaunched)`
      : "";
  return {
    ok: true,
    reason: `booted chromium instance ${booted.deviceId} — ${move}${alsoRetired}`,
  };
}

/** Bound on the lock-hint liveness re-probe — an already-failing step must stay quick. */
const LOCK_SUSPECT_PROBE_TIMEOUT_MS = 800;

/**
 * The signal of a boot failure the underlying error cannot explain: an Electron
 * process that exits CLEANLY (code 0) before its CDP endpoint comes up — the
 * signature of a second copy quitting against an already-running instance's
 * single-instance lock. Null for every other failure, since a crash, missing
 * path, or spawn failure speaks for itself and a lock hint there would blame
 * the wrong app. The signal itself is returned, not a boolean, because the
 * hoist rethrows under it ({@link hoistedBootFailure}) and the reworded error
 * has to keep the `error_code` and exit-code metadata.
 */
function singleInstanceLockSignal(err: unknown): FailureSignal | null {
  const signal = getFailureSignal(err);
  if (
    signal?.error_code !== FAILURE_CODES.CHROMIUM_ELECTRON_EXITED_BEFORE_READY ||
    signal.failure_exit_code !== 0
  ) {
    return null;
  }
  return signal;
}

/**
 * The instances that could be holding the lock a boot just lost to, each one
 * re-probed for liveness ({@link liveLockSuspects}) — the hint must not assert
 * that a process "is running" when it has since exited.
 */
interface LockSuspects {
  /** The un-owned instance the run attached to, when it still answers CDP. */
  attached: string | null;
  /** Instances this run booted and still holds, oldest first, that still answer CDP. */
  owned: BootedChromium[];
}

/** The hoisted boot's suspects: it attached to nothing and owns nothing yet. */
const NO_LOCK_SUSPECTS: LockSuspects = Object.freeze({ attached: null, owned: [] });

/**
 * The lock explanation, shared by both boot sites so the mid-run failure and
 * the hoisted one name one cause in one wording. Both suspect kinds are named
 * when both are live: the attached instance is the one the reader can actually
 * close, while a run-owned holder is what makes "close it and rerun" a lie — the
 * runner kills that one at run end, so a rerun loses the identical lock. With
 * neither the hint stays general rather than sending the agent after a ghost.
 */
function singleInstanceLockHint(suspects: LockSuspects): string {
  const clauses: string[] = [];
  if (suspects.attached) {
    clauses.push(
      `${suspects.attached} is running and this run does not own it; if it is this same app, it holds that lock.`
    );
  }
  if (suspects.owned.length > 0) {
    // Every owned instance is listed rather than one guess: the failing app path
    // matched none of them (a match is retired before the boot), so what is left
    // is exactly the set the runner cannot rule out — naming WHICH one ships the
    // colliding Electron `name` would take reading each app's manifest.
    const owned = suspects.owned.map((o) => `${o.deviceId} (${o.appPath})`).join(", ");
    clauses.push(
      `This run booted ${owned}, alive until run end — an app path that shares an Electron \`name\` with this one shares its lock. That holder is the runner's own, so closing it is not on offer and a rerun fails identically; launch them in separate runs, or give this launch its own \`--user-data-dir\` in \`args\`.`
    );
  }
  if (clauses.length === 0)
    clauses.push(`If a copy of this app is already running, close it and rerun.`);
  return `A clean exit before CDP comes up is the signature of a single-instance lock — an already-running copy of the app quits the new one at startup. ${clauses.join(" ")}`;
}

/**
 * Reason for a failed mid-run chromium boot: the underlying error, plus the
 * lock explanation when the failure carries that signature. The liveness
 * re-probe sits behind the shape check, so an ordinary boot failure never pays
 * the round-trip.
 */
async function chromiumBootFailureReason(state: ExecState, err: unknown): Promise<string> {
  const base = `could not boot the chromium app: ${errMsg(err)}`;
  if (!singleInstanceLockSignal(err)) return base;
  return `${base} ${singleInstanceLockHint(await liveLockSuspects(state))}`;
}

/**
 * Every instance that could still hold the lock, probed in parallel so an
 * already-failing step pays one probe timeout rather than one per instance.
 */
async function liveLockSuspects(state: ExecState): Promise<LockSuspects> {
  const [attached, owned] = await Promise.all([
    liveAttachedInstance(state),
    liveOwnedInstances(state),
  ]);
  return { attached, owned };
}

/**
 * The attached (un-owned) chromium instance re-probed for liveness. Null when
 * the run never attached or the instance's CDP endpoint no longer answers.
 */
async function liveAttachedInstance(state: ExecState): Promise<string | null> {
  const id = state.attachedDeviceId;
  if (id === undefined) return null;
  const port = parseChromiumCdpPort(id);
  if (port === null) return null;
  return (await answersCdp(port)) ? id : null;
}

/**
 * The run's own instances, re-probed like the attached one: owning a process is
 * not evidence it lives — it can crash or be closed after its boot — and a dead
 * one holds no lock.
 */
async function liveOwnedInstances(state: ExecState): Promise<BootedChromium[]> {
  const alive = await Promise.all(state.owned.map((o) => answersCdp(o.port)));
  return state.owned.filter((_, i) => alive[i]);
}

/** Whether an instance still answers CDP, within the hint's probe budget. */
async function answersCdp(port: number): Promise<boolean> {
  try {
    await ensureCdpReachable(port, AbortSignal.timeout(LOCK_SUSPECT_PROBE_TIMEOUT_MS));
    return true;
  } catch {
    return false;
  }
}

/** The instance the runner booted for the current device, when it owns it. */
function ownedInstance(state: ExecState): BootedChromium | undefined {
  return state.owned.find((o) => o.deviceId === state.device?.id);
}

/**
 * App identity a snapshot capture is attributed to: the canonical app path of
 * the owned instance the run sits on, else the path the attaching launch
 * declared for the un-owned instance, else that instance's device id. The
 * declared path is trusted — the guard is best-effort collision detection, not
 * attestation — so an attach and a later boot of the same app spell one
 * identity. On ios/android the device never moves mid-run, so the guard stays
 * chromium-scoped in effect.
 */
function snapshotAppIdentity(state: ExecState): string {
  // Only reached from a `snapshot` step, which acts on a device — `deviceEnv`
  // is the contradiction guard, not an expected path.
  return laneIdentity(
    state,
    ownedInstance(state)?.appPath ??
      state.attachedAppPath ??
      `attached:${deviceEnv(state).device.id}`
  );
}

/**
 * In a multi-device test, the device name is part of the identity, so two
 * devices on one app never share a baseline.
 */
function laneIdentity(state: ExecState, app: string): string {
  return state.activeLane !== undefined ? `device ${state.activeLane}: ${app}` : app;
}

/**
 * Reason for a launch naming no chromium app while the run is on chromium —
 * names the device, since a run can move onto one mid-flight.
 */
function noChromiumAppReason(device: DeviceInfo): string {
  return `no chromium app declared — the run is on ${device.id}; add a \`chromium:\` entry to this launch`;
}

// `device` is null for a run whose flow touches none. Narrowed rather than
// inherited from ActionEnv so every site that acts on the device has to say so
// (via `deviceEnv`) and the compiler can find the ones that don't.
interface ExecState extends Omit<ActionEnv, "device"> {
  device: DeviceInfo | null;
  /**
   * Whether {@link device} is the one the CALLER named, rather than one
   * auto-detected. Only a named device may override a scope a recording already
   * carries — see {@link bindDeviceArgs}.
   */
  deviceIsExplicit: boolean;
  /**
   * The ROOT flow file's canonical (realpath'd) directory: the anchor for a
   * chromium launch's relative app path, so a symlinked root flow anchors
   * beside its real file. `run:` targets instead
   * anchor to the containing flow file's own directory ({@link scopeFlowDir}).
   */
  flowsDir: string;
  /**
   * Whether the flow arrived as an upload, making {@link flowsDir} a server temp
   * dir — a launch step's relative chromium app path can't be anchored there.
   */
  viaUpload: boolean;
  /**
   * Where this run's `run:` targets resolve and its snapshot baselines are read
   * and written: this host, or the files the client sent.
   */
  project: ProjectAccess;
  /**
   * The directory of this run's snapshot baselines, keyed on the ROOT flow's
   * real file ({@link baselineDirFor}): on this host, or the client's
   * directory when {@link project} is the client. Deliberately NOT keyed on
   * the run's caller-visible identity: the report's `flow`, the runStack
   * seed's display name, and the CLI's `--output` directory all keep the
   * as-written name.
   */
  baselineDir: string;
  updateBaselines: boolean;
  reports: StepReport[];
  stopped: boolean;
  /**
   * Chromium instances the runner booted, oldest first — torn down in reverse at
   * run end. A chromium standalone flow's leading launch has its boot hoisted into
   * {@link resolveRunDevice}, so that one is here before step 1.
   */
  owned: BootedChromium[];
  /**
   * Ends the session's claim on each device this run picked or booted, by
   * device id. The devices of a multi-device test share one entry, {@link LANE_CLAIMS}.
   */
  endClaims: Map<string, () => void>;
  /**
   * Time the hoisted boot took before step 1. The first `launch` step settles
   * that instance, so it adds this time to its own.
   */
  hoistedBootMs?: number;
  /** True once a chromium `launch` step has run; every later one boots its own instance. */
  chromiumLaunched: boolean;
  /**
   * App identity ({@link snapshotAppIdentity}) each snapshot key in this run was
   * first captured from — run-scoped memory for runSnapshot's cross-app
   * baseline-collision guard, never persisted and never part of the key.
   */
  snapshotApps: Map<string, string>;
  /**
   * `typed` is set once a step carrying a `{{secret:…}}` placeholder ran. The
   * value may still be on screen, so a later failure takes no screenshot. A
   * run that a `tool:` step starts shares the holder of the run that started
   * it, so a secret typed on either side counts on both.
   */
  secret: { typed?: boolean };
  /**
   * The un-owned chromium instance the run started attached to, if any — the
   * one instance the runner never kills, so it stands as a single-instance lock
   * suspect for every later lock-shaped boot failure, even after the run moves
   * on. {@link ExecState.owned} are the other suspects: the runner does kill
   * those, but only at run end.
   */
  attachedDeviceId?: string;
  /**
   * Canonical app path the attaching launch declared for that instance — the
   * capture identity for snapshots taken on it ({@link snapshotAppIdentity}).
   * Unset until a launch attaches; a launch-free run keeps the anonymous
   * `attached:` identity, having never been told what the instance runs.
   */
  attachedAppPath?: string;
  projectRoot: string;
  /**
   * The run's own vars (`argent e2e run --var`, `e2e-execute`'s `vars`). They
   * replace the same names from the test files, in every fragment. A `tool:
   * e2e-execute` step is a separate run and gets only what its own args pass.
   */
  runVars: FlowVars;
  /**
   * What the run's script steps returned: each gets it as `output`, and what
   * it leaves there replaces it. `run:` fragments share it; a `tool:
   * e2e-execute` step is a separate run with its own. A holder, so a recorder
   * can share its own (`ToolContext.flowOutput`).
   */
  output: { doc: FlowOutput };
  scriptLogBudget: FlowScriptLogBudget;
  /**
   * The last native network capture note this run reported for each app (see
   * {@link networkCaptureWarning}). Shared with nested `run:` flows.
   */
  networkCaptureNoted: Map<string, string>;
  /** Live progress hook: receives every report the moment it is appended. */
  onStepReport?: (report: StepReport) => void;
  /**
   * The `shutdown:` blocks still to run, each with the scope it runs in: the
   * test's own first, then each fragment's as the fragment loads. Run from the
   * end, so the newest goes first ({@link execShutdown}).
   */
  shutdownQueue: { steps: FlowStep[]; scope: StepScope; lane?: string }[];
  /** Set while {@link execShutdown} runs: every report pushed then is tagged `shutdown`. */
  inShutdown: boolean;
  /**
   * True once an app may be running: after a launch step or a raw tool step
   * that starts one, or from the start when a fragment's
   * `executionPrerequisite` says one runs. A `system-settings:` step warns on
   * it about settings a running app reads only at start.
   */
  appStarted: boolean;
  /**
   * The run is one step line of a recording ({@link runRecordingStep}). It
   * stays on the recording's device, so a launch that would boot another
   * Chromium instance fails, and a failed step says what it changed (`acted`).
   */
  recordingLine: boolean;
  /**
   * A multi-device test's devices, by the names of its `devices:`. A
   * `device:` block loads its device's lane into the fields above and saves
   * them back when it ends. Absent for a test on one device, and for a step
   * line of a recording, which runs on one device of it.
   */
  lanes?: Map<string, DeviceLane>;
  /**
   * The name of the device the steps act on: the lane the fields above hold,
   * or, while a block that did not run is reported, the block's device. Each
   * step report carries it. A step line of a multi-device recording sets it
   * with no `lanes`, so a snapshot and a report name the device as a replay does.
   */
  activeLane?: string;
}

/** The fields of {@link ExecState} that describe one device of a multi-device test. */
interface DeviceLane {
  device: DeviceInfo;
  /** Bound by the caller, not picked by the run; see {@link ExecState.deviceIsExplicit}. */
  explicit: boolean;
  treeTarget?: ActionEnv["treeTarget"];
  treeOutage: NonNullable<ActionEnv["treeOutage"]>;
  lastRead: NonNullable<ActionEnv["lastRead"]>;
  lastActionAt?: number;
  chromiumLaunched: boolean;
  attachedDeviceId?: string;
  attachedAppPath?: string;
  appStarted: boolean;
}

/** A fresh lane for `device`. */
function newLane(device: DeviceInfo, explicit: boolean, appStarted: boolean): DeviceLane {
  return {
    device,
    explicit,
    treeOutage: {},
    lastRead: {},
    chromiumLaunched: false,
    ...(device.platform === "chromium" ? { attachedDeviceId: device.id } : {}),
    appStarted,
  };
}

/** Copy the device fields of `state` into `lane`. */
function saveLane(state: ExecState, lane: DeviceLane): void {
  lane.device = state.device ?? lane.device;
  lane.treeTarget = state.treeTarget;
  lane.treeOutage = state.treeOutage ?? {};
  lane.lastRead = state.lastRead ?? {};
  lane.lastActionAt = state.lastActionAt;
  lane.chromiumLaunched = state.chromiumLaunched;
  lane.attachedDeviceId = state.attachedDeviceId;
  lane.attachedAppPath = state.attachedAppPath;
  lane.appStarted = state.appStarted;
}

/** Make `lane` the device the steps act on; null leaves none. */
function loadLane(state: ExecState, lane: DeviceLane | null): void {
  state.device = lane?.device ?? null;
  state.deviceIsExplicit = lane?.explicit ?? false;
  state.treeTarget = lane?.treeTarget;
  state.treeOutage = lane?.treeOutage ?? {};
  state.lastRead = lane?.lastRead ?? {};
  if (lane?.lastActionAt !== undefined) state.lastActionAt = lane.lastActionAt;
  state.chromiumLaunched = lane?.chromiumLaunched ?? false;
  state.attachedDeviceId = lane?.attachedDeviceId;
  state.attachedAppPath = lane?.attachedAppPath;
  state.appStarted = lane?.appStarted ?? false;
}

/**
 * Run a `device:` block's steps on the device the run bound to its name, then
 * go back to no device: device blocks stand only at the top level.
 */
async function execDeviceStep(
  state: ExecState,
  step: Extract<FlowStep, { kind: "device" }>,
  scope: StepScope
): Promise<void> {
  const index = state.reports.length;
  const inner = childScope(scope);
  const marker = {
    index,
    kind: "device",
    e2eTest: scopeFlow(scope),
    device: step.device,
    ...depthOf(scope),
  } as const;
  const lane = state.lanes?.get(step.device);
  if (!lane) {
    pushReport(state, {
      ...marker,
      target: step.device,
      status: "error",
      reason: state.lanes
        ? `this run has no device named ${step.device}`
        : `a device block needs a test with a top-level \`devices:\` map`,
    });
    state.stopped = true;
    asLane(state, step.device, () =>
      reportBlockSkipped(state, step.steps, inner, "device block errored")
    );
    return;
  }
  pushReport(state, {
    ...marker,
    target: `${step.device} (${lane.device.id})`,
    status: "pass",
    durationMs: 0,
  });
  await inLane(state, step.device, () => execSteps(state, step.steps, inner));
}

/**
 * Run `steps` on the device of the lane `name`, then go back to the lane that
 * was active. Also how a fragment's shutdown, queued in a device block, runs
 * on that block's device at the end of the run.
 */
async function inLane(state: ExecState, name: string, steps: () => Promise<void>): Promise<void> {
  const lane = state.lanes!.get(name)!;
  const previous = state.activeLane;
  const previousLane = previous !== undefined ? state.lanes!.get(previous)! : null;
  if (previousLane) saveLane(state, previousLane);
  loadLane(state, lane);
  state.activeLane = name;
  try {
    await steps();
  } finally {
    saveLane(state, lane);
    loadLane(state, previousLane);
    state.activeLane = previous;
  }
}

/**
 * Report under the device name `name` while `report` runs, without acting on
 * that device: the skip lines of a `device:` block that does not run.
 */
function asLane(state: ExecState, name: string | undefined, report: () => void): void {
  if (name === undefined) return report();
  const previous = state.activeLane;
  state.activeLane = name;
  try {
    report();
  } finally {
    state.activeLane = previous;
  }
}

/** The `acted` of a failed report: only a recording line says what a failed step did. */
function actedOf(state: ExecState, what: string | undefined): { acted?: string } {
  return state.recordingLine && what !== undefined ? { acted: what } : {};
}

/**
 * The run state of a recording's step lines: what a replay holds between two
 * steps about the device, kept on the recording so that each step line starts
 * where the one before it ended. What a run must tear down (the Chromium
 * instances it booted, its device claims) belongs to one call only.
 */
export interface RecordingRunState {
  /** The device the recording's step lines run on. */
  device: DeviceInfo;
  treeTarget?: ActionEnv["treeTarget"];
  treeOutage: NonNullable<ActionEnv["treeOutage"]>;
  lastRead: NonNullable<ActionEnv["lastRead"]>;
  snapshotApps: Map<string, string>;
  networkCaptureNoted: Map<string, string>;
  chromiumLaunched: boolean;
  attachedAppPath?: string;
  appStarted: boolean;
  /** In a multi-device recording, the device's name: a replay's lane. */
  lane?: string;
}

/**
 * The run state a replay holds after the steps of `flow`, as far as the file
 * tells: the app of its last top-level `launch`, or `tool: launch-app` /
 * `restart-app` step, is pinned, and on Chromium a `launch` attached to the
 * instance.
 */
export function newRecordingRunState(device: DeviceInfo, flow: FlowFile): RecordingRunState {
  const launch = flow.steps.findLast((step) => step.kind === "launch");
  const pin = flow.steps.findLast((step) => step.kind === "launch" || toolLaunchedApp(step));
  const launched = pin && toolLaunchedApp(pin);
  const bundleId =
    pin?.kind === "launch"
      ? device.platform !== "chromium"
        ? appIdForPlatform(pin.app, device.platform)
        : undefined
      : // A reference resolves only in a replay: no pin, rather than a wrong one.
        launched && !launched.includes("{{")
        ? launched
        : undefined;
  return {
    device,
    ...(bundleId ? { treeTarget: { bundleId } } : {}),
    treeOutage: {},
    lastRead: {},
    snapshotApps: new Map(),
    networkCaptureNoted: new Map(),
    chromiumLaunched: launch !== undefined && device.platform === "chromium",
    appStarted:
      launch !== undefined ||
      flow.steps.some(
        (step) =>
          step.kind === "tool" && step.name !== "button" && FOREGROUND_CHANGING_TOOLS.has(step.name)
      ) ||
      Boolean(flow.executionPrerequisite),
  };
}

/** The app a `tool: launch-app` or `restart-app` step re-pins a replay to. */
function toolLaunchedApp(step: FlowStep): string | undefined {
  if (step.kind !== "tool" || (step.name !== "launch-app" && step.name !== "restart-app")) {
    return undefined;
  }
  const launched = (step.args as { bundleId?: unknown } | undefined)?.bundleId;
  return typeof launched === "string" ? launched : undefined;
}

/** The fields of a recording's run state that a step can change. */
function runStateFields(run: RecordingRunState) {
  return {
    device: run.device,
    treeTarget: run.treeTarget,
    chromiumLaunched: run.chromiumLaunched,
    attachedAppPath: run.attachedAppPath,
    appStarted: run.appStarted,
  };
}

/**
 * Writes what `state` changed back to `run`. With `since`, only the fields
 * that differ from it: a fragment shutdown or step line that ran meanwhile
 * keeps its own changes.
 */
function keepRunState(
  run: RecordingRunState,
  state: ExecState,
  since?: ReturnType<typeof runStateFields>
): void {
  const now: ReturnType<typeof runStateFields> = {
    device: state.device ?? run.device,
    treeTarget: state.treeTarget,
    chromiumLaunched: state.chromiumLaunched,
    attachedAppPath: state.attachedAppPath,
    appStarted: state.appStarted,
  };
  for (const key of Object.keys(now) as (keyof typeof now)[]) {
    if (!since || now[key] !== since[key]) Object.assign(run, { [key]: now[key] });
  }
}

/**
 * Put back what an unsaved step's `launch` changed: the file has no such
 * launch. With `left` (the fields as the step itself left them), only while
 * both still hold those values: a fragment shutdown drained meanwhile keeps
 * what it set, and the two fields stay a pair.
 */
export function restoreLaunch(
  run: RecordingRunState,
  before: LaunchFields,
  left?: LaunchFields
): void {
  if (
    left &&
    (run.chromiumLaunched !== left.chromiumLaunched || run.attachedAppPath !== left.attachedAppPath)
  )
    return;
  run.chromiumLaunched = before.chromiumLaunched;
  if (before.attachedAppPath === undefined) delete run.attachedAppPath;
  else run.attachedAppPath = before.attachedAppPath;
}

/** The run state that a `launch` changes. */
function launchFields(run: LaunchFields): LaunchFields {
  return { chromiumLaunched: run.chromiumLaunched, attachedAppPath: run.attachedAppPath };
}

type LaunchFields = Pick<RecordingRunState, "chromiumLaunched" | "attachedAppPath">;

/** Where a step line runs: the recording's file and what its steps read. */
export interface RecordingStepInput {
  run: RecordingRunState;
  step: FlowStep;
  /** Run the step as a step of the `shutdown:` block. */
  shutdown: boolean;
  /** The recording's file: the anchor of `run:` targets, `script:` paths, and baselines. */
  filePath: string;
  /**
   * The call is over a link: the step reads the files the client sent with
   * it, anchored on the recording's real file on the client (`canonical`),
   * and keys its baselines in the client's `baselineDir`.
   */
  client?: { project: ClientProjectAccess; canonical: string; baselineDir: string };
  /** The e2e test's name. */
  display: string;
  projectRoot: string;
  /** The test's `vars:`. */
  fileVars: FlowVars;
  /** The output document the step starts from. */
  output: FlowOutput;
  onResolve?: ActionEnv["onResolve"];
}

export interface RecordingStepResult {
  reports: StepReport[];
  /** The call was cancelled. */
  aborted: boolean;
  /** The output document after the step. */
  output: FlowOutput;
  /** The step typed a `{{secret:...}}` placeholder, so the screen may show it. */
  typedSecret: boolean;
  /** The snapshot keys the step added or moved to another app: the run state's, once the step is saved. */
  snapshotChanges: Map<string, string>;
  /**
   * The `shutdown:` blocks of the fragments that the step's `run:` steps
   * loaded, not yet run ({@link deferShutdown}). Only for a step of `steps:`.
   */
  deferredShutdown?: ReturnType<typeof deferShutdown>;
  /**
   * The baselines the step's snapshots wrote, held until the caller saves the
   * step and applies them.
   */
  baselines: StagedBaselines;
  /**
   * The launch fields right before the step's were written back (with what a
   * fragment shutdown drained during the step set), and as the step left them.
   */
  launch: { before: LaunchFields; after: LaunchFields };
}

/**
 * Run one step of a recording with the code of a replay: an {@link ExecState}
 * built from the recording's run state, which takes back the state after the
 * step, also after a failure, since it describes the device.
 */
export async function runRecordingStep(
  registry: Registry,
  ctx: ToolContext | undefined,
  input: RecordingStepInput
): Promise<RecordingStepResult> {
  const { run } = input;
  const since = runStateFields(run);
  const snapshotsBefore = new Map(run.snapshotApps);
  const { client } = input;
  const canonicalPath = client?.canonical ?? (await canonicalFlowPath(input.filePath));
  const project = client?.project ?? new HostProjectAccess();
  const baselines = new StagedBaselines(project);
  const state: ExecState = {
    registry,
    ctx,
    device: run.device,
    deviceIsExplicit: true,
    signal: ctx?.signal,
    treeTarget: run.treeTarget,
    treeOutage: run.treeOutage,
    lastRead: run.lastRead,
    // The caller may have acted on the app since the last step line.
    lastActionAt: Date.now(),
    ...(input.onResolve ? { onResolve: input.onResolve } : {}),
    flowsDir: path.dirname(canonicalPath),
    viaUpload: false,
    project: baselines,
    baselineDir:
      client?.baselineDir ?? baselineDirFor(canonicalPath, input.display, hostBaselinesDirectory),
    updateBaselines: false,
    reports: [],
    stopped: false,
    owned: [],
    endClaims: new Map(),
    chromiumLaunched: run.chromiumLaunched,
    // A copy: the caller keeps the step's changes only when the step is saved.
    snapshotApps: new Map(snapshotsBefore),
    // Per step: a step line that types a secret returns no tree. A step line
    // that a replay runs shares that replay's taint, both ways.
    secret: ctx?.flowSecret ?? {},
    ...(run.device.platform === "chromium" ? { attachedDeviceId: run.device.id } : {}),
    ...(run.attachedAppPath !== undefined ? { attachedAppPath: run.attachedAppPath } : {}),
    projectRoot: input.projectRoot,
    runVars: {},
    output: { doc: input.output },
    scriptLogBudget: createScriptLogBudget(),
    networkCaptureNoted: run.networkCaptureNoted,
    ...(ctx?.emitProgress ? { onStepReport: ctx.emitProgress } : {}),
    shutdownQueue: [],
    inShutdown: false,
    appStarted: run.appStarted,
    recordingLine: true,
    // A snapshot's identity and each step report name the device, as in a replay.
    ...(run.lane !== undefined ? { activeLane: run.lane } : {}),
  };
  const scope: StepScope = {
    runStack: [...(ctx?.flowStack ?? []), { canonical: canonicalPath, display: input.display }],
    fileVars: input.fileVars,
    rootDisplay: input.display,
    depth: 0,
    legacyPoints: false,
    recording: true,
  };
  let threw = true;
  // What an unsaved step's launch is put back to: the run's values right
  // before the step's are written back, so a fragment shutdown drained while
  // the step ran keeps what it set.
  let launched: LaunchFields;
  try {
    if (input.shutdown) {
      // As a replay runs a step of the shutdown block: a `run:` step's own
      // shutdown runs right after it.
      state.shutdownQueue.push({ steps: [input.step], scope });
      await execShutdown(state);
    } else {
      await execSteps(state, [input.step], scope);
    }
    threw = false;
  } finally {
    // The device as the step left it, for the next step line.
    launched = launchFields(run);
    keepRunState(run, state, since);
    // A step that did not pass is not saved: the file still has no launch.
    const passed =
      !threw &&
      !state.signal?.aborted &&
      !state.reports.some((r) => r.status === "fail" || r.status === "error");
    // Nor the app that a launch named for the attached instance, which is
    // what the recording's snapshots are keyed to.
    if (!passed) restoreLaunch(run, launched);
    await teardownOwned(state);
  }
  return {
    reports: state.reports,
    aborted: state.signal?.aborted === true,
    output: state.output.doc,
    typedSecret: state.secret.typed === true,
    snapshotChanges: new Map(
      [...state.snapshotApps].filter(([key, app]) => snapshotsBefore.get(key) !== app)
    ),
    ...(!input.shutdown && canDeferShutdown(state, false)
      ? {
          deferredShutdown: deferShutdown(
            // Outside this line's staging, so its snapshots compare.
            { ...state, project },
            run
          ),
        }
      : {}),
    baselines,
    launch: { before: launched, after: launchFields(state) },
  };
}

/**
 * The run state as an environment that acts on a device.
 *
 * The throw is a contradiction guard, not an expected path: it fires only if the
 * step classification and the executor disagree, and says so rather than
 * dereferencing null somewhere further in.
 */
function deviceEnv(state: ExecState): ActionEnv {
  if (!state.device) {
    throw new Error(
      "internal: a step that acts on a device ran in an e2e test resolved as device-free"
    );
  }
  return { ...state, device: state.device };
}

/** A chromium instance the runner booted and must tear down after the run. */
interface BootedChromium {
  deviceId: string;
  port: number;
  pid: number;
  /** Absolute app path it was booted from — identifies a relaunch of the same app. */
  appPath: string;
}

/**
 * Flow name for interaction messages: the display half of resolveFlowSource
 * (basename stem on the e2e_test_path branch) without its validation — these
 * messages render before validation and must still say something on a call
 * validation is about to reject. path.basename keeps a bare ".yaml" filename
 * intact, and the fallbacks keep a pathological source from rendering as "" or
 * "undefined".
 */
export function displayFlowName(params: { name?: string; e2e_test_path?: string }): string {
  const stem =
    params.e2e_test_path === undefined ? undefined : path.basename(params.e2e_test_path, ".yaml");
  return params.name || stem || params.e2e_test_path || "(unspecified)";
}

function toolSchemas(registry: Registry): ToolSchemaLookup {
  return (tool) => registry.getTool(tool);
}

/**
 * Reject an uploaded flow that is not self-contained — one with a `script:` or
 * `snapshot` step, or a `tool:` step that takes a file the client does not
 * send, runs a flow the client does not send, or records a flow, at any depth,
 * in the flow or in any flow its `run:` and nested `tool: flow-execute` steps
 * reach — before anything executes, so a mid-run or guard-gated error cannot
 * execute half the flow first. All of them read or write project files, which
 * stay on the client: a script step's file (and whatever it imports), a
 * snapshot's baselines (against a per-call temp materialization a plain
 * snapshot can only fail, while updateBaselines writes PNGs no later run can
 * find), the flow a nested `flow-execute` names under the client's
 * project_root, the file arguments of any other tool, and the flow a
 * recording tool writes. A `tool:` step's file argument is a client path: a
 * tool that opens it on THIS host gets ENOENT after the earlier steps drove
 * the device, or, when the same path exists here, the server's own file
 * reported as a pass (and reinstall-app uninstalls the app before its install
 * fails).
 *
 * A `run:` step is self-contained when the client sent its fragment with the
 * call (`closure`, the members of the root's file input), and so is a nested
 * `tool: flow-execute` step that names its flow with `name` and an absolute
 * `project_root`: the client sends that flow with the call too. The check
 * then walks every flow the client sent, breadth first and as deep as the
 * runner resolves, every `when:` branch included, since which branch runs is
 * decided on the device. A flow the client refused to send (outside its
 * roots, a link to a file that is not YAML, over the size cap) is listed with
 * the client's reason, unless the runner never reads it: a `run:` past the
 * depth limit fails with the depth error first, as it does on the host. A
 * flow the client does not have is not listed: it fails at its own step,
 * which may never run. A flow that does not parse fails at its step too. A
 * `snapshot` step is self-contained with a closure too: the
 * client sent the run's baselines with it, and gets the new ones back in the
 * result. So is a `tool:` step whose file inputs are each one
 * {@link servedToolInput} accepts, a file argument at an absolute path: the
 * client sent it with the call, and the runner hands it to the tool
 * ({@link prepareToolStepInputs}). Whether the client had that file, under
 * its roots and of a kind it sends, is said when the step runs. One rule
 * decides both `tool:` kinds, for this check and for the recorder
 * ({@link toolStepUploadIssue}). A directory, an app bundle and
 * `screenshot-diff`'s `outputDir` do not travel with the call, so they are
 * refused for every client, and so is a nested step that names its flow
 * another way. Without a closure (an older client), every `run:`, nested
 * flow, `snapshot` and file argument is refused, and the error says that an
 * updated client gets it run; a relative file argument is told to be
 * absolute.
 *
 * Every offending step is listed, in walk order, so the author sees the whole
 * repair at once rather than one step per run. The stage is the first
 * offender's, and the stages stay distinct: each names a different file the
 * link does not carry, and each is lifted on its own once it does. A nested
 * run checks its own flow again when it starts (a `flow-add-step` call runs
 * one without this check first); `origin` words the refusal for that flow.
 * A step line sets `origin.remedy`, which replaces the advice for a replay.
 */
export function assertUploadSelfContained(
  registry: Registry,
  flow: FlowFile,
  closure: { project: ClientProjectAccess; rootCanonical: string } | undefined,
  origin: { subject: string; arrival: string; remedy?: string } = {
    subject: "This e2e test",
    arrival: "it arrived as an upload",
  }
): void {
  const offending: { kind: keyof typeof UPLOAD_STAGE_BY_KIND; line: string }[] = [];
  const toolFileFixes = new Set<ToolFileFix>();
  // A nested step that names its flow with `name` runs for a client that
  // sends the flow with the call; an update does not help an `e2e_test_path` one.
  let namedNestedFlow = false;
  const queue = [{ flow, canonical: closure?.rootCanonical ?? "", within: "", hop: 0 }];
  const seen = new Set<string>();
  /** A flow the client sent for a step of `file`: listed when refused, walked when present. */
  const follow = (
    file: (typeof queue)[number],
    anchorDir: string,
    target: string,
    entry: { kind: "run"; line: string } | { kind: "nested"; line: string; paths: string[] }
  ): void => {
    // The runner checks the depth of a `run:` step before it reads the target.
    if (entry.kind === "run" && file.hop + 1 >= MAX_RUN_DEPTH) return;
    const key = flowMemberKey(anchorDir, target);
    if (closure === undefined || seen.has(key)) return;
    seen.add(key);
    const member =
      entry.kind === "run"
        ? closure.project.runMember(anchorDir, target)
        : closure.project.savedTestMember(entry.paths);
    if (member?.state === "refused") {
      offending.push({
        kind: entry.kind,
        line: `${entry.line} (${escapeInline(String(member.error))})`,
      });
    } else if (
      member?.state === "present" &&
      member.canonical !== undefined &&
      file.hop + 1 < MAX_RUN_DEPTH
    ) {
      let next: FlowFile;
      try {
        next = parseFlow(member.text ?? "");
      } catch {
        return;
      }
      queue.push({
        flow: next,
        canonical: member.canonical,
        within: ` in ${escapeInline(member.canonical)}`,
        hop: file.hop + 1,
      });
    }
  };
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const { step, where } of walkFlow(file.flow, file.within)) {
      if (step.kind === "run") {
        const line = `${where}: run: ${escapeInline(step.flow)}`;
        if (!closure) offending.push({ kind: "run", line });
        else follow(file, path.dirname(file.canonical), step.flow, { kind: "run", line });
      } else if (step.kind === "script") {
        offending.push({
          kind: "script",
          line: `${where}: script: { path: ${escapeInline(step.path)} }`,
        });
      } else if (step.kind === "snapshot") {
        if (closure) continue;
        offending.push({ kind: "snapshot", line: `${where}: snapshot: ${step.name}` });
      } else if (step.kind === "tool" && RECORDING_TOOL_IDS.has(canonicalToolId(step.name))) {
        offending.push({
          kind: "recording",
          line: `${where}: tool: ${step.name} (records an e2e test)`,
        });
      } else if (step.kind === "tool") {
        const issue = toolStepUploadIssue(registry, step.name, step.args, closure !== undefined);
        const target =
          canonicalToolId(step.name) === "e2e-execute" ? nestedFlowTarget(step.args) : undefined;
        if (issue !== undefined) {
          offending.push({ kind: issue.kind, line: `${where}: ${issue.line}` });
          for (const fix of issue.fixes) toolFileFixes.add(fix);
          if (target?.kind === "name") namedNestedFlow = true;
        } else if (target?.kind === "name") {
          follow(file, path.dirname(target.path), `${target.name}.yaml`, {
            kind: "nested",
            line: `${where}: tool: ${step.name} (name: ${target.name})`,
            paths: target.paths,
          });
        }
      }
    }
  }
  if (offending.length === 0) return;
  const servable = [
    ...(!closure && offending.some((o) => o.kind === "run")
      ? ["run: steps for a client that sends their fragments with the call"]
      : []),
    ...(!closure && namedNestedFlow
      ? [
          "tool: e2e-execute steps that name an e2e test with name, for a client that sends those e2e tests with the call",
        ]
      : []),
    ...(!closure && offending.some((o) => o.kind === "snapshot")
      ? ["snapshot: steps for a client that sends their baselines with the call"]
      : []),
    ...(toolFileFixes.has("update")
      ? ["tool: steps with file arguments for a client that sends them with the call"]
      : []),
  ];
  throw new FailureError(
    `${origin.subject} is not self-contained, and ${origin.arrival}. The steps below read ` +
      `or write project files, which stay on the client:\n` +
      offending.map((o) => `  - ${o.line}`).join("\n") +
      `\n${
        origin.remedy ??
        "Run the e2e test on the computer that runs the tool-server, with no link and no " +
          "ARGENT_TOOLS_URL, so that the tool-server reads the files in place."
      }` +
      `${uploadUpdateHint(servable)}` +
      // An older client lists e2e_test_path from this schema but collects the
      // files only for flow_path. A step line has no such param.
      (servable.length > 0 && origin.remedy === undefined
        ? " A client older than the e2e_test_path param sends those files for a test passed as flow_path."
        : "") +
      toolFilePathHints(toolFileFixes),
    {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: UPLOAD_STAGE_BY_KIND[offending[0]!.kind],
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

const zodSchema = z
  .object({
    name: z
      .string()
      .optional()
      .describe("Saved e2e test name in `<project_root>/.argent/e2e/` (or `.argent/flows/`)."),
    project_root: z
      .string()
      .describe(
        "Absolute path to the project root (script cwd; with e2e_test_path, run:/script:/baselines resolve beside the YAML)."
      ),
    e2e_test_file: z
      .string()
      .optional()
      .describe("Internal; leave unset (derived from `project_root` and `name`)."),
    e2e_test_path: z
      .string()
      .optional()
      .describe("Absolute path to an e2e test `.yaml` on the client."),
    device: z
      .string()
      .optional()
      .describe(
        "Target device id from `list-devices` (iOS UDID, Android/Vega serial, Chromium id<flag:macos-apps>, Mac app id</flag:macos-apps>). Auto-detected only when one booted device matches; pass explicitly if multiple are booted. Not for a test with `devices:`; use `device_map`."
      ),
    platform: z
      .enum(SELECTABLE_PLATFORMS)
      .optional()
      .describe(
        "Filter auto-detection (`ios` = local simulator, `ios-remote` = remote). With `chromium` and no `device`, boots Electron from `launch: { chromium: <app path> }` and tears it down after.<flag:macos-apps> With `macos` and no `device`, runs on the Mac app named in `launch` (auto-detection never picks Mac apps otherwise).</flag:macos-apps>"
      )
      .meta({ [FLAG_ENUM_META_KEY]: { macos: MACOS_APPS_FLAG } }),
    device_map: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "For a test with `devices:`, in place of `device`: maps each device name to a device id from `list-devices`. A name left out gets the app of a Chromium<flag:macos-apps> or Mac</flag:macos-apps> `launch` that opens its first block, else the first free booted device that meets its requirements."
      ),
    updateBaselines: z
      .boolean()
      .optional()
      .describe("Refresh screenshot baselines for `snapshot` steps instead of diffing."),
    prerequisiteAcknowledged: z
      .boolean()
      .optional()
      .describe(
        "Set true to confirm a fragment's `executionPrerequisite` is met; otherwise returns the prerequisite text without running. Not a dry run: a test with no prerequisite runs in full (read `executionPrerequisite` in the YAML to inspect without running)."
      ),
    vars: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "Overrides for the test's `vars:` defaults, including `run:` fragments. Values can contain `{{secret:NAME}}` placeholders."
      ),
  })
  .superRefine((params, ctx) => {
    const varsProblem = params.vars === undefined ? undefined : flowVarsProblem(params.vars);
    if (varsProblem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: varsProblem, path: ["vars"] });
    }
    if ((params.name === undefined) === (params.e2e_test_path === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          params.name !== undefined
            ? "Pass exactly one e2e test source: name or e2e_test_path."
            : "Pass exactly one e2e test source: name or e2e_test_path. e2e-execute needs the e2e test's " +
              "name in `name` — it resolves <project_root>/.argent/e2e/<name>.yaml, else .argent/flows/<name>.yaml.",
        // The ROOT, not `e2e_test_path`: the rule spans both source fields, and a
        // path would prefix the message with "`e2e_test_path`:".
        path: [],
      });
    }
  });

type Params = z.infer<typeof zodSchema>;

export function createRunFlowTool(
  registry: Registry
): ToolDefinition<Params, FlowRunResult | FlowPrerequisiteNotice> {
  const version2Runner = createVersion2RunFlowTool(registry);
  return {
    id: "e2e-execute",
    description: `Run a saved YAML e2e test end to end. Use when replaying a recorded path or regression. Choose exactly one e2e test source, \`name\` or \`e2e_test_path\`. Use \`e2e-start-recording\` to author a test.
Returns \`ok\` and a per-step report, or a notice if a fragment's prerequisite still needs acknowledgment. A main-step failure skips later main steps and runs cleanup. Check \`shutdownFailed\` for failed cleanup. A false \`when:\` guard can skip steps in a successful run.
Fails before the first step if a recording of the test is still open (call \`e2e-finish-recording\` first), the YAML is invalid, a required device cannot be selected, or link validation fails. Over a link, the client uploads the test, fragments, baselines, and eligible PNG, YAML, and audio file arguments with absolute paths. Scripts and directory arguments require a run without a link.`,
    zodSchema,
    aliases: ["flow-execute"],
    destructive: true,
    openWorld: true,
    interaction: {
      startedMsg: ({ params }) => `Running e2e test ${displayFlowName(params)}`,
      completedMsg: ({ params }) => `Ran e2e test ${displayFlowName(params)}`,
      failedMsg: ({ params, failureSignal }) =>
        `Failed to run e2e test ${displayFlowName(params)}: ${failureSignal.error_code}`,
    },
    longRunning: true,
    fileInputs: E2E_TEST_FILE_INPUTS,
    services: () => ({}),
    async execute(services, params, ctx?: ToolContext) {
      const runStartedAt = Date.now();
      const signal = ctx?.signal;
      const root = await readRootTest(params, ctx);
      // First, so no device is resolved or booted, and before the dispatch of
      // an older file to the version 2 runner below.
      const recordingOpen = await openRecordingRefusal(root, ctx);
      if (recordingOpen) throw preflightFailure(recordingOpen);
      const { filePath, flowName, viaUpload, shadowed, canonicalPath, project } = root;
      const clientProject = root.client?.project;
      const warning = shadowed ? { warning: e2eShadowWarning(filePath, shadowed) } : {};
      // Canonicalize the root path ONCE and derive every root anchor from it:
      // flowsDir (a relative chromium app path + snapshot baselines) and the
      // runStack seed (`run:` targets) must agree, or a symlinked root flow
      // would resolve `run:` beside its real file while the app path and
      // baselines anchored at the symlink's spelling.
      const flowsDir = path.dirname(canonicalPath);
      const flow = parseFlow(root.text);
      // One seed for every `run:` walk — the devices fragment guard, the
      // prerequisite guard, the chromium hoist, and the executor itself — so
      // none can accept a chain another refuses. In client mode the seed is
      // the root flow's CLIENT path, as the client canonicalized it
      // ({@link clientRootCanonical}): `run:` targets anchor to the directory
      // of the file that names them, and that directory is on the client, not
      // the temp dir this host materialized the upload into.
      const rootEntry: RunStackEntry = {
        canonical: rootTestCanonical(
          registry,
          root,
          flow,
          params.name,
          // A nested run's refusal is quoted in the step or the call that runs
          // it, so it names its own flow, whose steps it numbers.
          ctx?.flowStack !== undefined
            ? {
                subject: `The nested e2e test "${flowName}"`,
                arrival: "the client sent it with the call",
              }
            : undefined
        ),
        display: flowName,
      };
      // Refused before the prerequisite handshake and before any step touches
      // the device: a mid-run refusal would land after earlier steps had already
      // driven it (see findRefusedToolArg).
      const outsideBlock = deviceBlockRefusal(toolSchemas(registry), flow, flowName);
      if (outsideBlock) throw preflightFailure(outsideBlock);
      const refusedArg = refusedArgRefusal(toolSchemas(registry), flow, flowName);
      if (refusedArg) throw preflightFailure(refusedArg);
      // Refused here for the same reason, though the file is sound: it is this
      // host that cannot run the step (see findUnrunnableScript). A validation
      // failure all the same, so a directory run goes on to its next e2e test.
      const unrunnableScript = await unrunnableScriptRefusal(flow, flowName);
      if (unrunnableScript) throw preflightFailure(unrunnableScript);
      // Before any step, and after the checks above, so a project_root they
      // refuse is never searched for secret sources: a missing secret in the
      // run's own vars would fail the step that uses it, later, the same way.
      // Merged first, as every step merges them: on Windows a name given twice
      // in different casings reaches the script once.
      const runVars = mergeScriptEnv(params.vars);
      resolveScriptEnv(runVars, params.project_root, ctx?.clientSecrets);
      // Every var is known now, so a reference to one nobody sets is an
      // authoring mistake, refused before step 1 rather than halfway through.
      const runFileVars = mergeScriptEnv(flow.vars, runVars);
      const unsetVar = unsetVarRefusal(flow, flowName, runFileVars);
      if (unsetVar) throw preflightFailure(unsetVar);
      // A nested run continues the run stack of the flows that run it
      // (`ctx.flowStack`, from the `tool:` step that started it), so the cycle
      // and depth guards of execRunStep cover `run:` fragments and nested runs
      // together, in the same order. Without them a flow that runs itself
      // through `tool: flow-execute` never stops. Checked before the
      // prerequisite handshake and before any device work.
      const enclosing = ctx?.flowStack ?? [];
      const nesting = nestedRunRefusal(enclosing, rootEntry);
      if (nesting !== undefined) throw nestingFailure(nesting.refusal);
      const seed: RunStackEntry[] = [...enclosing, rootEntry];
      // execRunStep refuses a run: fragment that declares devices too, but
      // only when its step loads it, after earlier steps have driven the devices.
      const devicesFragment = await devicesFragmentRefusal(flow, seed, project, flowName);
      if (devicesFragment) throw preflightFailure(devicesFragment);
      const baselineDir = runBaselineDir(root, rootEntry.canonical, flowName);

      // Run-time analog of validateFlow's e2e-has-prerequisite rule: parse sees
      // one file, but a leading `run:` chain crosses files — a fragment whose
      // chain reaches a launch still (re)starts the app at step 1, destroying
      // the state the prerequisite demands. Checked before the notice handshake
      // so a caller is never asked to establish state the run would throw away,
      // and (resolving the pin by shape alone) before any device listing or boot.
      //
      // Exempt: a run pinned to a chromium instance, whose leading launch
      // provably restarts nothing. An explicit `device` skips resolveRunDevice's
      // hoist, so the runner owns no instance at step 1 and the run's FIRST
      // chromium launch can only attach (a viewport refresh — see
      // runChromiumLaunch) or, declaring no chromium app, error; either way the
      // prerequisite state survives. Pinning buys nothing on ios/android/vega:
      // `launch` there is restart-app, which terminates and relaunches whatever
      // device it is handed, so those stay refused.
      if (flow.executionPrerequisite && !pinnedToChromium(params.device)) {
        const leading = await leadingLaunchRefusal(
          flow,
          seed,
          { schemas: toolSchemas(registry), project },
          flowName,
          params.platform
        );
        if (leading) throw preflightFailure(leading);
      }

      // After the file checks, so an invalid test never reads as a skip, and before the
      // prerequisite handshake asks the caller to set up a run that cannot happen.
      assertDeviceArgsFit(flow, params);
      if (params.device) {
        await assertDeviceMeetsRequires(resolveDevice(params.device), flow.requires);
      } else if (params.platform) {
        assertPlatformMeetsRequires(
          params.platform,
          flow.requires,
          `the ${params.platform} target this run was pointed at`
        );
      }

      // LLM-path prerequisite handshake (fragments only; a flow with a leading
      // launch step cannot declare one — validated at parse, and a leading
      // run: chain into a launch is rejected just above unless that launch
      // merely attaches). The chromium-pinned run exempted above lands here and
      // takes the ordinary notice/acknowledge path.
      if (flow.executionPrerequisite && !params.prerequisiteAcknowledged) {
        // Fail now rather than ask the caller to set up a run that cannot happen. No boot is
        // possible here: a leading launch was refused above unless the run is pinned to a device.
        if (flow.devices) {
          await bindDeviceLanes(registry, ctx, flow, params, {
            seed,
            project,
            flowsDir,
            viaUpload,
            boot: false,
          });
        } else {
          await resolveRunDevice(registry, ctx, flow, params, flowsDir, seed, viaUpload, project);
        }
        return {
          e2eTest: flowName,
          flow: flowName,
          notice:
            "This e2e test has an execution prerequisite that must be fulfilled before it can run. " +
            "Verify the prerequisite is met and call e2e-execute again with prerequisiteAcknowledged set to true.",
          executionPrerequisite: flow.executionPrerequisite,
          ...warning,
        };
      }

      // Resolve the run device (a run whose leading launch — direct, or reached
      // through a leading run: chain — is chromium boots + owns its own app; see
      // resolveRunDevice). Any instance it booted is torn down in the finally.
      const resolveStartedAt = Date.now();
      // A multi-device test starts on no device: each `device:` block runs on
      // the device bound to its name.
      const bound = flow.devices
        ? await bindDeviceLanes(registry, ctx, flow, params, {
            seed,
            project,
            flowsDir,
            viaUpload,
            boot: true,
          })
        : undefined;
      const lanes = bound?.lanes;
      const laneBooted = bound?.booted ?? [];
      // Each block's launch needs the vars of the entry its own device reads.
      const unsetLaneVar =
        lanes &&
        unsetVarRefusal(
          flow,
          flowName,
          runFileVars,
          undefined,
          Object.fromEntries([...lanes].map(([name, lane]) => [name, lane.device.platform]))
        );
      if (unsetLaneVar) {
        for (const instance of laneBooted) await teardownBootedChromium(registry, instance);
        throw preflightFailure(unsetLaneVar);
      }
      const resolved = lanes
        ? { device: null, booted: null }
        : await resolveRunDevice(registry, ctx, flow, params, flowsDir, seed, viaUpload, project);
      // Every device of a multi-device test is claimed for the run, also one the
      // call binds: a nested run does not pass the claim gate of an HTTP call.
      // All at once, so a refused run keeps none of them.
      let endLaneClaims: (() => void) | undefined;
      try {
        endLaneClaims = lanes
          ? await claimPickedDevices(
              ctx?.session,
              [...lanes.values()].map((lane) => lane.device.id)
            )
          : undefined;
      } catch (error) {
        for (const instance of laneBooted) await teardownBootedChromium(registry, instance);
        throw error;
      }
      // Each device of a multi-device test, as the run's own device below.
      const laneReleases: Awaited<ReturnType<typeof holdStatusBar>>[] = [];
      for (const lane of lanes?.values() ?? []) {
        laneReleases.push(await holdStatusBar(lane.device, signal));
        if (!signal?.aborted && mayRunSnapshotStep(flow)) {
          void warmSnapshotCapture(registry, lane.device);
        }
        if (lane.device.platform === "chromium" && !signal?.aborted) {
          await frontChromiumPage(registry, lane.device);
        }
      }
      // The device the run STARTS on — `state.device` moves when a chromium
      // launch boots one, so the status-bar restore below must not follow it.
      const device = resolved.device;
      // The device decides which launch entry runs, and so which launch url
      // vars the run needs: the check above counted only those every entry needs.
      const unsetLaunchVar =
        device && unsetVarRefusal(flow, flowName, runFileVars, device.platform);
      if (unsetLaunchVar) {
        if (resolved.booted) await teardownBootedChromium(registry, resolved.booted);
        throw preflightFailure(unsetLaunchVar);
      }
      let endClaim: (() => void) | undefined;
      try {
        endClaim =
          device && !params.device ? await claimPickedDevice(ctx?.session, device.id) : undefined;
      } catch (error) {
        if (resolved.booted) await teardownBootedChromium(registry, resolved.booted);
        throw error;
      }

      // An e2e test file older than version 3 on an iOS simulator runs on the
      // runner it was written for: the whole call, kept unchanged in version-2/.
      // Nothing has touched the device yet, and it repeats the checks above.
      if (device !== null && isIosSimulator(device) && isBeforeVersion3(flow)) {
        try {
          return await version2Runner.execute(services, params, ctx);
        } finally {
          try {
            // That runner restores the status bar without a hold, also under a live recording.
            await reassertStatusBar(device);
          } finally {
            // That runner takes and ends a claim of its own, not this one.
            endClaim?.();
          }
        }
      }

      // Normalize the status bar (clock/battery/signal) for the whole run so it
      // never drives a snapshot diff. Pinned before step 1 — it's a device-level
      // override independent of the app, so a standalone flow's leading launch step
      // (relaunch + settle) doubles as propagation headroom. No-op (returns
      // null) on chromium/vega and on a run already cancelled; released on
      // teardown. A hold, so a run inside a live recording on this device does
      // not clear the recording's pin.
      const releaseStatusBar = device !== null ? await holdStatusBar(device, signal) : null;
      if (device !== null && !signal?.aborted && mayRunSnapshotStep(flow)) {
        void warmSnapshotCapture(registry, device);
      }

      // The chromium equivalent: front a hidden page so a backgrounded window doesn't
      // throttle rendering — wheel-event acks (scroll steps) stall on a throttled
      // compositor. Covers the instance the run starts on; a launch that boots
      // one fronts it itself. Best-effort: whether bringToFront un-minimizes is
      // runtime-dependent (measured: Chrome restores the window and unthrottles
      // input, Electron leaves it minimized and hidden). Resolving the session
      // applies focus emulation, which keeps input unthrottled even while
      // minimized, and gesture-tap/-drag/-scroll carry
      // assertChromiumWindowVisible for sessions where it could not apply. Like
      // the status-bar pin, skipped on a run already cancelled: no step will
      // use the page.
      if (device?.platform === "chromium" && !signal?.aborted) {
        await frontChromiumPage(registry, device);
      }

      const state: ExecState = {
        registry,
        ctx,
        device,
        deviceIsExplicit: Boolean(params.device),
        signal,
        // One holder per ExecState, shared by nested `run:` flows: `deviceEnv`
        // spreads the reference, so what one step's settle learns about the
        // tree source the next one already has. A `tool: flow-execute` builds
        // its own, which is why that step spends this verdict rather than
        // inheriting whatever the sub-run proved.
        treeOutage: {},
        // Same shape and sharing as `treeOutage`: the tree of the last read,
        // for a miss reason that reads it instead of the device.
        lastRead: {},
        // The caller may have acted on the app right before this run.
        lastActionAt: Date.now(),
        flowsDir,
        viaUpload,
        project,
        baselineDir,
        updateBaselines: Boolean(params.updateBaselines),
        reports: [],
        stopped: false,
        owned: resolved.booted ? [resolved.booted] : laneBooted,
        endClaims: new Map(
          endClaim && device
            ? [[device.id, endClaim]]
            : endLaneClaims
              ? [[LANE_CLAIMS, endLaneClaims]]
              : []
        ),
        ...(resolved.booted ? { hoistedBootMs: Date.now() - resolveStartedAt } : {}),
        chromiumLaunched: false,
        snapshotApps: new Map(),
        secret: ctx?.flowSecret ?? {},
        projectRoot: params.project_root,
        runVars,
        output: ctx?.flowOutput ?? { doc: {} },
        scriptLogBudget: createScriptLogBudget(),
        networkCaptureNoted: new Map(),
        ...(!resolved.booted && device?.platform === "chromium"
          ? { attachedDeviceId: device.id }
          : {}),
        ...(ctx?.emitProgress ? { onStepReport: ctx.emitProgress } : {}),
        shutdownQueue: [],
        inShutdown: false,
        appStarted: Boolean(flow.executionPrerequisite),
        recordingLine: false,
        ...(lanes ? { lanes } : {}),
      };

      let aborted: boolean;
      try {
        const rootScope: StepScope = {
          runStack: seed,
          fileVars: flow.vars ?? {},
          rootDisplay: rootEntry.display,
          depth: 0,
          legacyPoints: flowFormatVersion(flow) < 2,
          recording: false,
        };
        if (flow.shutdown) state.shutdownQueue.push({ steps: flow.shutdown, scope: rootScope });
        // A throw out of the steps (a progress consumer that throws, say) still
        // runs the cleanup queued so far, and the run then fails with that error.
        let thrown: { error: unknown } | undefined;
        try {
          await execSteps(state, flow.steps, rootScope);
        } catch (error) {
          thrown = { error };
        }
        // A caller that shares its document (a recorder taking this test as a
        // `run:` step) keeps it as the steps left it: a replay runs this
        // shutdown at the end of the caller's test, after its later steps.
        const caller = ctx?.flowOutput;
        if (caller) state.output = { doc: caller.doc };
        if (caller?.deferShutdown && !thrown && canDeferShutdown(state, viaUpload)) {
          caller.deferredShutdown = deferShutdown(state);
        } else {
          // Before the teardown below: shutdown steps act on the device and the
          // app the run left, so a chromium instance the run owns must still be up.
          try {
            await execShutdown(state);
          } catch (error) {
            thrown ??= { error };
          }
          if (caller) caller.shutdownDoc = state.output.doc;
        }
        if (thrown) throw thrown.error;
      } finally {
        // Sample the cancel flag before teardown: a client disconnect during
        // status-bar restore / chromium teardown lands after every step
        // already ran, and must not flip a finished run to FAIL.
        aborted = state.signal?.aborted === true;
        // Released on the device the pin was applied to — `state.device` may
        // have moved on since.
        await releaseStatusBar?.();
        for (const release of laneReleases) await release?.();
        await teardownOwned(state);
      }

      // The starting device: a run that switched says so on the launch step.
      // Empty when the flow needed no device — the run is not attributed to one
      // it never touched.
      const result = summarize(
        flowName,
        device?.id ?? "",
        flow.executionPrerequisite,
        state.reports,
        aborted,
        { startedAt: runStartedAt, durationMs: Date.now() - runStartedAt }
      );
      // A multi-device run names the device of each name; `device` stays
      // empty, as no one device ran the test.
      if (lanes) {
        result.devices = Object.fromEntries(
          [...lanes].map(([name, lane]) => [name, lane.device.id])
        );
      }
      // The baselines this call wrote go back with the result of its outermost
      // run, those of its nested runs included: the client writes them into
      // the baseline directory of each run.
      const baselineWrites =
        ctx?.flowStack === undefined ? (clientProject?.baselineDirectives() ?? []) : [];
      return {
        ...result,
        ...(baselineWrites.length > 0 ? { baselineWrites } : {}),
        ...warning,
      };
    },
  };
}

/**
 * Resolve the device a flow *starts* on. When the run's leading launch is
 * unambiguously chromium (see {@link chromiumBootSpec}) and no explicit
 * `device` is given, this boots a fresh Electron instance from the launch's
 * app path and returns it for teardown — a fragment whose leading `run:` chain
 * reaches a chromium standalone flow boots just the same ({@link leadingLaunch}).
 * When that launch is unambiguously macOS, the run device is the Mac app it
 * names ({@link macosLaunchDeviceId}), running or not: its launch step starts
 * it. Otherwise it attaches to an already-booted device. An explicit `device`
 * never boots here — only a launch step beyond the first moves off it onto an
 * instance the runner owns ({@link bootChromiumForLaunch}). `flowDir` is the
 * root flow file's canonical directory — the base for a relative chromium app
 * path. `runStack` is the executor's seed: the enclosing runs, then the root.
 *
 * Returns null when no step in the flow acts on a device: demanding one would
 * fail a flow that could have succeeded, and picking whichever device happens to
 * be booted would make the report depend on what else is running.
 */
async function resolveRunDevice(
  registry: Registry,
  ctx: ToolContext | undefined,
  flow: FlowFile,
  params: Params,
  flowDir: string,
  runStack: RunStackEntry[],
  viaUpload: boolean,
  project: ProjectAccess
): Promise<{ device: DeviceInfo | null; booted: BootedChromium | null }> {
  if (!params.device) {
    // The executor's own runStack seed, so a boot can never precede a chain it
    // then refuses.
    const leading = await leadingLaunch(flow, runStack, {
      schemas: toolSchemas(registry),
      project,
    });
    // A block that allows only chromium (or only macos) picks that entry of a multi-platform launch.
    const only = flow.requires?.platform?.length === 1 ? flow.requires.platform[0] : undefined;
    const platform =
      params.platform ?? (only === "chromium" || only === "macos" ? only : undefined);
    const spec = leading && chromiumBootSpec(leading.app, platform);
    if (spec) {
      assertPlatformMeetsRequires(
        "chromium",
        flow.requires,
        "the chromium app its leading launch boots"
      );
      let booted: BootedChromium;
      try {
        booted = await bootChromiumForFlow(spec, flowDir, viaUpload);
      } catch (err) {
        throw hoistedBootFailure(err);
      }
      return { device: resolveDevice(booted.deviceId), booted };
    }
    // A Mac app is the device, and its id is built from the bundle id, so a
    // flow led by a macOS launch needs nothing running: the launch starts the
    // app. Resolved as an explicit id, so the flag refusal applies.
    const macosDevice = leading && macosLaunchDeviceId(leading.app, platform);
    if (macosDevice) {
      const device = await resolveFlowDevice(registry, ctx, { device: macosDevice });
      await assertDeviceMeetsRequires(device, flow.requires);
      return { device, booted: null };
    }
    // Checked after the chromium boot path, which only applies to a flow led by
    // a `launch` step — and a launch needs a device, so the two never compete.
    const allSteps = [...flow.steps, ...(flow.shutdown ?? [])];
    if (!flowRequiresDevice(registry, allSteps)) {
      if (!flowScopesDevice(registry, allSteps)) return { device: null, booted: null };
      // A flow that only SCOPES to a device (a cleanup flow) takes one when one
      // is unambiguous, so the teardown stays narrowed to the run device and
      // cannot reap what another agent is mid-session on. When resolution has
      // no single answer — nothing booted, or several — run it unscoped rather
      // than failing the flow.
      //
      // Swallowed only for THAT answer. `resolveFlowDevice` also reaches
      // `list-devices` through the registry, so a bare catch would absorb an
      // adb/simctl failure, a dead sub-tool, an abort — and the teardown step
      // would then run unscoped and report pass, the machine-wide sweep this
      // path exists to avoid.
      try {
        return {
          device: await resolveFlowDevice(registry, ctx, {
            ...resolveOpts(params),
            requires: flow.requires,
          }),
          booted: null,
        };
      } catch (err) {
        const signal = getFailureSignal(err);
        // An unreadable `requires.runtimeKind` shares the code but is a failed probe.
        if (
          signal?.error_code !== FAILURE_CODES.FLOW_DEVICE_RESOLUTION ||
          signal.failure_stage === "flow_requirements"
        ) {
          throw err;
        }
        return { device: null, booted: null };
      }
    }
  }
  const device = await resolveFlowDevice(registry, ctx, {
    ...resolveOpts(params),
    requires: flow.requires,
  });
  return { device, booted: null };
}

/**
 * The lanes of a multi-device test: each name of its `devices:` bound to a
 * device ({@link bindTestDevices}). A name the call does not bind takes its
 * device from the leading launch of its first block, as a one-device run does
 * ({@link resolveRunDevice}): a Chromium app the run boots for it, or the Mac
 * app the launch names. With `boot` false (the prerequisite notice) nothing
 * boots, and those names stay unbound. Returns the instances it booted too,
 * for teardown.
 */
async function bindDeviceLanes(
  registry: Registry,
  ctx: ToolContext | undefined,
  flow: FlowFile,
  params: Params,
  env: {
    seed: RunStackEntry[];
    project: ProjectAccess;
    flowsDir: string;
    viaUpload: boolean;
    boot: boolean;
  }
): Promise<{ lanes: Map<string, DeviceLane>; booted: BootedChromium[] }> {
  const declared = flow.devices!;
  const given = params.device_map ?? {};
  const launched = new Map<string, string>();
  const boots = new Map<string, { path: string; args?: string[] }>();
  for (const name of Object.keys(declared)) {
    if (Object.hasOwn(given, name)) continue;
    const block = [...flow.steps, ...(flow.shutdown ?? [])].find(
      (step) => step.kind === "device" && step.device === name
    );
    if (block?.kind !== "device") continue;
    const leading = await leadingLaunch({ ...flow, steps: block.steps }, env.seed, {
      schemas: toolSchemas(registry),
      project: env.project,
    });
    if (!leading) continue;
    const only = declared[name]!.platform?.length === 1 ? declared[name]!.platform![0] : undefined;
    const platform =
      params.platform ?? (only === "chromium" || only === "macos" ? only : undefined);
    const spec = chromiumBootSpec(leading.app, platform);
    if (spec) {
      assertPlatformMeetsRequires(
        "chromium",
        declared[name],
        "the chromium app its leading launch boots",
        `Device ${name} of this e2e test`
      );
      boots.set(name, spec);
      continue;
    }
    const macosDevice = macosLaunchDeviceId(leading.app, platform);
    if (macosDevice) launched.set(name, macosDevice);
  }
  const bound = await bindTestDevices(registry, ctx, declared, given, {
    platform: params.platform as FlowPlatform | undefined,
    launched,
    boots: new Set(boots.keys()),
  });
  const appStarted = Boolean(flow.executionPrerequisite);
  const lanes = new Map<string, DeviceLane>();
  const booted: BootedChromium[] = [];
  try {
    for (const name of Object.keys(declared)) {
      const binding = bound.get(name);
      if (binding) {
        lanes.set(name, newLane(binding.device, !binding.picked, appStarted));
        continue;
      }
      const spec = boots.get(name);
      if (!spec || !env.boot) continue;
      let instance: BootedChromium;
      try {
        instance = await bootChromiumForFlow(spec, env.flowsDir, env.viaUpload);
      } catch (err) {
        throw hoistedBootFailure(err);
      }
      booted.push(instance);
      // The run owns it: its first launch settles it, as a one-device run's does.
      const { attachedDeviceId: _, ...lane } = newLane(
        resolveDevice(instance.deviceId),
        false,
        appStarted
      );
      lanes.set(name, lane);
    }
  } catch (error) {
    for (const instance of booted) await teardownBootedChromium(registry, instance);
    throw error;
  }
  return { lanes, booted };
}

/**
 * Refuse a call whose device arguments cannot fit the test: `device` for a
 * multi-device test, or `device_map` for a test on one device.
 */
function assertDeviceArgsFit(flow: FlowFile, params: Params): void {
  if (flow.devices && params.device) {
    throw deviceResolutionError(
      `This e2e test drives ${Object.keys(flow.devices).join(", ")}. Bind each name with ` +
        `device_map (--device <name>=<id>), not device.`
    );
  }
  if (!flow.devices && params.device_map !== undefined) {
    throw deviceResolutionError(
      "This e2e test runs on one device and declares no devices, so device_map does not apply. " +
        "Pass device (--device <id>) instead."
    );
  }
}

function resolveOpts(params: Params): { device?: string; platform?: FlowPlatform } {
  return { device: params.device, platform: params.platform as FlowPlatform | undefined };
}

/**
 * The hoisted boot's failure, carrying the lock explanation when it is
 * lock-shaped. This is the likeliest way of all to meet the lock — the app is
 * already open on the developer's desktop when the run starts — and the one
 * path with no step report to hang a reason on, so the diagnosis has to ride the
 * thrown error itself. A hoist has attached to nothing, so there is never a
 * suspect to name. {@link wrapFailure} keeps the `error_code` (and the original
 * error as `cause`) that the CLI and the failure taxonomy key on; the fallback
 * argument is unreachable here, since a lock-shaped failure carries a signal by
 * definition.
 */
function hoistedBootFailure(err: unknown): unknown {
  const signal = singleInstanceLockSignal(err);
  if (!signal) return err;
  return wrapFailure(err, signal, `${errMsg(err)} ${singleInstanceLockHint(NO_LOCK_SUSPECTS)}`);
}

/**
 * Does an explicit `device` param pin the run to a chromium instance? Answered
 * from the id's shape, which is the whole of what {@link resolveFlowDevice}
 * does with an explicit device ({@link resolveDevice}) — so the answer is
 * exactly the platform the first `launch` step will see, available before the
 * runner has talked to any device. False for an unpinned run, which stays
 * refused — not because a boot is certain there, but because it is undecidable
 * at this point: an unambiguously chromium leading launch ({@link
 * chromiumBootSpec}) has {@link resolveRunDevice} hoist-boot a fresh instance,
 * so the prerequisite state is gone, while an only *ambiguously* chromium one
 * (multi-platform map, no `platform`) hoists nothing and would attach to
 * whatever auto-detection lands on. Telling those apart needs a device listing,
 * and the refusal has to come before the caller is asked to establish state.
 */
function pinnedToChromium(device: string | undefined): boolean {
  return device !== undefined && resolveDevice(device).platform === "chromium";
}

/** The e2e test an `e2e-execute` or `e2e-check` call names, read from where the call has it. */
export interface RootTest {
  filePath: string;
  flowName: string;
  viaUpload: boolean;
  shadowed?: string;
  canonicalPath: string;
  text: string;
  /** The uploaded root and the files the client sent with it, when it sent any. */
  client?: { input: ResolvedFileInput; project: ClientProjectAccess };
  project: ProjectAccess;
}

export async function readRootTest(
  params: Parameters<typeof resolveFlowSource>[0],
  ctx: ToolContext | undefined
): Promise<RootTest> {
  const source = await resolveFlowSource(
    params,
    ctx?.fileInputs?.e2e_test_file,
    ctx?.fileInputs?.e2e_test_path
  );
  // Where the run's file references resolve: on this host, unless the
  // root flow arrived as an upload with the files its steps reach (the
  // members of its file input) — then in those files. A nested run gets
  // the members of the call that runs it. A call with no link reads the
  // file in place (viaUpload false) and stays on the host, so a run without
  // a link never changes behavior.
  const input = source.viaUpload
    ? (ctx?.fileInputs?.e2e_test_path ?? ctx?.fileInputs?.e2e_test_file)
    : undefined;
  const client = input?.members
    ? { input, project: new ClientProjectAccess(input.members) }
    : undefined;
  const canonicalPath = await canonicalFlowPath(source.filePath);
  return {
    ...source,
    canonicalPath,
    text: await fs.readFile(canonicalPath, "utf8"),
    ...(client && { client }),
    project: client?.project ?? new HostProjectAccess(),
  };
}

/**
 * The path the `run:` targets of `root` anchor to, after
 * {@link assertUploadSelfContained} refuses an upload that lacks the files they reach.
 */
export function rootTestCanonical(
  registry: Registry,
  root: RootTest,
  flow: FlowFile,
  name: string | undefined,
  origin?: Parameters<typeof assertUploadSelfContained>[3]
): string {
  if (!root.viaUpload) return root.canonicalPath;
  const { client } = root;
  assertUploadSelfContained(
    registry,
    flow,
    client && {
      project: client.project,
      rootCanonical: client.input.canonical ?? client.input.clientPath,
    },
    origin
  );
  return client ? clientRootCanonical(client.input, name, flow) : root.canonicalPath;
}

/**
 * Where the root flow REALLY lives on the client — what a co-located run gets
 * from `canonicalFlowPath` before it anchors anything. The client's spelling
 * may be a symlink, and a `run:` target and the snapshot baselines resolve
 * beside the real file, so the client sends the root's real path and its
 * spelling with the root itself. Read only when the flow reads the anchor at
 * all, through a `run:` or a `snapshot` step. A snapshot in a fragment needs
 * no case of its own, since a fragment exists only behind a `run:` step and
 * keys to the root.
 *
 * The spelling says how the client's listing spells the root's basename. A
 * case-folded match is refused with the error a co-located run gives for the
 * same call ({@link resolveFlowSource}), chosen by the argument the caller
 * named the flow with (`name`, else `e2e_test_path`): the spelling keys the report
 * and `__baselines__/`, and no directory entry carries it.
 */
function clientRootCanonical(
  root: ResolvedFileInput,
  name: string | undefined,
  flow: FlowFile
): string {
  const anchors = [...walkFlow(flow)].some(
    ({ step }) => step.kind === "run" || step.kind === "snapshot"
  );
  if (!anchors) return root.clientPath;
  if (root.spelling?.state === "case_folded") {
    throw name === undefined
      ? flowPathCasingError(root.clientPath, root.spelling)
      : flowNameCasingError(name, root.spelling);
  }
  return root.canonical ?? root.clientPath;
}

/**
 * The Chromium app-path spec to boot for this run, or null when the run's
 * leading launch isn't unambiguously a chromium one — `--platform chromium`, or
 * a single-platform `{ chromium: ... }` map. A multi-platform or bare launch
 * with no hint defers to device auto-detection.
 */
function chromiumBootSpec(
  app: Launch,
  platform: string | undefined
): { path: string; args?: string[] } | null {
  if (launchTargetPlatform(app, platform) !== "chromium") return null;
  return chromiumLaunchSpec(app);
}

/**
 * The Mac app device id (`macos-app-<bundle id>`) for a run whose leading
 * launch is unambiguously a macOS one - `--platform macos`, or a single-key
 * `{ macos: ... }` map - or null. The bundle id is read as the launch step
 * reads it ({@link appIdForPlatform}: the `macos` key, else `native`, else the
 * bare string). A launch that declares no macOS app is left to the device
 * list, and the launch step then reports the missing entry.
 */
function macosLaunchDeviceId(app: Launch, platform: string | undefined): string | null {
  if (launchTargetPlatform(app, platform) !== "macos") return null;
  const bundleId = appIdForPlatform(app, "macos");
  if (bundleId === null) return null;
  if (!isMacosBundleId(bundleId)) {
    throw deviceResolutionError(
      `launch names "${bundleId}" for macos, which is not a bundle id: use letters, digits, "." and "-", starting with a letter or digit.`
    );
  }
  return macosAppIdFromBundleId(bundleId);
}

/**
 * The platform a leading launch targets: an explicit `platform`, else the sole
 * key of a single-key launch map. Null when ambiguous (bare string, or several
 * keys) — the caller then auto-detects a booted device.
 */
function launchTargetPlatform(launch: Launch, platform: string | undefined): string | null {
  if (platform) return platform;
  if (typeof launch === "object") {
    const keys = Object.keys(launch);
    if (keys.length === 1) return keys[0]!;
  }
  return null;
}

/**
 * The absolute app path a chromium launch names — relative resolves against the
 * root flow file's canonical directory, the same anchor baselines (and the root
 * file's own `run:` targets) use, so the target is intrinsic to the flow, not
 * the caller's cwd. Canonicalized through realpath (symlinks and on-disk casing
 * fold), so two spellings of one app compare equal; a path not on disk keeps the
 * lexical resolution and lets the boot report the missing app itself.
 */
async function resolveAppPath(specPath: string, flowDir: string): Promise<string> {
  const lexical = path.resolve(flowDir, specPath);
  try {
    return await fs.realpath(lexical);
  } catch {
    return lexical;
  }
}

/**
 * Boot the Electron app a chromium launch declares. Boot failures propagate out
 * untouched, and the two callers surface them differently: from the
 * {@link resolveRunDevice} hoist the tool call rejects with no report, while
 * {@link bootChromiumForLaunch} catches and reports a step error inside the run.
 * Either way a lock-shaped failure picks up the same explanation
 * ({@link singleInstanceLockHint}) — in the thrown message on the hoist
 * ({@link hoistedBootFailure}), in the step reason mid-run.
 */
async function bootChromiumForFlow(
  spec: { path: string; args?: string[] },
  flowDir: string,
  viaUpload: boolean
): Promise<BootedChromium> {
  // An uploaded flow's flowDir is a server temp dir — resolving a relative app
  // path there would produce a misleading ENOENT or launch a same-named host
  // path, so reject with the contract error instead.
  if (viaUpload && !path.isAbsolute(spec.path)) {
    throw new FailureError(
      `A relative chromium app path ("${spec.path}") resolves against the e2e test file's ` +
        `directory, which requires a run with no link and no ARGENT_TOOLS_URL — an uploaded ` +
        `e2e test has no real e2e test directory on this host. Use an absolute tool-server path instead.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_upload_chromium_app_path",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  const appPath = await resolveAppPath(spec.path, flowDir);
  const res = await bootElectronApp({ appPath, extraArgs: spec.args });
  return { deviceId: res.id, port: res.port, pid: res.pid, appPath: res.appPath };
}

/**
 * Tear down a Chromium instance the runner booted. Best-effort — never fail a
 * run here: dispose the CDP session (if a tool opened one), kill the process,
 * and forget its port so `list-devices` stops probing it. The kill is awaited
 * to the process's actual exit (bounded — see {@link killChromiumByPortAndWait})
 * because every next boot of the same app would otherwise race the dying
 * instance's lock.
 */
async function teardownBootedChromium(registry: Registry, booted: BootedChromium): Promise<void> {
  const urn = `${CHROMIUM_CDP_NAMESPACE}:${booted.deviceId}`;
  try {
    const entry = registry.getSnapshot().services.get(urn);
    if (entry && isLiveServiceState(entry.state)) await registry.disposeService(urn);
  } catch {
    /* the kill below frees the real resource regardless */
  }
  try {
    await killChromiumByPortAndWait(booted.port, booted.pid);
    untrackChromiumPort(booted.port);
  } catch {
    /* one unreachable instance must not strand the others */
  }
}

/**
 * Front the chromium page for the run when it is hidden. A visible page is left
 * alone, because Page.bringToFront activates the app and takes the user's
 * keyboard focus. Best-effort: a flow must never fail over focus housekeeping,
 * so resolution/CDP errors are swallowed — any genuinely blocked step reports
 * its own failure.
 */
async function frontChromiumPage(registry: Registry, device: DeviceInfo): Promise<void> {
  try {
    const ref = chromiumCdpRef(device);
    const api = await registry.resolveService<ChromiumCdpApi>(ref.urn, ref.options);
    if (!(await isChromiumWindowHidden(api))) return;
    await api.cdp.send("Page.bringToFront");
  } catch {
    /* focus is best-effort */
  }
}

function summarize(
  flowName: string,
  deviceId: string,
  executionPrerequisite: string,
  steps: StepReport[],
  aborted: boolean,
  timing: { startedAt: number; durationMs: number }
): FlowRunResult {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let errored = 0;
  let shutdownFailed = false;
  for (const s of steps) {
    if (s.shutdown && (s.status === "fail" || s.status === "error")) shutdownFailed = true;
    // Echo is narration, not a test step — counting it would let the summary
    // disagree with the renderers' step numbering (which skips echo too).
    if (s.kind === "echo") continue;
    if (s.status === "pass") passed++;
    else if (s.status === "fail") failed++;
    else if (s.status === "skip") skipped++;
    else errored++;
  }
  return {
    e2eTest: flowName,
    flow: flowName,
    device: deviceId,
    // Flow-file text, printed on one line (`assumes:`, `Prerequisite:`).
    executionPrerequisite: escapeInline(executionPrerequisite),
    // A cancelled run must never read as PASS — it may contain skips alone
    // (no fail/error report), so the verdict folds the abort in directly. A
    // skip by itself is NOT a failure: an unmet `when:` guard skips its block
    // as a successful omission.
    ok: failed === 0 && errored === 0 && !aborted,
    ...(aborted ? { aborted: true } : {}),
    ...(shutdownFailed ? { shutdownFailed: true } : {}),
    passed,
    failed,
    skipped,
    errored,
    steps,
    ...timing,
  };
}

/**
 * Append a report to the run and hand it to any live progress consumer. The
 * single choke point for every report — a push site that bypasses it would
 * silently drop steps from the progress stream, and the deprecated `flow`
 * copy of `e2eTest` that older clients read.
 */
function pushReport(state: ExecState, report: StepReport): void {
  if (report.e2eTest !== undefined) report.flow = report.e2eTest;
  // Renderers print it in the target's place, on one line.
  if (report.tool !== undefined) report.tool = escapeInline(String(report.tool));
  // A reason quotes foreign text (a tool's error, a flow's tool name); a
  // script's log is nothing else. Renderers break both at newlines, so those
  // stay; any other control character could move the cursor off its line.
  if (report.reason !== undefined) report.reason = escapeLines(report.reason);
  if (report.scriptLog !== undefined) report.scriptLog = escapeLines(report.scriptLog);
  if (state.inShutdown) report.shutdown = true;
  if (report.device === undefined && state.activeLane !== undefined) {
    report.device = state.activeLane;
  }
  state.reports.push(report);
  state.onStepReport?.(report);
}

function escapeLines(text: string): string {
  // A CRLF is a Windows line break, not a cursor move.
  return text.split(/\r?\n/).map(escapeInline).join("\n");
}

/**
 * Where a list of steps executes: the `run:` chain (cycle/depth guards) plus
 * the display nesting depth. Attribution and anchor directory derive from the
 * chain's top entry ({@link scopeFlow} / {@link scopeFlowDir}), so no second
 * field can drift out of lockstep with the stack. The chain starts with the
 * runs that enclose this one (a nested `flow-execute`), so `rootDisplay`, the
 * name of this run's own root flow, is kept apart from it.
 */
interface StepScope {
  runStack: RunStackEntry[];
  rootDisplay: string;
  depth: number;
  /**
   * The test files' `vars:` defaults in effect here. A fragment's own `vars:`
   * fills only the names its callers did not set, the way a default argument
   * does, so a test can override what a shared fragment assumes.
   */
  fileVars: FlowVars;
  /**
   * The steps are from a version 1 file, whose raw points and raw tool steps
   * are in an iOS simulator's portrait-native space (flow-legacy-points.ts).
   * Set per file: a fragment of version 1 can run from a newer test, and the
   * other way round.
   */
  legacyPoints: boolean;
  /**
   * The steps run to be recorded: a step line, and a `when:` block in it
   * (`ActionEnv.recording`). Not a `run:` fragment's steps: they were saved
   * for a replay, and run by its rules.
   */
  recording: boolean;
}

/** The vars in effect in `scope`: the test files' defaults, under the run's own. */
function scopeVars(state: ExecState, scope: StepScope): FlowVars {
  return mergeScriptEnv(scope.fileVars, state.runVars);
}

/** The e2e test steps in this scope are attributed to (StepReport.e2eTest). */
function scopeFlow(scope: StepScope): string {
  return scope.runStack[scope.runStack.length - 1]!.display;
}

/**
 * The report attribution for a `run:` target: its basename stem
 * (`runTargetName`), except when that stem equals the ROOT flow's name —
 * then the as-written path with the `.yaml` extension stripped (control
 * characters escaped, as only the basename is pattern-checked), or `./<stem>`
 * when the spelling is bare (stripping would reproduce the stem). Two
 * different files may legitimately share a stem (root `login.yaml` composing
 * `helpers/login.yaml`), and a bare-stem attribution there would make
 * `StepReport.e2eTest` equal the report's top-level `e2eTest`, so renderers that mark
 * fragment steps by that inequality would read the fragment's failures as the
 * root flow's. A bare spelling has no directory component to keep, yet still
 * names a genuinely different file when written in a nested fragment
 * (`run: login.yaml` inside `helpers/steps.yaml` resolves against the
 * CONTAINING file's dir), so it gets the equivalent spelling `./<stem>`. Only
 * against the root is the comparison needed, and the inequality is then
 * guaranteed: both disambiguated shapes contain a `/`, which FLOW_NAME_PATTERN
 * forbids in the root's name.
 */
function runDisplayName(target: string, scope: StepScope): string {
  return runDisplayFor(target, scope.rootDisplay);
}

/**
 * Attribution for one report line: a `run:` step belongs to the fragment it
 * references ({@link runDisplayName}) — identical across the executed,
 * errored, and every skip path — everything else to the containing flow.
 */
function stepFlow(step: FlowStep, scope: StepScope): string {
  return step.kind === "run" ? runDisplayName(step.flow, scope) : scopeFlow(scope);
}

/**
 * The directory a step's file reference resolves against — a `run:` target and
 * a `script:` path alike. The canonical containing file's, so a symlinked flow
 * anchors where its real file, its sibling fragments and its scripts live.
 */
function scopeFlowDir(scope: StepScope): string {
  return path.dirname(scope.runStack[scope.runStack.length - 1]!.canonical);
}

/** The scope a nesting step's children execute in — one level deeper. */
function childScope(
  scope: StepScope,
  overrides: Partial<Omit<StepScope, "depth">> = {}
): StepScope {
  return { ...scope, ...overrides, depth: scope.depth + 1 };
}

/**
 * The depth stamp for a report — omitted at top level, so a flow with no
 * nesting steps produces a report byte-identical to the pre-depth shape.
 */
function depthOf(scope: StepScope): Pick<StepReport, "depth"> {
  return scope.depth ? { depth: scope.depth } : {};
}

/** A `run:` target is read only when its step executes, so it counts as a possible snapshot. */
function mayRunSnapshotStep(flow: FlowFile): boolean {
  return [...walkSteps(flow.steps)].some(
    ({ step }) => step.kind === "snapshot" || step.kind === "run"
  );
}

/** Steps that only read the screen or wait, so the screen cannot change because of them. */
export const SCREEN_READING_STEPS: ReadonlySet<FlowStep["kind"]> = new Set([
  "echo",
  "await",
  "assert",
  "idle",
  "wait",
  "snapshot",
]);

/** Execute a list of steps, appending reports to state. Honors hard-stop + abort. */
async function execSteps(state: ExecState, steps: FlowStep[], scope: StepScope): Promise<void> {
  for (const step of steps) {
    const index = state.reports.length;

    if (state.stopped) {
      // A hard stop needs no reason of its own: the step above it carries the
      // failure that explains every line below. A CANCELLED run does — and it
      // reaches this branch rather than the abort guard below, because a
      // `script` step cancelled after its process started reports `error`
      // (what it already did to the backend is done) and an error stops the
      // run. Without this the steps after a cancelled script read as collateral
      // of a failure, with nothing on the line saying the run was cancelled,
      // while the same cancellation during any other step reports "run
      // aborted" on each of them.
      const stopReason = state.signal?.aborted ? "run aborted" : undefined;
      pushReport(state, {
        index,
        kind: step.kind,
        status: "skip",
        e2eTest: stepFlow(step, scope),
        target: stepTarget(step),
        ...depthOf(scope),
        ...(stopReason ? { reason: stopReason } : {}),
        // Carry the echo's message so a skipped narration renders as a skip
        // line rather than vanishing — matching reportBlockSkipped.
        ...(step.kind === "echo" ? { message: escapeInline(step.message) } : {}),
        ...laneOf(step),
      });
      // A block directive's literal steps are known — expand them so the report
      // keeps one line per authored step no matter where the stop landed.
      const inner = blockSteps(step);
      if (inner) {
        asLane(state, laneOf(step).device, () =>
          reportBlockSkipped(state, inner, childScope(scope), stopReason)
        );
      }
      continue;
    }
    // The flow was resolved as needing no device, yet a step that acts on one
    // reached execution — the two decisions disagree. Report it as this step's
    // error and stop, rather than letting it fail obscurely further in.
    // They cannot disagree today, nor for a future block directive whichever way
    // stepRequiresDevice classifies it — flowRequiresDevice recurses through
    // blockSteps, so no nesting hides a step.
    if (!state.device && stepRequiresDevice(state.registry, step)) {
      state.stopped = true;
      pushReport(state, {
        index,
        kind: step.kind,
        status: "error",
        e2eTest: scopeFlow(scope),
        target: stepTarget(step),
        ...depthOf(scope),
        reason: state.lanes
          ? `step acts on no device: put it in a \`device:\` block that names one of ${[...state.lanes.keys()].join(", ")}`
          : `step needs a device but the e2e test was resolved as device-free — pass an explicit device`,
      });
      const inner = blockSteps(step);
      if (inner) reportBlockSkipped(state, inner, childScope(scope));
      continue;
    }
    if (state.signal?.aborted) {
      state.stopped = true;
      pushReport(state, {
        index,
        kind: step.kind,
        status: "skip",
        reason: "run aborted",
        e2eTest: stepFlow(step, scope),
        target: stepTarget(step),
        ...depthOf(scope),
        ...(step.kind === "echo" ? { message: escapeInline(step.message) } : {}),
        ...laneOf(step),
      });
      const inner = blockSteps(step);
      if (inner) {
        asLane(state, laneOf(step).device, () =>
          reportBlockSkipped(state, inner, childScope(scope), "run aborted")
        );
      }
      continue;
    }

    if (step.kind === "run") {
      await execRunStep(state, step, scope);
      continue;
    }
    if (isBlockStep(step)) {
      await execBlockStep(state, step, scope);
      continue;
    }

    const startedAt = Date.now();
    let settledBootMs = 0;
    if (step.kind === "launch" && state.hoistedBootMs !== undefined) {
      settledBootMs = state.hoistedBootMs;
      state.hoistedBootMs = undefined;
    }
    // A script's secret goes to its environment, not to the screen. A var
    // holding a placeholder counts as one the step spells, so the check reads
    // the step as it is about to run as well as the file's spelling.
    const typesSecret = (s: FlowStep) =>
      s.kind !== "script" && JSON.stringify(s).includes(SECRET_PLACEHOLDER_MARKER);
    if (typesSecret(step)) state.secret.typed = true;
    let leaf: typeof step;
    try {
      leaf = resolveStepReferences(
        step,
        state.output.doc,
        scopeVars(state, scope),
        state.device?.platform
      );
      if (typesSecret(leaf)) state.secret.typed = true;
    } catch (err) {
      if (!(err instanceof StepReferenceError)) throw err;
      pushReport(state, {
        index,
        kind: step.kind,
        status: "error",
        e2eTest: scopeFlow(scope),
        target: stepTarget(step),
        ...depthOf(scope),
        reason: escapeInline(err.message),
      });
      state.stopped = true;
      continue;
    }
    // A version 1 file's raw tool step runs in the native coordinates it was
    // recorded in; everything else, also a nested run such a step starts, in
    // the upright ones.
    const report = await inCoordinateSpace(
      scope.legacyPoints && step.kind === "tool" ? "native" : "upright",
      () => execLeafStep(state, leaf, index, scope)
    );
    if (report.status !== "skip" && !SCREEN_READING_STEPS.has(step.kind)) {
      state.lastActionAt = Date.now();
    }
    if (report.status !== "skip") {
      report.startedAt = startedAt;
      report.durationMs = Date.now() - startedAt + settledBootMs;
    }
    if ((report.status === "fail" || report.status === "error") && !report.artifacts) {
      const screen = await captureFailureScreen(state);
      if (screen) report.artifacts = { screen };
    }
    pushReport(state, report);
    if (report.status === "fail" || report.status === "error") state.stopped = true;
  }
}

/**
 * Run the queued `shutdown:` blocks, newest first: the fragments' in the reverse
 * of the order they loaded, then the test's own. Every entry is attempted
 * whatever the run's outcome, and one that fails does not stop the next, so
 * each cleanup gets its chance. A `when:` or `run:` entry still stops at its own
 * first failure, which is how a chain that depends on each step is written. A
 * cancelled run cleans up nothing: execSteps reports each entry skipped as
 * "run aborted", also when the cancel lands during shutdown.
 */
async function execShutdown(state: ExecState): Promise<void> {
  state.inShutdown = true;
  const thrown: unknown[] = [];
  await drainShutdown(state, 0, thrown);
  // Every entry had its turn; the first throw fails the run.
  if (thrown.length > 0) throw thrown[0];
}

/**
 * Whether a run can hand its queued `shutdown:` to a recorder that asked for
 * it ({@link deferShutdown}). Not when it has nothing queued, when it was
 * cancelled (a replay skips shutdown then), when it read its files from an
 * upload (they are gone after the call), or when it booted a chromium
 * instance, which goes down at the end of the call.
 */
function canDeferShutdown(state: ExecState, viaUpload: boolean): boolean {
  return (
    state.shutdownQueue.length > 0 &&
    !state.signal?.aborted &&
    !viaUpload &&
    state.owned.length === 0
  );
}

/**
 * The run's queued `shutdown:` blocks, as a function that runs them later: in
 * the call it is given, so that call's cancel skips them, against the output
 * document it is given, as {@link execShutdown} would have at the run's end. A
 * recorder that records this run as a `run:` step calls it where a replay
 * reaches the blocks: before the test's own shutdown steps. The reports go to
 * `reports`, numbered on from those already there.
 */
function deferShutdown(
  state: ExecState,
  run?: RecordingRunState
): (ctx: ToolContext | undefined, output: { doc: FlowOutput }, reports: object[]) => Promise<void> {
  const queue = state.shutdownQueue;
  return async (ctx, output, reports) => {
    const { onStepReport: _, onResolve: _resolve, ...rest } = state;
    const since = run ? runStateFields(run) : undefined;
    const later: ExecState = {
      ...rest,
      // A step line's fragment: on the device as the later step lines left it.
      ...since,
      ...(run ? { snapshotApps: run.snapshotApps } : {}),
      ctx,
      signal: ctx?.signal,
      reports: reports as StepReport[],
      stopped: false,
      owned: [],
      endClaims: new Map(),
      output,
      scriptLogBudget: createScriptLogBudget(),
      ...(ctx?.emitProgress ? { onStepReport: ctx.emitProgress } : {}),
      shutdownQueue: [...queue],
      inShutdown: false,
    };
    try {
      await execShutdown(later);
    } finally {
      if (run) keepRunState(run, later, since);
      // A launch in shutdown may boot an instance of its own.
      await teardownOwned(later);
    }
  };
}

/** The {@link ExecState.endClaims} key of the claim on every device of a multi-device test. */
const LANE_CLAIMS = "devices of the test";

/** Kills the instances the run booted, newest first, then ends the run's claims. */
async function teardownOwned(state: ExecState): Promise<void> {
  for (let i = state.owned.length - 1; i >= 0; i--) await retireOwned(state, state.owned[i]!);
  for (const end of state.endClaims.values()) end();
  state.endClaims.clear();
}

async function retireOwned(state: ExecState, booted: BootedChromium): Promise<void> {
  await teardownBootedChromium(state.registry, booted);
  const session = state.ctx?.session;
  if (session) deviceClaims.release(session, claimKey(booted.deviceId));
  state.endClaims.get(booted.deviceId)?.();
  state.endClaims.delete(booted.deviceId);
}

/**
 * Run the queued blocks above `floor`, newest first. A `run:` entry in shutdown
 * queues its fragment's own shutdown, the newest block of all, so that block
 * runs before the next entry of the block that loaded it. An entry that throws
 * goes to `thrown` and does not stop the next one.
 */
async function drainShutdown(state: ExecState, floor: number, thrown: unknown[]): Promise<void> {
  while (state.shutdownQueue.length > floor) {
    const next = state.shutdownQueue.pop()!;
    for (const step of next.steps) {
      const queued = state.shutdownQueue.length;
      state.stopped = false;
      try {
        const lane = next.lane;
        if (lane !== undefined && state.lanes?.has(lane) && state.activeLane !== lane) {
          await inLane(state, lane, () => execSteps(state, [step], next.scope));
        } else {
          await execSteps(state, [step], next.scope);
        }
      } catch (error) {
        thrown.push(error);
      }
      await drainShutdown(state, queued, thrown);
    }
  }
}

/**
 * Screenshot of the device at a failed step, so the report shows what was on
 * screen. Best-effort: no device, a cancelled run, a typed secret, or a
 * capture that throws (the app or device is gone) all yield no image, and the
 * step keeps its own failure either way.
 */
async function captureFailureScreen(state: ExecState): Promise<ArtifactHandle | undefined> {
  if (!state.device || state.signal?.aborted || state.secret.typed) return undefined;
  try {
    // Full resolution: the image is a file in the report, never in an agent's
    // context (the MCP client prints only its path).
    const shot = (await invokeOnDevice(deviceEnv(state), "screenshot", {
      scale: 1.0,
      includeImageInContext: false,
    })) as { image?: ArtifactHandle };
    return shot.image;
  } catch {
    return undefined;
  }
}

/**
 * Report every step of a block directive that will not run as skipped — so a
 * run where the block was skipped (a `when:` guard unmet or errored, a hard
 * stop, a cancellation) produces the same report shape (one line per authored
 * step, at the same depth) as a run where it entered. Nested blocks expand
 * (their literal steps are known); a `run:` composition stays one line, matching
 * how post-hard-stop skips report a fragment that was never loaded. `scope` is
 * the scope the steps would have executed in — already the block's child scope,
 * not the marker's.
 */
function reportBlockSkipped(
  state: ExecState,
  steps: FlowStep[],
  scope: StepScope,
  reason?: string
): void {
  for (const step of steps) {
    pushReport(state, {
      index: state.reports.length,
      kind: step.kind,
      status: "skip",
      reason,
      e2eTest: stepFlow(step, scope),
      target: stepTarget(step),
      ...depthOf(scope),
      ...(step.kind === "echo" ? { message: escapeInline(step.message) } : {}),
      ...laneOf(step),
    });
    const inner = blockSteps(step);
    if (inner) {
      asLane(state, laneOf(step).device, () =>
        reportBlockSkipped(state, inner, childScope(scope), reason)
      );
    }
  }
}

/** The device name a `device:` block's own report line carries. */
function laneOf(step: FlowStep): { device?: string } {
  return step.kind === "device" ? { device: step.device } : {};
}

/**
 * Dispatch a block directive to its executor. The `never` default arm is the
 * run-time site a kind registered in BLOCK_DIRECTIVE_KEYS cannot miss: an
 * unhandled registered kind fails tsc here instead of returning silently and
 * leaving the block out of the report entirely, not even its own marker. Binds
 * `step.kind` rather than `step` - while the registry has one entry BlockStep is
 * not a union, so only the discriminant narrows to `never`.
 */
async function execBlockStep(state: ExecState, step: BlockStep, scope: StepScope): Promise<void> {
  switch (step.kind) {
    case "when":
      return execWhenStep(state, step, scope);
    case "device":
      return execDeviceStep(state, step, scope);
    default: {
      const unhandled: never = step;
      void unhandled;
    }
  }
}

/**
 * Execute a `when:` block: evaluate the guard (a platform test is static; a UI
 * condition probes with the short assert grace), then either expand the
 * guarded steps inline — where failures are real failures, hard-stopping as
 * usual — or report the whole block as skipped. An unreadable tree errors the
 * step instead: "could not evaluate" is not "condition false", and silently
 * skipping would let a broken tree source turn every guarded dismissal into a
 * green no-op.
 */
async function execWhenStep(
  state: ExecState,
  authored: Extract<FlowStep, { kind: "when" }>,
  scope: StepScope
): Promise<void> {
  const index = state.reports.length;
  // The marker sits at the enclosing depth; the guarded steps one deeper —
  // whether they execute or report as skipped.
  const unresolved = {
    index,
    kind: "when",
    e2eTest: scopeFlow(scope),
    target: stepTarget(authored),
    ...depthOf(scope),
  } as const;
  const inner = childScope(scope);
  let step: typeof authored;
  try {
    step = resolveStepReferences(
      authored,
      state.output.doc,
      scopeVars(state, scope),
      state.device?.platform
    );
  } catch (err) {
    if (!(err instanceof StepReferenceError)) throw err;
    pushReport(state, { ...unresolved, status: "error", reason: escapeInline(err.message) });
    state.stopped = true;
    reportBlockSkipped(state, authored.steps, inner, "when guard errored");
    return;
  }
  const marker = { ...unresolved, target: stepTarget(step) } as const;
  let label = describeWhenCondition(step.condition);
  const guardStartedAt = Date.now();

  let met: boolean;
  let guardWarning: { warning?: string } = {};
  if (step.condition.kind === "output") {
    const check = evaluateOutputCheck(step.condition.check, state.output.doc);
    label += `: ${escapeInline(check.reason)}`;
    met = check.ok;
  } else if (step.condition.kind === "platform") {
    // A guard names an authoring platform ({@link authoringPlatform}): the
    // parser rejects "ios-remote" as a guard spelling, so without the fold
    // every iOS-only block would silently skip on a remote simulator.
    const guardEnv = deviceEnv(state);
    const platform = authoringPlatform(guardEnv.device.platform);
    met = platform === step.condition.platform;
  } else {
    const probe = await probeWhenCondition(
      { ...deviceEnv(state), recording: scope.recording },
      step.condition
    );
    // The guard's warning (a cut tree) rides its marker, whatever the verdict.
    if (probe.warning !== undefined) guardWarning = { warning: probe.warning };
    if (probe.aborted) {
      pushReport(state, { ...marker, status: "skip", reason: "run aborted", ...guardWarning });
      reportBlockSkipped(state, step.steps, inner, "run aborted");
      return;
    }
    if (!probe.ok && probe.indeterminate) {
      pushReport(state, {
        ...marker,
        status: "error",
        reason: `could not evaluate when guard (${label}): ${probe.reason}`,
        startedAt: guardStartedAt,
        durationMs: Date.now() - guardStartedAt,
        ...guardWarning,
      });
      state.stopped = true;
      reportBlockSkipped(state, step.steps, inner, "when guard errored");
      return;
    }
    met = probe.ok;
  }

  if (!met) {
    const n = step.steps.length;
    pushReport(state, {
      ...marker,
      status: "skip",
      reason: `condition not met (${label}) — block skipped (${n} step${n === 1 ? "" : "s"})`,
      startedAt: guardStartedAt,
      durationMs: Date.now() - guardStartedAt,
      ...guardWarning,
    });
    reportBlockSkipped(state, step.steps, inner, "when block skipped");
    return;
  }

  // Marker for the block, then the guarded steps inline — same fragment
  // attribution, one level deeper, failures hard-stop as anywhere else.
  pushReport(state, {
    ...marker,
    status: "pass",
    reason: `condition met (${label})`,
    startedAt: guardStartedAt,
    durationMs: Date.now() - guardStartedAt,
    ...guardWarning,
  });
  await execSteps(state, step.steps, inner);
}

async function execRunStep(
  state: ExecState,
  step: Extract<FlowStep, { kind: "run" }>,
  scope: StepScope
): Promise<void> {
  const index = state.reports.length;
  const target = step.flow;
  const shown = escapeInline(target);
  // Shared with stepFlow so the marker/error reports here and every skip path
  // there attribute the same `run:` step identically; the fragment's expanded
  // steps inherit it through the runStack entry pushed below.
  const display = runDisplayName(target, scope);
  const startedAt = Date.now();

  const fail = (reason: string): void => {
    pushReport(state, {
      index,
      kind: "run",
      status: "error",
      e2eTest: display,
      target: stepTarget(step),
      reason,
      ...depthOf(scope),
      startedAt,
      durationMs: Date.now() - startedAt,
    });
    state.stopped = true;
  };

  const guarded = await guardRunHop(state.project, scope.runStack, scope.rootDisplay, target);
  if ("refusal" in guarded) return fail(guarded.refusal);
  const { canonical } = guarded.hop;
  const loaded = await loadRunHop(guarded.hop, target);
  if ("refusal" in loaded) return fail(loaded.refusal);
  const { fragment } = loaded;

  // Charged to the run: step, so the fragment is refused whole rather than
  // part-executed up to the offending step.
  const refusal = await fragmentLoadRefusal(toolSchemas(state.registry), fragment, target);
  if (refusal !== undefined) return fail(refusal);

  // A failure, not a skip: a fragment that silently did not run would leave a green report.
  if (state.device) {
    try {
      await assertDeviceMeetsRequires(state.device, fragment.requires, `Fragment "${shown}"`);
    } catch (err) {
      return fail(errMsg(err));
    }
  }

  const fileVars = mergeScriptEnv(fragment.vars, scope.fileVars);
  const unsetVar = fragmentUnsetVarProblem(
    fragment,
    target,
    mergeScriptEnv(fileVars, state.runVars),
    state.device?.platform
  );
  if (unsetVar) return fail(unsetVar);

  // Marker for the composition point, then expand the fragment's steps inline,
  // one level deeper, attributed to the fragment. The fragment's own directory
  // becomes the anchor for `run:` paths inside it; baselines stay in the
  // directory of the root flow (state.baselineDir).
  pushReport(state, {
    index,
    kind: "run",
    status: "pass",
    e2eTest: display,
    target: stepTarget(step),
    ...depthOf(scope),
    startedAt,
    durationMs: Date.now() - startedAt,
  });
  const fragmentScope = childScope(scope, {
    runStack: [...scope.runStack, { canonical, display }],
    fileVars,
    legacyPoints: flowFormatVersion(fragment) < 2,
    recording: false,
  });
  // Queued once the fragment loads, so it runs even when one of its steps
  // fails. At the run's end, beside the test's own shutdown, not indented
  // under this `run:` step: the step attribution names the fragment.
  if (fragment.shutdown) {
    state.shutdownQueue.push({
      steps: fragment.shutdown,
      scope: { ...fragmentScope, depth: 0 },
      // A fragment run in a device block cleans up on that block's device.
      ...(state.activeLane !== undefined ? { lane: state.activeLane } : {}),
    });
  }
  await execSteps(state, fragment.steps, fragmentScope);
}

type ScriptStepOutcome = Pick<
  StepReport,
  "status" | "reason" | "scriptLog" | "scriptLogTruncated" | "acted"
>;

/**
 * A `script` step's `reason` is written by the child: its own `throw` message
 * crosses into it verbatim, and a multi-line message is the ordinary shape of a
 * rethrown API error. The CLI's step line and `flowRunToMcpContent` indent a
 * reason's later lines, but only at `\n`: a `\r` or an escape sequence reaching
 * the CLI's terminal moves the cursor itself, so script-controlled text could
 * overprint its `✗` line with a forged "PASS — 3 passed, 0 failed". So every
 * control character is spelled the way `escapeInline` spells it, `\n` too
 * (which `pushReport` leaves in other reasons), and the reason keeps to its
 * step's own line.
 *
 * Escaped rather than stripped, and here rather than in each renderer: the
 * original characters stay recoverable. `describe`'s tree renderer takes
 * the same measure for the same reason (`format-tree.ts`), on labels read off a
 * device — a less hostile source than a local process's uncaught throw.
 *
 * One reason is left as written: a step whose `env:` names a `{{secret:NAME}}`
 * that no source defines gets the error a `tool:` step gets for that name,
 * which lists the sources it consulted one per line, and no script writes any
 * part of it. Every other reason is escaped, a refusal made before the script
 * started included: it can quote what an earlier script left, the keys of its
 * output when an `{{output:...}}` reference misses, or the path a symlink it
 * made resolves to.
 *
 * Length is left to the executor's own `SCRIPT_MAX_FAILURE_MESSAGE_CHARS`: it
 * is the budget that decides what a failed script may say about itself, and a
 * second ceiling here would cut the step's only diagnostic without moving that
 * decision anywhere a reader can find it.
 */
function oneLineReason(text: string): string {
  // Doubled first, so an escape can be told from a backslash the script wrote.
  return escapeInline(text.replace(/\\/g, "\\\\"));
}

async function runScriptStep(
  state: ExecState,
  step: Extract<FlowStep, { kind: "script" }>,
  scope: StepScope
): Promise<ScriptStepOutcome> {
  const { outcome, result, unknownSecret, ran } = await runFlowScriptStep({
    flowDir: scopeFlowDir(scope),
    step,
    projectRoot: state.projectRoot,
    device: state.device,
    vars: scopeVars(state, scope),
    output: state.output.doc,
    ...(state.ctx?.clientSecrets ? { clientSecrets: state.ctx.clientSecrets } : {}),
    logBudget: state.scriptLogBudget,
    ...(state.signal ? { signal: state.signal } : {}),
  });
  if (outcome.status === "pass" && result?.output) state.output.doc = result.output;
  const acted = outcome.status === "fail" || outcome.status === "error" ? ran !== "no" : false;
  return {
    ...(outcome.reason === undefined || unknownSecret
      ? outcome
      : { ...outcome, reason: oneLineReason(outcome.reason) }),
    ...actedOf(state, acted ? "ran its script" : undefined),
  };
}

/**
 * Runs a `tool:` step's tool. With a `receiver` (see {@link pinnedUrlReceiver})
 * the call goes to that app first; when the app does not take the link or is
 * not installed, the step runs again as the file wrote it, unless the run was
 * cancelled. `routedTo` names the app only when the routed call returned.
 */
async function invokeToolStep(
  state: ExecState,
  toolName: string,
  args: Record<string, unknown>,
  extra: Parameters<typeof invokeSubTool>[4],
  receiver: string | undefined
): Promise<{ result: unknown; routedTo?: string }> {
  const { registry, ctx, signal } = state;
  if (!receiver) return { result: await invokeSubTool(registry, ctx, toolName, args, extra) };
  try {
    const result = await invokeSubTool(
      registry,
      ctx,
      toolName,
      { ...args, bundleId: receiver },
      extra
    );
    return { result, routedTo: receiver };
  } catch (err) {
    if (signal?.aborted || !sendAsWritten(err)) throw err;
    return { result: await invokeSubTool(registry, ctx, toolName, args, extra) };
  }
}

type LeafStep = Exclude<FlowStep, BlockStep | { kind: "run" }>;

/**
 * A `fold:` step runs the `fold` tool on the run device. The app survives a
 * fold, so the pinned tree target stays; what changes is the panel and its
 * coordinate space, and the runner caches no screen geometry — every gesture
 * that needs the screen aspect reads it afresh (`fetchScreenAspect`). A proven
 * tree outage is retired the way a relaunch retires it: the screen the verdict
 * was proven on is gone.
 */
async function runFold(
  state: ExecState,
  step: Extract<FlowStep, { kind: "fold" }>
): Promise<DirectiveOutcome> {
  const { registry, ctx, signal } = state;
  const device = deviceEnv(state).device;
  if (signal?.aborted) return ABORTED_OUTCOME;
  if (state.treeOutage) state.treeOutage.proven = undefined;
  const args = bindDeviceArgs(registry, "fold", device.id, {
    ...(step.posture !== undefined ? { posture: step.posture } : {}),
    ...(step.angle !== undefined ? { angle: step.angle } : {}),
  });
  try {
    // The capability refusal a raw `tool: fold` step gets (see execLeafStep).
    if (device.platform === "macos") {
      assertSupported("fold", registry.getTool("fold")?.capability, device);
    }
    const result = (await invokeSubTool(registry, ctx, "fold", args)) as {
      activeScreen?: number;
      screen?: { panel?: string; width?: number; height?: number };
      deviceState?: string;
      warning?: string;
    };
    const size =
      result.screen?.width !== undefined && result.screen?.height !== undefined
        ? ` ${result.screen.width}x${result.screen.height}`
        : "";
    // The step's own target, not the result's posture: that is set only at a
    // preset angle, and a mid angle can leave either panel live.
    const target = step.posture ?? `${step.angle}°`;
    // Android names the device state the guest committed, not a panel.
    const landed =
      result.deviceState !== undefined
        ? `device state ${result.deviceState}`
        : `screen ${result.activeScreen ?? "?"} (${result.screen?.panel ?? "?"}${size})`;
    return {
      ok: true,
      reason: `${target}: ${landed}`,
      ...(result.warning !== undefined ? { warning: result.warning } : {}),
    };
  } catch (err) {
    // The tool rejects when cancelled mid-fold; per ABORTED_OUTCOME that must
    // read as an aborted skip, never a step failure with the tool's message.
    if (signal?.aborted) return ABORTED_OUTCOME;
    return { ok: false, reason: errMsg(err) };
  }
}

/**
 * A `system-settings:` step runs the `system-settings` tool on the run device
 * with the step's settings. The reason lists each change as the tool read it
 * back. A changed setting that reaches an app only when it starts gets a
 * warning once an app may be running (outside shutdown), since that app does
 * not see it yet.
 */
async function runSystemSettings(
  state: ExecState,
  step: Extract<FlowStep, { kind: "system-settings" }>
): Promise<DirectiveOutcome & { result?: unknown }> {
  const { registry, ctx, signal } = state;
  const device = deviceEnv(state).device;
  if (signal?.aborted) return ABORTED_OUTCOME;
  const args = bindDeviceArgs(registry, "system-settings", device.id, {
    settings: step.settings,
  });
  try {
    const result = (await invokeSubTool(registry, ctx, "system-settings", args)) as {
      settings?: Record<string, { value?: unknown; previous?: unknown; applies?: string }>;
      notes?: string[];
    };
    const changes = Object.entries(result.settings ?? {});
    const changed = changes
      .map(
        ([key, c]) => `${key}: ${settingValueLabel(c.previous)} -> ${settingValueLabel(c.value)}`
      )
      .join(", ");
    const notes = result.notes?.length ? ` ${result.notes.join(" ")}` : "";
    const onRestart = changes
      .filter(([, c]) => c.applies !== "live" && !isDeepStrictEqual(c.previous, c.value))
      .map(([key]) => key);
    const warning =
      // A shutdown step puts the device back for the next run, not for the
      // app this run launched, so there is nothing to warn about.
      onRestart.length > 0 && state.appStarted && !state.inShutdown
        ? `${onRestart.join(", ")} take${onRestart.length === 1 ? "s" : ""} effect when the app ` +
          `starts. Put this step before the launch, or restart the app after it.`
        : undefined;
    return {
      ok: true,
      reason: `${changed}${notes}`,
      ...(warning !== undefined ? { warning } : {}),
      result,
    };
  } catch (err) {
    if (signal?.aborted) return ABORTED_OUTCOME;
    return { ok: false, reason: errMsg(err) };
  }
}

async function execLeafStep(
  state: ExecState,
  step: LeafStep,
  index: number,
  scope: StepScope
): Promise<StepReport> {
  const base = {
    index,
    kind: step.kind,
    e2eTest: scopeFlow(scope),
    target: stepTarget(step),
    ...depthOf(scope),
  } as const;
  const { registry, device, signal } = state;

  switch (step.kind) {
    case "echo":
      return { ...base, status: "pass", message: escapeInline(step.message) };

    case "launch": {
      const r = await runLaunch(state, step.app);
      // A run cancelled mid-launch is a skip (matching the pre-step guard and
      // the directives), never a step failure — the app did nothing wrong.
      if (r.aborted) return { ...base, status: "skip", reason: r.reason };
      return {
        ...base,
        status: r.ok ? "pass" : "error",
        reason: r.reason,
        ...(r.warning !== undefined ? { warning: r.warning } : {}),
        ...(r.ok ? {} : actedOf(state, r.acted)),
      };
    }

    case "tap":
    case "long-press":
    case "swipe":
    case "type":
    case "await":
    case "assert":
    case "idle":
    case "scroll-to":
    case "pinch":
    case "rotate": {
      // A directive that *throws* (vs. reporting a failed outcome) must still
      // land in the structured report rather than abort the whole run
      // unreported. Every status carries the step's warning.
      let legacyWarning: string | undefined;
      try {
        const env = deviceEnv(state);
        const legacy = scope.legacyPoints
          ? await uprightLegacyPoints(env.device, step)
          : { step, warning: undefined };
        legacyWarning = legacy.warning;
        const r = await runDirective({ ...env, recording: scope.recording }, legacy.step);
        const warning = [legacy.warning, r.warning].filter((w) => w !== undefined).join(" ");
        const warned = warning ? { warning } : {};
        // A run cancelled mid-directive is a skip (matching the pre-step guard
        // and `wait`), never a step failure — the app did nothing wrong.
        if (r.aborted) return { ...base, status: "skip", reason: r.reason, ...warned };
        // `indeterminate` is `idle`'s only non-passing outcome: a screen that
        // merely kept moving passes with a warning, and so does one that
        // rendered nothing, so what is left here is a wait that could not run
        // at all — a tree source that failed, or one that answered and then
        // wedged. Scoring that `fail` would make CI read an environment problem
        // as a regression. `error` keeps the run non-ok while saying plainly
        // that the app was never judged. Scoped to `idle`, whose whole verdict
        // rests on being able to observe the screen, and to platforms with no
        // flow tree source, where every read fails.
        // `error` is set by a step that could not run for a cause outside the
        // app (the Argent library in it is not connected).
        if (
          !r.ok &&
          (r.error === true ||
            (r.indeterminate &&
              (step.kind === "idle" || (device !== null && !supportsFlowTree(device.platform)))))
        ) {
          return {
            ...base,
            status: "error",
            reason: r.reason,
            ...warned,
            ...actedOf(state, r.acted),
          };
        }
        return {
          ...base,
          status: r.ok ? "pass" : "fail",
          reason: r.reason,
          ...warned,
          ...(r.ok ? {} : actedOf(state, r.acted)),
        };
      } catch (err) {
        return {
          ...base,
          status: "error",
          reason: errMsg(err),
          ...(legacyWarning !== undefined ? { warning: legacyWarning } : {}),
          ...actedOf(state, actedOnThrow(err)),
        };
      }
    }

    case "wait": {
      if (!(await sleepOrAbort(step.ms, signal))) {
        return { ...base, status: "skip", reason: "run aborted during wait" };
      }
      return { ...base, status: "pass" };
    }

    case "fold": {
      const r = await runFold(state, step);
      if (r.aborted) return { ...base, status: "skip", reason: r.reason };
      return {
        ...base,
        status: r.ok ? "pass" : "fail",
        reason: r.reason,
        ...(r.warning !== undefined ? { warning: r.warning } : {}),
      };
    }

    case "system-settings": {
      const r = await runSystemSettings(state, step);
      if (r.aborted) return { ...base, status: "skip", reason: r.reason };
      return {
        ...base,
        status: r.ok ? "pass" : "fail",
        reason: r.reason,
        ...(r.warning !== undefined ? { warning: r.warning } : {}),
        // A recording returns the map that puts the device back.
        ...(state.recordingLine && r.result !== undefined ? { result: r.result } : {}),
      };
    }

    case "snapshot": {
      try {
        const r = await runSnapshot(deviceEnv(state), {
          baselineDir: state.baselineDir,
          project: state.project,
          name: step.name,
          maxMismatch: step.maxMismatch ?? DEFAULT_MAX_MISMATCH,
          updateBaselines: state.updateBaselines,
          // Only a recording's step line holds its writes until the step is saved.
          recording: state.project instanceof StagedBaselines,
          cropOn: step.cropOn,
          appIdentity: snapshotAppIdentity(state),
          seenKeys: state.snapshotApps,
        });
        return {
          ...base,
          status: r.status,
          reason: r.reason,
          ...(r.warning !== undefined ? { warning: r.warning } : {}),
          snapshotKey: r.snapshotKey,
          ...(r.snapshotKey !== undefined && state.device?.platform === "ios-remote"
            ? { snapshotRemote: true as const }
            : {}),
          artifacts: r.artifacts,
        };
      } catch (err) {
        return { ...base, status: "error", reason: errMsg(err) };
      }
    }

    case "tool": {
      // A device-less run reaches here only for a tool declaring none of
      // `DEVICE_ARG_KEYS` — a target key — so binding injects no target and
      // merely strips any device key the recorded args carried. The `?? ""` is
      // unreachable for those and must stay unreachable: injecting the empty
      // string would not fail the step, it would silently retarget it at no
      // device. A SCOPE key (`devices`) does reach here device-free, which is
      // the cleanup-flow case `bindDeviceArgs` guards by keeping whatever the
      // recording scoped — as it does with a device resolved, unless the caller
      // named it.
      let args = bindDeviceArgs(
        registry,
        step.name,
        device?.id ?? "",
        step.args,
        state.deviceIsExplicit
      );
      const outputHint = registry.getTool(step.name)?.outputHint;
      if (step.delayMs && !(await sleepOrAbort(step.delayMs, signal))) {
        return { ...base, status: "skip", tool: step.name, reason: "run aborted during delay" };
      }
      // A raw tool step keeps the launch pin: its effect on the device is
      // opaque, and a read that no longer checks the foreground would let a
      // `hidden` check pass on whichever app is in front. A relaunch is the
      // repair a proven tree outage asks for by name - the same clear
      // `runLaunch` makes for the directive spelling.
      // Put back when the tool ran nothing.
      const appStartedBefore = state.appStarted;
      if (FOREGROUND_CHANGING_TOOLS.has(step.name)) {
        if (step.name !== "button") state.appStarted = true;
        if (state.treeOutage) state.treeOutage.proven = undefined;
      }
      // A nested orchestrator runs its tools outside this run's holder -
      // `flow-execute` on an ExecState of its own, `run-sequence` on none - so
      // a tree read or relaunch inside it retires nothing here. Cleared before
      // the invoke for the same reason as above, and over-clearing only costs a
      // later gesture a window it would have skipped.
      if (isNestedOrchestratorTool(step.name) && state.treeOutage) {
        state.treeOutage.proven = undefined;
      }
      // A file argument the client sent becomes a file on this host for the
      // invoke only; the report keeps the client path the flow names. So does
      // the flow a nested `flow-execute` names, which gets the files the client
      // sent with the call for its own steps.
      let prepared: PreparedToolStep | undefined;
      // The tool got the call, so it may have changed the device, unless it only
      // reads or does not exist.
      let invoked = false;
      const known = registry.getTool(step.name);
      const ranTool = !known || known.readOnly ? undefined : `ran the tool ${step.name}`;
      try {
        // `Registry.invokeTool` does not assert capabilities (only the HTTP edge
        // does), and most tools pick their backend by elimination: on a Mac app
        // a raw `tool: gesture-pinch` would reach the simulator-server. Refuse it
        // here with the tool's own capability message instead. The kind is read
        // again: any raw step can start the app (`tool: boot-device` does its
        // first start), and the start records the kind.
        if (device?.platform === "macos") {
          assertSupported(
            step.name,
            registry.getTool(step.name)?.capability,
            resolveDevice(device.id)
          );
        }
        prepared = await prepareToolStepInputs(
          registry,
          state.project,
          step.name,
          nestedRunArgs(state, step.name, args)
        );
        invoked = true;
        const invokeExtra = {
          ...(prepared.fileInputs ? { fileInputs: prepared.fileInputs } : {}),
          // The two tools that can start a nested run continue this run's
          // stack, so a flow that runs itself stops at the cycle guard.
          ...(FLOW_STARTING_TOOLS.has(canonicalToolId(step.name))
            ? { flowStack: scope.runStack, flowSecret: state.secret }
            : {}),
        };
        const { result, routedTo } = await invokeToolStep(
          state,
          step.name,
          prepared.args,
          invokeExtra,
          pinnedUrlReceiver(step.name, prepared.args, device, state.treeTarget?.bundleId)
        );
        if (routedTo) args = { ...args, bundleId: routedTo };
        // A tool may resolve once the run is cancelled, with its check cut
        // short: the in-front wait of a link returns without a verdict. That
        // is the abort, as the catch below reports it, not a pass.
        if (signal?.aborted) {
          return { ...base, status: "skip", tool: step.name, reason: ABORTED_OUTCOME.reason };
        }
        // A tool that reports its failure in a result it returns instead of
        // throwing would otherwise count as a passing step (#606).
        const verdict = toolResultVerdict(step.name, result);
        if (verdict) {
          // A precheck that stopped the tool before its work: it did nothing
          // on the device.
          const blocked = isNativeDevtoolsBlockResult(step.name, result);
          if (blocked) state.appStarted = appStartedBefore;
          return {
            ...base,
            status: verdict.status,
            tool: step.name,
            reason: verdict.reason,
            result,
            outputHint,
            args,
            ...actedOf(state, blocked ? undefined : ranTool),
          };
        }
        // The two tools whose args name the app they just started re-pin to
        // it: they change WHICH app is in front, which is how a flow switches
        // apps on purpose. After the invoke, like `runLaunch`: a tool that
        // threw started nothing.
        let warning: string | undefined;
        if (step.name === "launch-app" || step.name === "restart-app") {
          const launched = (args as { bundleId?: unknown }).bundleId;
          if (typeof launched === "string") {
            state.treeTarget = { bundleId: launched };
          }
          warning = networkCaptureWarning(state, launched, result);
          refreshMacosDeviceKind(state);
        } else if (FLOW_STARTING_TOOLS.has(canonicalToolId(step.name))) {
          // A launch in the nested run updates the record, not this run's device.
          refreshMacosDeviceKind(state);
        }
        // The app's news, by the rule `launch` uses.
        const note = launchNoteWarning(step.name, args, result, device);
        if (note) warning = warning ? `${note} ${warning}` : note;
        return {
          ...base,
          status: "pass",
          tool: step.name,
          result,
          outputHint,
          args,
          ...(warning !== undefined ? { warning } : {}),
        };
      } catch (err) {
        // A gesture tool that consults the signal rejects when the run is
        // cancelled mid-dispatch. Per ABORTED_OUTCOME that is a skip, never a
        // step failure carrying the tool's own "aborted after N frames".
        if (signal?.aborted) {
          return { ...base, status: "skip", tool: step.name, reason: ABORTED_OUTCOME.reason };
        }
        const reframed = describeNestedParamError(
          registry,
          err,
          step.name,
          prepared?.args ?? args,
          step.args ?? {}
        );
        const reason =
          reframed ??
          (err instanceof ToolNotFoundError && err.toolId === step.name
            ? unknownToolMessage(step.name, callableToolIds(registry))
            : errMsg(err));
        // An argument the tool refused, by its schema or before its work, ran
        // nothing. A finer input code (a character the keyboard cannot type)
        // may come after a part of the work.
        const ranNothing =
          !invoked ||
          reframed !== undefined ||
          getFailureSignal(err)?.error_code === FAILURE_CODES.TOOL_INPUT_INVALID;
        if (ranNothing) state.appStarted = appStartedBefore;
        return {
          ...base,
          status: "error",
          tool: step.name,
          reason: prepared ? withClientPaths(prepared, reason) : reason,
          ...actedOf(state, ranNothing ? undefined : ranTool),
        };
      } finally {
        await prepared?.cleanup();
      }
    }

    case "script": {
      const outcome = await runScriptStep(state, step, scope);
      return { ...base, ...outcome };
    }

    case "output-check": {
      const check = evaluateOutputCheck(step.check, state.output.doc);
      return { ...base, status: check.ok ? "pass" : "fail", reason: escapeInline(check.reason) };
    }

    default: {
      const unexecuted: never = step;
      void unexecuted;
      return { ...base, status: "error", reason: `unsupported step kind` };
    }
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The two rules on the shape of an e2e_test_path string itself, apart from how it
 * reached us, so they are reported apart from the boundary gate — a caller
 * that did use the boundary must not be told to use the boundary. A host path
 * is checked as the string execute() will open; an upload's client spelling is
 * checked as the path the client sent, the one every message quotes.
 */
function assertFlowPathShape(flowPath: string): void {
  // Reject a relative path: this string seeds canonicalFlowPath in execute(),
  // which requires an absolute input — its realpath, the read, and every root
  // anchor derived from the one canonical result would otherwise resolve
  // against the tool server's working directory, which is not the caller's.
  // The argent client resolves a relative e2e_test_path before sending it; a direct
  // HTTP caller, an older client and a `tool:` step run without a link do not.
  const windows = windowsPathRefusal("e2e_test_path", flowPath);
  if (windows) {
    throw new FailureError(windows, {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: "flow_path_absolute",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
  if (!path.isAbsolute(flowPath)) {
    throw new FailureError(
      `Invalid e2e_test_path "${flowPath}": e2e test paths must be absolute — a relative path ` +
        `is resolved against the tool server's working directory, not the caller's. Pass the ` +
        `absolute path to the e2e test's YAML.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_path_absolute",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }

  // Reject ".." segments: execute() canonicalizes this path ONCE with kernel
  // semantics (canonicalFlowPath) and derives the read, flowsDir, and the
  // runStack seed from that one result, so a ".." spelling can no longer split
  // the read from its anchors. What it still can do is carry two readings —
  // after a symlinked component, the kernel's ".." and a lexical collapse name
  // different files — or, when the directory chain is broken, slip through
  // canonicalFlowPath's verbatim fallback to fail later as a raw readFile
  // ENOENT on the unresolved spelling. Rejecting up front means every admitted
  // e2e_test_path has exactly one reading.
  if (flowPath.split(/[\\/]+/).includes("..")) {
    throw new FailureError(
      `Invalid e2e_test_path "${flowPath}": e2e test paths must not contain ".." segments — ` +
        `a ".." after a symlinked directory can name a different file than the spelling ` +
        `suggests. Pass the fully resolved absolute path to the e2e test's YAML.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_path_dotdot",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
}

/**
 * The flow name an e2e_test_path carries — the basename minus `.yaml`, held to the
 * charset of a saved flow's name, since it keys the report, __baselines__/ and
 * --output. Judged on the client's spelling: over HTTP a host path and its
 * client spelling are one string, and for an upload the client's is the only
 * spelling there is.
 */
function flowNameOf(clientPath: string): string {
  const clientExt = path.extname(clientPath);
  // path.extname reads a basename that is only the extension as an
  // extensionless dotfile, so clientExt is "" for ".yaml" (and ".YAML") and
  // the arms below would blame the extension of a path that visibly ends in
  // .yaml. What is actually missing is the filename stem — fall past this
  // check and let assertSafeFlowName name it.
  const bareExtension = path.basename(clientPath).toLowerCase() === ".yaml";
  if (!bareExtension && clientExt !== ".yaml") {
    // On case-insensitive filesystems the path looks valid to the user, so name the real problem.
    const detail =
      clientExt.toLowerCase() === ".yaml"
        ? `e2e test files must use the lowercase .yaml extension, not "${clientExt}".`
        : `e2e test files must use the .yaml extension.`;
    throw new FailureError(`Invalid e2e_test_path "${clientPath}": ${detail}`, {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: "flow_path_extension",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
  // basename leaves a suffix in place when stripping it would leave nothing,
  // and strips only an exact-case one — so both ".yaml" and ".YAML" would
  // otherwise be reported as a flow *named* that, not as a missing stem.
  const flowName = bareExtension ? "" : path.basename(clientPath, ".yaml");
  assertSafeFlowName(flowName);
  return flowName;
}

/**
 * Resolve the flow YAML source a tool reads. An explicit `e2e_test_path` is accepted
 * in two shapes. An upload (`viaUpload`) is a temp file this process wrote from
 * the client's content; it runs under the client's spelling, and execute()
 * refuses it when its steps need the files beside it, which the upload does not
 * carry (assertUploadSelfContained). A host path is accepted only when the
 * file-input boundary resolved the exact client path in place on this host AND
 * matched the client-recorded stat (`statVerified`) — presence alone is
 * satisfiable by a hand-crafted stat-less wrapper, so it is not containment.
 *
 * With no `e2e_test_path` or `e2e_test_file`, derive the saved-flow path from
 * project_root + name. When `e2e_test_file` is set it must be one of the two shapes
 * its file-input boundary legitimately produces: the exact
 * `${project_root}/.argent/flows/${name}.yaml` path (an unlinked client), or a
 * temp file THIS server materialized from uploaded content
 * (`fileInput.viaUpload` — a linked client). Anything else is rejected: the schema
 * marks `e2e_test_file` internal, and honoring an arbitrary path would let a caller
 * execute (and, under --update-baselines, write PNGs next to) any YAML on the
 * host through a parameter no caller is supposed to set — `e2e_test_path`, gated on
 * the boundary above, is the one legitimate spelling for a file outside the
 * flows dir. Either source's flow name must then appear in that flow's own
 * directory listing byte-for-byte — a case-insensitive filesystem opens files
 * under spellings no directory entry carries, and the name is what keys the
 * report and `__baselines__/` (see {@link classifyOnDiskSpelling}). Name is
 * validated on the branch that has one; project_root is validated up front,
 * before either branch, since only the `name` branch would otherwise reach a
 * check.
 *
 * Resolution is pure: it reads and mutates no shared state, so replaying a flow
 * in one project can never rebind the paths of a recording in progress in
 * another.
 */
export async function resolveFlowSource(
  params: {
    name?: string;
    project_root: string;
    e2e_test_file?: string;
    e2e_test_path?: string;
  },
  fileInput?: ResolvedFileInput,
  flowPathInput?: ResolvedFileInput
): Promise<{ filePath: string; flowName: string; viaUpload: boolean; shadowed?: string }> {
  // The schemas' superRefine already enforces this for flow-execute and
  // flow-read-prerequisite; this copy covers direct execute() callers (tests,
  // in-process invocations) and keeps the params.name! below sound.
  if ((params.name === undefined) === (params.e2e_test_path === undefined)) {
    throw new FailureError("Pass exactly one e2e test source: name or e2e_test_path.", {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: "flow_source",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }

  // Before either branch, so both are covered. `getFlowPath` validates the root
  // on the `name` branch only, and deleting `setActiveProjectRoot` — which ran
  // here, unconditionally, and whose body is today's assertValidProjectRoot —
  // removed the check on the `e2e_test_path` branch entirely, letting relative and
  // ".."-bearing roots through. That branch is no longer free of reads either:
  // ExecState.projectRoot carries it to a script: step as the child's
  // working directory, so this guard is what keeps a relative or
  // ".."-bearing root from becoming a script's cwd.
  assertValidProjectRoot(params.project_root);

  if (params.e2e_test_path !== undefined) {
    // An upload is the client's own file, materialized by this process into a
    // temp directory it created (see file-inputs.ts): no host file is opened
    // on the caller's say-so, so the boundary gate below has nothing to
    // judge, and the on-disk-spelling gate has no directory to list — the one
    // that could disagree is the client's, which this process reads only when
    // the flow composes, from the root's wire (clientRootCanonical). The
    // client's spelling still names the flow (report, __baselines__/,
    // --output), so it is held to the same shape rules as a host path. What
    // the upload cannot supply is the directory beside the file: execute()
    // reads it through the client when the client serves it, and otherwise
    // refuses a flow whose steps read it (assertUploadSelfContained). The temp
    // dir is the flowsDir the run gets.
    if (flowPathInput?.viaUpload) {
      const clientPath = flowPathInput.clientPath;
      assertFlowPathShape(clientPath);
      return { filePath: params.e2e_test_path, flowName: flowNameOf(clientPath), viaUpload: true };
    }

    // The last conjunct is not containment — over HTTP both sides come from the
    // same wire path (file-inputs.ts). It ties the string returned below to the
    // one the extension/name checks read, so no caller can have them validate a
    // different file than the one that gets opened.
    const isVerifiedHostPath =
      flowPathInput?.presentOnHost === true &&
      flowPathInput.statVerified === true &&
      path.resolve(params.e2e_test_path) === path.resolve(flowPathInput.clientPath);

    if (!isVerifiedHostPath) {
      throw new FailureError(
        `Invalid e2e_test_path "${params.e2e_test_path}": explicit e2e test paths must be supplied through ` +
          `the e2e_test_path file-input boundary. Pass the client-local path and let the argent ` +
          `client resolve it.`,
        {
          error_code: FAILURE_CODES.FLOW_FILE_INVALID,
          failure_stage: "flow_path_boundary",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }

    assertFlowPathShape(params.e2e_test_path);
    const clientPath = flowPathInput!.clientPath;
    const flowName = flowNameOf(clientPath);

    // The boundary's stat matched the basename by the filesystem's rules, which
    // on a case-insensitive filesystem (APFS, NTFS) finds a file really named
    // "uppercase.yaml" for "UpperCase.yaml" — the flow name derived from it
    // (which keys the report and __baselines__/) would then be one no directory
    // entry carries, and a baseline seeded under it is unfindable the moment the
    // tree lands on a case-sensitive volume. Require the supplied basename to
    // appear in the parent directory byte-for-byte. Absence from the listing
    // refuses either way here — unlike the name branch below, this path arrives
    // with the boundary's stat vouching for the file, so a listing that lacks it
    // entirely is the same phantom spelling.
    const spelling = await classifyOnDiskSpelling(
      path.dirname(params.e2e_test_path),
      path.basename(clientPath)
    );
    if (spelling.state !== "listed") throw flowPathCasingError(clientPath, spelling);

    return { filePath: params.e2e_test_path, flowName, viaUpload: false };
  }

  const flowName = params.name!;
  assertSafeFlowName(flowName);
  // Where the saved test can be, `.argent/e2e` first: both pass the gates below.
  const candidates = e2eFileCandidates(params.project_root, flowName);
  // A path the boundary materialized from uploaded content is a fresh temp file
  // this process itself created (see file-inputs.ts) — trusted as-is, and
  // returned ahead of the on-disk-spelling gate below deliberately: the only
  // directory there is to list is that temp dir, whose single entry this server
  // named from `name` itself, so the comparison could only ever agree with
  // itself. The listing that could disagree is the remote client's, which a
  // flow that composes reports on in the root's wire (clientRootCanonical).
  // That temp dir is also what a run takes flowsDir
  // from, where `run:` targets and `__baselines__/` are not — the same contract
  // as an uploaded e2e_test_path above: a self-contained flow runs; execute()
  // refuses one whose steps use files on the client before any step, naming
  // those steps rather than a missing fragment or baseline, and runs one that
  // composes from the fragments the client sent with it.
  if (params.e2e_test_file && fileInput?.viaUpload)
    return { filePath: params.e2e_test_file, flowName, viaUpload: true };
  if (
    params.e2e_test_file &&
    (!path.isAbsolute(params.e2e_test_file) ||
      params.e2e_test_file.split(/[\\/]+/).includes("..") ||
      !candidates.some(
        (candidate) => path.resolve(candidate) === path.resolve(params.e2e_test_file!)
      ))
  ) {
    throw new FailureError(
      `Invalid e2e_test_file "${params.e2e_test_file}": it must resolve to the e2e test's path under the ` +
        `project root ("${candidates.join('" or "')}"). e2e_test_file is internal — leave it unset ` +
        `and pass project_root + name.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_containment",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }

  // Same invariant as the e2e_test_path branch, on the route every remote/MCP
  // caller takes: nothing above consulted the directory, so on a
  // case-insensitive filesystem `name: "Snap"` opens a file really named
  // snap.yaml and then keys the report and __baselines__/ under "Snap" — a
  // spelling no entry carries, whose baselines vanish the moment the tree lands
  // on a case-sensitive volume. Only a case-folded match refuses: a name that
  // matches nothing at all is an ordinary missing flow, and the read that
  // follows says so far better than a casing complaint would.
  //
  // Either the boundary's own path for this flow (containment-checked above,
  // so it is one of the candidates, the one the client found first) or the
  // first candidate that exists here, `.argent/e2e` before `.argent/flows`.
  const picked = await pickE2eFile(candidates);
  const filePath = params.e2e_test_file || picked.path;
  // When no candidate exists byte-for-byte (always the case on a case-sensitive
  // filesystem for a mis-cased name), list every candidate directory, or a
  // case-folded entry in `.argent/flows` would go unseen.
  const spellingDirs =
    params.e2e_test_file || picked.exists
      ? [path.dirname(filePath)]
      : candidates.map((candidate) => path.dirname(candidate));
  for (const dir of spellingDirs) {
    const spelling = await classifyOnDiskSpelling(dir, `${flowName}.yaml`);
    if (spelling.state === "case_folded") throw flowNameCasingError(flowName, spelling);
  }

  // A legacy test of the same name is hidden by this one: say so.
  const shadowed =
    picked.shadowed !== undefined && path.resolve(filePath) === path.resolve(picked.path)
      ? picked.shadowed
      : undefined;
  return { filePath, flowName, viaUpload: false, ...(shadowed ? { shadowed } : {}) };
}
