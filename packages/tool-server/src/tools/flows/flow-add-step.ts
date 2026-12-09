import { z } from "zod";
import { stringify as yamlStringify } from "yaml";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  canonicalToolArgs,
  canonicalToolId,
  e2eFileCandidates,
  e2eRunFallbackDirs,
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  nestedFlowTarget,
  ToolNotFoundError,
  wrapFailure,
  type ClientFileDirective,
  type FileInputSpec,
  type OnDiskSpelling,
  type Registry,
  type ToolContext,
  type ToolDefinition,
} from "@argent/registry";
import {
  requireRecordingSession,
  appendStepToFlow,
  stepReferenceProblem,
  holdsReference,
  resolveStepReferences,
  appIdForPlatform,
  authoringPlatform,
  parseFlow,
  assertSafeFlowName,
  describeSelector,
  foldStepFromArgs,
  systemSettingsStepFromArgs,
  isLinkedRecorderCall,
  isVersion1,
  type FlowSavedTo,
  type FlowSelector,
  type FlowStep,
  STEP_DIRECTIVE_KEYS,
  type FragmentShutdownReport,
  adoptRecordedFile,
  deferredShutdownFirst,
  keepRecordingOutput,
  recordedCount,
  recordingOutput,
  type RecordedBlock,
  type RecordingSession,
} from "./flow-utils";
import {
  AWAIT_NETWORK_REQUEST_TOOL_ID,
  AWAIT_UI_ELEMENT_TOOL_ID,
  isUnmetWaitResult,
  type UnmetWaitCause,
} from "../../utils/wait-result";
import { unmetWaitCause } from "../../utils/tool-result-verdict";
import { probeWhenCondition, type DirectiveOutcome } from "./flow-actions";
import {
  UPLOAD_STAGE_BY_KIND,
  prepareToolStepInputs,
  toolFilePathHints,
  toolStepUploadIssue,
  uploadUpdateHint,
  withClientPaths,
  type PreparedToolStep,
} from "./flow-tool-inputs";
import { nestedOrchestratorOutcome } from "./flow-nested-outcome";
import {
  ClientProjectAccess,
  HostProjectAccess,
  resolveRunTarget,
  resolveSavedTest,
  type ProjectAccess,
} from "./project-access";
import { stepAnchor, summarizeShutdownStep, summarizeStep } from "./flow-step-definitions";
import { invokeSubTool, describeNestedParamError } from "../../utils/sub-invoke";
import { isNativeDevtoolsBlockResult } from "../../blueprints/native-devtools";
import { isDebuggerNotConnectedResult } from "../debugger/not-connected";
import { isIosSimulator, resolveDevice } from "../../utils/device-info";
import { assertSupported, isFlagOffered } from "../../utils/capability";
import { renderFlagGated } from "../../utils/flag-gated-text";
import { MACOS_MODIFIERS } from "../../utils/macos-modifiers";
import {
  MACOS_DESCRIBE_LIMITS,
  MACOS_JUDGING_LIMITS,
  MACOS_LOCKED_HINT,
} from "../describe/platforms/macos";
import { settleWithin } from "../../utils/timing";
import { stripDeviceKeys } from "./flow-device";
import { StepReferenceError } from "./flow-output";
import { InvalidToolInputError } from "../../utils/capability";
import { fetchFlowTree, supportsFlowTree } from "./flow-tree";
import { waitForForegroundApp } from "./flow-launch-ready";
import {
  getDescribeTapPoint,
  type DescribeFrame,
  type DescribeNode,
  type DescribeSource,
  type DescribeTreeData,
} from "../describe/contract";
import {
  nodeAtPoint,
  KEYBOARD_COVER,
  deriveSelector,
  deriveUniqueSelector,
  selectorToFrame,
  frameWithin,
  isVisible,
  type Selector,
  type TextMatchMode,
  type WaitCondition,
} from "../../utils/ui-tree-match";
import { quotedText } from "../../utils/typed-secrets";
import {
  addStepLine,
  checkStepLine,
  parseStepLine,
  withRecordedPanelKind,
  type StepLineParams,
  type StepLineResult,
} from "./flow-step-line";

// Replay gates on the platform's full-hierarchy source (`treeSourceGate` in
// flow-run.ts) and refuses to degrade to the fallback tree, so a selector
// derived from the fallback deserves a caveat even when it derives cleanly.
// iOS, Chromium and Vega have a single source — no caveat. A Mac app reads a
// different tree ("macos-fallback") mostly while the Mac is locked, so a step
// recorded on a locked Mac gets a caveat that says so.
const REPLAY_TREE_SOURCES: Record<string, DescribeSource> = {
  android: "android-devtools",
  macos: "macos-devtools",
};

/**
 * The app this recording last started, from the recorder's `launch` steps — the
 * session's stand-in for the runner's {@link FlowTreeTarget.bundleId}. Last
 * rather than first: a mid-recording relaunch retargets what follows, exactly as
 * a nested `launch:` retargets a run.
 */
function recordedLaunchedApp(
  session: RecordingSession,
  platform: string,
  block: RecordedBlock
): string | undefined {
  // A replay runs the shutdown list after every step.
  const steps =
    block === "shutdown"
      ? [...session.flow.steps, ...(session.flow.shutdown ?? [])]
      : session.flow.steps;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.kind === "launch") return appIdForPlatform(step.app, platform) ?? undefined;
  }
  return undefined;
}

function fallbackSourceWarning(
  { source, hint }: DescribeTreeData,
  platform: string
): string | undefined {
  const expected = REPLAY_TREE_SOURCES[authoringPlatform(platform)];
  if (!expected || source === expected) return undefined;
  if (platform === "macos" && hint?.includes(MACOS_LOCKED_HINT)) {
    return `selector captured while the Mac was locked (the ${source} tree, not ${expected}): a replay on an unlocked Mac reads the ${expected} tree, which may not match it`;
  }
  if (source === "android-devtools+cdp" || source === "uiautomator+cdp") {
    return `selector captured in a Chrome tab whose web content came from Chrome DevTools: replay reads the accessibility tree, where a selector on the web content will not resolve`;
  }
  return `selector captured from the fallback ${source} tree (${expected} unavailable) — replay resolves against the full hierarchy, which may not match it`;
}

// `resolveDevice` classifies the id by shape and never throws, so no guard.
// The clauses below name the tree an author reads, so this is the AUTHORING
// platform: a remote simulator is an iOS simulator reached over a tunnel, and
// both its trees are the iOS ones — it earns the iOS prose, not the fallback.
function platformOf(udid: unknown): string | undefined {
  return typeof udid === "string" ? authoringPlatform(resolveDevice(udid).platform) : undefined;
}

/** Whether this device has a flow tree at all, so a silent source is absent rather than down. */
function hasRunnerTree(udid: unknown): boolean {
  return typeof udid === "string" && supportsFlowTree(resolveDevice(udid).platform);
}

/**
 * Fallback for a platform the clauses below do not name. Unreachable today: a
 * determinate verdict needs `fetchFlowTree`, which answers only on ios,
 * ios-remote, android, chromium, vega and macos, and the clauses read ios-remote
 * as ios.
 */
const UNSUPPORTED_PLATFORM = {
  divergence: "The recorder and the runner read different projections of the screen.",
  read: "No read-only tool is known to report the runner's projection on this platform — keep the step raw",
} as const;

/**
 * The remedy half of the iOS/Android clause. The advice inverts on `hidden`:
 * there the verdict means the runner's tree still HAS the element, so a more
 * reliable selector only makes the directive match more surely.
 */
function retargetRemedy(idKind: string, condition: WaitCondition): string {
  if (condition === "hidden") {
    return (
      `but this verdict says that tree still HAS the element, so retargeting at ${idKind} it ` +
      "definitely carries is the wrong direction — either narrow the selector until it matches " +
      "only what you expect to leave, or gate on something that does leave, and prove it with " +
      "`e2e-execute`; or keep the step raw"
    );
  }
  return (
    `so retarget the DIRECTIVE at ${idKind} the runner tree carries and prove it with ` +
    "`e2e-execute`, or keep the step raw"
  );
}

/**
 * How to read the tree the runner resolves against: `e2e-tree` prints it on
 * every platform with a runner tree. On iOS `describe` shows it too:
 * the runner reads the same accessibility tree, minus what is scrolled or
 * clipped out of view, plus what an alert, a sheet or a popover covers.
 */
function runnerSideReadClause(udid: unknown, condition: WaitCondition): string {
  const platform = platformOf(udid);
  if (platform === "ios") {
    return (
      "`describe` shows the tree the runner reads on iOS (the runner also drops elements " +
      "scrolled or clipped out of view, and keeps what an alert, sheet or popover covers, " +
      "which `describe` leaves out), " +
      retargetRemedy("an `id` or text", condition)
    );
  }
  if (platform === "android") {
    return (
      "`e2e-tree` prints the runner's full hierarchy on Android (`describe` returns the trimmed " +
      "tree the recorder read, not the runner's), " +
      retargetRemedy("a `resource-id`", condition)
    );
  }
  if (platform === "chromium") {
    const settle =
      "Read the element in `e2e-tree`, the runner's trimmed tree on Chromium: `describe` " +
      "re-reads the same DOM on a shorter walk, so it lists nodes the runner drops and omits " +
      "nodes the runner keeps. ";
    if (condition === "hidden") {
      return (
        settle +
        "This verdict says that tree still HAS the element, so the usual chromium tips are the " +
        "wrong direction here: a `scroll-to` before the check, or a switch to an `id`/`role` " +
        "selector, only makes the directive match more surely. Absence from `describe` is not " +
        "the element having left, either — on a dense page the recorder reads up to 5000 visible " +
        "elements in the window where the runner tree reads up to 12000. Narrow the selector until it matches only what " +
        "you expect to leave, or gate on something that does leave; or keep the step raw"
      );
    }
    return (
      settle +
      // Name both axes: the walker clips each edge on its own, so a
      // horizontally scrolled node comes back zero-WIDTH at a normal height.
      "A zero-area frame in `describe` means off-viewport, clipped by an `overflow` ancestor " +
      "or inside a closed `<details>` (its `<summary>` opens it) — zero height for a node cut " +
      "off above or below, zero width for one cut off left or right, since the walker clips " +
      "each edge on its own — and the fix for a scrolled-out node is a `scroll-to` before the " +
      "check rather than a different selector; a password field reaches the runner under the " +
      "name `[password]`, so only an `id`/`role` selector can match it"
    );
  }
  if (platform === "macos") {
    const settle =
      "Read the element in `e2e-tree`, the runner's flat list on macOS: `describe` prints the " +
      "nested tree, with the windows, scroll bars, and unlabeled containers the runner drops, " +
      `and stops at ${MACOS_DESCRIBE_LIMITS.maxNodes} elements where the runner reads ` +
      `${MACOS_JUDGING_LIMITS.maxNodes}. `;
    if (condition === "hidden") {
      return (
        settle +
        "This verdict says that tree still HAS the element, so a switch to an `id`/`role` " +
        "selector or a `scroll-to` before the check only makes the directive match more surely. " +
        "Narrow the selector until it matches only what you expect to leave, or gate on " +
        "something that does leave; or keep the step raw"
      );
    }
    return (
      settle +
      "An element without an id, a label, a value, a clickable role or focus is not in the " +
      "runner's list: retarget at an element that carries one; a password field reaches the " +
      "runner under the name `[password]`, so only an `id`/`role` selector can match it"
    );
  }
  if (platform === "vega") {
    return (
      "`describe` reads the same source the runner does, so re-run the wait rather than " +
      "re-recording the selector"
    );
  }
  return UNSUPPORTED_PLATFORM.read;
}

/**
 * The cause no tree story can rule out. The probe reads the device just after
 * the live wait, so a screen that moved on gives this same verdict with both
 * trees in agreement. On Vega it is the only cause.
 */
const SCREEN_MAY_HAVE_MOVED =
  " A screen that changed between the live wait and this re-probe reads the same way, so rule " +
  "that out first.";

/**
 * Where the runner's tree marks the on-screen keyboard (iOS, Android), its
 * conditions do not see it, while the live wait does.
 */
const KEYBOARD_CLAUSE =
  " The runner's conditions do not see the on-screen keyboard: a wait on a key holds only as " +
  "the raw `tool:` step.";

/**
 * WHY the two trees can disagree. The story differs per platform, and it must
 * not name the side that lost the element: on Chromium either side can.
 */
function treeDivergenceFor(udid: unknown, condition: WaitCondition): string {
  const platform = platformOf(udid);
  if (platform === "ios") {
    return (
      "Both read the accessibility tree. The runner drops what is scrolled or clipped out of " +
      "view, and keeps what an alert, sheet or popover covers and unlabelled scrolling " +
      "containers, which `describe` does not print. On an iOS simulator, a runner selector does not match a text " +
      "field by the text in the field: check that text with a `text` condition on the field." +
      KEYBOARD_CLAUSE +
      SCREEN_MAY_HAVE_MOVED
    );
  }
  if (platform === "chromium") {
    // `projectChromiumNode` keeps a node only when it is `onScreen &&
    // addressable`. The condition says which side lost the element, because the
    // probe runs only after the live wait passed.
    if (condition === "hidden") {
      return (
        "Both read the same DOM but project it differently, and here it is the RECORDER that " +
        "never saw the element: the live wait passed on absence, and this verdict says the " +
        "runner's tree holds it — so nothing the runner tree DROPS can be the cause. What is " +
        "left is the recorder's own limit: it reads up to 5000 visible elements in the window " +
        "where the runner tree reads up to 12000, so on a page with more than 5000 in the " +
        "window the element is past the end of what it read." +
        SCREEN_MAY_HAVE_MOVED
      );
    }
    return (
      "Both read the same DOM but project it differently, and here it is the RUNNER's side to " +
      "check: the live wait passed, so the recorder's tree did hold a matching element and its " +
      "5000-element limit is not what went wrong. The runner tree keeps only addressable nodes " +
      "(id, label, value, clickable or focused) whose frame the walker did not clip to zero " +
      "area (off-viewport, or cut off by an `overflow` ancestor), and it redacts a password " +
      "field's name to `[password]`." +
      SCREEN_MAY_HAVE_MOVED
    );
  }
  if (platform === "macos") {
    // Both sides take one read of the same elements; the flow tree then keeps
    // a subset of the nodes, renamed only for a password. The condition says
    // which side lost the element, as on Chromium.
    if (condition === "hidden") {
      return (
        `Both read the same elements with the same limits (${MACOS_JUDGING_LIMITS.maxNodes} ` +
        `elements, ${MACOS_JUDGING_LIMITS.maxItems} items per web view), both refuse an ` +
        "incomplete read, and the runner's flat list only DROPS nodes from that read. Here it is " +
        "the RECORDER that never saw the element: the live wait passed on absence, and this " +
        "verdict says the runner's tree holds it, so nothing the runner tree drops can be the " +
        "cause. What is left: the runner names a password field `[password]`, so a selector on " +
        "that name matches only there." +
        SCREEN_MAY_HAVE_MOVED
      );
    }
    return (
      "Both read the same elements, and here it is the RUNNER's side to check: the live wait " +
      "passed, so the recorder's tree did hold a matching element. The runner tree keeps only " +
      "addressable leaves (id, label, value, a clickable role or focus), never a window, scroll " +
      "bar or value indicator, and it redacts a password field's name to `[password]`." +
      SCREEN_MAY_HAVE_MOVED
    );
  }
  if (platform === "android") {
    // Both sides call the same `getHierarchy` RPC. An author told the two READ
    // different things looks for a second source that does not exist.
    return (
      "Both read the same `getHierarchy` dump from the android-devtools helper; this host then " +
      "parses it two ways. `describe`'s interactables trim collapses a `testID`-only container " +
      "into a passthrough and drops the node carrying the id, where the runner adapter keeps " +
      "every view with a `resource-id`, a label or a tap, and asks for 12000 nodes against the " +
      "helper's 5000 default. Both give an unlabelled clickable the text of the views inside it " +
      "as its label, but the runner leaves out off-screen text and the text of a clickable " +
      "inside it, and gives none to a view that holds a text field or a list or covers most of " +
      "the screen. So each holds elements the other drops. The runner also counts a view that " +
      "Android reports as hidden from the user (transparent, or behind another window) as not " +
      "visible; `describe` does not. The runner also keeps a tappable, named control drawn " +
      "outside a parent with no height or no width, which `describe` drops, and counts it as " +
      "visible unless another window covers it, even when the app clipped it or made it " +
      "transparent." +
      KEYBOARD_CLAUSE +
      SCREEN_MAY_HAVE_MOVED
    );
  }
  if (platform === "vega") {
    // `projectVegaNode` skips nothing, so the two trees cannot disagree on an
    // unchanged screen. On `text` they can still elect different elements,
    // because they walk the nodes in opposite order — see {@link textTieClause}.
    const cause =
      condition === "text"
        ? "disagreement means either the SCREEN changed between the live wait and this re-probe " +
          "or the two sides elected different elements, as above — not that the two trees differ."
        : "disagreement means the SCREEN changed between the live wait and this re-probe, not " +
          "that the two trees differ.";
    return (
      "Both read the same automation-toolkit page source, and the runner tree only re-shapes it — " +
      "it drops no element and its text hoist can only add matches — so on this platform a " +
      cause
    );
  }
  return UNSUPPORTED_PLATFORM.divergence;
}

/**
 * What an `await:` would still wait FOR. The wording inverts on `hidden`: there
 * the wait passes when the element LEAVES.
 */
function awaitStillNeeds(condition: WaitCondition): string {
  if (condition === "hidden") return "the element LEAVES that tree";
  // Not "that element": on `text` the two sides can elect different elements.
  if (condition === "text") return "the element THAT tree elects comes to match on it";
  return "the element reaches that tree";
}

/**
 * The cause no tree story explains, and the one only `text` can have: the
 * selector matched several elements and the two sides elected different ones.
 *
 * `exists`/`visible`/`hidden` quantify over every match, so the order the
 * matches arrive in cannot change their answer. `text` reads one — the first
 * visible match in reading order — and an exact frame tie goes to whichever
 * node its own tree listed first.
 *
 */
function textTieClause(): string {
  const order =
    "and the recorder's lists a container before its children where the runner's lists " +
    "children before their container";
  return (
    " Check FIRST whether the selector matches more than one element, because a `text` check " +
    "reads only one of them — the first visible match in reading order — and the two sides can " +
    "elect DIFFERENT ones from the very same nodes: an exact frame tie is settled by which node " +
    `its tree listed first, ${order}. The reason above quotes whichever element the RUNNER ` +
    "elected, so compare it against the one you meant. If that is what happened, both trees hold " +
    "both elements and neither the tree differences nor a changed screen below explains " +
    "anything — narrow the selector until it resolves a single node, and note that a longer " +
    "`await:` timeout cannot help, since the text it read is already final."
  );
}

// The probe judges `args.selector` as a STRICT selector, so the warning has to
// name that spelling: a bare string parses as a loose selector instead.
const SPELLING_CLAUSE =
  "Both of those are about the selector exactly as recorded, so convert it in the strict map " +
  "spelling (`{ text: … }` / `{ id: … }`, a straight copy of the step's `selector:`): a " +
  "bare-string conversion (`{ visible: Continue }`) re-parses as a LOOSE selector — " +
  "identifier first, text only as a fallback — which is a different check this probe never made.";

/**
 * `await-ui-element` reports an unmet condition by returning
 * `{ success: false }` rather than throwing, so the recorder writes the step
 * anyway. At replay the same step FAILS, and in `steps:` stops the run, so the
 * message must not read as fine. A failed shutdown step does not stop the next.
 */
const unmetWaitWarning = (block: RecordedBlock): string =>
  "recorded, but the wait itself never held — `await-ui-element` reports an unmet condition by " +
  "returning success:false instead of failing, so the step was written to the e2e test anyway. At " +
  `replay an unmet wait FAILS the step and ${block === "shutdown" ? "the run" : "stops the run there"}, so re-record it once the ` +
  "condition can actually hold, and delete the failed step after `e2e-finish-recording` rather " +
  "than mid-recording: over a link the in-memory copy is authoritative and the next " +
  "append writes the step straight back, and without a link the recorder re-reads the file before " +
  "each append, so an edit that renumbers the steps costs the finish the verdicts it would " +
  "otherwise carry. The cross-tree re-probe was " +
  "skipped: it asks whether a check that PASSED would survive conversion to `await:`/`assert:`, " +
  "and this one did not pass";

/**
 * The same `success: false`, reached without a trustworthy read of the tree —
 * see `unmetUiWaitCause` in await-ui-element. It must not reuse the unmet text, which asserts
 * that the wait never held: nothing judged the condition here, so the step may
 * be perfectly good.
 */
const UNREADABLE_WAIT_WARNING =
  "recorded, but this wait reached its deadline without a trustworthy read of the UI tree, so " +
  "the condition was never judged — `await-ui-element` returns success:false for that too, and " +
  "the step was written to the e2e test anyway. Either no read in the window could be trusted, or " +
  "the reads went dark before the end and what they saw no longer describes it. Whether the " +
  "condition holds is UNKNOWN, not known-bad: `toolResult.note` names the tree-source error " +
  "where a fetch threw, and describes what was seen where the tree was merely empty or " +
  "degraded. Get that source back and re-record the step to find out. Do not delete the step on " +
  "this warning alone. The cross-tree re-probe was skipped: it asks whether a check that PASSED " +
  "would survive conversion to `await:`/`assert:`, and this one never got an answer";

const CANCELLED_WAIT_WARNING =
  "recorded, but this wait was cancelled before its deadline, so the condition was never settled " +
  "— `await-ui-element` reports a cancelled wait as success:false, and the step was written to " +
  "the e2e test anyway. Whether it holds is UNKNOWN, not known-bad: re-record the step to find out. " +
  "The cross-tree re-probe was skipped for the same reason";

function unmetWaitWarningFor(cause: UnmetWaitCause, block: RecordedBlock): string {
  if (cause === "unreadable") return UNREADABLE_WAIT_WARNING;
  if (cause === "cancelled") return CANCELLED_WAIT_WARNING;
  return unmetWaitWarning(block);
}

/**
 * The same three warnings for `await-network-request`, which reads the capture
 * layers rather than the UI tree, and has no `await:` form to re-probe.
 */
const UNMET_NETWORK_WAIT_WARNING =
  "recorded, but the wait never held: `await-network-request` returned success:false, and at " +
  "replay an unmet wait FAILS the step. `toolResult.nearMisses` lists the closest requests and " +
  "the criteria each missed: fix the matcher, or record the action that sends the request, then " +
  "record the wait again. Delete the failed step after `e2e-finish-recording`, not mid-recording";

const UNREADABLE_NETWORK_WAIT_WARNING =
  "recorded, but a capture layer or a body could not be read through the window, so whether the request " +
  "is sent is UNKNOWN: `toolResult.note` and `toolResult.layers` say why. Get the layer back (for " +
  "example call network-capture-start again once the app's JavaScript has loaded) and record the " +
  "wait again. Do not delete the step on this warning alone";

const CANCELLED_NETWORK_WAIT_WARNING =
  "recorded, but this wait was cancelled before its deadline, so whether the request is sent is " +
  "UNKNOWN: record the step again to find out";

/** An `absent` wait that a request broke: the request was sent, so the matcher is not the fault. */
const FORBIDDEN_REQUEST_SENT_WARNING =
  "recorded, but a request that this `absent` wait forbids was sent: `await-network-request` " +
  "returned success:false, and at replay the step FAILS the same way. `toolResult.match` is that " +
  "request. If the app must not send it, the test found a real failure. Otherwise narrow the " +
  "criteria or call network-capture-start after the action, then record the wait again";

function unmetNetworkWaitWarningFor(cause: UnmetWaitCause, absent: boolean): string {
  if (cause === "unreadable") return UNREADABLE_NETWORK_WAIT_WARNING;
  if (cause === "cancelled") return CANCELLED_NETWORK_WAIT_WARNING;
  return absent ? FORBIDDEN_REQUEST_SENT_WARNING : UNMET_NETWORK_WAIT_WARNING;
}

// The indeterminate reason is quoted verbatim, and it carries whatever recovery
// fits: on iOS `queryIosSimulatorFlowTree` writes one per failure. So name no
// remedy here — a second one would contradict it. Add only what the reason
// cannot see: this step.
function indeterminateReasonCaveat(udid: unknown): string {
  if (platformOf(udid) !== "ios") return "";
  // This caveat rides on a reason whose remedy repairs a source that is DOWN,
  // which is the only kind of silence there is: every machine this clause
  // covers - a local simulator, a remote one, a physical device - has a tree
  // source, so a relaunch can always bring the tree back.
  return (
    ". One thing that reason cannot see is this step: the probe predicts an `await:`/`assert:` " +
    "directive, and no directive takes a bundleId, so neither this probe nor the runner accepts " +
    "one (the `bundleId` on this step reached the live wait only)"
  );
}

/**
 * A cancelled re-probe is reported, never thrown. A throw would discard the
 * record of a step that already ran on the device, and it would arrive out of
 * band: every other cancellation in the server is reported in the result.
 */
const CANCELLED_PROBE_WARNING =
  "recorded, but the re-probe against the tree the RUNNER reads was cancelled before it " +
  "answered. The step itself ran and is written to the e2e test; only the verdict is missing, so " +
  "whether it would convert to `await:`/`assert:` is UNKNOWN, not known-bad — record the wait " +
  "again, uncancelled, before trusting the conversion";

/**
 * Hard ceiling on the whole re-probe. `probeWhenCondition` polls on the assert
 * grace window, but that bounds the LOOP only: each tree read inside it is
 * awaited with no time bound, and one read can take seconds. The recorder is
 * interactive, so bound it here rather than in the shared loop.
 *
 * Sized for the expensive branch. A determinate "does NOT hold" costs two full
 * reads, because the loop fires one more after its deadline; the clean case
 * returns from the first read that satisfies the condition. An overrun is
 * reported as indeterminate — unknown, never known-bad.
 */
const PROBE_MAX_TREE_READ_MS = 2500;
const PROBE_ASSERT_GRACE_MS = 1000; // DEFAULT_ASSERT_TIMEOUT_MS, the loop's own window
const PROBE_BUDGET_MS = PROBE_ASSERT_GRACE_MS + 2 * PROBE_MAX_TREE_READ_MS;

/**
 * Length cap on a DETERMINATE reason before it is quoted back. That reason
 * quotes the matched element's text, and the flow tree hoists text from every
 * descendant, so one failed `text` check can carry a whole card.
 *
 * An indeterminate reason is quoted whole: it is an environment error, it
 * carries no screen content, and its tail is the recovery instruction.
 */
const MAX_PROBE_REASON_CHARS = 200;

/**
 * How much of the cap goes to the END. `waitForCondition` closes a determinate
 * reason with the note that its final poll went dark. That note qualifies the
 * verdict, so elide the middle rather than the tail.
 */
const PROBE_REASON_TAIL_CHARS = 60;

function elisionMarker(dropped: number): string {
  return `… (${dropped} more chars) …`;
}

/**
 * {@link MAX_PROBE_REASON_CHARS} bounds what is EMITTED, not what is kept.
 * Sizing the head against the widest the marker can be fits the result in one
 * pass. Budgeting the kept text instead let a 201-character reason come out at
 * 218, announcing "(1 more chars)".
 */
function cappedReason(reason: string): string {
  if (reason.length <= MAX_PROBE_REASON_CHARS) return reason;
  const widestMarker = elisionMarker(reason.length).length;
  const tailChars = Math.max(
    0,
    Math.min(PROBE_REASON_TAIL_CHARS, MAX_PROBE_REASON_CHARS - widestMarker)
  );
  const headChars = Math.max(0, MAX_PROBE_REASON_CHARS - widestMarker - tailChars);
  const dropped = reason.length - headChars - tailChars;
  return `${reason.slice(0, headChars)}${elisionMarker(dropped)}${reason.slice(reason.length - tailChars)}`;
}

/**
 * The recorder and the runner read DIFFERENT trees. `await-ui-element` reads the
 * agent-facing describe tree; the `await:`/`assert:` directive that polish
 * converts this step into reads `fetchFlowTree`'s. Neither tree contains the
 * other, so a check can pass live and fail once converted.
 *
 * So re-probe the same condition against the runner's tree and report the
 * answer. It warns; it never refuses. The step is recorded as a raw
 * `tool: await-ui-element`, and at replay that tool reads the same tree it just
 * passed against — so the verdict is about the CONVERSION, not this step.
 */
async function probeAgainstRunnerTree(
  registry: Registry,
  ctx: Parameters<typeof invokeSubTool>[1],
  args: Record<string, unknown>
): Promise<{ warning?: string }> {
  const selector = args.selector;
  const condition = args.condition;
  if (typeof condition !== "string" || selector === null || typeof selector !== "object") {
    return {};
  }
  if (typeof args.udid !== "string") return {}; // nothing to probe against
  if (!hasRunnerTree(args.udid)) {
    return {
      warning:
        `this platform's e2e runner has no UI tree, so an \`await:\`/\`assert:\` conversion of ` +
        `this step always fails there; keep it as a \`tool:\` step.`,
    };
  }
  // No try/catch: a tree read that fails throws inside `fetchFlowTree`, which
  // the probe already reports as indeterminate.
  const device = resolveDevice(args.udid);
  // Giving up must STOP the loop, not just stop waiting for it. `settleWithin`
  // abandons the promise, but the loop keeps its tree read and then fires one
  // more — against a device the recorder has already returned from.
  const giveUp = new AbortController();
  const probeSignal = ctx?.signal ? AbortSignal.any([ctx.signal, giveUp.signal]) : giveUp.signal;
  // Bounded by PROBE_BUDGET_MS: the loop's deadline does not bound its reads.
  const settled = await settleWithin(
    probeWhenCondition(
      // The loop reads the signal off ActionEnv, so pass it there as well.
      { registry, ctx, device, signal: probeSignal },
      {
        condition: condition as WaitCondition,
        selector: selector as FlowSelector,
        expectedText: typeof args.expectedText === "string" ? args.expectedText : undefined,
        textMatch: args.textMatch as TextMatchMode | undefined,
      },
      // The probe's budget is shorter than the wait for an app's library.
      { waitForLibrary: false }
    ),
    PROBE_BUDGET_MS,
    ctx?.signal
  );
  // Done with the loop either way; on the timeout path it still holds the
  // device.
  giveUp.abort();
  // Every cancellation arrives here rather than as an aborted outcome:
  // `settleWithin` latches on `ctx.signal`, and `giveUp` aborts only after the
  // await above.
  if (settled.type === "aborted") return { warning: CANCELLED_PROBE_WARNING };
  // A read that outran the budget and a probe that threw are both "the runner's
  // tree did not answer". They need different words, though: on a timeout the
  // source answered, only too slowly, so the reason must not call it absent.
  const timedOut = settled.type === "timeout";
  const outcome: DirectiveOutcome =
    settled.type === "value"
      ? settled.value
      : {
          ok: false,
          indeterminate: true,
          reason: timedOut
            ? `the runner's tree was still being read ${PROBE_BUDGET_MS}ms in, which is longer ` +
              `than the recorder waits — the source is slow, not down`
            : `reading the runner's tree failed: ${settled.error}`,
        };
  // The loop warns only about a cut tree: its result can rest on what the cut left out.
  if (outcome.ok) {
    return outcome.warning === undefined
      ? {}
      : {
          warning:
            `the tree the RUNNER reads was cut at a size limit, so its re-probe of this check ` +
            `is no proof: ${outcome.warning}`,
        };
  }
  if (!outcome.indeterminate && outcome.warning !== undefined) {
    return {
      warning:
        `this check did not hold against the tree the RUNNER reads ` +
        `(${cappedReason(outcome.reason ?? "no match")}), but that tree was cut at a size ` +
        `limit: ${outcome.warning} Whether it would convert to \`await:\`/\`assert:\` is ` +
        `UNKNOWN, not known-bad; reduce what the screen shows before this step, or settle the ` +
        `conversion by putting the directive in an e2e test and running \`e2e-execute\`.`,
    };
  }
  if (outcome.indeterminate) {
    return {
      // Deliberately NOT joined with treeDivergenceFor/runnerSideReadClause.
      // Nothing was compared, so claiming the two trees differ would send the
      // author to rewrite a selector that may be perfectly good.
      //
      // The reason is quoted whole rather than through `cappedReason`; see
      // {@link MAX_PROBE_REASON_CHARS}.
      warning:
        `this check could not be re-verified against the tree the RUNNER reads ` +
        `(${outcome.reason ?? "no reason given"}), so it passed against the tree ` +
        `\`${AWAIT_UI_ELEMENT_TOOL_ID}\` ` +
        `reads and nothing else. Whether it would convert to \`await:\`/\`assert:\` is UNKNOWN, ` +
        `not known-bad — ` +
        // A timeout and an outage need different next moves: "once that tree
        // source is back" is nonsense for a source that never left.
        (timedOut
          ? `re-record this step when the device is quieter, or settle the conversion directly by ` +
            `putting the directive in an e2e test and running \`e2e-execute\`, which has no such ` +
            `ceiling`
          : outcome.error
            ? // The tree source is up: only the app's library did not answer.
              // The re-probe does not measure the app, so the reason can
              // carry no remedy. A run on this screen waits for the library,
              // and its reason has the remedy.
              `settle the conversion by running the directive in a scratch e2e test with ` +
              `\`e2e-execute\` on this screen: it waits for the app's library, and its ` +
              `reason says what to do if the library does not answer`
            : `re-probe once that tree source is back before trusting the conversion` +
              indeterminateReasonCaveat(args.udid)),
    };
  }
  // Determinate: the runner's tree was read, and the condition did not hold on
  // it. That is not the same as "the two trees disagree" — the same verdict
  // comes back when the screen simply moved on (see SCREEN_MAY_HAVE_MOVED), and
  // at replay the directive runs where the live wait ran, not a moment later.
  // So keep the CONSEQUENCE conditional on the cause the platform clause gives.
  return {
    warning:
      `recorded, but this condition does NOT hold against the tree the runner resolves ` +
      `directives against (${cappedReason(outcome.reason ?? "no match")}). As the raw ` +
      `\`tool: ${AWAIT_UI_ELEMENT_TOOL_ID}\` step it replays fine — it reads the same tree it ` +
      `just passed against. What conversion costs you depends on WHY the two disagree: if the ` +
      `trees really do differ over this element, an \`assert:\` conversion fails the same way ` +
      `(it reads that tree on the same short grace this probe just used), and an \`await:\` ` +
      `does too unless ${awaitStillNeeds(condition as WaitCondition)} within its longer ` +
      `timeout; if the SCREEN simply moved on since the live wait, this verdict is no evidence ` +
      `against either — at replay the directive runs where that wait ran, not a moment after ` +
      `it.` +
      // Ahead of the tree stories: when it applies it makes all of them
      // inapplicable.
      (condition === "text" ? textTieClause() : "") +
      " " +
      SPELLING_CLAUSE +
      " " +
      `${treeDivergenceFor(args.udid, condition as WaitCondition)} ` +
      `${runnerSideReadClause(args.udid, condition as WaitCondition)}`,
  };
}

/**
 * The derivation's last resort: the tapped node has no identifier and no
 * visible text, so the step replays on role alone. It holds only while that
 * element keeps winning `selectorToFrame`'s ranking, which the derivation
 * proved for the recording screen, never for the screen replay meets, so the
 * warning says so instead of leaving it silent. An unlabeled icon is the usual
 * case: it is the smaller frame under the tap, over its `testID` container.
 */
function roleOnlySelectorWarning(selector: Selector): string | undefined {
  if (selector.role === undefined || selector.identifier !== undefined) return undefined;
  if (selector.text !== undefined || selector.textMatches !== undefined) return undefined;
  // A scope singled the element out on this screen.
  if (selector.has || selector.within || selector.next || selector.after) return undefined;
  return (
    `selector ${describeSelector(selector)} matches by role alone (the tapped element has no id ` +
    `or visible text) — replay takes whichever element of that role ranks first, so re-record ` +
    `against a labelled element if that is not reliably this one`
  );
}

/** Mac controls that act on where in them a click lands. */
const MACOS_POINT_ROLES: ReadonlySet<string> = new Set(["AXSlider", "AXIncrementor", "AXTextArea"]);
/**
 * Mac controls that take a click only at one part of them: a SwiftUI
 * DisclosureGroup is one element over its chevron and its label, and opens only
 * at the chevron.
 */
const MACOS_PART_ROLES: ReadonlySet<string> = new Set(["AXDisclosureTriangle"]);
/** Mac text, which takes a click the same anywhere in it. */
const MACOS_TEXT_ROLES: ReadonlySet<string> = new Set(["AXStaticText", "AXHeading", "AXLink"]);

/** Whether `node` is text in a text area of its own layer: a paragraph or a link of a web editor. */
function inTextArea(tree: DescribeNode, node: DescribeNode): boolean {
  if (!MACOS_TEXT_ROLES.has(node.role)) return false;
  const walk = (n: DescribeNode): boolean =>
    (n !== node &&
      n.role === "AXTextArea" &&
      isVisible(n) &&
      (n.layer ?? 0) === (node.layer ?? 0) &&
      frameWithin(node.frame, n.frame)) ||
    n.children.some(walk);
  return tree.children.some(walk);
}

/**
 * Whether `node` holds two elements of the on-screen keyboard side by side,
 * neither inside the other: a container of keys, not a key with its label or icon.
 */
function holdsKeys(tree: DescribeNode, node: DescribeNode): boolean {
  const inside: DescribeNode[] = [];
  const walk = (n: DescribeNode): void => {
    if (n.keyboard === true && isVisible(n) && frameWithin(n.frame, node.frame)) {
      inside.push(n);
    }
    n.children.forEach(walk);
  };
  tree.children.forEach(walk);
  return inside.some((a) =>
    inside.some((b) => !frameWithin(a.frame, b.frame) && !frameWithin(b.frame, a.frame))
  );
}

/**
 * Whether a click is away from the centre of `frame` by more than `tolerance`:
 * the rounding of describe's 3-decimal frames (0.0015), or of a centre that an
 * agent rounds to 2 decimals as well (0.006).
 */
function awayFromCentre(
  point: { x: number; y: number },
  frame: DescribeFrame,
  tolerance: number
): boolean {
  const centre = getDescribeTapPoint(frame);
  return Math.abs(point.x - centre.x) > tolerance || Math.abs(point.y - centre.y) > tolerance;
}

/**
 * The reason without the layers wrapped around it: the registry tags a service
 * failure with `[<namespace>:<id>] ` and the tree source prefixes its own
 * sentence, neither of which tells the author anything the reason does not.
 */
function innermostTreeReason(message: string): string {
  const unwrapped = /helper is unavailable:\s*(.+)/s.exec(message)?.[1] ?? message;
  return unwrapped.replace(/^\[[^\]]+\]\s*/, "").trim();
}

/**
 * For a recorded `gesture-tap`, look up the element under the tapped point and
 * record a portable `tap: { selector }` step instead of raw coordinates.
 * Returns the selector (possibly with a caveat warning), or a warning
 * describing why coordinates were kept.
 *
 * Reads `fetchFlowTree`, the tree the runner resolves selectors against at
 * replay — on Android NOT the agent-facing describe tree, which trims the
 * testID-only containers the replay tree keeps. The selector comes from
 * `deriveUniqueSelector`, which checks every candidate through the replay
 * engine: an id, text or role alone when that resolves to the tapped element,
 * else scoped `within` a container or `next`/`after` an anchor.
 *
 * The launched app is passed — unpinned, unlike replay, since recording has no
 * run state vouching for the foreground app.
 */
async function captureTapSelector(
  registry: Registry,
  session: RecordingSession,
  udid: string,
  point: { x: number; y: number },
  block: RecordedBlock,
  signal?: AbortSignal
): Promise<{ selector?: Selector; warning?: string }> {
  try {
    const device = resolveDevice(udid);
    const launched = recordedLaunchedApp(session, device.platform, block);
    const target = launched ? { bundleId: launched, pinned: false } : undefined;
    let data: DescribeTreeData;
    try {
      data = await fetchFlowTree(registry, device, target);
    } catch (err) {
      // On an iOS simulator `restart-app` returns before the accessibility tree
      // lists the app, so a tap sent right after it reads an empty tree, and the
      // tap itself would land on no app. Replay's `launch:` waits for the app
      // (`treeSourceGate`), so the tap after a recorded launch waits too.
      // A replay runs the shutdown list after every step.
      const steps =
        block === "shutdown"
          ? [...session.flow.steps, ...(session.flow.shutdown ?? [])]
          : session.flow.steps;
      if (!launched || !isIosSimulator(device) || steps[steps.length - 1]?.kind !== "launch") {
        throw err;
      }
      if ((await waitForForegroundApp(registry, device, launched, signal)) !== null) throw err;
      data = await fetchFlowTree(registry, device, target);
    }
    const { tree } = data;
    const node = nodeAtPoint(tree, point);
    if (!node) return { warning: "no element found under the tap; kept coordinates (brittle)" };
    const selector = deriveUniqueSelector(tree, node, point);
    if (!selector) {
      const plain = deriveSelector(node);
      return {
        warning: plain
          ? `selector ${describeSelector(plain)} also matches other elements on this screen and no ` +
            "`within`/`next` scope singles out the tapped one; kept coordinates (brittle)"
          : "tapped element has no stable text/id; kept coordinates (brittle)",
      };
    }
    // The frame replay acts on: the derived selector resolves to it.
    const resolved = selectorToFrame(tree, selector) ?? node.frame;
    // Replay does not press an element whose centre something covers, so a
    // tap on the part of it that shows (above the keys, beside a sticky
    // header) replays as coordinates.
    if (node.coveredBy !== undefined) {
      const cover =
        node.coveredBy === KEYBOARD_COVER
          ? "the on-screen keyboard"
          : quotedText(data, device.id, node, (n) => n.coveredBy ?? "");
      return {
        warning: `${cover} covers the centre of ${describeSelector(selector)}, where replay taps; kept coordinates (brittle)`,
      };
    }
    // Without the app's library the tree has none of the controls only the
    // library finds (`flow-ios-hit`), so the node can be the row around the
    // button that was tapped: a selector would replay a tap on the row.
    const missing = data.hitCheckMissing;
    if (missing && node.keyboard !== true) {
      const [state, fix] =
        missing.cause === "too-old"
          ? [
              "is too old",
              "update argent, relaunch the app with `restart-app`, and record the tap again",
            ]
          : missing.cause === "no-answer"
            ? ["did not answer in time", "record the tap again once the app is idle"]
            : [
                "is not connected",
                "relaunch the app with `restart-app`, which connects the library, and record the tap again",
              ];
      return {
        warning:
          `the Argent library in ${missing.bundleId} ${state}, so the tree may lack the control ` +
          `that was tapped inside ${describeSelector(selector)}; kept coordinates (brittle). For ` +
          `a selector, ${fix}`,
      };
    }
    // Replay taps the centre. A tap between keys finds the container of the
    // keys, whose centre is another key. A key keeps its selector: the label or
    // icon at its centre is part of the key.
    if (
      node.keyboard === true &&
      nodeAtPoint(tree, getDescribeTapPoint(resolved)) !== node &&
      holdsKeys(tree, node)
    ) {
      return {
        warning: `the tap is between elements of the on-screen keyboard, and replay taps the centre of ${describeSelector(selector)}, where another element lies; kept coordinates (brittle)`,
      };
    }
    // Replay clicks the centre. On a Mac app, a click anywhere else on a slider,
    // a stepper, a text view or the text in it, a disclosure group, a canvas,
    // chart, map or seek bar, or a container's empty space does something else
    // there. So does a click on any element that is not clickable, text
    // included, when another element lies at its centre.
    const pointRole = MACOS_POINT_ROLES.has(node.role) || inTextArea(tree, node);
    const pointMatters =
      pointRole ||
      MACOS_PART_ROLES.has(node.role) ||
      (!node.clickable && !MACOS_TEXT_ROLES.has(node.role));
    if (
      device.platform === "macos" &&
      // Coordinates on a slider replay the same point, so it keeps them for any click
      // off its centre; elsewhere a tap at a rounded centre keeps the selector.
      ((pointMatters && awayFromCentre(point, resolved, pointRole ? 0.0015 : 0.006)) ||
        (!node.clickable && nodeAtPoint(tree, getDescribeTapPoint(resolved)) !== node))
    ) {
      return {
        warning: `the click is away from the centre of ${describeSelector(selector)}, where replay clicks; kept coordinates (brittle)`,
      };
    }
    const warnings = [
      roleOnlySelectorWarning(selector),
      fallbackSourceWarning(data, device.platform),
    ].filter((w) => w !== undefined);
    return { selector, ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The bare reason: a remedy belongs to the error that knows one, and every
    // tap of a recording taken without a tree repeats whatever is said here.
    return {
      warning: `selector capture failed (${innermostTreeReason(message)}); kept coordinates`,
    };
  }
}

async function activeFlowState(
  session: RecordingSession,
  block: RecordedBlock
): Promise<{ stepCount: number; note?: string }> {
  if (session.persist === "host") {
    try {
      adoptRecordedFile(session, parseFlow(await fs.readFile(session.filePath, "utf8")));
    } catch (err) {
      return {
        stepCount: recordedCount(session.flow, block),
        note:
          `The persisted e2e test could not be read and parsed (${err instanceof Error ? err.message : String(err)}); ` +
          `the step count is from the last valid in-memory snapshot.`,
      };
    }
  }
  return { stepCount: recordedCount(session.flow, block) };
}

/** Whether a nested run's report holds a step of a `shutdown:` block. */
/** Whether a nested run's report holds a step of a `shutdown:` block that ran (a cancel skips them). */
function reportsShutdown(result: unknown): boolean {
  const steps = (result as { steps?: unknown } | null)?.steps;
  return (
    Array.isArray(steps) &&
    steps.some((s) => {
      const step = s as { shutdown?: unknown; status?: unknown } | null;
      return step?.shutdown === true && step.status !== "skip";
    })
  );
}

async function recordNothing(
  session: RecordingSession,
  guidance: string,
  block: RecordedBlock
): Promise<{
  message: string;
  toolResult: undefined;
  stepCount: number;
  savedTo: FlowSavedTo;
}> {
  const { stepCount, note } = await activeFlowState(session, block);
  return {
    message: `${guidance} Nothing was executed and no step was recorded.${note ? ` ${note}` : ""}`,
    toolResult: undefined,
    stepCount,
    savedTo: session.filePath,
  };
}

interface DirectiveHint {
  tool: string;
  rewritten: boolean;
  rewriteCondition?: string;
}

const DIRECTIVE_COMMAND_HINTS: Record<string, DirectiveHint> = {
  tap: { tool: "gesture-tap", rewritten: true },
  launch: {
    tool: "restart-app",
    rewritten: true,
    rewriteCondition:
      "when it carries only the bundle id, or `launchArgs` on iOS (any other extra arg, e.g. an " +
      "Android `activity`, is kept as a raw `tool: restart-app` step, since no `launch:` form carries it)",
  },
  run: {
    tool: "e2e-execute",
    rewritten: true,
    rewriteCondition:
      "when the target resolves as a sibling e2e test in this recording's folder, on the computer " +
      "that has the project; a `name` that does not is kept as a raw `tool: e2e-execute` step, " +
      "and an `e2e_test_path` that is not a sibling is refused outright and records nothing",
  },
  type: { tool: "keyboard", rewritten: false },
  await: { tool: AWAIT_UI_ELEMENT_TOOL_ID, rewritten: false },
  assert: { tool: AWAIT_UI_ELEMENT_TOOL_ID, rewritten: false },
  pinch: { tool: "gesture-pinch", rewritten: false },
};

const NESTED_RECORDER_TOOLS: Record<string, string> = {
  "e2e-add-echo":
    "`e2e-add-echo` records a step itself, so it must be called DIRECTLY, not through " +
    "e2e-add-step — nesting it would write the echo AND a `tool: e2e-add-echo` step that " +
    "fails on every replay.",
  "e2e-add-script":
    "`e2e-add-script` records its own step. Call it directly, not through e2e-add-step.",
  "e2e-set-vars":
    "`e2e-set-vars` edits the e2e test's top-level vars:, so it is not a step. Call it directly.",
  "e2e-add-step":
    "e2e-add-step cannot record itself. Pass the MCP tool you want to execute as `command`.",
  "e2e-start-recording":
    "`e2e-start-recording` truncates the e2e test it names. Recording it as a step would erase " +
    "this e2e test at replay; call it directly when you want to start a recording.",
  "e2e-finish-recording":
    "`e2e-finish-recording` ends the recording, so it cannot also be a step in it. Call it " +
    "directly when the walkthrough is complete.",
};

/** The tools that write a flow file; a replayed flow refuses them when it arrives as an upload. */
export const RECORDING_TOOL_IDS: ReadonlySet<string> = new Set(Object.keys(NESTED_RECORDER_TOOLS));

/**
 * Keyed on the error's identity and its `toolId`, so a tool that ran and
 * reported its own "not found" is not read as the command being absent.
 */
function isToolNotFound(err: unknown, command: string): boolean {
  return err instanceof ToolNotFoundError && err.toolId === command;
}

const SYSTEM_SETTINGS_TOOL_ID = "system-settings";

/**
 * Directive keys with no hint, and why. `flow-record-cross-tree.test.ts` holds
 * this against the parser's vocabulary, so a directive added later is either
 * answered or listed here.
 */
export const UNHINTED_DIRECTIVE_KEYS: readonly string[] = [
  // A real `rotate` tool is registered, so the not-found path never fires.
  "rotate",
  // Likewise `fold`: the tool runs, and the recorder rewrites it into `fold:`.
  "fold",
  // Likewise `system-settings`: a change is rewritten into `system-settings:`.
  "system-settings",
  // `command` already is the tool name a `tool:` step wants.
  "tool",
];

export function directiveCommandHint(command: string): string | undefined {
  if (command === "swipe") {
    return renderFlagGated(
      `"swipe" is an e2e test directive, not a tool. Record the movement by calling \`gesture-swipe\` ` +
        `(\`gesture-drag\` on chromium<flag:macos-apps> and macOS</flag:macos-apps>, where ` +
        `gesture-swipe is not supported) through e2e-add-step. ` +
        `It is stored as the raw \`tool:\` step for whichever one you called; converting it to ` +
        `\`swipe:\` is part of the polish pass.`,
      isFlagOffered
    );
  }
  if (command === "echo") {
    return (
      `"echo" is an e2e test directive, not a tool. Call \`e2e-add-echo\` DIRECTLY — not through ` +
      `e2e-add-step, which would run it as a nested tool AND record a \`tool: e2e-add-echo\` ` +
      `step that fails on every replay.`
    );
  }
  if (command === "script") {
    return `"script" is an e2e test directive. Call \`e2e-add-script\` directly.`;
  }
  if (command === "wait") {
    return (
      `"wait" is an e2e test directive, not a tool, and there is no tool that records one — a fixed ` +
      `sleep is not a readiness signal. Record the thing you are actually waiting for with ` +
      `\`${AWAIT_UI_ELEMENT_TOOL_ID}\` instead.`
    );
  }
  if (command === "long-press") {
    return (
      `"long-press" is an e2e test directive, not a tool, and no tool records one — there is no ` +
      `gesture-long-press. Record the rest of the path, then add the \`long-press:\` step by ` +
      `hand during polish and prove it with the replay.`
    );
  }
  if (command === "scroll-to") {
    return renderFlagGated(
      `"scroll-to" is an e2e test directive, not a tool, and no tool records one — it SEARCHES, ` +
        `scrolling until the target is visible, which no single recorded gesture reproduces. ` +
        `Record the movement with \`gesture-swipe\` (\`gesture-scroll\` on chromium` +
        `<flag:macos-apps> and macOS</flag:macos-apps>) if the path ` +
        `needs it, then add the \`scroll-to:\` step by hand during polish and prove it with the ` +
        `replay.`,
      isFlagOffered
    );
  }
  if (command === "snapshot") {
    return (
      `"snapshot" is an e2e test directive, not a tool, and no tool records one — it compares the ` +
      `screen against a stored baseline, which \`screenshot-diff\` does not manage. Add the ` +
      `\`snapshot:\` step by hand during polish, then adopt its baseline with a run that sets ` +
      `updateBaselines, and review the PNG before committing it.`
    );
  }
  if (command === "when") {
    return (
      `"when" is an e2e test directive, not a tool, and no tool records one — it GUARDS the steps ` +
      `nested under it, so there is no action of its own to run. Record those steps, then wrap ` +
      `them in the \`when:\` block by hand during polish and prove both branches with the replay.`
    );
  }
  // `Object.hasOwn`, not a bare index: `"constructor"` would hit the prototype
  // and render a hint with `tool: undefined`.
  const hint = Object.hasOwn(DIRECTIVE_COMMAND_HINTS, command)
    ? DIRECTIVE_COMMAND_HINTS[command]
    : undefined;
  if (!hint) return undefined;
  return (
    `"${command}" is an e2e test directive, not a tool. Record it by calling \`${hint.tool}\` ` +
    `through e2e-add-step` +
    (hint.rewritten
      ? ` — the recorder rewrites it into the \`${command}:\` step ${hint.rewriteCondition ?? "for you"}. ` +
        `Where the call is recorded at all, a \`delayMs\` on it opts out of the rewrite: the step is then ` +
        `kept in its raw \`tool: ${hint.tool}\` form (a replay delay has no directive form), so leave ` +
        `\`delayMs\` off if you want the \`${command}:\` step.`
      : `. It is stored as a raw \`tool: ${hint.tool}\` step; converting it to \`${command}:\` ` +
        `is part of the polish pass.`)
  );
}

/** `value` as one line of YAML flow style. */
function flowYaml(value: unknown): string {
  return yamlStringify(value, { collectionStyle: "flow", lineWidth: 0 }).trim();
}

/**
 * The refusal of the removed `command` form, with the step line that does what
 * the call asked for. Nothing has run.
 */
function commandRefusal(registry: Registry, params: Params): string {
  const head = "The `command` form is removed. Nothing ran.";
  const command = canonicalToolId(params.command!);
  if (Object.hasOwn(NESTED_RECORDER_TOOLS, command) && command !== "e2e-add-step") {
    return `${head} \`${command}\` is a recording tool: call it directly.`;
  }
  let parsed: unknown;
  try {
    parsed = params.args ? JSON.parse(params.args) : {};
  } catch {
    parsed = undefined;
  }
  const raw =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const args = raw ? stripDeviceKeys(raw) : undefined;
  const pause =
    params.delayMs !== undefined
      ? ` Send a "wait: ${params.delayMs}" step before it for the pause.`
      : "";
  const send = `${head} Send the step as YAML in \`step\``;
  // The device may come as the top-level `udid` instead of in `args`.
  const withDevice = raw && params.udid !== undefined ? { udid: params.udid, ...raw } : raw;
  if (command === "gesture-tap") return `${send}. ${tapAdvice(withDevice ?? {})}${pause}`;
  if (command === SYSTEM_SETTINGS_TOOL_ID && args !== undefined && args.settings === undefined) {
    return `${head} A read of system settings is not recorded: call system-settings directly.`;
  }
  if (command === "e2e-add-step") return `${send}. Get ids and texts from e2e-tree.`;
  const line = commandLine(registry, params, command, withDevice, args);
  return `${send}, for example: step: ${JSON.stringify(line)}.${pause} Get ids and texts from e2e-tree.`;
}

/** The step line of a `command` call other than a tap. */
function commandLine(
  registry: Registry,
  params: Params,
  command: string,
  raw: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined
): string {
  // Other args (an Android activity, vars) keep the call a `tool:` step.
  const only = (...keys: string[]) => Object.keys(args ?? {}).every((k) => keys.includes(k));
  if (
    command === "restart-app" &&
    typeof args?.bundleId === "string" &&
    only("bundleId", "launchArgs")
  ) {
    const app = args.bundleId;
    const given = args.launchArgs;
    if (given === undefined || (Array.isArray(given) && given.length === 0)) {
      // A replay picks a Mac app from the `macos` key.
      return platformOf(raw?.udid) === "macos"
        ? `launch: ${flowYaml({ macos: app })}`
        : `launch: ${flowYaml(app)}`;
    }
    const platform = platformOf(raw?.udid);
    const strings = Array.isArray(given) && given.every((a) => typeof a === "string");
    if (strings && (platform === "ios" || platform === "macos")) {
      return `launch: ${flowYaml({ [platform]: { app, args: given } })}`;
    }
  }
  if (
    command === RUN_TARGET_COMMAND &&
    typeof args?.name === "string" &&
    only("name", "project_root") &&
    (typeof args.project_root !== "string" ||
      path.resolve(args.project_root) === path.resolve(params.project_root))
  ) {
    return `run: ${flowYaml(`${args.name}.yaml`)}`;
  }
  if (command === "snapshot") {
    return `snapshot: ${typeof args?.name === "string" ? flowYaml(args.name) : "<name>"}`;
  }
  const settings = command === SYSTEM_SETTINGS_TOOL_ID && args && systemSettingsStepFromArgs(args);
  if (settings && settings.kind === "system-settings") {
    return `system-settings: ${flowYaml(settings.settings)}`;
  }
  // A directive that is not a tool has a step of its own.
  if (registry.getTool(command) === undefined && STEP_DIRECTIVE_KEYS.includes(command)) {
    return `${command}: ...`;
  }
  return flowYaml(
    args && Object.keys(args).length > 0 ? { tool: command, args } : { tool: command }
  );
}

/** A `command: gesture-tap` call: a selector first, the point as the last choice. */
function tapAdvice(args: Record<string, unknown>): string {
  const cc = args.clickCount;
  const modifiers = Array.isArray(args.modifiers)
    ? MACOS_MODIFIERS.filter((m) => (args.modifiers as unknown[]).includes(m))
    : [];
  const options = {
    ...(args.button === "right" ? { button: "right" } : {}),
    ...(typeof cc === "number" && Number.isInteger(cc) && cc >= 2 && cc <= 10 ? { times: cc } : {}),
    ...(modifiers.length > 0 ? { modifiers } : {}),
  };
  // `{ button: right }` without its braces.
  const more = Object.keys(options).length > 0 ? `, ${flowYaml(options).slice(2, -2)}` : "";
  const tap = (on: string): string =>
    more === "" ? `tap: { ${on} }` : `tap: { on: { ${on} }${more} }`;
  const advice = `Read e2e-tree and send \`${tap("id: ...")}\` or \`${tap("text: ...")}\`.`;
  const { x, y } = args;
  if (typeof x !== "number" || typeof y !== "number") return advice;
  return `${advice} A point tap (\`${tap(`x: ${x}, y: ${y}`)}\`) is the last choice.`;
}

// A fragment replayed mid-recording through `flow-execute` would record
// verbatim as a brittle `tool: flow-execute` step (baked-in project_root, no
// portability). Capture it as a `run: <name>.yaml` composition directive
// instead — mirroring the gesture-tap → tap rewrite.
const RUN_TARGET_COMMAND = "e2e-execute";

/**
 * Whether a nested `e2e-execute` ran on an iOS simulator, the one target where
 * the e2e file version picks the runner. Read from the run's `device`, which is
 * empty for a run without a device and absent from a prerequisite notice.
 */
function ranOnIosSimulator(toolResult: unknown): boolean {
  const device = (toolResult as { device?: unknown } | null)?.device;
  return typeof device === "string" && device !== "" && isIosSimulator(resolveDevice(device));
}

/**
 * Rewrite a nested `flow-execute` target from `e2e_test_path` to the equivalent
 * `name`, in place — or reject the call before anything runs.
 *
 * The recorder keeps a nested `e2e_test_path` only as the `name` it equals. A
 * sibling of the recording, or a test in the project's other e2e test
 * directory, is the one target with such a name: the same file the `name` +
 * `project_root` pair already resolves to, beside a directory
 * flow-start-recording established through its own boundary. Every other
 * e2e_test_path is refused here.
 * The on-disk spelling is the answer of `project`, on the client over a link;
 * a linked call whose client sent no files has no answer to give, and is
 * refused.
 */
async function rewriteSiblingFlowPath(
  session: RecordingSession,
  args: Record<string, unknown>,
  project: ProjectAccess,
  linked: boolean
): Promise<void> {
  const flowPath = args.e2e_test_path;
  // A call naming both sources — or neither — is flow-execute's schema to judge.
  if (typeof flowPath !== "string" || args.name !== undefined) return;

  const invalid = (detail: string): FailureError =>
    new FailureError(
      `Cannot record an e2e-execute of e2e_test_path "${flowPath}": ${detail}. The recorder keeps ` +
        `an e2e_test_path only as the name it equals — pass name + project_root for an e2e test saved ` +
        `beside the recording, or add a \`run: <relative path>.yaml\` step to the e2e test YAML ` +
        `by hand for a cross-directory target.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_add_step_flow_path",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );

  // Reject ".." segments: the sibling checks below compare path.resolve
  // results, which collapse ".." lexically, but the kernel resolves a symlinked
  // directory component first — "<flowsDir>/link/../<stem>.yaml" can open a file
  // outside flowsDir yet pass every check, so the rewrite would run the flows-dir
  // <stem> instead. Same constraint as flow_path_dotdot in flow-run.ts.
  if (flowPath.split(/[\\/]+/).includes("..")) {
    throw invalid(
      'e2e test paths must not contain ".." segments — sibling identity is decided lexically ' +
        "from this path, and a symlinked directory component would make the rewrite run a " +
        "different file than the path opens"
    );
  }
  const ext = path.extname(flowPath);
  // path.extname reads a basename that is only the extension as an
  // extensionless dotfile, so ext is "" for ".yaml" (and ".YAML") and the arms
  // below would blame the extension of a path that visibly ends in .yaml. What
  // is missing is the stem, which assertSafeFlowName reports below.
  const bareExtension = path.basename(flowPath).toLowerCase() === ".yaml";
  if (!bareExtension && ext !== ".yaml") {
    // On case-insensitive filesystems the path looks valid to the user, so name the real problem.
    throw invalid(
      ext.toLowerCase() === ".yaml"
        ? `e2e test files must use the lowercase .yaml extension, not "${ext}"`
        : "e2e test files must use the .yaml extension"
    );
  }
  // The recording's own dir, not getFlowsDir(): only a sibling of the flow
  // being recorded composes as `run:`.
  // The project's other e2e test directory is accepted too: `name` reaches a
  // test there as well, and the recorder composes it by its path from the
  // recording (captureRunTarget).
  const flowsDir = path.dirname(session.filePath);
  const flowDir = path.dirname(flowPath);
  const otherDirs = e2eRunFallbackDirs(flowsDir, path.basename(flowPath));
  if (
    path.resolve(flowDir) !== path.resolve(flowsDir) &&
    !otherDirs.some((dir) => path.resolve(dir) === path.resolve(flowDir))
  ) {
    throw invalid(
      `it is not in the recording's e2e test directory ("${flowsDir}") or the project's other ` +
        `e2e test directory` +
        (path.isAbsolute(flowPath)
          ? ""
          : `, as the tool server resolves a relative path against its own cwd ("${process.cwd()}"), ` +
            `not the calling agent's - pass the absolute path`)
    );
  }
  // basename leaves a suffix in place when stripping it would leave nothing, and
  // strips only an exact-case one — so ".yaml" and ".YAML" would otherwise be
  // reported as a flow *named* that, not as a missing stem.
  const stem = bareExtension ? "" : path.basename(flowPath, ".yaml");
  assertSafeFlowName(stem);
  // Only sound while `name` under the caller's project_root names this very
  // file — otherwise the rewrite would silently run a different flow. The root
  // must be absolute for that comparison to mean anything: path.resolve anchors
  // a relative root at the tool SERVER's cwd, which bears no relation to the
  // calling agent's. flow-execute itself demands an absolute root
  // (`assertValidProjectRoot`, called by `resolveFlowSource` before either of
  // its branches), so this refuses nothing that could have run.
  const projectRoot = args.project_root;
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
    throw invalid(
      `project_root must be an absolute path (got ${typeof projectRoot === "string" ? `"${projectRoot}"` : "none"}) — a relative root would be resolved against the tool server's cwd, not the calling agent's`
    );
  }
  // A client older than the rename records into .argent/flows, so its sibling
  // is a legacy candidate of `name`.
  const candidates = e2eFileCandidates(projectRoot, stem);
  const suppliedPath = path.resolve(flowPath);
  if (!candidates.some((candidate) => path.resolve(candidate) === suppliedPath)) {
    throw invalid(`project_root "${projectRoot}" does not resolve "${stem}" to it`);
  }

  // Every check above compared the SUPPLIED spelling lexically. On a
  // case-insensitive filesystem (APFS, NTFS) the nested flow-execute would open
  // a sibling really named "sibling.yaml" for "Sibling.yaml", and the rewrite
  // would bake `run: Sibling` into the recorded YAML — the one output that is
  // committed and replayed elsewhere, so it replays green here and fails on
  // every case-sensitive checkout (Linux CI). Require the supplied basename to
  // appear in the flows dir byte-for-byte; an unreadable listing still skips the
  // check (classifyOnDiskSpelling). Both other verdicts refuse: unlike a bare
  // `name`, this path names a file the caller says exists, so a listing lacking
  // it entirely is the same phantom spelling with no neighbour to name.
  const suppliedBase = path.basename(flowPath);
  // Asked last, so a path that no sibling can match gets its own reason. Only
  // an argent client that is older than this tool-server sends a call over a
  // link without the files of its step, and it sends no nested flow either.
  if (linked && project.mode === "host") {
    throw new FailureError(
      `Cannot record an e2e-execute of e2e_test_path "${flowPath}": the argent client sent no ` +
        `files with this call, so the recorder cannot check that the file is a sibling of the ` +
        `recording. Update the argent CLI or MCP adapter on the client.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_add_step_flow_path",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  let spelling: OnDiskSpelling;
  try {
    ({ spelling } = await project.resolveFlowFile(flowDir, suppliedBase));
  } catch (err) {
    if (path.resolve(flowDir) === path.resolve(flowsDir)) throw err;
    // An argent client older than this tool-server sends an e2e_test_path for this
    // check only beside the recording.
    throw invalid(
      `over a link, this argent client sends an e2e_test_path only for an e2e test beside the ` +
        `recording; update the argent CLI or MCP adapter on the client ` +
        `(${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (spelling.state !== "listed") {
    // Hint the real spelling only when this same ladder would accept it (a
    // stem-case slip like Sibling.yaml); an invalid real name (sibling.YAML)
    // needs a rename, not an e2e_test_path the extension arm will refuse.
    const recovery =
      spelling.state === "absent"
        ? `pass the basename exactly as it appears on disk`
        : spelling.addressable
          ? `pass e2e_test_path with the on-disk basename "${spelling.actual}"`
          : `rename "${spelling.actual}" to "${suppliedBase}" to record it — e2e test files must be lowercase .yaml`;
    throw invalid(
      `the file must be named as it appears on disk — no directory entry is named ` +
        `"${suppliedBase}"` +
        (spelling.state === "case_folded"
          ? ` (this filesystem matched it case-insensitively to "${spelling.actual}")`
          : "") +
        `, so the recorded run: step would name an e2e test no case-sensitive checkout can find — ` +
        recovery
    );
  }
  // `name` reaches a legacy file only when no .argent/e2e copy shadows it.
  if (path.resolve(candidates[0]) !== suppliedPath) {
    const picked = await resolveSavedTest(project, candidates);
    if (path.resolve(picked.path) !== suppliedPath) {
      throw invalid(`project_root "${projectRoot}" resolves "${stem}" to "${picked.path}" instead`);
    }
  }

  delete args.e2e_test_path;
  args.name = stem;
}

/**
 * For a recorded `flow-execute` call, decide whether to record it as a
 * `run: <name>.yaml` directive. Returns the path to compose, or a warning
 * explaining why the raw `flow-execute` step was kept.
 *
 * The `run:` directive itself is not sibling-scoped: it composes any relative
 * YAML path, cross-directory included (`run: ../shared/login.yaml`), against
 * the containing file's canonical directory with no path fence (`execRunStep`
 * in flow-run.ts). The RECORDER deliberately emits only the sibling subset:
 * `<name>.yaml` beside the recording's REAL file is the one target shape it can
 * validate here and identity-check against the file the live sub-invoke
 * executed, plus `../<dir>/<name>.yaml` for a test found only in the project's
 * other e2e test directory; any other cross-directory composition is authored
 * by editing the YAML. The
 * anchor is the realpath'd containing-file dir because the runner's is
 * (scopeFlowDir in flow-run.ts), so a recording made through a symlink
 * validates its sibling in the canonical directory. So the raw step is kept
 * only when the target can't be resolved as a sibling, or the sibling is not
 * the file the live sub-invoke executed. `project` resolves the recording,
 * its sibling and the executed file where the project is: on this host, or
 * on the client over a link. An `e2e_test_path` target reaches here as its sibling
 * `name` or not at all — see {@link rewriteSiblingFlowPath}.
 *
 * "Resolved as a sibling" is the same two-part identity {@link
 * rewriteSiblingFlowPath} demands of an e2e_test_path, asked of the name route: the
 * call's own `project_root` must resolve `name` to the very file `run:` will
 * resolve beside the recording's real file — compared canonically, since those
 * two anchors reach it by different spellings — and that directory must list
 * `<name>.yaml` byte-for-byte. Every refusal keeps the raw step rather than
 * throwing: unlike the rewrite, a refusal here is no reason to refuse the call,
 * which a raw step records as well.
 * The raw step names the flow that ran by `name` and the caller's own
 * `project_root`. Without a link, a replay reads that flow on this host. Over a
 * link, a replay reads it from the files the client sends with the call, and
 * only under the roots that the client sends files from.
 *
 * `iosSimulatorWarning` applies when the live run went to an iOS simulator
 * (`ranOnIosSimulator`, known only after the call). There, a version 1 e2e
 * test runs on the version 1 runner, but a `run:` step replays it at the
 * version of the recording, so the step keeps a warning.
 */
async function captureRunTarget(
  session: RecordingSession,
  args: Record<string, unknown>,
  project: ProjectAccess
): Promise<{ flow?: string; warning?: string; iosSimulatorWarning?: string }> {
  const name = typeof args.name === "string" ? args.name : undefined;
  if (name === undefined) {
    return { warning: "e2e-execute call had no e2e test name; kept the raw step" };
  }
  // A `run:` step takes the recording's own vars, not a call's: recorded as
  // one, these would run live and be lost at replay.
  if (args.vars !== undefined) {
    return {
      warning:
        "kept the raw e2e-execute step — a `run:` step gets the vars of the e2e test that runs " +
        "it, so the call's own `vars` would be lost at replay",
    };
  }
  try {
    assertSafeFlowName(name);
    // The live invoke resolved `name` under the CALL's project_root; a recorded
    // `run:` resolves it beside the recording. Those are the same file only
    // while that root's flows dir is this one — a nested call naming another
    // project's `<name>.yaml` runs that copy live and would record a step
    // running this one: same name, different flow, both green, nothing said.
    // The comparison is below, once the sibling has been read; this guard only
    // settles that the root can be compared at all — path.resolve anchors a
    // relative root at the tool SERVER's cwd, which bears no relation to the
    // calling agent's. flow-execute's resolver demands an absolute root, so any
    // call that got past the live invoke has one; this covers direct execute()
    // callers, which bypass that schema.
    const projectRoot = args.project_root;
    if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
      return {
        warning:
          `kept the raw e2e-execute step — project_root must be an absolute path ` +
          `(got ${typeof projectRoot === "string" ? `"${projectRoot}"` : "none"}) to confirm ` +
          `"${name}" names the recording's own sibling`,
      };
    }

    // Resolve against THIS recording's own flows dir, not the project root the
    // nested flow-execute ran under: `run:` composes siblings of the flow being
    // recorded, which is not necessarily the project that nested call ran in —
    // and against the recording's REAL file, because the runner resolves the
    // recorded `run:` against the canonical containing-file directory
    // (scopeFlowDir in flow-run.ts), on the client over a link
    // (clientRootCanonical). When the recording is itself a symlink, a sibling
    // beside the symlink's spelling would validate here yet fail at replay.
    const self = await project.resolveFlowFile(
      path.dirname(session.filePath),
      path.basename(session.filePath)
    );
    const flowsDir = path.dirname(self.canonical);
    const fragPath = path.join(flowsDir, `${name}.yaml`);

    // A composed `run:` name is written into the recorded YAML, the one output
    // that gets committed and replayed elsewhere. On a case-insensitive
    // filesystem (APFS, NTFS) `name: "Frag"` opens a sibling really named
    // "frag.yaml", and the read below would too, baking `run: Frag` into a flow
    // no case-sensitive checkout (Linux CI) can resolve. flow-execute's own name
    // gate refuses that spelling one layer down — against this very directory,
    // since the identity check below forces the two to coincide — but it skips
    // on a listing that momentarily refused to be read (EMFILE under load), and
    // the recorder does not take the spelling of a reference it commits on the
    // word of the tool it dispatched. Only a case-folded verdict keeps the raw
    // step: a name matching nothing at all is an ordinary missing sibling, which
    // the read below reports far better than a casing complaint could.
    const sibling = await resolveRunTarget(project, flowsDir, `${name}.yaml`);
    const spelling = sibling.spelling;
    if (spelling.state === "case_folded") {
      // Hint a name only when one can reach the file: an on-disk .YAML is
      // addressable by no name at all (this route always builds "<name>.yaml"),
      // so that fork asks for the rename it really needs.
      const recovery = spelling.addressable
        ? `re-run it as name "${path.basename(spelling.actual, ".yaml")}" to record it`
        : `rename "${spelling.actual}" to "${name}.yaml" to record it — e2e test files must be ` +
          `lowercase .yaml`;
      return {
        warning:
          `kept the raw e2e-execute step — no sibling is named "${name}.yaml" (this filesystem ` +
          `matched it case-insensitively to "${spelling.actual}"), so a run: ${name} step would ` +
          `name an e2e test no case-sensitive checkout can find — ${recovery}`,
      };
    }

    // Parsing validates the sibling exists and is a well-formed flow; a failure
    // falls through to keeping the raw step.
    const text = await sibling.read();
    if (text === null) {
      throw new Error(
        `no ${name}.yaml beside the recording or in the project's other e2e test directory`
      );
    }
    const target = parseFlow(text);
    // The sibling validated above is the file the runner will replay — but the
    // live sub-invoke that just ran resolved `name` through getFlowPath, the
    // as-written flows dir under the caller's project_root. When the recording
    // is a symlink out of the flows dir the two anchors can name different
    // files, so require them to canonicalize to the same one, matching the
    // runner's own canonicalization (canonicalFlowPath in flow-file-refs.ts
    // realpaths before reading). An executed file that is not there means
    // nothing verifiable ran from the flows dir, and the raw step is then the
    // honest record: it replays via name + project_root. Over a link the
    // client sends both files with the call, as resolved on its own disk.
    const executed = await resolveSavedTest(project, e2eFileCandidates(projectRoot, name));
    if ((await executed.read()) === null) {
      return {
        warning: `kept the raw e2e-execute step — could not verify which file the live e2e-execute ran ("${name}" has no canonical file in project_root's e2e test dir to compare the sibling against)`,
      };
    }
    if (executed.canonical !== sibling.canonical) {
      return {
        warning:
          `kept the raw e2e-execute step — project_root "${projectRoot}" resolves "${name}" to ` +
          `"${executed.canonical}", not the recording's sibling "${fragPath}", so "${name}.yaml" ` +
          `beside the recording's real file is not the file the live e2e-execute ran and a ` +
          `run: ${name} step would replay a different e2e test than the one that just ran`,
      };
    }
    const versionWarning =
      isVersion1(target) && !isVersion1(session.flow)
        ? {
            iosSimulatorWarning:
              `"${name}" is an old e2e test without \`version: 2\`. It ran on the view ` +
              `hierarchy, but the recorded \`run:\` step replays it on the accessibility tree, ` +
              `where its selectors can miss. Set \`version: 2\` in ${name}.yaml, replay it and ` +
              `fix each selector that fails`,
          }
        : {};
    // A fragment found only in the project's other e2e test directory is
    // recorded by its path from the recording, not by the bare name the
    // runner's fallback also finds: a runner without that fallback resolves
    // it too, and a same-named test saved beside the recording later does not
    // silently take its place.
    if (path.resolve(sibling.anchorDir) !== path.resolve(flowsDir)) {
      const dir = path.relative(flowsDir, sibling.anchorDir).split(path.sep).join("/");
      return { flow: `${dir}/${name}.yaml`, ...versionWarning };
    }
    return { flow: `${name}.yaml`, ...versionWarning };
  } catch (err) {
    return {
      warning: `could not resolve "${name}" as a sibling fragment (${err instanceof Error ? err.message : String(err)}); kept the raw e2e-execute step`,
    };
  }
}

/**
 * The refusal of a call over a link whose step a replay over the same link
 * refuses ({@link toolStepUploadIssue}): nothing runs, so the device gets no
 * call that opens a client path on this host.
 */
function replayRefusal(
  issue: NonNullable<ReturnType<typeof toolStepUploadIssue>>,
  args: Record<string, unknown>
): FailureError {
  let hint: string;
  if (issue.kind === "nested") {
    hint =
      nestedFlowTarget(args)?.kind === "name"
        ? " Over a link, a nested e2e-execute runs only when the argent client sends the e2e test " +
          "it names with the call. Update the argent CLI or MCP adapter on the client."
        : " Over a link, a nested e2e-execute runs only when it names its e2e test with a test " +
          "name in name, has an absolute project_root with no .. segment, and has no e2e_test_path.";
  } else if (issue.fixes.length === 0) {
    hint =
      " A replay without a link runs this step. To keep it, add it to the YAML by hand after " +
      "e2e-finish-recording.";
  } else {
    hint =
      uploadUpdateHint(
        issue.fixes.includes("update")
          ? ["tool: steps with file arguments for a client that sends them with the call"]
          : []
      ) + toolFilePathHints(issue.fixes);
  }
  return new FailureError(
    `Cannot record this call: the recording is over a link, and a replay over the same link ` +
      `refuses the step "${issue.line}". Nothing ran and no step was recorded.${hint}`,
    {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: UPLOAD_STAGE_BY_KIND[issue.kind],
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/**
 * Over a link, the argent client sends with the call the files the one
 * recorded step makes this tool read, as a replay over the same link reads
 * them: the file arguments of the step, the flow a nested `flow-execute` names
 * with that flow's own files, and the recording file and the sibling the
 * recorder checks a nested flow against. The probe passes `project_root`
 * through unchanged.
 */
const fileInputs: FileInputSpec[] = [
  { target: "project_root", path: "${project_root}", kind: "probe", collect: "step" },
];

const zodSchema = z.object({
  name: z.string().describe("E2E test name from `e2e-start-recording`."),
  project_root: z.string().describe("Project root from `e2e-start-recording`."),
  step: z
    .string()
    .optional()
    .describe(
      "One e2e test step as YAML, as it is under `steps:`, for example `tap: { id: save-button }`. " +
        "The runner does the step on `udid`. The step is saved only if it passes. An action whose " +
        "selector matches several elements fails, and the answer lists the matches. A saved " +
        "`snapshot:` step writes its baseline."
    ),
  udid: z.string().optional().describe("The device that the step runs on."),
  tree: z
    .boolean()
    .optional()
    .describe(
      "The e2e tree of the screen after the step. Default: after a step that passed, or that changed the screen before it failed. false: none. true: also after any failed step."
    ),
  // Removed: a call with them is refused with the step line to send.
  command: z.string().optional().describe("Removed. Send `step`."),
  args: z.string().optional().describe("Removed. Send `step`."),
  delayMs: z.number().int().min(0).optional().describe("Removed. Send `step`."),
  shutdown: z
    .boolean()
    .optional()
    .describe(
      "Save the call in the shutdown list. Pending fragment cleanup runs before the call. stepCount counts shutdown entries."
    ),
});

type Params = z.infer<typeof zodSchema>;

/** The answer of the `command` form. */
interface CommandResult {
  message: string;
  toolResult: unknown;
  stepCount: number;
  recorded?: string;
  savedTo: FlowSavedTo;
  /** A shutdown call: the deferred shutdown of the recorded `run:` fragments, run before it. */
  fragmentShutdown?: FragmentShutdownReport;
  /** Over a link: the baselines a nested run of the step wrote, which the client writes. */
  baselineWrites?: ClientFileDirective[];
}

/** The answer of either form: `toolResult` comes with `command`, `resolved` and `tree` with `step`. */
type AddStepResult = Partial<CommandResult> & Partial<StepLineResult> & { message: string };

/** The input rules and the parse of a step line, checked before anything runs. */
function checkAddStepInput(registry: Registry, params: Params): void {
  const refuse = (message: string) =>
    new FailureError(message, {
      error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
      failure_stage: "flow_add_step_line_params",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  // The `command` form is removed, also for the first call of a recording.
  if (params.command !== undefined) throw refuse(commandRefusal(registry, params));
  if (params.step === undefined) throw refuse("Send `step`: one e2e test step as YAML.");
  if (params.args !== undefined || params.delayMs !== undefined) {
    throw refuse(
      "`args` and `delayMs` are removed. For a pause, send a `wait: <ms>` step before this one."
    );
  }
  if (!params.udid) throw refuse("A step needs `udid`: the device that the step runs on.");
  parseStepLine(params.step);
}

/** The step line of a call that sends `step`. */
function lineOf(params: Params): StepLineParams {
  return {
    udid: params.udid!,
    step: parseStepLine(params.step!),
    ...(params.shutdown !== undefined ? { shutdown: params.shutdown } : {}),
    ...(params.tree !== undefined ? { tree: params.tree } : {}),
  };
}

export function createFlowAddStepTool(registry: Registry): ToolDefinition<Params, AddStepResult> {
  const tool = deferredShutdownFirst<Params, AddStepResult>(
    {
      id: "e2e-add-step",
      description: `Run one step on \`udid\` and record it in the open e2e test named by \`name\` + \`project_root\`. Send \`step\`: one step as YAML, with ids and texts from e2e-tree. The step is saved only when it passes.
Returns { message, recorded, stepCount, savedTo, resolved, warning, tree, baselines, toolResult }. No \`recorded\` means nothing was saved and the file did not change: \`message\` gives the reason. \`resolved\` shows the element that each selector matched. \`warning\` holds the warnings of the step, such as a cut tree. \`toolResult\` is the answer of a \`tool:\` or \`system-settings:\` step. \`tree\` is the screen after the step, so an alert it opened shows there. It also comes after a failed step that changed the screen. \`baselines\` lists the snapshot baselines the saved step wrote; a write that failed is only in \`message\`.
Call recording tools, including \`e2e-add-script\`, directly.`,
      zodSchema,
      aliases: ["flow-add-step"],
      destructive: true,
      openWorld: true,
      interaction: {
        // Name the flow: recordings are concurrent, so several of these lines can
        // interleave in one log and "the recorded flow" would not say which.
        startedMsg: ({ params }) => `Adding a step to e2e test ${params.name}`,
        completedMsg: ({ params, result }) =>
          result.recorded === undefined
            ? `Recorded no step in e2e test ${params.name}`
            : `Added a step to e2e test ${params.name}`,
        failedMsg: ({ params, failureSignal }) =>
          `Failed to add a step to e2e test ${params.name}: ${failureSignal.error_code}`,
      },
      // The recorded tool RUNS here, so this call lasts as long as whatever it
      // wraps, and the three it most often wraps declare this too. Without it the
      // MCP adapter capped the POST at 30s and retried the identical body four
      // more times — and every retry re-runs the action and appends another step,
      // because an aborted request still appends its first.
      longRunning: true,
      fileInputs,
      services: () => ({}),
      async execute(_services, params, ctx) {
        const session = await requireRecordingSession(params.project_root, params.name);
        if (params.step !== undefined) return addStepLine(registry, ctx, session, lineOf(params));
        return recordCommand(params as Params & { command: string }, session, ctx);
      },
    },
    async (session, params, ctx) => {
      if (params.step !== undefined) await checkStepLine(registry, ctx, session, lineOf(params));
    }
  );
  // The input rules come first, so a refused call runs nothing, not even the
  // deferred fragment shutdown of a `shutdown: true` call.
  return {
    ...tool,
    async execute(services, params, ctx) {
      checkAddStepInput(registry, params);
      return tool.execute(services, params, ctx);
    },
  };

  async function recordCommand(
    params: Params & { command: string },
    session: RecordingSession,
    ctx: ToolContext | undefined
  ): Promise<CommandResult> {
    const block: RecordedBlock = params.shutdown ? "shutdown" : "steps";
    // Compared and recorded by the tool's current id; run by the id as called.
    const command = canonicalToolId(params.command);

    // Before parsing `args`, so a malformed payload cannot pre-empt this
    // guidance with a bare JSON error. `Object.hasOwn`, not a bare index: an
    // inherited member would read truthy off the prototype chain.
    const nested = Object.hasOwn(NESTED_RECORDER_TOOLS, command)
      ? NESTED_RECORDER_TOOLS[command]
      : undefined;
    if (nested) return recordNothing(session, nested, block);

    let args: Record<string, unknown>;
    try {
      args = params.args ? JSON.parse(params.args) : {};
    } catch (err) {
      // The hint normally fires from the sub-invoke catch below, which a
      // malformed payload never reaches. Gated on the registry, not the hint
      // table alone, so a real tool of that name still reports its own error.
      if (registry.getTool(params.command) === undefined) {
        const hint = directiveCommandHint(params.command);
        if (hint) return recordNothing(session, hint, block);
      }
      throw err;
    }

    // Snapshot before the rewrite below mutates `args` in place, so a schema
    // miss can be re-rendered against the keys the author wrote. Shallow is
    // enough: `rewriteSiblingFlowPath` only deletes and adds top-level keys.
    const authoredArgs = { ...args };
    try {
      args = canonicalToolArgs(command, args);
    } catch {
      // Both names of one param: the step's own tool refuses the call.
    }

    // Over a link the project is on the client, and the recorder records only
    // what a replay over the same link runs. One predicate decides "over a
    // link" for every check below. The files the step reads are those the
    // client sent with the call; an older client sends none.
    const linked = isLinkedRecorderCall(session, ctx);
    const stepFiles = ctx?.fileInputs?.project_root?.members;
    const project: ProjectAccess = stepFiles
      ? new ClientProjectAccess(stepFiles)
      : new HostProjectAccess();

    if (command === RUN_TARGET_COMMAND) {
      await rewriteSiblingFlowPath(session, args, project, linked);
    }

    // A read changes nothing, so a replay has nothing to repeat.
    if (command === SYSTEM_SETTINGS_TOOL_ID && args.settings === undefined) {
      return recordNothing(
        session,
        `A system-settings call without settings only reads them, so there is nothing to ` +
          `replay. To read settings, call system-settings directly. To record a change, pass settings.`,
        block
      );
    }

    // The call runs with each var reference resolved against the test's
    // `vars:` and each output reference against what this recording's
    // scripts returned, and the step keeps the references. It is recorded as
    // the raw tool step: a directive the call would convert to (a captured
    // tap selector, a `launch`) is built from resolved values.
    const authored: FlowStep = { kind: "tool", name: command, args };
    const referencedArgs = holdsReference(authored) ? args : undefined;
    if (referencedArgs) {
      const problem = stepReferenceProblem(authored);
      if (problem)
        throw new InvalidToolInputError(`Nothing ran and no step was recorded: ${problem}`);
      try {
        args = resolveStepReferences(
          authored,
          recordingOutput(session, block),
          session.flow.vars ?? {}
        ).args;
      } catch (err) {
        if (!(err instanceof StepReferenceError)) throw err;
        throw new InvalidToolInputError(`Nothing ran and no step was recorded: ${err.message}`);
      }
    }

    // Refused before the tap capture and the invoke, so nothing runs.
    if (linked) {
      const issue = toolStepUploadIssue(registry, params.command, args, project.mode === "client");
      if (issue) throw replayRefusal(issue, args);
    }

    // Selector capture must read the tree BEFORE the tap runs: a navigating
    // tap (e.g. a list row that opens a detail screen) replaces the screen, so
    // the tapped element is gone by the time the tap returns.
    const isTap =
      !referencedArgs &&
      command === "gesture-tap" &&
      params.delayMs === undefined &&
      typeof args.udid === "string" &&
      typeof args.x === "number" &&
      typeof args.y === "number";

    let captured: { selector?: Selector; warning?: string } | undefined;
    if (isTap) {
      captured = await captureTapSelector(
        registry,
        session,
        args.udid as string,
        { x: args.x as number, y: args.y as number },
        block,
        ctx?.signal
      );
    }

    // Over a link the call reads its files from those the client sent, as a
    // replay does: a file argument, or the flow a nested flow-execute names,
    // which finds its own files there too. The step is recorded from `args`,
    // which keep the client paths.
    // Running a fragment via flow-execute mid-recording is recorded as a
    // `run:` composition directive rather than a raw, non-portable tool call.
    // Decided before the call: a call that records as `run:` shares the
    // recording's document, as the fragment shares the run's at replay, and
    // one kept raw starts from an empty one, as its replay does.
    const runTarget =
      command === RUN_TARGET_COMMAND && params.delayMs === undefined && !referencedArgs
        ? await captureRunTarget(session, args, project)
        : undefined;
    const ranAgainst = recordingOutput(session, block);
    // Recorded into `steps:`, the run keeps its fragment's shutdown for the
    // recording to run where a replay does (runDeferredShutdown).
    const sharedOutput: NonNullable<ToolContext["flowOutput"]> | undefined = runTarget?.flow
      ? { doc: structuredClone(ranAgainst), deferShutdown: block === "steps" }
      : undefined;
    // A deferred shutdown whose `run:` step is not recorded runs now: a
    // replay has no step to run it for. Unless a drain already ran it from
    // the session, which takes it before the append (below). Returns the
    // clause the call's error gives it.
    let queued = false;
    const runUnrecordedShutdown = async (): Promise<string> => {
      const run = sharedOutput?.deferredShutdown;
      if (!run) return "";
      delete sharedOutput.deferredShutdown;
      const at = session.deferredShutdown?.indexOf(run) ?? -1;
      if (at >= 0) session.deferredShutdown!.splice(at, 1);
      else if (queued) return "";
      const steps: object[] = [];
      await run(ctx, { doc: sharedOutput.doc }, steps).catch(() => undefined);
      const ok = !steps.some((s) =>
        ["fail", "error"].includes((s as { status?: string }).status ?? "")
      );
      return ` No step was recorded, so the shutdown: of the fragment ran now (${
        ok ? "it passed" : "a step failed"
      }), and the device is as it would be after a replay of it.`;
    };
    let prepared: PreparedToolStep | undefined;
    let toolResult: unknown;
    try {
      // Refused as the runner refuses a raw `tool:` step: a sub-invocation
      // skips the HTTP capability gate.
      const deviceId = args.udid ?? args.device_id;
      const device = typeof deviceId === "string" ? resolveDevice(deviceId) : undefined;
      if (device?.platform === "macos") {
        assertSupported(params.command, registry.getTool(params.command)?.capability, device);
      }
      prepared = await prepareToolStepInputs(registry, project, params.command, args);
      const nestedFromClient = command === RUN_TARGET_COMMAND && prepared.fileInputs !== undefined;
      // A call recorded as `run:` runs with the recording's vars, which the
      // fragment gets from the e2e test that runs it at replay.
      const invokeArgs =
        runTarget?.flow && session.flow.vars
          ? { ...prepared.args, vars: session.flow.vars }
          : prepared.args;
      toolResult = await invokeSubTool(registry, ctx, params.command, invokeArgs, {
        ...(prepared.fileInputs ? { fileInputs: prepared.fileInputs } : {}),
        // A nested run whose flow came from the client gets a run stack even
        // with no enclosing run, which marks it as nested: its refusals name
        // the flow it runs, and this call returns the baselines it writes.
        ...(nestedFromClient ? { flowStack: ctx?.flowStack ?? [] } : {}),
        ...(sharedOutput ? { flowOutput: sharedOutput } : {}),
      });
    } catch (err) {
      const hint = isToolNotFound(err, params.command)
        ? directiveCommandHint(params.command)
        : undefined;
      if (hint) return recordNothing(session, hint, block);

      const reframed = describeNestedParamError(
        registry,
        err,
        params.command,
        prepared?.args ?? args,
        authoredArgs
      );
      if (reframed === undefined) {
        // A reason the tool wrote about a temp file names the client path.
        if (prepared && err instanceof Error) err.message = withClientPaths(prepared, err.message);
        throw err;
      }
      throw new FailureError(reframed, {
        error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
        failure_stage: "flow_add_step_nested_params",
        failure_area: "tool_server",
        error_kind: "validation",
      });
    } finally {
      await prepared?.cleanup();
    }

    // A nested run that did not pass returns its report instead of throwing.
    // A replay over a link fails at the same step, so over a link it is not
    // recorded. Without a link the call is recorded.
    if (linked && command === RUN_TARGET_COMMAND) {
      const outcome = nestedOrchestratorOutcome(RUN_TARGET_COMMAND, toolResult);
      if (outcome) {
        const ranShutdown = await runUnrecordedShutdown();
        throw new FailureError(
          (outcome.status === "fail"
            ? `Cannot record this call: the nested e2e test did not pass (${outcome.reason}). A ` +
              `replay over the same link fails at the same step. No step was recorded. Fix ` +
              `the nested e2e test, then call e2e-add-step again.`
            : `Cannot record this call: the nested e2e test did not run (${outcome.reason}). No ` +
              `step was recorded.`) + ranShutdown,
          {
            error_code: FAILURE_CODES.FLOW_FILE_INVALID,
            failure_stage: "flow_add_step_nested_failed",
            failure_area: "tool_server",
            error_kind: "validation",
          }
        );
      }
    }

    // A blocked native-devtools precheck RESOLVES its block instead of
    // throwing, and returns before the tool does any work — so recording the
    // step would write an action the device never took, and the runner scores
    // that same result a failure at replay (toolResultVerdict in
    // utils/tool-result-verdict.ts). Refusing here keeps the two verdicts identical.
    if (isNativeDevtoolsBlockResult(params.command, toolResult)) {
      throw new FailureError(
        `${params.command} did not run (${toolResult.status}): ${toolResult.message} — nothing was recorded, so the take still matches what is on screen; clear the block and call e2e-add-step again`,
        {
          error_code: FAILURE_CODES.NATIVE_DEVTOOLS_NOT_CONNECTED,
          failure_stage: "flow_add_step_native_devtools_block",
          failure_area: "tool_server",
          error_kind: "not_found",
        }
      );
    }
    if (isDebuggerNotConnectedResult(params.command, toolResult)) {
      // debugger-log-registry's note is consumed as it is read, so this
      // message is the only place it can still reach the agent.
      const note = (toolResult as { note?: unknown }).note;
      throw new FailureError(
        `${params.command}: debugger not connected (${toolResult.reason}) - nothing was recorded. ${toolResult.detail} ${toolResult.guidance}${typeof note === "string" ? ` ${note}` : ""}`,
        {
          error_code: FAILURE_CODES.DEBUGGER_NOT_CONNECTED,
          failure_stage: "flow_add_step_debugger_not_connected",
          failure_area: "tool_server",
          error_kind: "not_found",
        }
      );
    }

    // A wait that HELD is asked the runner's tree as well, so the author
    // learns now — rather than after polish — whether the conversion is safe.
    // One that came back success:false is reported by CAUSE instead: only a
    // genuine miss fails the step at replay (see {@link unmetWaitWarning});
    // an unreadable tree or a cancellation observed nothing (see
    // {@link UNREADABLE_WAIT_WARNING}).
    //
    // The two are filed under different kinds because only the probe's answer
    // is about converting the step, and the finish counts them separately.
    let waitWarning: { warning: string; kind: "conversion" | "wait" } | undefined;
    if (isUnmetWaitResult(command, toolResult)) {
      const cause = unmetWaitCause(command, toolResult);
      waitWarning = {
        warning:
          command === AWAIT_NETWORK_REQUEST_TOOL_ID
            ? unmetNetworkWaitWarningFor(cause, args.absent === true)
            : unmetWaitWarningFor(cause, block),
        kind: "wait",
      };
    } else if (command === AWAIT_UI_ELEMENT_TOOL_ID) {
      const probed = (await probeAgainstRunnerTree(registry, ctx, args)).warning;
      if (probed) waitWarning = { warning: probed, kind: "conversion" };
    }

    // A recorded `restart-app` is captured as the portable `launch` directive
    // (same terminate-and-relaunch semantics, plus the runner's post-launch
    // settle and readiness gate at replay). Recorded first, it makes the flow
    // standalone. Only the plain bundleId form maps, plus `launchArgs` on an
    // iOS device, which records as the `ios: { app, args }` entry beside a
    // `native` id so the flow still replays elsewhere; other extra args (e.g.
    // an Android `activity`) keep the raw tool step. An empty `launchArgs` is
    // no args. On a Mac app the step records the arguments the new process
    // got, as a `macos: { app, args }` entry: without `launchArgs` the restart
    // reuses those of the app's last start. `launch-app` is NOT rewritten — it
    // foregrounds without terminating.
    const strippedArgs = stripDeviceKeys(args);
    const { bundleId: _bundleId, launchArgs, ...extraLaunchArgs } = strippedArgs;
    const noLaunchArgs =
      launchArgs === undefined || (Array.isArray(launchArgs) && launchArgs.length === 0);
    const iosArgs =
      !noLaunchArgs &&
      Array.isArray(launchArgs) &&
      launchArgs.every((a) => typeof a === "string") &&
      platformOf(args.udid) === "ios"
        ? (launchArgs as string[])
        : undefined;
    const isMacos = platformOf(args.udid) === "macos";
    const macosArgs = isMacos ? (toolResult as { args?: string[] } | null)?.args : undefined;
    const isLaunch =
      command === "restart-app" &&
      params.delayMs === undefined &&
      typeof strippedArgs.bundleId === "string" &&
      Object.keys(extraLaunchArgs).length === 0 &&
      (noLaunchArgs || iosArgs !== undefined || isMacos);

    // A recorded `fold` becomes the `fold:` directive, the same posture change
    // the tool made; args the directive does not take keep the raw tool step.
    const foldStep =
      command === "fold" && params.delayMs === undefined
        ? foldStepFromArgs(strippedArgs)
        : undefined;

    // A recorded settings change becomes the `system-settings:` directive.
    const systemSettingsStep =
      command === SYSTEM_SETTINGS_TOOL_ID && params.delayMs === undefined
        ? systemSettingsStepFromArgs(strippedArgs)
        : undefined;

    // A multi-tap (`clickCount: 2` = double-tap) must survive the rewrite as
    // `times`, or replay would fire a single tap for a recorded double.
    // Bounds match the tool's clickCount; 1 is the default (absent).
    const cc = args.clickCount;
    const tapTimes =
      isTap && typeof cc === "number" && Number.isInteger(cc) && cc >= 2 && cc <= 10
        ? { times: cc }
        : {};
    // A right-click must survive it as `button`, or replay would left-click.
    // Left is the default (absent).
    const tapButton = isTap && args.button === "right" ? { button: "right" as const } : {};
    const heldKeys = Array.isArray(args.modifiers)
      ? MACOS_MODIFIERS.filter((m) => (args.modifiers as unknown[]).includes(m))
      : [];
    const tapModifiers = isTap && heldKeys.length > 0 ? { modifiers: heldKeys } : {};

    let step: FlowStep;
    let warning: string | undefined;
    if (referencedArgs) {
      step = {
        kind: "tool",
        name: command,
        args: withRecordedPanelKind(
          command,
          stripDeviceKeys(referencedArgs),
          toolResult,
          args.action
        ),
        delayMs: params.delayMs,
      };
      warning = waitWarning?.warning;
    } else if (captured?.selector) {
      step = {
        kind: "tap",
        selector: captured.selector,
        ...tapTimes,
        ...tapButton,
        ...tapModifiers,
      };
      warning = captured.warning;
    } else if (isTap) {
      // No stable selector — keep a coordinate tap, but still as a `tap:`
      // directive so every tap reads uniformly.
      step = {
        kind: "tap",
        x: args.x as number,
        y: args.y as number,
        ...tapTimes,
        ...tapButton,
        ...tapModifiers,
      };
      warning = captured?.warning;
    } else if (isLaunch) {
      const bundleId = strippedArgs.bundleId as string;
      step = {
        kind: "launch",
        app: iosArgs
          ? { native: bundleId, ios: { app: bundleId, args: iosArgs } }
          : macosArgs?.length
            ? { macos: { app: bundleId, args: macosArgs } }
            : bundleId,
      };
    } else if (foldStep) {
      step = foldStep;
    } else if (systemSettingsStep) {
      step = systemSettingsStep;
    } else if (runTarget?.flow) {
      step = { kind: "run", flow: runTarget.flow };
      warning = ranOnIosSimulator(toolResult) ? runTarget.iosSimulatorWarning : undefined;
    } else {
      warning = waitWarning?.warning ?? runTarget?.warning;
      // The step ran live with the full args (incl. the device id), but the
      // recorded form drops it so the flow stays portable — the runner injects
      // whatever device it resolves at replay.
      step = {
        kind: "tool",
        name: command,
        args: withRecordedPanelKind(command, strippedArgs, toolResult),
        delayMs: params.delayMs,
      };
    }

    // Queued before the append, which waits for the flow-file lock: a
    // finish that holds it then runs the block, or ends the session, and the
    // append fails and runs it now.
    if (step.kind === "run" && sharedOutput?.deferredShutdown) {
      (session.deferredShutdown ??= []).push(sharedOutput.deferredShutdown);
      queued = true;
    }
    let savedTo: FlowSavedTo;
    let stepCount: number;
    try {
      ({ savedTo, stepCount } = await appendStepToFlow(session, step, block));
    } catch (err) {
      const ranShutdown = await runUnrecordedShutdown();
      if (getFailureSignal(err)?.failure_stage !== "flow_output_reference") {
        if (err instanceof Error) err.message += ranShutdown;
        throw err;
      }
      const refused = (err instanceof Error ? err.message : String(err)) + ranShutdown;
      // A host-mode append re-parses the file, so the scan that checks
      // output references sees the steps ALREADY there as well — and a
      // mid-recording hand edit is a supported way for one of those to break
      // one. The call's own references were checked before it ran.
      throw wrapFailure(
        err,
        {
          error_code: FAILURE_CODES.FLOW_ENTRY_UNRECOGNIZED,
          failure_stage: "flow_output_reference",
          failure_area: "tool_server",
          error_kind: "validation",
        },
        `The \`${params.command}\` call ran, but an existing e2e test step failed validation. ` +
          `Fix the step named below. Check the call's changes before you retry. ${refused}`
      );
    }

    // Only a recorded `run:` step keeps what its nested run returned, as a
    // replay would; a step that failed to append leaves the document as it was.
    // Recorded into `shutdown:`, the fragment's own shutdown ran in the call,
    // right after its steps, as a replay runs it. Recorded into `steps:`, the
    // recording keeps that shutdown for later (runDeferredShutdown).
    if (step.kind === "run" && sharedOutput) {
      const { doc, shutdownDoc = doc } = sharedOutput;
      if (block === "shutdown") keepRecordingOutput(session, "shutdown", shutdownDoc, ranAgainst);
      else keepRecordingOutput(session, "steps", doc, ranAgainst);
    }

    // Keep the probe's verdict for `flow-finish-recording`. It answers a
    // polish-time question, and polish starts after the recording closes — by
    // which point this `message` is many tool results back. Filed under the
    // step's number and carrying the step itself, so a hand edit cannot pass
    // the verdict to whatever inherits that number (see
    // {@link RecordedStepWarning}).
    //
    // Only this warning is carried. The finish summary already shows the
    // other two by rendering what was written: kept coordinates read as
    // `N. tap: (x, y)`, and a kept raw step reads as `N. tool: flow-execute`.
    // A step that breaks on conversion renders like one that does not.
    if (waitWarning) {
      const verdicts = block === "shutdown" ? "shutdownStepWarnings" : "stepWarnings";
      (session[verdicts] ??= new Map()).set(stepCount, {
        ...waitWarning,
        step: stepAnchor(step),
      });
    }

    const baselineWrites =
      project instanceof ClientProjectAccess && ctx?.flowStack === undefined
        ? project.baselineDirectives()
        : [];
    // A fragment's shutdown is kept for later unless the run could not keep
    // it (canDeferShutdown in flow-run.ts): then it ran in the call.
    const ranShutdownNow =
      block === "steps" && step.kind === "run" && reportsShutdown(toolResult)
        ? `${step.flow} ran its shutdown: steps at the end of this call (its files came with the call, or it started its own chromium app); a replay runs them at the end of the e2e test`
        : undefined;
    const notes = [warning, ranShutdownNow].filter((n) => n !== undefined).join("; ");
    return {
      message: `${params.shutdown ? "Shutdown step" : "Step"} added to "${params.name}" e2e test${notes ? ` — ${notes}` : ""}`,
      toolResult,
      stepCount,
      recorded: (params.shutdown ? summarizeShutdownStep : summarizeStep)(step, stepCount),
      savedTo,
      ...(baselineWrites.length > 0 ? { baselineWrites } : {}),
    };
  }
}
