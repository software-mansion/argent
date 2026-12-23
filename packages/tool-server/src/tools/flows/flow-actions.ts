import type { DeviceInfo, Registry, ToolContext } from "@argent/registry";
import {
  getDescribeTapPoint,
  type DescribeFrame,
  type DescribeNode,
  type DescribeSource,
  type DescribeTreeData,
  type FlowCover,
  type HitCheckMissing,
  type ScrollAction,
} from "../describe/contract";
import { isBlindRead } from "../describe/blind-read";
import {
  selectorToNode,
  countedMatches,
  indexPlaces,
  type IndexPlace,
  findAll,
  evaluateCondition,
  textCheckTarget,
  boundingFrame,
  frameContains,
  type PositionPart,
  identifierMatches,
  isShown,
  firstInReadingOrder,
  isVisible,
  assertText,
  macFieldText,
  nodeText,
  treeFingerprint,
  keyboardDrawsAt,
  KEYBOARD_COVER,
  frameArea,
  matchNode,
  matchesWholeText,
  partScopeAnchor,
  textMatches,
  type Selector,
  type WaitCondition,
  type TextMatchMode,
} from "../../utils/ui-tree-match";
import { settleWithin, sleepOrAbort } from "../../utils/timing";
import { invokeSubTool } from "../../utils/sub-invoke";
import { renderFlagGated } from "../../utils/flag-gated-text";
import { isFlagOffered } from "../../utils/capability";
import { bindDeviceArgs } from "./flow-device";
import { fetchFlowTree, supportsFlowTree } from "./flow-tree";
import { quotedText, textQuoter } from "../../utils/typed-secrets";
import { contentShift, skippedContent, type ScrollWindow } from "./flow-scroll-gap";
import { elementLine, quotedCover, TREE_CUT } from "./flow-tree-text";
import { holdsKeyboard, readIosSimulatorUiTree, SYSTEM_ALERT_COVER } from "./flow-ios-tree";
import { iosTouchesDropped, measureMissingLibrary, type Press } from "./flow-ios-hit";
import {
  buildAppStateMessage,
  NATIVE_DEVTOOLS_CONNECT_BUDGET_MS,
  type NativeDevtoolsAppState,
} from "../../blueprints/native-devtools";
import { NATIVE_DESCRIBE_ROLES } from "../describe/platforms/ios/ios-native-adapter";
import type { UiTreeNode } from "../ui-tree";
import {
  capturePixelsWithin,
  comparePixels,
  cropPixels,
  pixelCaptureTimeoutMs,
  statusBarMaskFraction,
  type PixelFrame,
} from "./flow-pixels";
import {
  buildAxisCandidate,
  decomposePinch,
  selectPinchCandidate,
  systemEdgeGuards,
  PINCH_SETTLE_MS,
  type PinchCandidate,
} from "./flow-pinch-geometry";
import {
  buildRotateCandidate,
  deriveRotateDurationMs,
  selectRotateCandidate,
  type RotateCandidate,
} from "./flow-rotate-geometry";
import {
  describeSelector,
  describeTextExpectation,
  escapeInline,
  IDLE_DEFAULT_STABLE_FOR_MS,
  IDLE_DEFAULT_TIMEOUT_MS,
  IDLE_MIN_STILL_INTERVALS,
  IDLE_POLL_MS,
  SELECTOR_RELATIONS,
  SWIPE_MIN_TRAVEL,
  type FlowSelector,
  type FlowStep,
  type GestureTarget,
  type ScrollDirection,
  type SwipeDirection,
} from "./flow-utils";

/**
 * The app an iOS simulator tree read expects in the foreground. The read fails
 * when the tree names another foreground app: the app crashed, or a step
 * opened another one (see `queryIosSimulatorFlowTree`).
 */
export interface FlowTreeTarget {
  /**
   * App id of the run's most recent successful `launch` step - or, after a
   * `tool:` `launch-app`/`restart-app` step, of the app that step started.
   */
  bundleId: string;
}

/** Everything a directive needs to act on the run's device. */
export interface ActionEnv {
  registry: Registry;
  ctx?: ToolContext;
  device: DeviceInfo;
  signal?: AbortSignal;
  /**
   * The app the run's most recent successful `launch` step started - or, after
   * a `tool:` `launch-app`/`restart-app` step, the app that step's own args
   * named - and whether the runner still vouches for it being on screen.
   * Other raw `tool:` steps keep it; a launch attempt drops it until it
   * succeeds (see `runLaunch` in flow-run). Shared with nested
   * `run:` flows, since ExecState is per-run. Only iOS tree reads consume it
   * (see `fetchFlowTree`).
   */
  treeTarget?: FlowTreeTarget;
  /**
   * Run-scoped memo of a tree source that answered nothing: written by a
   * {@link settleTree} that failed every read attempt, cleared by any directive
   * read that comes back — they all go through {@link readFlowTree} — by a
   * relaunch (`launch:` or one of flow-run's `FOREGROUND_CHANGING_TOOLS`), and
   * by a nested orchestrator step, which can do either out of this holder's sight.
   * One holder per run, built in flow-run's ExecState and shared by every
   * `deviceEnv`. A `tool:` step's own read clears nothing: it goes through
   * `invokeSubTool` and never reaches {@link readFlowTree}. Nor is the clear
   * ordered against the step running —
   * `idle` stops waiting on its read at the round budget, so that read can land
   * later and retire a verdict minted after it was issued.
   *
   * Only {@link settleForGesture} READS it, and only to skip a settle already
   * shown to be unaffordable; the gesture then warns its step report that it
   * dispatched unsettled. {@link fetchScreenAspect} does not consult it — its
   * answer is dispatched rather than waited on — and neither does `runSnapshot`,
   * whose settle IS waited on but whose capture has no `warning` channel
   * (`VisualOutcome` has no such field), so being wrong there would cost a step
   * rather than a settle.
   *
   * The write carries the device it was proven against: a verdict about a
   * device the run has left says nothing about the one it moved onto. The clear
   * is deliberately NOT keyed — over-clearing only ever costs a later gesture a
   * settle it would have skipped. Absent for a caller that builds an
   * `ActionEnv` by hand, which leaves every settle on its own budget.
   */
  treeOutage?: { proven?: { deviceId: string; error: Error } };
  /**
   * The tree of the run's most recent read that goes through
   * {@link readFlowTree}, with what that read found covering the app
   * (`DescribeTreeData.cover`, read only with the tree) and whether the source
   * cut it at a size limit (`DescribeTreeData.truncated`). A read that fails
   * clears the tree and the flag. A cut read keeps its tree: a cover it found
   * is still positive evidence. A miss reason reads them instead of reading
   * the device again. One holder per run, shared with nested `run:` flows like
   * {@link ActionEnv.treeOutage}. Absent for a caller that builds an
   * `ActionEnv` by hand.
   */
  lastRead?: { tree?: DescribeNode; cover?: FlowCover; truncated?: boolean };
  /**
   * When the run's last step that can change the screen ended (`Date.now()`).
   * A `snapshot` keeps settling until a quiet window past it has elapsed.
   */
  lastActionAt?: number;
  /**
   * Called for each selector a step resolves, on each tree it judged: with
   * the element it matched (the pick of an action, else the first visible
   * match in reading order), or with none. A later call for the same selector
   * object replaces an earlier one. A recording uses it to say what matched.
   */
  onResolve?: (resolution: SelectorResolution) => void;
  /**
   * The step runs to be recorded: an action whose selector names several
   * elements ({@link countedMatches}) fails and lists them, instead of taking
   * one by the pick's tie-breaks. A replay, and a `run:` fragment of a
   * recording, picks as always.
   */
  recording?: boolean;
}

/** One {@link ActionEnv.onResolve} call. */
export interface SelectorResolution {
  selector: FlowSelector;
  /** The read the selector was judged on. */
  data: DescribeTreeData;
  /** The element of `data.tree` it matched, absent when none did. */
  node?: DescribeNode;
  /**
   * While recording a `visible` or `exists` condition only: the whole text of
   * the matched element when the selector's plain `text` named only a part of
   * it, and no match it judged holds that text whole (see {@link partTextOf}).
   */
  partText?: string;
  /**
   * While recording an action: the selector has an `index` and matched one
   * element, which the action took whatever the number. The step is saved
   * without the index.
   */
  indexNotNeeded?: true;
}

/** Outcome of a selector directive: ok, or a machine-readable reason it failed. */
export interface DirectiveOutcome {
  ok: boolean;
  reason?: string;
  /** The run was cancelled mid-step — reported as a skip, not a step failure. */
  aborted?: boolean;
  /**
   * The condition could not be evaluated — unknown, not false: the window never
   * produced a trustworthy read, or a `hidden` check ended on a blind or failed
   * read after the element had matched. The `when:` guard probe errors on it
   * rather than silently skipping a block a broken tree source can't vouch for;
   * a plain `assert` reports it as an ordinary failure; `idle`, which has no
   * condition to fall back on, is scored `error`.
   */
  indeterminate?: boolean;
  /**
   * The step could not act on or judge the app, for a cause outside it (the
   * Argent library in the app is not connected): reported as `error`, not
   * `fail`. A condition sets `indeterminate` with it, so a `when:` guard
   * errors too.
   */
  error?: boolean;
  /**
   * The step passed, but the WAY it passed weakens it as proof — carried into
   * the step report.
   */
  warning?: string;
  /**
   * A step that did not pass changed the device before it failed: what it
   * did, as "scrolled 3 times". A recording says so, since its file does not
   * have the change.
   */
  acted?: string;
}

/**
 * The uniform outcome for a step cut short by run cancellation (directives
 * here, `launch` in flow-run.ts). The runner reports it as a skip — an aborted
 * run says nothing about the app, so it must never read as a genuine step
 * failure with a misleading reason.
 */
export const ABORTED_OUTCOME: DirectiveOutcome = {
  ok: false,
  aborted: true,
  reason: "run aborted",
};

/** The condition/action steps {@link runDirective} handles. */
type DirectiveStep = Extract<
  FlowStep,
  {
    kind:
      | "tap"
      | "long-press"
      | "swipe"
      | "type"
      | "await"
      | "assert"
      | "idle"
      | "scroll-to"
      | "pinch"
      | "rotate";
  }
>;

/** Dispatch a tool with the run's resolved device id bound into its args. */
export function invokeOnDevice(
  env: ActionEnv,
  tool: string,
  args: Record<string, unknown>
): Promise<unknown> {
  return invokeSubTool(
    env.registry,
    env.ctx,
    tool,
    bindDeviceArgs(env.registry, tool, env.device.id, args)
  );
}

const DEFAULT_ACTION_TIMEOUT_MS = 7500;
const POLL_INTERVAL_MS = 300;

// `type` focus handshake: the focus tap resolves as soon as its Up event is
// enqueued, but the app still has to move input focus there (first responder /
// IME focus; an RN TextInput adds a JS round-trip) — keys injected before that
// land in the previously-focused element. TYPE_FOCUS_SETTLE_MS is an
// unconditional head start; `waitForFocus` then polls, on sources that report
// focus, until the tapped frame holds it.
const TYPE_FOCUS_SETTLE_MS = 500;
const TYPE_FOCUS_TIMEOUT_MS = 3000;

// Tree sources whose `focused` flag the focus wait may poll. A source outside
// the set gets one look and then bails, leaving typing only the fixed
// TYPE_FOCUS_SETTLE_MS head start. Both exclusions are deliberate:
//
// - Vega's toolkit page source never reports `focused`; polling would burn
//   the whole timeout on every type step.
// - "xcuitest-runner" emits focused, but first-responder handoff on hardware is unverified. Keep the fixed settle.
//
// Both macOS sources poll: on a Mac app the focused field was in the tree for
// 24 of 24 `type` steps, with the screen locked and unlocked.
const FOCUS_REPORTING_SOURCES: ReadonlySet<DescribeSource> = new Set([
  "ax-service",
  "native-devtools",
  "android-devtools",
  "cdp-dom",
  "macos-devtools",
  "macos-fallback",
]);

/**
 * A device driven with a mouse and wheel rather than touch: a Chromium app or a
 * native Mac app. Neither takes `gesture-swipe` or `gesture-custom`, so the
 * directives below send these devices `gesture-scroll` (scroll-to) and
 * `gesture-drag` (swipe, long-press), and refuse the two-finger gestures.
 */
function isPointerDesktop(device: DeviceInfo): boolean {
  return device.platform === "chromium" || device.platform === "macos";
}

// Re-read the tree until two consecutive reads match, so a tap never lands
// mid-fling and a resolved frame can't go stale before we act.
const SETTLE_POLL_MS = 250;
/**
 * How long that re-reading gets. Exported for flow-settle-min-reads.test.ts,
 * which derives its slow reads from it: a hand-copied number would survive this
 * one being raised above it and quietly stop pricing the floor below.
 */
export const SETTLE_TIMEOUT_MS = 3000;

// Read attempts every settle makes before it may conclude anything, enforced
// even once the window has closed. A read can fail by TIMING OUT, and every
// tree source's RPC timeout outlasts the 3s window: 5s is the shortest tier any
// of them allows, and a whole read chains several (an iOS read spends up to 5s
// resolving the target app before a 15s `getFullHierarchy`). Without a floor,
// "every read in the window failed" — which the throw below reports as a
// tree-source outage — would collapse into "the first read was slow", erroring
// a step on one transient blip with no retry at all. The second read is not
// bounded by the window either, so a wedged source costs two full reads, and
// `scroll-to` pays that on every one of its rounds.
const SETTLE_MIN_READS = 2;

// How often a settle re-reads while the app would drop a touch (see
// `iosTouchesDropped`): a view controller transition is in flight, or what the
// step presses is in motion. Shorter than SETTLE_POLL_MS: the tree has stopped
// changing, and only the transition or the animation is waited out, so the
// step goes on soon after it ends.
const HOLD_POLL_MS = 50;

// `scroll-to`: a bounded number of momentum-free increments, each travelling
// half the clip window along the scroll axis — < 1 viewport, so consecutive
// viewports overlap and a target can never be skipped over between two settle
// checkpoints. The floor keeps the gesture in a tiny container large enough to
// register as a scroll rather than a tap.
const MAX_SCROLL_ITERATIONS = 25;
const SCROLL_INCREMENT = 0.5;
const MIN_SCROLL_INCREMENT = 0.05;
// Swipes one `scroll-to` spends on going back to content a swipe jumped past.
const MAX_BACK_SWIPES = 10;
// The first swipes back stop where they are sent; later ones fling, since the jump was long.
const SLOW_BACK_SWIPES = 2;

const FULL_SCREEN: DescribeFrame = { x: 0, y: 0, width: 1, height: 1 };

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Edge tolerance (normalized) for "is this frame flush against a clip edge".
// A hair above the frame-fingerprint rounding (1e-3) so sub-pixel jitter never
// reads as a clip, but small enough that a genuinely clipped edge lands on it.
const EDGE_EPS = 0.005;

/**
 * Is `frame` as visible as it can get within `clip` along the scroll axis?
 * True in either of two shapes:
 *
 * 1. Fully within the clip, with its *entry* edge (set by the direction: `down`
 *    reveals from the bottom) strictly inside by `EDGE_EPS`. A half-revealed
 *    element sits exactly flush against the edge it is being revealed from:
 *    every flow tree clamps frames to the screen, Android, Chromium and Mac
 *    apps clip them to their scroll containers too, and the caller clips a
 *    target its scroll window cuts (`clipBounds`, set by every flow tree but
 *    Vega's) to that window, since an iOS frame runs on past it. Clearing that
 *    edge means the whole element has cleared the fold.
 * 2. Spanning the whole clip along the axis (both edges covered, with
 *    `EDGE_EPS` slack). A target at least as large as the clip can never fit
 *    both edges inside it, so shape 1 is arithmetically unsatisfiable for it,
 *    and no scroll can reveal more of it — so it is accepted where it stands
 *    rather than scrolling (and possibly burning every iteration) while on
 *    screen the whole time.
 */
function axisFullyInside(
  frame: DescribeFrame,
  direction: ScrollDirection,
  clip: DescribeFrame
): boolean {
  const vertical = direction === "down" || direction === "up";
  const clipStart = vertical ? clip.y : clip.x;
  const clipEnd = clipStart + (vertical ? clip.height : clip.width);
  const fStart = vertical ? frame.y : frame.x;
  const fEnd = fStart + (vertical ? frame.height : frame.width);
  // Shape 2: the target covers the whole clip window along the axis.
  if (fStart <= clipStart + EDGE_EPS && fEnd >= clipEnd - EDGE_EPS) return true;
  // Shape 1: both edges inside, entry edge (per direction) cleared by EDGE_EPS.
  // `down`/`right` reveal from the end edge; `up`/`left` from the start edge.
  return direction === "down" || direction === "right"
    ? fEnd <= clipEnd - EDGE_EPS && fStart >= clipStart - EDGE_EPS
    : fStart >= clipStart + EDGE_EPS && fEnd <= clipEnd + EDGE_EPS;
}

// `assert` is a correctness check, not an open-ended wait — but UI updates land
// asynchronously, so a one-shot read races the re-render (a counter that
// increments a frame after a tap). Like Playwright's web-first assertions it
// retries for a short grace window; a genuinely-false assertion still fails
// quickly.
const DEFAULT_ASSERT_TIMEOUT_MS = 1000;

// Evidence-gap bound for `waitForCondition`'s post-timeout verdict: how far
// behind the loop's exit the last TRUSTED read may lie before a determinate
// "condition false" verdict stops being honest. Two poll intervals budgets the
// worst genuine last-poll blip — an interval of sleep since the last clean
// read, plus an interval for the deadline poll and its back-to-back retry both
// failing. Anything longer means consecutive polls went dark, and a verdict
// narrated from before the darkness would describe a screen nobody saw at the
// deadline.
const CONDITION_DARK_TAIL_TOLERANCE_MS = POLL_INTERVAL_MS * 2;

/**
 * Evaluate a UI condition on the assert grace window — the same engine as
 * `assert`, deliberately not an await-sized wait. `indeterminate` distinguishes
 * an unreadable tree (unknown, not false) from a plainly unmet condition.
 *
 * The `when:` block guard wants exactly that window: a skipped block must not
 * add a dead wait to every clean run (unknown → error, unmet → skip). Like
 * `assert`, it waits longer for the app's library on an iOS simulator.
 */
export function probeWhenCondition(
  env: ActionEnv,
  cond: {
    condition: WaitCondition;
    selector: FlowSelector;
    expectedText?: string;
    textMatch?: TextMatchMode;
  }
): Promise<DirectiveOutcome> {
  return waitForCondition(env, cond, DEFAULT_ASSERT_TIMEOUT_MS);
}

/**
 * The strict selectors a flow selector resolves through, in order. A loose
 * selector (bare-string sugar, `tap: foo`) tries the identifier locator first
 * and falls back to text (label/value) only when that finds nothing — so `foo`
 * matches a `testID="foo"` as well as visible text. Explicit `{ text }` /
 * `{ id }` selectors carry no flag and match strictly.
 *
 * Every relational scope (`has`/`within`/`after`/`next`) expands recursively and
 * cross-combines, identifier-first at every level. No `loose` flag survives at
 * any depth.
 *
 * The product is exponential in the number of BARE-STRING scopes, which is what
 * bounds it: only a bare string is loose, a bare string carries no scope of its
 * own, and the parser caps a selector's whole relation tree at
 * MAX_SELECTOR_SCOPES. (That cap is a tree-SIZE bound for exactly this reason:
 * a depth bound alone would admit 4^depth loose leaves.)
 *
 * `any` is dropped here: a field-less selector is already what the match engine
 * reads as "every element". So is `index`, which picks among the matches
 * afterwards (see {@link flowSelectorPick}).
 */
function selectorAlternatives(sel: FlowSelector): Selector[] {
  const { loose, any: _any, index: _index, has, within, after, next, ...own } = sel;
  const scopes = { has, within, after, next };
  let alts: Selector[] =
    loose && own.text !== undefined ? [{ identifier: own.text }, { text: own.text }] : [own];
  for (const relation of SELECTOR_RELATIONS) {
    const scope = scopes[relation];
    if (scope === undefined) continue;
    const scopeAlts = selectorAlternatives(scope);
    alts = alts.flatMap((o) => scopeAlts.map((s) => ({ ...o, [relation]: s })));
  }
  return alts;
}

/**
 * The tree as the conditions (`await`, `assert`, `when:`) and `scroll-to`'s
 * target check read it: without the on-screen keyboard. A key that says
 * "done" would keep `visible` true and `hidden` false after the app's "Done"
 * left, and stop a scroll before its target showed. Actions still target keys
 * (see {@link flowSelectorToNode}). A flow tree is flat, leaves under one root,
 * so dropping the root's keyboard children drops every key.
 */
function withoutKeyboard(tree: DescribeNode): DescribeNode {
  if (!tree.children.some((n) => n.keyboard === true)) return tree;
  return { ...tree, children: tree.children.filter((n) => n.keyboard !== true) };
}

/**
 * The tree without the elements of notification banners, for `scroll-to`'s
 * target check: no scroll brings a banner into view, and a banner that shows
 * the target's text would end the scroll before the target shows.
 */
function withoutBanners(tree: DescribeNode): DescribeNode {
  if (!tree.children.some((n) => n.banner === true)) return tree;
  return { ...tree, children: tree.children.filter((n) => n.banner !== true) };
}

/**
 * Resolve a selector's matches honoring the bare-string `loose` fallback, for
 * the conditions: on the tree {@link withoutKeyboard}, so a lookup that finds
 * only a key finds nothing and the next one runs. A pass wins outright only
 * when it has a *visible* match — the criterion {@link flowSelectorToNode}
 * falls through on too, so `await`/`assert` and `tap`/`type` resolve a bare
 * string to the same app element. An all-zero-area pass is kept only as a last
 * resort, so `exists` still sees those nodes without blocking the text pass
 * from finding the visible element. A pass whose on-screen matches Android
 * reports as hidden comes before that, and after a pass with a shown match.
 */
function flowFindAll(
  tree: DescribeNode,
  sel: FlowSelector,
  matchFieldValues = false
): DescribeNode[] {
  const app = withoutKeyboard(tree);
  // An index names one element: the condition judges that one alone.
  if (sel.index !== undefined) {
    const node = flowSelectorPick(app, sel, matchFieldValues)?.node;
    return node ? [node] : [];
  }
  let hidden: DescribeNode[] | undefined;
  let fallback: DescribeNode[] = [];
  for (const s of selectorAlternatives(sel)) {
    const matches = findAll(app, s, matchFieldValues);
    if (matches.some(isShown)) return matches;
    if (!hidden && matches.some(isVisible)) hidden = matches;
    if (fallback.length === 0) fallback = matches;
  }
  return hidden ?? fallback;
}

/**
 * Identifier-first-then-text resolution of a (possibly loose) selector to the
 * element an action targets ({@link selectorToNode}). A lookup whose pick is a
 * key of the on-screen keyboard does not end the search: a later one may find
 * an app element, which wins (a bare `tap: Delete` means the app's "Delete",
 * not the iOS delete key with the id "delete"). Nor does a pick that Android
 * reports as hidden: a later lookup's shown element wins, as in
 * {@link flowFindAll}. Nor does a pick that something covers: a later lookup's
 * free element wins, and the covered one beats a hidden one. Nor does an
 * element of a notification banner: an app element that a banner covers waits
 * for it to go. The first banner element picked, then the first key, is the
 * target only when no lookup picks an app element.
 * `matchFieldValues`: a `type` step's `into`, which may name a text field by
 * the text it holds (see `findAll`).
 */
function flowSelectorToNode(
  tree: DescribeNode,
  sel: FlowSelector,
  matchFieldValues = false,
  soleMatch = false
): DescribeNode | undefined {
  return flowSelectorPick(tree, sel, matchFieldValues, soleMatch)?.node;
}

/**
 * {@link flowSelectorToNode}'s pick, with the strict selector alternative that
 * gave it. With `index`, the element of the place at that position
 * ({@link indexPlaces}), and none past the end. `soleMatch`: while recording
 * an action, a selector with `index` that the selector without it names alone
 * takes what it takes without the index, whatever the number: the step is
 * saved without it (see {@link SelectorResolution.indexNotNeeded}).
 */
function flowSelectorPick(
  tree: DescribeNode,
  sel: FlowSelector,
  matchFieldValues = false,
  soleMatch = false
): SelectorPick | undefined {
  return indexedPick(tree, sel, matchFieldValues, soleMatch).pick;
}

/**
 * {@link flowSelectorPick}, with `count`: how many matches a selector's
 * `index` counts among, 0 without an index or a match.
 */
function indexedPick(
  tree: DescribeNode,
  sel: FlowSelector,
  matchFieldValues = false,
  soleMatch = false
): { pick?: SelectorPick; count: number } {
  const pick = lookupPick(tree, sel, matchFieldValues);
  if (pick === undefined || sel.index === undefined) return { pick, count: 0 };
  const places = indexPlaces(tree, pick.alt, pick.node, matchFieldValues, pick.passed);
  if (soleMatch && places.length === 1 && places[0]!.matches.length === 1) {
    return { pick: { ...pick, sole: true }, count: 1 };
  }
  const place = places[sel.index];
  return {
    pick: place && {
      ...pick,
      node: place.node,
      ...(place.coverDecides ? { place: place.matches } : {}),
    },
    count: places.length,
  };
}

/**
 * Why a selector's `index` names no element: the list it counts is shorter.
 * `cut`: the tree was cut at a size limit, so more can match past the cut.
 */
function indexMissReason(sel: FlowSelector, count: number, cut = false): string {
  const { index, ...rest } = sel;
  const matches = count === 1 ? "one element" : `${count} elements`;
  const before = cut ? " before the cut" : "";
  return `${describeSelector(rest)} matches ${matches}${before}, so index ${index} names none`;
}

/**
 * The matches that make a recorded action name several elements when there
 * are more than one. Without `index`: those the selector names as well as its
 * pick ({@link countedMatches}). With `index`: those of the place it names,
 * which no number tells apart ({@link SelectorPick.place}).
 */
function severalMatches(pick: SelectorPick, sel: FlowSelector): DescribeNode[] {
  if (sel.index !== undefined) return pick.place ?? [];
  return countedMatches(pick.tree, pick.alt, pick.node, pick.matchFieldValues, pick.passed);
}

/** The pick of {@link flowSelectorPick} before an `index` applies. */
function lookupPick(
  tree: DescribeNode,
  sel: FlowSelector,
  matchFieldValues: boolean
): SelectorPick | undefined {
  let key: SelectorPick | undefined;
  let banner: SelectorPick | undefined;
  let hidden: SelectorPick | undefined;
  let covered: SelectorPick | undefined;
  // The covered and hidden picks, in lookup order.
  const blocked: SelectorPick[] = [];
  const withPassed = (pick: SelectorPick): SelectorPick => ({
    ...pick,
    passed: blocked.filter((p) => p !== pick).map(({ node, alt }) => ({ node, selector: alt })),
  });
  for (const alt of selectorAlternatives(sel)) {
    const node = selectorToNode(tree, alt, matchFieldValues);
    const pick = node && { node, alt, tree, matchFieldValues, passed: [] };
    if (pick === undefined) continue;
    if (pick.node.keyboard === true) {
      key ??= pick;
      continue;
    }
    if (pick.node.banner === true) {
      banner ??= pick;
      continue;
    }
    if (pick.node.hidden !== true && pick.node.coveredBy === undefined) return withPassed(pick);
    blocked.push(pick);
    if (pick.node.hidden === true) hidden ??= pick;
    else covered ??= pick;
  }
  const pick = covered ?? hidden ?? banner ?? key;
  return pick && withPassed(pick);
}

/** A selector's pick: the node, the strict alternative that gave it, and the tree it was found in. */
interface SelectorPick {
  node: DescribeNode;
  alt: Selector;
  tree: DescribeNode;
  matchFieldValues: boolean;
  /**
   * The covered or hidden picks of a bare string's other lookups, passed over
   * for this one. Once its cover goes, such a pick takes the action instead.
   */
  passed: { node: DescribeNode; selector: Selector }[];
  /** The selector has an `index` and matched one element, which `soleMatch` took. */
  sole?: true;
  /**
   * With `index`: the matches of the place it names when a cover or a hidden
   * state decides which of them takes the action (see {@link indexPlaces}).
   */
  place?: DescribeNode[];
}

/**
 * A condition that found no shown element before a cut: a `hidden` that passes, a
 * `when:` guard that is not met. The texts name the cause, not the limits:
 * the iOS ones live in the accessibility service and can change.
 */
function cutAbsenceWarning(sel: FlowSelector, indexCount = 0): string {
  // An index past the end of the matches before the cut: more can match past it.
  const found =
    indexCount > 0
      ? indexMissReason(sel, indexCount, true)
      : `no element shown before the cut matched ${describeSelector(sel)}`;
  return (
    `${TREE_CUT}, and ${found}. An element past the cut is not in the tree, so this result ` +
    `does not prove that the element is absent.`
  );
}

/** A `text` check whose result rests on the text of a container the cut left short. */
function cutContainerWarning(sel: FlowSelector): string {
  return `${TREE_CUT}, so the text of ${describeSelector(sel)} holds only the elements before the cut.`;
}

/** A miss on a cut tree: `missed` is the miss text with no scroll hint. */
function cutMissReason(missed: string): string {
  return (
    `${missed}: the UI tree was cut at a size limit, and an element past the cut is not in the ` +
    `tree. Reduce what the screen shows before this step (for example, close a long list or web ` +
    `page).`
  );
}

const CUT_SCROLL_END =
  ". The UI tree was cut at a size limit, so the end of the scroll is not certain.";

/**
 * On a cut tree, the warning for an action whose target's text matched only a
 * part of the picked node's label or value: an exact match can be past the
 * cut. Only the text fields of the alternative that gave the node count
 * ({@link matchesWholeText}), so a selector with no text gets none. The same
 * for a scope of the selector (`has`, `within`, `after`, `next`) that found the node
 * only through such a part match ({@link partScopeAnchor}).
 */
function partMatchWarning(
  env: ActionEnv,
  data: DescribeTreeData,
  sel: FlowSelector,
  pick: SelectorPick | undefined
): string | undefined {
  if (!data.truncated || pick === undefined) return undefined;
  const { node, alt } = pick;
  const advice = `An exact match can be past the cut. Use the full text or the id.`;
  if ((alt.text !== undefined || alt.textMatches !== undefined) && !matchesWholeText(node, alt)) {
    const text = quotedText(data, env.device.id, node, matchedField(alt));
    return `${TREE_CUT}, and ${describeSelector(sel)} matched only a part of the text "${text}". ${advice}`;
  }
  const part = partScopeAnchor(pick.tree, alt, node, pick.matchFieldValues);
  if (part === undefined) return undefined;
  const scope = `the ${part.relation} scope ${describeSelector(part.scope)}`;
  const text =
    part.anchor === undefined
      ? "a text"
      : `the text "${quotedText(data, env.device.id, part.anchor, matchedField(part.scope))}"`;
  return `${TREE_CUT}, and ${scope} matched only a part of ${text}. ${advice}`;
}

/** The field a selector's text matched in, label first as matching tries it. */
function matchedField(sel: Selector): (n: DescribeNode) => string {
  const textOnly: Selector = {
    text: sel.text,
    textMatches: sel.textMatches,
    textEquals: sel.textEquals,
  };
  return (n) =>
    n.label !== undefined && matchNode({ ...n, value: undefined }, textOnly)
      ? n.label
      : (n.value ?? n.label ?? "");
}

/**
 * While recording a `visible` or `exists` condition: the whole text, quoted as
 * a reason quotes it, of `node` (the match the answer names), when the
 * selector's plain `text` named only a part of it ("Follow" in "Following")
 * and no match the condition reads holds the text whole. `visible` reads the
 * shown matches, `exists` every match. A loose bare string that the condition
 * reads as an id holds it whole. So does a text that differs only by spaces
 * around it: `equals` does not trim, so its advice would fail. Undefined for
 * an exact or a regex text, and for a selector with no text: the substring
 * check is the one that passes on a longer text.
 */
function partTextOf(
  env: ActionEnv,
  data: DescribeTreeData,
  sel: FlowSelector,
  condition: WaitCondition,
  matches: DescribeNode[],
  node: DescribeNode | undefined
): string | undefined {
  const text = sel.text;
  if (!env.recording || text === undefined || node === undefined) return undefined;
  if (condition !== "visible" && condition !== "exists") return undefined;
  const reads = (n: DescribeNode): boolean => condition === "exists" || isShown(n);
  const read = matches.filter(reads);
  const textOnly: Selector = { text };
  const trimmedText: Selector = { text: text.trim() };
  const whole = (n: DescribeNode): boolean => {
    const own = conditionFields(n);
    const trimmed = { ...own, label: own.label?.trim(), value: own.value?.trim() };
    return matchesWholeText(own, textOnly) || matchesWholeText(trimmed, trimmedText);
  };
  if (read.some(whole)) return undefined;
  // A bare string's text lookup wins only when its id lookup shows nothing,
  // so `matches` can leave out an id match that `exists` still reads.
  if (sel.loose === true) {
    const app = withoutKeyboard(data.tree);
    const byId = selectorAlternatives(sel).filter((s) => s.text === undefined);
    if (byId.some((s) => findAll(app, s).some(reads))) return undefined;
  }
  return quotedText(data, env.device.id, node, matchedField({ text }));
}

/**
 * The fields a condition reads: a text field's typed value is no text a
 * selector matches (see `resolveSelector`), so it holds no text whole either.
 */
function conditionFields(n: DescribeNode): DescribeNode {
  return n.typedValue === true ? { ...n, value: undefined } : n;
}

/**
 * The run's outage verdict, if one was proven against the device in hand: a
 * verdict about a device the run has left says nothing about this one.
 */
function provenTreeOutage(env: ActionEnv): Error | undefined {
  const proven = env.treeOutage?.proven;
  return proven && proven.deviceId === env.device.id ? proven.error : undefined;
}

/**
 * Every tree read a directive makes, so a read that comes back clears
 * {@link ActionEnv.treeOutage} whichever directive asked for it. `await`/
 * `assert`, `idle`'s read and the rotate aspect read never settle, so a clear
 * living in {@link settleTree} alone would let a run read the tree successfully
 * over and over and still have every later coordinate gesture skip its settle
 * on the strength of one old failure.
 *
 * The `type` focus wait routes here for uniformity but can never be the read
 * that clears a verdict: it runs only after {@link waitForFrame} resolved a
 * frame, and the settle that took already cleared it.
 */
function readFlowTree(env: ActionEnv): Promise<DescribeTreeData> {
  return fetchFlowTree(env.registry, env.device, env.treeTarget).then(
    (data) => {
      if (env.treeOutage) env.treeOutage.proven = undefined;
      if (env.lastRead) {
        env.lastRead.tree = data.tree;
        env.lastRead.cover = data.cover;
        env.lastRead.truncated = data.truncated === true;
      }
      return data;
    },
    (err: unknown) => {
      if (env.lastRead) {
        env.lastRead.tree = undefined;
        env.lastRead.truncated = undefined;
      }
      throw err;
    }
  );
}

/**
 * Re-read the describe tree until two consecutive reads are identical — the UI
 * has settled (a scroll's fling has stopped, an animation finished). Returns the
 * read of the stable tree, of the last tree read on timeout (best effort), or
 * undefined if the run was aborted. The read carries its own `truncated`: on a
 * timeout it can be older than {@link ActionEnv.lastRead}. Resolving a frame
 * from a settled tree is what keeps a tap from landing mid-deceleration (where
 * a scroll view swallows it) or acting on a frame that has already moved.
 *
 * On an iOS simulator a stable tree is not enough: while UIKit presents or
 * dismisses a controller, the tree already holds the final frames and the
 * app drops every touch. The same holds for a point the step will press
 * (`presses`, read off the stable tree) while an animation there makes UIKit
 * drop the touch or send it to another view: the tree already reports the
 * state the animation ends in. So once two reads match, the app is asked
 * whether it would drop a touch ({@link iosTouchesDropped}), and while it would the
 * settle keeps reading, every {@link HOLD_POLL_MS}, until the deadline, after
 * which the press goes out as it would have without the check.
 *
 * Throws when EVERY read attempt failed: that is a tree-source outage
 * (`fetchFlowTree` refuses to degrade to a trimmed tree), not a mid-animation
 * blip, and swallowing it would convert the outage into a misleading "element
 * not found" downstream. The throw lands in the step's structured report via
 * `execLeafStep`'s catch.
 *
 * "Every attempt" is at least {@link SETTLE_MIN_READS} of them: the deadline
 * bounds the polling, never the number of reads taken, so a read slow enough to
 * outlast the window on its own is retried rather than treated as the whole
 * evidence. The price lands on the best-effort return, which can then be a tree
 * a whole read older than the bare deadline would have handed back — including
 * to `snapshot: { cropOn }` through {@link waitForFrame}, where it widens the
 * gap between the read the crop rectangle comes from and the capture.
 *
 * `skipProvenOutage` rethrows {@link ActionEnv.treeOutage} instead of buying
 * that whole settle again. Not a shorter budget: a threshold low enough to
 * spare a source serving no tree at all would also abandon the mid-navigation
 * blip the retry above exists for. The memo is a prediction — one settle mints
 * it and nothing re-tests it — so being wrong costs a settle, not a step:
 * {@link settleForGesture} swallows the throw and warns every gesture it spares.
 */
export async function settleTree(
  env: ActionEnv,
  opts: {
    skipProvenOutage?: boolean;
    presses?: (data: DescribeTreeData) => readonly Press[];
  } = {}
): Promise<DescribeTreeData | undefined> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let prevFp: string | undefined;
  let prevRead: DescribeTreeData | undefined;
  let lastError: Error | undefined;
  let reads = 0;
  for (;;) {
    if (env.signal?.aborted) return undefined;
    // Inside the loop so the abort above still wins, but only ever true on the
    // first pass: the memo is written by the throw below, which leaves the loop.
    const proven = provenTreeOutage(env);
    if (opts.skipProvenOutage && proven) throw proven;
    // The signal bounds the wait; nothing else does. A budget of what is left
    // of the window would fail the slow cold start #778 raised
    // `ViewHierarchy.getFullHierarchy` to a 15s RPC tier to ride out.
    const read = await settleWithin(readFlowTree(env), undefined, env.signal);
    let data: DescribeTreeData | undefined;
    if (read.type === "value") {
      data = read.value;
    } else if (read.type === "error") {
      // transient describe failure mid-navigation — retry until the deadline
      lastError = read.cause;
    }
    reads += 1;
    // The abort can land while the read above is in flight. Without this
    // re-check the returns below would hand the caller a tree to act on, and a
    // gesture would still be dispatched after cancellation with the step
    // recorded as a pass instead of the uniform aborted skip.
    if (env.signal?.aborted) return undefined;
    let dropping = false;
    if (data !== undefined) {
      const fp = treeFingerprint(data.tree);
      if (prevFp !== undefined && fp === prevFp) {
        // An iOS app presenting or dismissing a controller, or animating at
        // a point the step presses, drops or misroutes a touch, and its tree
        // already holds the final frames. Asked only once the tree stopped
        // changing, so a still screen pays one call per settle. Raced against
        // the signal like the read, so a wedged app cannot hold a cancelled
        // run for the call's 1 s timeout.
        const check = await settleWithin(
          iosTouchesDropped(env.registry, env.device, data, opts.presses?.(data)),
          undefined,
          env.signal
        );
        if (env.signal?.aborted) return undefined;
        dropping = check.type === "value" && check.value;
        if (!dropping) return data;
      }
      prevFp = fp;
      prevRead = data;
    }
    if (Date.now() >= deadline) {
      // Owed another attempt: retry back-to-back rather than sleeping out a
      // poll interval the window no longer has (`waitForCondition`'s final
      // poll does the same). Bounded — `reads` rises on every pass.
      if (reads < SETTLE_MIN_READS) continue;
      if (prevRead === undefined && lastError !== undefined) {
        if (env.treeOutage) env.treeOutage.proven = { deviceId: env.device.id, error: lastError };
        throw lastError;
      }
      return prevRead;
    }
    const pollMs = dropping ? HOLD_POLL_MS : SETTLE_POLL_MS;
    if (!(await sleepOrAbort(pollMs, env.signal))) return undefined;
  }
}

/**
 * A gesture that presses an element at the centre of its frame, named as a
 * refusal names what was not sent: `type` taps its field first, a swipe puts
 * the finger down on its `from` end.
 */
type TouchGesture = "tap" | "long-press" | "text" | "swipe" | "pinch" | "rotate";

/**
 * Why a gesture must not press an element at its centre: what covers it there
 * (`coveredBy`, the keyboard included), or, on Chromium, that it is a disabled
 * form control, which the browser sends no click. Elsewhere `disabled` comes
 * from accessibility data, which an app can set on a control that still acts.
 * `no-library`: on an iOS simulator, the read could not ask the app's library
 * what covers the element (`DescribeTreeData.hitCheckMissing`), so a press
 * there may not reach it; `state` is the remedy measured when the wait ended.
 * Not for a key of the keyboard or an element of a notification banner, which
 * the library does not judge, nor for a connected library whose call failed:
 * as before it answered at all, a missed cover only means the next read asks
 * again.
 */
type TouchBlock =
  | { kind: "covered"; by: string; name: string }
  | { kind: "disabled" }
  | { kind: "no-library"; missing: HitCheckMissing; state?: string };

function touchBlock(
  env: ActionEnv,
  data: DescribeTreeData,
  node: DescribeNode
): TouchBlock | undefined {
  if (node.coveredBy !== undefined) {
    return { kind: "covered", by: node.coveredBy, name: quotedCover(data, env.device.id, node) };
  }
  if (node.disabled === true && node.ariaDisabled !== true && env.device.platform === "chromium") {
    return { kind: "disabled" };
  }
  const missing = data.hitCheckMissing;
  if (missing && missing.cause !== "no-answer" && node.keyboard !== true && node.banner !== true) {
    return { kind: "no-library", missing };
  }
  return undefined;
}

/**
 * Measure the app once when a wait for its library ends with it not
 * connected: "connected" when the dial landed meanwhile (read once more),
 * else the record with the cause and the remedy found now. Undefined when the
 * run was cancelled.
 */
async function measureLibrary(
  env: ActionEnv,
  missing: HitCheckMissing
): Promise<"connected" | { missing: HitCheckMissing; state?: string } | undefined> {
  const measured = await settleWithin(
    measureMissingLibrary(env.registry, env.device, missing.bundleId),
    undefined,
    env.signal
  );
  if (measured.type !== "value") return undefined;
  const m = measured.value;
  if (m === "connected") return "connected";
  return "cause" in m
    ? { missing: { ...missing, cause: m.cause } }
    : // The service may have started since the read said it did not run.
      {
        missing: { ...missing, cause: "not-connected" },
        state: libraryRemedy(missing.bundleId, m.state),
      };
}

/**
 * What to do about the measured state, said for an e2e test: its steps, not
 * the tools `buildAppStateMessage` names for an agent driving the device. Never
 * coordinates, which skip the check this error is about.
 */
function libraryRemedy(app: string, state: Exclude<NativeDevtoolsAppState, "connected">): string {
  const relaunch = `Start the e2e test with \`launch: ${app}\`, then run it again.`;
  switch (state) {
    case "stale_process":
      return (
        `The running ${app} process was started before this tool-server put the library in ` +
        `place (outside argent, or by another tool-server). ${relaunch}`
      );
    case "not_running":
      return `${app} is not running. ${relaunch}`;
    case "connecting":
      return `${app} started moments ago, and its library is still connecting. Run the e2e test again.`;
    case "unregistered":
      return (
        `${app} loaded the library, which never connected to this tool-server. Another ` +
        `tool-server may hold this simulator. Stop it, run \`argent server stop\`, then run the ` +
        `e2e test again. If the error stays, the library cannot connect from this app.`
      );
    case "indeterminate":
      return (
        `The process of ${app} could not be inspected. ${relaunch} If the error stays, run ` +
        `\`argent server stop\`, then run the e2e test again.`
      );
    case "provider_attached":
      return buildAppStateMessage(app, state);
  }
}

/**
 * Why a step that needs the app's library to tell what covers its target
 * ended without it. `cannot` says what the runner could not do, from "so".
 */
function missingLibraryReason(missing: HitCheckMissing, cannot: string, state?: string): string {
  const app = missing.bundleId;
  switch (missing.cause) {
    case "no-service":
      return (
        `the Argent library in ${app} is not connected: the native devtools service of this ` +
        `tool-server is not running for this simulator, ${cannot}. Start the e2e test with ` +
        `\`launch: ${app}\`, then run it again.`
      );
    case "too-old":
      return (
        `the Argent library in ${app} is too old for e2e tests (${missing.error}), ${cannot}. ` +
        `Relaunch the app with a \`launch: ${app}\` step. If the error stays, update argent ` +
        `(the \`update-argent\` tool or \`npm i -g @swmansion/argent@latest\`), run ` +
        `\`argent server stop\`, then run the e2e test again.`
      );
    case "not-connected":
      return `the Argent library in ${app} is not connected, ${cannot}.${state ? ` ${state}` : ""}`;
    case "no-answer":
      return (
        `the Argent library in ${app} did not answer the runner's reads in time, ${cannot}. ` +
        `The app may be busy. Run the e2e test again.`
      );
  }
}

/**
 * Poll until EVERY given selector matches on ONE settled tree, returning the
 * frames positionally (an undefined slot stays undefined, and a set holding no
 * selector reads no tree at all). Two sequential waits would instead read
 * whichever end goes first from a tree older than the other end's wait. One
 * deadline covers the whole set. Returns "aborted" when the run was cancelled,
 * or the first still-unresolved selector in argument order once the deadline
 * passes — the two must stay distinguishable, or a cancelled step reads as a
 * genuine "element not found".
 *
 * A selector given a gesture in `touched` is one the action presses at the
 * centre of its element. While its match is blocked there ({@link touchBlock}:
 * a cover, the keyboard included, a disabled Chromium control, or an app's
 * library that is not connected, not running or too old), the press would not
 * reach it, so the selector stays unresolved, and the timeout result carries
 * the block. While the library is not connected or the service not running,
 * the deadline is the connect budget; a library too old to answer ends the
 * wait at once. The step waits for the block to go and never takes another
 * match in its place. A selector with no match at all is the miss
 * reported before a blocked one. While recording
 * ({@link ActionEnv.recording}), a selector given a gesture that names several
 * elements fails at once, on the first tree where every selector resolves and
 * nothing blocks.
 *
 * Each settle holds the centers of the touched selectors' matches, and
 * `press`, a point the step presses that no selector names, while the app
 * would drop a touch there (see {@link settleTree}).
 *
 * `warning`: on a cut tree, a target whose text matched only a part of its
 * element (see {@link partMatchWarning}). `truncated` on a miss: the source cut
 * the last tree the miss was judged on.
 */
async function waitForFrames(
  env: ActionEnv,
  selectors: readonly (FlowSelector | undefined)[],
  matchFieldValues = false,
  touched: readonly (TouchGesture | undefined)[] = [],
  press?: { x: number; y: number }
): Promise<{ frames: (DescribeFrame | undefined)[]; warning?: string } | "aborted" | FramesMiss> {
  const pending = selectors.flatMap((selector, i) => (selector ? [{ i, selector }] : []));
  if (pending.length === 0) return { frames: selectors.map(() => undefined) };
  const started = Date.now();
  const deadline = started + DEFAULT_ACTION_TIMEOUT_MS;
  // While the app's library is not connected, the wait runs to the connect
  // budget: the library dials seconds after the app shows.
  let waitUntil = deadline;
  let measured = false;
  let unresolved = pending[0].selector;
  let blocked: FramesMiss["blocked"];
  let truncated: boolean | undefined;
  let noLibrary: HitCheckMissing | undefined;
  // How many matches the index of the unresolved selector counts among, when it names none.
  let indexCount: number | undefined;
  // While recording, the element a selector with `index` presses is the one it
  // matches when it matches one.
  const soleMatch = (i: number): boolean => env.recording === true && touched[i] !== undefined;
  // Where the step presses on a read, with the element it means to press.
  const presses = (data: DescribeTreeData): Press[] => [
    ...pending.flatMap(({ i, selector }) => {
      if (touched[i] === undefined) return [];
      const node = flowSelectorPick(data.tree, selector, matchFieldValues, soleMatch(i))?.node;
      if (!node?.frame) return [];
      return [
        {
          ...getDescribeTapPoint(node.frame),
          ...(node.identifier ? { identifier: node.identifier } : {}),
          ...(node.label ? { label: node.label } : {}),
        },
      ];
    }),
    ...(press ? [press] : []),
  ];
  for (;;) {
    if (env.signal?.aborted) return "aborted";
    const settled = await settleTree(env, { presses });
    if (settled) {
      const tree = settled.tree;
      truncated = settled.truncated === true;
      noLibrary = settled.hitCheckMissing;
      const indexed = selectors.map((s, i) =>
        s ? indexedPick(tree, s, matchFieldValues, soleMatch(i)) : undefined
      );
      const picks = indexed.map((p) => p?.pick);
      const nodes = picks.map((pick) => pick?.node);
      for (const { i, selector } of pending) {
        env.onResolve?.({
          selector,
          data: settled,
          node: nodes[i],
          ...(picks[i]?.sole ? { indexNotNeeded: true } : {}),
        });
      }
      const blockOf = (i: number): TouchBlock | undefined => {
        const node = nodes[i];
        return touched[i] !== undefined && node !== undefined
          ? touchBlock(env, settled, node)
          : undefined;
      };
      const missing =
        pending.find(({ i }) => nodes[i] === undefined) ??
        pending.find(({ i }) => blockOf(i) !== undefined);
      if (!missing) {
        for (const { i, selector } of pending) {
          const pick = picks[i];
          if (!soleMatch(i) || pick === undefined) continue;
          const matches = severalMatches(pick, selector);
          if (matches.length > 1) {
            return {
              unresolved: selector,
              ambiguous: { gesture: touched[i]!, data: settled, matches, pick },
            };
          }
        }
        const parts = pending.map(({ i, selector }) =>
          partMatchWarning(env, settled, selector, picks[i])
        );
        return { frames: nodes.map((node) => node?.frame), ...warnedBy(...new Set(parts)) };
      }
      unresolved = missing.selector;
      indexCount =
        unresolved.index !== undefined && nodes[missing.i] === undefined
          ? indexed[missing.i]?.count || undefined
          : undefined;
      const block = blockOf(missing.i);
      blocked = block && { gesture: touched[missing.i]!, block };
      if (block?.kind === "no-library") {
        // No wait updates a library. A service can still start: a fresh
        // tool-server answers before its simulator watcher creates one.
        if (block.missing.cause === "too-old") {
          return { unresolved, blocked, truncated, noLibrary, indexCount };
        }
        waitUntil = started + NATIVE_DEVTOOLS_CONNECT_BUDGET_MS;
      } else {
        waitUntil = deadline;
      }
    } else if (env.signal?.aborted) {
      return "aborted"; // settleTree bailed on the abort, not on a blank read
    }
    if (Date.now() >= waitUntil) {
      if (blocked?.block.kind === "no-library" && !measured) {
        measured = true;
        const m = await measureLibrary(env, blocked.block.missing);
        if (m === undefined) return "aborted";
        if (m === "connected") continue;
        blocked = { ...blocked, block: { kind: "no-library", ...m } };
      }
      return { unresolved, blocked, truncated, noLibrary, indexCount };
    }
    const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(0, waitUntil - Date.now()));
    if (!(await sleepOrAbort(sleepMs, env.signal))) return "aborted";
  }
}

/**
 * Poll until a visible element matches the selector, resolving against a
 * *settled* tree each round so the returned frame is stable. Returns the frame,
 * undefined once the deadline passes, or "aborted" when the run was cancelled —
 * the two misses must stay distinguishable, or a cancelled `tap`/`type` would
 * be reported as a genuine "element not found" failure.
 *
 * Exported for `snapshot: { cropOn }` (flow-visual.ts), which resolves the crop
 * element's frame with the same settle + auto-wait, and carries its warning.
 */
export async function waitForFrame(
  env: ActionEnv,
  selector: FlowSelector,
  matchFieldValues = false
): Promise<{ frame: DescribeFrame; warning?: string } | { fail: DirectiveOutcome }> {
  const frames = await waitForFrames(env, [selector], matchFieldValues);
  if (frames === "aborted") return { fail: ABORTED_OUTCOME };
  if ("frames" in frames) return { frame: frames.frames[0]!, ...warned(frames) };
  return { fail: await targetMissReason(env, frames) };
}

/** What {@link waitForFrames} returns when a selector did not resolve in time, or named several elements while recording. */
interface FramesMiss {
  unresolved: FlowSelector;
  /** The selector matched, and its match was blocked for this gesture. */
  blocked?: { gesture: TouchGesture; block: TouchBlock };
  /** The source cut the last tree the miss was judged on. */
  truncated?: boolean;
  /** The last tree the miss was judged on was read without the app's library. */
  noLibrary?: HitCheckMissing;
  /** While recording: the selector named several elements on `data` (see {@link countedMatches}). */
  ambiguous?: {
    gesture: TouchGesture;
    data: DescribeTreeData;
    matches: DescribeNode[];
    pick: SelectorPick;
  };
  /** The selector's `index` names none of this many matches. */
  indexCount?: number;
}

/**
 * {@link waitForFrame} for the element `gesture` presses at its centre (a tap,
 * a long-press, the focus tap of `type`, a pinch or rotate): a blocked match
 * does not resolve (see {@link waitForFrames}). Returns the frame or the step's
 * failure.
 */
async function waitForTouchFrame(
  env: ActionEnv,
  selector: FlowSelector,
  gesture: TouchGesture,
  matchFieldValues = false
): Promise<{ frame: DescribeFrame; warning?: string } | { fail: DirectiveOutcome }> {
  const frames = await waitForFrames(env, [selector], matchFieldValues, [gesture]);
  if (frames === "aborted") return { fail: ABORTED_OUTCOME };
  if ("frames" in frames) return { frame: frames.frames[0]!, ...warned(frames) };
  return { fail: await targetMissReason(env, frames) };
}

function framesOverlap(a: DescribeFrame, b: DescribeFrame): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/**
 * Is this node a scroll container? Android's uiautomator dump flags one directly
 * (`scrollable`); the iOS full-hierarchy adapter carries no such flag but maps
 * UIScrollView/UITableView/UICollectionView class names to the AXScrollArea
 * role, which the role test catches. The Chromium DOM walker sets `scrollable`
 * on overflow scrollers too, but the flow adapter (`projectChromiumNode`) only
 * emits leaves that are otherwise addressable — an ANONYMOUS overflow scroller
 * never reaches the flow tree, and the caller falls back to the whole screen.
 */
function isScrollContainer(node: DescribeNode): boolean {
  return node.scrollable === true || /scroll/i.test(node.role);
}

/**
 * Frames of every visible scroll container whose frame contains the swipe
 * anchor. The OS routes a scroll gesture to a scroller hit-tested at the anchor,
 * so the container that will actually move is among these. ALL of them are
 * returned rather than just the innermost: the innermost may not scroll along
 * the requested axis at all (a horizontal carousel under a vertical swipe hands
 * the gesture to an ancestor), and an end-of-scroll fingerprint scoped to it
 * alone would misread the outer scroller's real progress as "stuck". Empty when
 * the tree surfaces no scroll container at the anchor.
 */
function anchorScrollFrames(tree: DescribeNode, anchor: { x: number; y: number }): DescribeFrame[] {
  const frames: DescribeFrame[] = [];
  const walk = (node: DescribeNode): void => {
    if (
      isScrollContainer(node) &&
      isVisible(node) &&
      frameContains(node.frame, anchor.x, anchor.y)
    ) {
      frames.push(node.frame);
    }
    for (const child of node.children) walk(child);
  };
  walk(tree);
  return frames;
}

const SKIPPED_CONTENT =
  "; a swipe carried the list past content that scroll-to could not read, so the element may be " +
  "there";

const OPPOSITE: Record<ScrollDirection, ScrollDirection> = {
  down: "up",
  up: "down",
  right: "left",
  left: "right",
};

// The end of a scroll where neither start point moved anything: a swipe that
// another view took looks the same, so say what to try.
const NO_SWIPE_MOVED =
  " (no swipe from 2 start points moved the content; if it can still scroll, set from: to an " +
  "element or a point on it)";

// Where a `scroll-to` increment may go down, as fractions of its region. The
// center comes first, so a screen with no nested scroller scrolls as
// before; along the axis, the side with room for a longer travel comes first.
const START_ACROSS = [0.5, 0.15, 0.85];
const START_ALONG_TRAILING = [0.5, 0.75, 0.25];
const START_ALONG_LEADING = [0.5, 0.25, 0.75];
const START_GRID_OFF_MOVER = 100;

/**
 * Points where a scroll increment toward `direction` may go down in `region`,
 * best first: a grid on `region`, the center first. The scroller to move is
 * the `within` container (then `region` is its frame), else the largest
 * scroller under the center of `region` that is not a strip thin along the
 * axis and longer across it. A point does worse for each scroller
 * under it that is at most half as long along the axis as that one (a nested
 * list or a carousel, which can take the swipe), worse still off the scroller
 * to move, and worst on the keyboard. With no such scroller under the
 * center, the center stays first, and the points on the largest such scroller
 * in `region` come next, judged against that one. Equal points keep the grid order. A center on the keyboard stays
 * first: the step refuses to swipe there. Each point is judged where the
 * swipe really starts, after `fit`.
 */
function scrollStartCandidates(
  tree: DescribeNode,
  region: DescribeFrame,
  direction: ScrollDirection,
  within: boolean,
  fit: (p: { x: number; y: number }) => { x: number; y: number }
): StartCandidate[] {
  const vertical = direction === "up" || direction === "down";
  const along = (f: DescribeFrame): number => (vertical ? f.height : f.width);
  const scrollers: DescribeFrame[] = [];
  const walk = (node: DescribeNode): void => {
    if (isScrollContainer(node) && isVisible(node)) scrollers.push(node.frame);
    node.children.forEach(walk);
  };
  walk(tree);
  const center = fit(getDescribeTapPoint(region));
  if (keyboardDrawsAt(tree, center)) return [{ p: center, score: Infinity, blocked: true }];
  const largest = (frames: DescribeFrame[]): DescribeFrame | undefined =>
    frames.reduce<DescribeFrame | undefined>(
      (a, f) => (!a || frameArea(f) > frameArea(a) ? f : a),
      undefined
    );
  const across = (f: DescribeFrame): number => (vertical ? f.width : f.height);
  // A strip thin along the axis and longer across it (a tab strip, a
  // carousel) scrolls the other way: it is not the list to move.
  const carries = (f: DescribeFrame): boolean =>
    along(f) >= along(region) / 4 || across(f) <= along(f);
  const mover = within
    ? region
    : largest(scrollers.filter((f) => carries(f) && frameContains(f, center.x, center.y)));
  const onto = mover ?? largest(scrollers.filter((f) => carries(f) && framesOverlap(f, region)));
  const blockers = onto
    ? scrollers.filter((f) => framesOverlap(f, onto) && along(f) <= along(onto) / 2 + 1e-9)
    : [];
  const alongOrder =
    direction === "down" || direction === "right" ? START_ALONG_TRAILING : START_ALONG_LEADING;
  const points: StartCandidate[] = [];
  for (const a of alongOrder) {
    for (const c of START_ACROSS) {
      const [fx, fy] = vertical ? [c, a] : [a, c];
      const p = fit({ x: region.x + fx * region.width, y: region.y + fy * region.height });
      const keys = keyboardDrawsAt(tree, p);
      const nested = blockers.filter((f) => frameContains(f, p.x, p.y)).length;
      const score = keys
        ? Infinity
        : (onto && !frameContains(onto, p.x, p.y) ? START_GRID_OFF_MOVER : 0) + nested;
      points.push({ p, score, blocked: keys || nested > 0 });
    }
  }
  const first = points[0]!;
  const sorted = points.sort((a, b) => a.score - b.score);
  return mover ? sorted : [first, ...sorted.filter((c) => c !== first)];
}

interface StartCandidate {
  p: { x: number; y: number };
  // Lower is better: see scrollStartCandidates.
  score: number;
  // On a nested scroller or on the keyboard.
  blocked: boolean;
}

function collectFocused(node: DescribeNode, acc: DescribeNode[]): DescribeNode[] {
  if (node.focused) acc.push(node);
  for (const child of node.children) collectFocused(child, acc);
  return acc;
}

/**
 * Poll until an element reporting `focused` overlaps the typed-into element.
 * Overlap, not identity: the selector often matches a testID container while
 * focus is reported by the input inside it. The target's frame is re-resolved
 * each round — keyboard avoidance routinely scrolls the field away from where it
 * was tapped — with `tappedFrame` covering rounds where the selector momentarily
 * doesn't resolve. Best-effort by design: a source that can't report focus
 * returns immediately, and an unconfirmed poll falls through to typing rather
 * than failing the step, since "no focus seen" can also mean the focused view
 * didn't make it into the tree.
 *
 * Returns the element that still held focus elsewhere when the wait timed out,
 * with the tree it was read from; undefined when focus landed, the source
 * cannot tell, no element reported focus, or the run was aborted.
 */
async function waitForFocus(
  env: ActionEnv,
  into: FlowSelector,
  tappedFrame: DescribeFrame
): Promise<{ data: DescribeTreeData; node: DescribeNode } | undefined> {
  const deadline = Date.now() + TYPE_FOCUS_TIMEOUT_MS;
  let elsewhere: { data: DescribeTreeData; node: DescribeNode } | undefined;
  for (;;) {
    if (env.signal?.aborted) return undefined;
    try {
      const data = await readFlowTree(env);
      if (!FOCUS_REPORTING_SOURCES.has(data.source)) return undefined;
      const target =
        flowSelectorToNode(data.tree, into, true, env.recording === true)?.frame ?? tappedFrame;
      const focused = collectFocused(data.tree, []);
      if (focused.some((n) => framesOverlap(n.frame, target))) return undefined;
      elsewhere = focused[0] && { data, node: focused[0] };
    } catch {
      // transient describe failure — retry until the deadline
    }
    if (Date.now() >= deadline) return elsewhere;
    const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
    if (!(await sleepOrAbort(sleepMs, env.signal))) return undefined;
  }
}

/** What a suspected end of a scroll turned out to be: see `stillMoving`. */
type Verdict = "end" | "stuck" | "offers" | "moved" | "unseen";

interface ScrollResolve {
  /** The target's frame once it became visible. */
  frame?: DescribeFrame;
  /** Why the scroll stopped without finding the target. */
  reason?: string;
  /** The run was cancelled mid-scroll. */
  aborted?: boolean;
  /** What the scroll gestures had to say (see {@link toolWarning}). */
  warning?: string;
  /** The runner could not judge the target: report as `error`, not `fail`. */
  error?: true;
}

// gesture-scroll's refusal on a Mac app at a point where nothing scrolls.
const NO_SCROLLABLE_VIEW = /No scrollable view at the point/;

/**
 * How far `frame`'s edge opposite the reveal sits inside `clip`: the most a
 * scroll toward `direction` can move it before that edge is cut.
 */
function leadingRoom(
  frame: DescribeFrame,
  clip: DescribeFrame,
  direction: ScrollDirection
): number {
  switch (direction) {
    case "down":
      return frame.y - clip.y;
    case "up":
      return clip.y + clip.height - (frame.y + frame.height);
    case "right":
      return frame.x - clip.x;
    case "left":
      return clip.x + clip.width - (frame.x + frame.width);
  }
}

/** The part of `frame` inside `clip` along the axis (`vertical` or not); unchanged across it. */
function shownAlong(frame: DescribeFrame, clip: DescribeFrame, vertical: boolean): DescribeFrame {
  if (vertical) {
    const y = Math.max(frame.y, clip.y);
    const end = Math.min(frame.y + frame.height, clip.y + clip.height);
    return { ...frame, y, height: Math.max(0, end - y) };
  }
  const x = Math.max(frame.x, clip.x);
  const end = Math.min(frame.x + frame.width, clip.x + clip.width);
  return { ...frame, x, width: Math.max(0, end - x) };
}

/** Where a scroll increment goes down: `anchor`, else the centre of `region`, on the screen. */
function scrollAnchor(
  region: DescribeFrame,
  anchor?: { x: number; y: number }
): { x: number; y: number } {
  return {
    x: clamp01(anchor ? anchor.x : region.x + region.width / 2),
    y: clamp01(anchor ? anchor.y : region.y + region.height / 2),
  };
}

/** How far one scroll increment toward `direction` in `region` travels, at most `limit`. */
function incrementDistance(
  direction: ScrollDirection,
  region: DescribeFrame,
  limit: number
): number {
  const extent = direction === "up" || direction === "down" ? region.height : region.width;
  return Math.min(limit, SCROLL_INCREMENT, Math.max(MIN_SCROLL_INCREMENT, extent / 2));
}

/**
 * Where a swipe that starts near `at` goes down: on the part of `region` the
 * screen shows, moved along the axis only as far as a travel of
 * MIN_SCROLL_INCREMENT needs to fit there, so the swipe does not land as a tap.
 * The travel past that is cut where the screen ends. A wheel has no travel, so
 * on a pointer desktop it is `at`.
 */
function fittedStart(
  env: ActionEnv,
  direction: ScrollDirection,
  region: DescribeFrame,
  at: { x: number; y: number }
): { x: number; y: number } {
  const p = scrollAnchor(region, at);
  if (isPointerDesktop(env.device)) return p;
  const dist = incrementDistance(direction, region, MIN_SCROLL_INCREMENT);
  // `sign` is where the finger travels: up for `down`, left for `right`.
  const fit = (at: number, start: number, size: number, sign: number): number => {
    const from = Math.max(0, start);
    const to = Math.min(1, start + size);
    // A center the screen's edge clamped starts from the part that shows.
    const v = at > from && at < to ? at : (from + to) / 2;
    const lo = sign < 0 ? from + dist : from;
    const hi = sign < 0 ? to : to - dist;
    return lo > hi ? v : Math.min(hi, Math.max(lo, v));
  };
  return direction === "down" || direction === "up"
    ? { x: p.x, y: fit(p.y, region.y, region.height, direction === "down" ? -1 : 1) }
    : { x: fit(p.x, region.x, region.width, direction === "right" ? -1 : 1), y: p.y };
}

/** Where an increment went down, and how far it travelled. */
interface SentSwipe {
  at: { x: number; y: number };
  travel: number;
}

/** 1 when a scroll toward `direction` goes toward the end of the list, else -1. */
function towardEnd(direction: ScrollDirection): 1 | -1 {
  return direction === "down" || direction === "right" ? 1 : -1;
}

/**
 * Where a swipe back over `swipe` goes down: where that one lifted, kept off
 * the edges of the scrolled window, since a swipe from the edge of the screen
 * belongs to the system.
 */
function backStart(
  { at, travel }: SentSwipe,
  direction: ScrollDirection,
  { frames, vertical }: ScrollWindow
): { x: number; y: number } {
  const window = boundingFrame(frames)!;
  const lifted = (vertical ? at.y : at.x) - travel * towardEnd(direction);
  const start = vertical ? window.y : window.x;
  const size = vertical ? window.height : window.width;
  const along = Math.min(start + size * 0.9, Math.max(start + size * 0.1, lifted));
  return vertical ? { x: at.x, y: along } : { x: along, y: at.y };
}

/**
 * Dispatch one momentum-free scroll increment anchored at `anchor`, else at the
 * center of `region`. The anchor (the touch-down / wheel point) is what selects the scroll
 * container — the OS routes the gesture to the innermost scroller hit-tested
 * there — so anchoring inside a `within` region is how nested scrollers are
 * disambiguated. The travel is half the region along the axis (only the end
 * point is clamped, so the down stays at the anchor and keeps latching to the
 * right container), sized to the clip window rather than the screen so
 * consecutive views of a small container's content still overlap, and at most
 * `limit`. Touch platforms use a `momentum: false` swipe unless `fling`; the pointer
 * desktops (Chromium, macOS) use `gesture-scroll`, whose deltas are the same
 * fractions of the window.
 */
async function scrollIncrement(
  env: ActionEnv,
  direction: ScrollDirection,
  region: DescribeFrame,
  limit = Infinity,
  anchor: { x: number; y: number } | undefined = undefined,
  fling = false
): Promise<string | undefined> {
  const { x: cx, y: cy } = scrollAnchor(region, anchor);
  const dist = incrementDistance(direction, region, limit);

  if (isPointerDesktop(env.device)) {
    // Positive deltaY/deltaX reveals content below / to the right (see gesture-scroll).
    const delta =
      direction === "down"
        ? { deltaY: dist }
        : direction === "up"
          ? { deltaY: -dist }
          : direction === "right"
            ? { deltaX: dist }
            : { deltaX: -dist };
    return toolWarning(await invokeOnDevice(env, "gesture-scroll", { x: cx, y: cy, ...delta }));
  }

  // To reveal content below the fold the finger travels UP (toY < fromY), etc.
  let to: { x: number; y: number };
  switch (direction) {
    case "down":
      to = { x: cx, y: clamp01(cy - dist) };
      break;
    case "up":
      to = { x: cx, y: clamp01(cy + dist) };
      break;
    case "right":
      to = { x: clamp01(cx - dist), y: cy };
      break;
    case "left":
      to = { x: clamp01(cx + dist), y: cy };
      break;
  }
  try {
    return toolWarning(
      await invokeOnDevice(env, "gesture-swipe", {
        fromX: cx,
        fromY: cy,
        toX: to.x,
        toY: to.y,
        ...(fling ? { durationMs: 200 } : { momentum: false, durationMs: 600 }),
      })
    );
  } catch (err) {
    // The tool rejects when cancelled mid-gesture. Let scrollToVisible's next
    // abort check produce the uniform aborted skip instead of surfacing that.
    if (env.signal?.aborted) return undefined;
    throw err;
  }
}

/**
 * Whether the innermost scroller under the swipe point says where its content
 * is (`scrollPosition`), so an equal fingerprint means it did not move. A
 * scroller around it that shows a scroll bar says nothing about a nested one
 * that shows none, and `contentFrames` alone do not count: cards that snap
 * show at the same frames after each swipe. A Chromium entry with a frame
 * (`x,y,w,h@...`) is a scroller of its own.
 */
function innermostHasPosition(under: DescribeNode[], at: { x: number; y: number }): boolean {
  let inner = Infinity;
  let positioned = Infinity;
  for (const n of under) {
    if (n.scrollPosition !== undefined) {
      for (const entry of n.scrollPosition.split(";")) {
        const sep = entry.indexOf("@");
        let frame = n.frame;
        if (sep >= 0) {
          const [x, y, width, height] = entry.slice(0, sep).split(",").map(Number);
          frame = { x: x!, y: y!, width: width!, height: height! };
          if (!frameContains(frame, at.x, at.y)) continue;
        }
        positioned = Math.min(positioned, frameArea(frame));
      }
    } else if (n.scrollable || n.contentFrames !== undefined || n.canScroll !== undefined) {
      inner = Math.min(inner, frameArea(n.frame));
    }
  }
  // A Chromium entry and its scroller's node differ only by rounding.
  return positioned !== Infinity && positioned <= inner + 0.001;
}

/**
 * Whether `actions` (an Android scroller's `canScroll`) still scroll toward
 * `direction`. A view that gives directional actions is read by them;
 * otherwise `forward` reveals what is below or to the right, and `backward`
 * the rest.
 */
function offersScroll(actions: readonly ScrollAction[], direction: ScrollDirection): boolean {
  if (actions.some((a) => a !== "forward" && a !== "backward")) return actions.includes(direction);
  return actions.includes(direction === "down" || direction === "right" ? "forward" : "backward");
}

/**
 * Scroll until `target` is as visible as it can get within the scroll viewport
 * along the scroll axis — fully inside it, or (for a target at least as large as
 * the viewport) spanning it — returning its frame. Each round settles the tree,
 * checks the target, then does one momentum-free increment. Stopping only once
 * the target has cleared the entry edge, not on the first sliver, is what keeps
 * a following `tap`/`snapshot` off a half-clipped element. If a round's settled
 * tree — fingerprinted within the scrolled region only — is identical to the
 * previous round's, the container has hit its end (or the anchor scrolls
 * nothing) and the target is accepted wherever it landed: the LAST item sits
 * flush against the far edge and can never clear it, and a genuinely stuck
 * partial can't be improved either. The fingerprint holds where a scroller's
 * content shows when the tree knows it (`contentFrames`, `scrollPosition`), so
 * the scroll goes on while they change, and an equal one ends it when the
 * innermost scroller under the swipe has a `scrollPosition`. Without one, an
 * Android scroller's `canScroll` says whether it can go on; one that says so
 * at two suspected ends in a row while scrollers nest where the swipe goes
 * down or offer only `forward` and `backward`, or a scope with neither, is
 * judged by the screen: a capture,
 * one more increment, another capture, and the scroll goes on while the
 * pixels move. A target already fully on screen returns
 * immediately. A target that something covers (`coveredBy`: a tab bar, a
 * sticky header, the keyboard) is not in view yet, so the scroll goes on until
 * it clears the cover or the end. Each exit that accepts the target where it
 * stopped fails instead while it is covered: the tap that follows would go to
 * the cover. A cover a scroll cannot move (`coverWindow`: a sheet, a dialog,
 * an alert) fails the step at once, before a swipe lands on it.
 *
 * On an iOS simulator, a read without the app's library (`hitCheckMissing`)
 * has no covers but the keyboard's. A round that would accept the target on
 * such a read reads again, without scrolling, until the library answers or
 * the connect budget from the step's start runs out, then reports `error`.
 */
async function scrollToVisible(
  env: ActionEnv,
  target: FlowSelector,
  direction: ScrollDirection,
  within: FlowSelector | undefined,
  from: (() => Promise<{ x: number; y: number } | ScrollResolve>) | undefined,
  // Counts the scrolls sent, also when the step fails.
  counter: { scrolls: number },
  // The element `from` names, for the several-matches check of a recording.
  fromSelector?: FlowSelector
): Promise<ScrollResolve> {
  // The last round's tree.
  let prevTree: DescribeNode | undefined;
  let prevShown: number | undefined;
  // Whether the cut's anchor is spent: a scroll there left the cut in place.
  let anchorSpent = false;
  let warning: string | undefined;
  // What covered the target on the last round that matched it.
  let lastCover: string | undefined;
  // The last read had no match for the target.
  let missingNow = false;
  const started = Date.now();
  // A wait for the app's library measured the app once (see `libraryPending`).
  let measured = false;
  // The source cut the tree the loop last judged at a size limit.
  let cutRead = false;
  // The tree the loop last judged was read without the app's library.
  let noLibrary: HitCheckMissing | undefined;
  // On a cut tree, the target's text matched only a part of its element.
  let partWarning: string | undefined;
  // At the last suspected end: the screen as it was then, when the pixels
  // judged it, and whether the Android scrollers said the scroll goes on.
  let endPixels: PixelFrame | undefined;
  let captured = false;
  let mask: number | undefined;
  let actionsSaidMore = false;
  // Where an increment goes down: `from`, resolved before the first swipe that
  // starts there (`fromPoint`), else a point the loop picks.
  let fromPoint: { x: number; y: number } | undefined;
  // One suspected end (`retried`) moves the picked point off the one where it
  // got stuck, `stuckAt`, to `secondStart` for the rest of the step.
  let stuckAt: { x: number; y: number } | undefined;
  let secondStart: { x: number; y: number } | undefined;
  let retried = false;
  // What the content said at the last suspected end.
  let verdict: Verdict | undefined;
  // A round changed the fingerprint, or the screen moved across a swipe.
  let movedAny = false;
  // The last round judged the end and read again for the app's library: an
  // equal tree is the same end, judged with no capture and no swipe.
  let endWait = false;
  let lastSwipe: SentSwipe | undefined;
  // Each round that skipped nothing, with the swipes sent before it.
  const reads: { tree: DescribeNode; swipes: number }[] = [];
  let backSwipes = 0;
  // Each swipe turns a whole page, so two reads share nothing and nothing is
  // skipped.
  let turnsPages = false;
  let skipped = false;
  // The same for the `within` container, kept once a round used it.
  let withinWarning: string | undefined;
  // While recording, whether `within` drops its index (it matches one
  // element), decided on the first read that resolves it and kept for the
  // step: the step is saved as decided, and each later round resolves it as
  // the saved step does.
  let withinSole: boolean | undefined;
  const found = (frame: DescribeFrame): ScrollResolve => ({
    frame,
    ...warnedBy(warning, withinWarning, partWarning),
  });
  // What covers the target where the tap that follows would press it.
  const coverOf = (data: DescribeTreeData, node: DescribeNode): string | undefined =>
    node.coveredBy !== undefined ? quotedCover(data, env.device.id, node) : undefined;
  // The scroll stopped with the target where `cover` covers it.
  const coveredEnd = (cover: string): ScrollResolve => ({
    reason:
      cover === KEYBOARD_COVER
        ? `the element matching ${describeSelector(target)} was under the on-screen keyboard, ` +
          `and scrolling ${direction} did not bring it above the keyboard. Close the keyboard ` +
          `before this step`
        : `reached the end of the scroll with ${describeSelector(target)} covered by ${cover}: ` +
          "a tap at its center goes to the cover. Add a step before this one that moves the cover away.",
    ...warnedBy(warning, withinWarning),
  });
  // The target never showed uncovered: say so when it looks stale, or that the tree was cut.
  // `end`: the scroll stopped moving, which a cut tree cannot vouch for.
  const missed = async (why: string, end = false): Promise<ScrollResolve> => {
    const reason = skipped ? `${why}${SKIPPED_CONTENT}` : why;
    // A scroll toward a cover at the leading edge (a sticky header) carries a
    // target it covers out of view.
    if (lastCover !== undefined && lastCover !== KEYBOARD_COVER && missingNow) {
      const leading = { down: "top", up: "bottom", right: "left", left: "right" }[direction];
      const opposite = OPPOSITE[direction];
      return {
        reason:
          `${describeSelector(target)} was covered by ${lastCover}, and scrolling ${direction} ` +
          `moved it out of view. If the cover is at the ${leading} edge, scroll with ` +
          `direction: ${opposite}.`,
        ...warnedBy(warning, withinWarning),
      };
    }
    if (lastCover !== undefined) {
      if (end || lastCover === KEYBOARD_COVER) return coveredEnd(lastCover);
      return {
        reason:
          `${describeSelector(target)} is covered by ${lastCover} after ` +
          `${MAX_SCROLL_ITERATIONS} scroll attempts: a tap at its center goes to the cover. Add a ` +
          "step before this one that moves the cover away.",
        ...warnedBy(warning, withinWarning),
      };
    }
    const stale = await staleSelectorReason(env, target, reason, {
      ignoresKeys: true,
      scrollTo: { within: within !== undefined, end },
      noLibrary,
      cut: cutRead,
    });
    if (stale === "aborted") return { aborted: true };
    const cut = end ? `${reason}${CUT_SCROLL_END}` : cutMissReason(reason);
    return {
      reason: stale ?? withNoLibraryControls(cutRead ? cut : reason, noLibrary),
      ...warnedBy(warning, withinWarning),
    };
  };
  // On a read without the app's library, a round that would accept the target
  // reads again instead (see above). "wait" to read again; a result to end the
  // step; undefined when the read can be judged.
  const libraryPending = async (): Promise<"wait" | ScrollResolve | undefined> => {
    const missing = noLibrary;
    if (!missing || missing.cause === "no-answer") return undefined;
    const fail = (m: HitCheckMissing, state?: string): ScrollResolve => ({
      error: true,
      reason: missingLibraryReason(
        m,
        `so the runner cannot check what covers ${describeSelector(target)}, and scroll-to ` +
          "cannot tell whether it is in view",
        state
      ),
      ...warnedBy(warning, withinWarning),
    });
    if (missing.cause === "too-old") return fail(missing);
    if (Date.now() < started + NATIVE_DEVTOOLS_CONNECT_BUDGET_MS) {
      const left = started + NATIVE_DEVTOOLS_CONNECT_BUDGET_MS - Date.now();
      if (!(await sleepOrAbort(Math.min(POLL_INTERVAL_MS, left), env.signal))) {
        return { aborted: true };
      }
      return "wait";
    }
    if (measured) return fail(missing);
    measured = true;
    const m = await measureLibrary(env, missing);
    if (m === undefined) return { aborted: true };
    if (m === "connected") return "wait";
    return fail(m.missing, m.state);
  };
  // Accept the target where it is, once the read can tell what covers it.
  const accept = async (frame: DescribeFrame): Promise<"wait" | ScrollResolve> =>
    (await libraryPending()) ?? found(frame);
  // At a suspected end (two equal fingerprints of `scoped`): whether the content
  // still moves, so the scroll goes on. "end" when the scrollers say they
  // cannot go on; "offers" when they say they can, though the tree did not
  // change; "stuck" when the last increment moved nothing, which may be the
  // end or a swipe another scroller took; "moved" when the screen moved; and
  // "unseen" on the first capture of the screen, which has nothing to compare
  // with. `at` is where the next increment goes down. Undefined on abort.
  const stillMoving = async (
    scoped: DescribeNode[],
    at: { x: number; y: number },
    scope: DescribeFrame[]
  ): Promise<Verdict | undefined> => {
    // Only a scroller under the swipe can take it: a carousel row elsewhere in
    // the list, or a sidebar's scroll bar, says nothing about the list's end.
    const under = scoped.filter((n) => frameContains(n.frame, at.x, at.y));
    if (innermostHasPosition(under, at)) return "stuck";
    const scrollers = under.filter((n) => n.canScroll !== undefined);
    if (scrollers.length > 0) {
      if (!scrollers.some((n) => offersScroll(n.canScroll!, direction))) return "end";
      // With scrollers nested at that point, the swipe may move another one
      // than the one that says it can scroll, and `forward` alone does not say
      // along which axis: the screen decides from the second such end in a row.
      const unsure =
        scrollers.length > 1 ||
        scrollers.every((n) => n.canScroll!.every((a) => a === "forward" || a === "backward"));
      if (!unsure || !actionsSaidMore) {
        actionsSaidMore = true;
        return "offers";
      }
    }
    const timeout = pixelCaptureTimeoutMs(env.device, !captured);
    const now = await capturePixelsWithin(env, Date.now() + timeout, !captured);
    captured = true;
    if (env.signal?.aborted) return undefined;
    if (now === undefined) return "stuck";
    const before = endPixels;
    endPixels = now;
    if (before === undefined) return "unseen";
    mask ??= await statusBarMaskFraction(env.device);
    // Only the scrolled region: an animation elsewhere does not mean it moved.
    const box = boundingFrame(scope) ?? FULL_SCREEN;
    if (comparePixels(cropPixels(before, box, mask), cropPixels(now, box, mask)) !== "moving") {
      return "stuck";
    }
    movedAny = true;
    return "moved";
  };
  // Goes back until content that a round read is in view again, so that the
  // loop reads on from there. Returns the swipes that round took, if any did.
  const goBack = async (
    tree: DescribeNode,
    swipe: SentSwipe,
    scrolled: ScrollWindow
  ): Promise<number | "not-found" | "aborted"> => {
    const back = OPPOSITE[direction];
    const from = backStart(swipe, direction, scrolled);
    let previous: string | undefined;
    for (let sent = 0; backSwipes < MAX_BACK_SWIPES && !keyboardDrawsAt(tree, from); sent++) {
      const fling = sent >= SLOW_BACK_SWIPES;
      const note = await scrollIncrement(env, back, FULL_SCREEN, swipe.travel, from, fling);
      warning ??= note;
      backSwipes++;
      counter.scrolls++;
      const settled = await settleTree(env);
      if (!settled) return "aborted";
      const read = reads.findLast(
        (r) => contentShift(r.tree, settled.tree, scrolled) !== undefined
      );
      if (read) {
        const shift = contentShift(read.tree, settled.tree, scrolled)!;
        turnsPages = sent === 0 && read === reads.at(-1) && Math.abs(shift) < EDGE_EPS;
        return read.swipes;
      }
      const now = treeFingerprint(settled.tree);
      if (now === previous) break;
      previous = now;
    }
    skipped = true;
    return "not-found";
  };
  // The loop counts swipes: a round that reads again for the library sends none.
  for (let i = 0; i < MAX_SCROLL_ITERATIONS;) {
    if (env.signal?.aborted) return { aborted: true };

    const settled = await settleTree(env);
    if (!settled) return { aborted: true }; // settleTree only returns undefined on abort
    const tree = settled.tree;
    cutRead = settled.truncated === true;
    noLibrary = settled.hitCheckMissing;

    // A target a scroll container cuts along the axis is scrolled inside that
    // scroller, whether or not the tree has a node for it: the gesture is anchored
    // where a scroll moves it against a cutting scroller (`clipAnchors`),
    // and its region is the cutting window along the axis. A gesture anchored
    // elsewhere moves another scroller, or what holds this one, carrying the cut
    // along. Any other gesture is anchored inside the
    // container (so the right nested scroller moves), or spans the whole screen
    // when none is named. The axis check measures the target against the window
    // that cuts it along the axis, else the one the container clips its content
    // to, else the container's frame. A target clear of its cutting window that the
    // container still cuts is scrolled as an uncut one: the window leaves out boxes
    // inside its scroller that clip without scrolling natively (one moved by its own
    // wheel listener), and a wheel at the anchor carries such a box along.
    // While recording, a container with `index` that matches one element takes it.
    const { pick: containerPick, count: withinCount } = within
      ? indexedPick(
          tree,
          withinSole ? { ...within, index: undefined } : within,
          false,
          withinSole === undefined && env.recording === true
        )
      : { count: 0 };
    const container = containerPick?.node;
    if (container) withinSole ??= containerPick?.sole === true;
    if (within) {
      env.onResolve?.({
        selector: within,
        data: settled,
        node: container,
        ...(withinSole ? { indexNotNeeded: true } : {}),
      });
    }
    if (within && !container) {
      const missedWithin = `scroll container ${describeSelector(within)} is not visible`;
      // An earlier round may have scrolled a container this read no longer shows.
      const warned = warnedBy(warning, withinWarning);
      if (withinCount > 0) {
        const missed = indexMissReason(within, withinCount, cutRead);
        return { reason: cutRead ? cutMissReason(missed) : missed, ...warned };
      }
      // On a cut tree, a cover the read found still explains the miss.
      if (!cutRead) return { reason: missedWithin, ...warned };
      const cover = coverReason(env, within, missedWithin, {});
      return { reason: cover ?? cutMissReason(missedWithin), ...warned };
    }
    if (within) withinWarning ??= partMatchWarning(env, settled, within, containerPick);
    // While recording, the swipes go into one container and start at one
    // `from` (see `waitForFrames`), checked on the first read: `from` is
    // resolved only when a swipe is due, and a target that shows needs none.
    if (env.recording && i === 0) {
      const fromPick = fromSelector && indexedPick(tree, fromSelector, false, true);
      const scopes: [FlowSelector | undefined, SelectorPick | undefined][] = [
        [within, containerPick],
        [fromSelector, fromPick?.pick],
      ];
      // `from` with an index names an element, or one alone it takes.
      if (fromSelector?.index !== undefined && fromPick) {
        const { pick, count } = fromPick;
        if (pick?.sole) {
          const node = pick.node;
          env.onResolve?.({ selector: fromSelector, data: settled, node, indexNotNeeded: true });
        } else if (!pick && count > 0) {
          const missed = indexMissReason(fromSelector, count, cutRead);
          return {
            reason: `scroll-to.from: ${cutRead ? cutMissReason(missed) : missed}`,
            ...warnedBy(warning, withinWarning),
          };
        }
      }
      for (const [selector, pick] of scopes) {
        if (!selector || !pick) continue;
        const matches = severalMatches(pick, selector);
        if (matches.length > 1) {
          if (selector === fromSelector) {
            env.onResolve?.({ selector, data: settled, node: pick.node });
          }
          return {
            reason: ambiguousReason(env, selector, {
              gesture: "swipe",
              data: settled,
              matches,
              pick,
            }),
            ...warnedBy(warning, withinWarning),
          };
        }
      }
    }
    // Not a key or a banner: one that matches would end the scroll before the
    // target shows. Nor in view while the keyboard covers it: a tap there
    // would press a key.
    const targetPick = flowSelectorPick(withoutBanners(withoutKeyboard(tree)), target);
    const targetNode = targetPick?.node;
    env.onResolve?.({ selector: target, data: settled, node: targetNode });
    partWarning = partMatchWarning(env, settled, target, targetPick);
    const frame = targetNode?.frame;
    const cover = targetNode && coverOf(settled, targetNode);
    missingNow = targetNode === undefined;
    if (targetNode) lastCover = cover;
    // A sheet, a dialog, or an alert stays where it is while the list scrolls,
    // and a swipe at the center can land on it and close it.
    if (cover !== undefined && targetNode?.coverWindow === true) {
      const stopped = i === 0 ? "no scroll was sent" : "scroll-to stopped";
      return {
        reason:
          cover === KEYBOARD_COVER
            ? `${describeSelector(target)} is under the on-screen keyboard and a sheet, a ` +
              `dialog, or an alert that scrolling cannot move, so ${stopped}. Add steps before ` +
              "this one that close the keyboard and dismiss the window."
            : `${describeSelector(target)} is covered by ${cover}, which scrolling cannot move, ` +
              `so ${stopped}. Add a step before this one that dismisses it.`,
        ...warnedBy(warning, withinWarning, partWarning),
      };
    }
    const cut = frame && targetNode.clipBounds;
    const vertical = direction === "up" || direction === "down";
    const withinCut =
      cut &&
      container &&
      axisFullyInside(frame, direction, cut) &&
      !axisFullyInside(frame, direction, container.clipFrame ?? container.frame);
    const cutAnchor =
      cut && !withinCut ? targetNode.clipAnchors?.[vertical ? "y" : "x"] : undefined;
    // A cut whose anchor is on the keyboard is scrolled as an uncut target: a
    // swipe there would press keys.
    const anchor = cutAnchor && !keyboardDrawsAt(tree, cutAnchor) ? cutAnchor : undefined;
    const axisCut = anchor ? cut : undefined;
    // Under an Android app's dialog, a touch reaches the dialog only, and a
    // swipe that leaves it can close it: the dialog is the region, as with
    // `within`.
    const dialog = !within && settled.cover?.system === false ? settled.cover.frame : undefined;
    const region =
      frame && axisCut
        ? vertical
          ? { x: frame.x, y: axisCut.y, width: frame.width, height: axisCut.height }
          : { x: axisCut.x, y: frame.y, width: axisCut.width, height: frame.height }
        : (container?.frame ?? dialog ?? FULL_SCREEN);
    // A cut target is judged by the part its window shows. An iOS frame runs on
    // past the window: one cut at the exit edge would otherwise never pass, and
    // its leading room would be negative.
    const judged = frame && axisCut ? shownAlong(frame, axisCut, vertical) : frame;
    // Where this round's increment goes down. A cut target keeps the anchor
    // that scrolls it against its window; any other goes down at `from`, else
    // at the best start point, off scrollers nested in the one to move.
    const picked = anchor === undefined && !anchorSpent && from === undefined;
    let ranked: StartCandidate[] | undefined;
    const pick = (): StartCandidate[] =>
      (ranked ??= scrollStartCandidates(tree, region, direction, within !== undefined, (p) =>
        fittedStart(env, direction, region, p)
      ));
    const off = (a: number, b: number): boolean => Math.abs(a - b) > EDGE_EPS;
    // A start point away from `p` and off the keyboard: among the best scores
    // of `list`, the first that differs on both axes, so it leaves a nested
    // scroller that spans the row or column of `p`, else the first that
    // differs on one.
    const nextFrom = (
      p: { x: number; y: number },
      list = pick()
    ): { x: number; y: number } | undefined => {
      const free = list.filter((c) => c.score !== Infinity);
      for (const score of [...new Set(free.map((c) => c.score))].sort((a, b) => a - b)) {
        const same = free.filter((c) => c.score === score);
        const next =
          same.find((c) => off(c.p.x, p.x) && off(c.p.y, p.y)) ??
          same.find((c) => off(c.p.x, p.x) || off(c.p.y, p.y));
        if (next) return next.p;
      }
      return undefined;
    };
    // A scroller the scroll brought under the second start point, or the
    // keyboard, moves it again: to the best of the points away from `stuckAt`.
    if (picked && stuckAt && secondStart) {
      const at = secondStart;
      const now = pick().find((c) => !off(c.p.x, at.x) && !off(c.p.y, at.y));
      if (!now || now.blocked) secondStart = nextFrom(stuckAt) ?? secondStart;
    }
    if (
      frame &&
      axisFullyInside(judged!, direction, axisCut ?? container?.clipFrame ?? region) &&
      cover === undefined
    ) {
      const r = await accept(frame);
      if (r === "wait") continue;
      return r;
    }
    // How far the target reaches into its window from the cutting edge changes only
    // when its scroller moves, not when a wheel carries the window along (the page, a
    // scroller holding the cutter). A cut the last increment left in place is one a
    // wheel at the anchor cannot scroll away (its scroller is at its end, or a wheel
    // taker the walker cannot see holds the anchor, such as a page's wheel listener).
    // On Chromium it is accepted where it is, after one more increment at the centre of the
    // `within` container, else of the window that cuts it. A cut that one leaves in
    // place too is accepted, so the page takes at most two wheels. So is a cut whose
    // target lies under that centre on the round its anchor is spent: a wheel there
    // could scroll the target's own content instead of its window. Later increments
    // go there regardless, so a scrollable target the retry carries under it can
    // still take one.
    // Elsewhere the anchor is the centre of the cutting window, not a hit-tested
    // point a hidden wheel taker can hold, so the cut is accepted at once.
    // With no room left, what shows is the whole window wherever the scroll moved
    // the target (a covered one that spans it, or runs past its far edge), so it
    // says nothing: the fingerprint check below ends a scroll that is stuck.
    const room = judged && axisCut ? leadingRoom(judged, axisCut, direction) : undefined;
    const shown =
      room === undefined || room < EDGE_EPS
        ? undefined
        : (vertical ? region.height : region.width) - room;
    let spentNow = false;
    if (shown !== undefined && prevShown !== undefined && Math.abs(shown - prevShown) < 1e-4) {
      if (anchorSpent || env.device.platform !== "chromium") {
        if (cover) return coveredEnd(cover);
        const r = await accept(frame!);
        if (r === "wait") continue;
        return r;
      }
      anchorSpent = spentNow = true;
    }
    // A swipe shorter than MIN_SCROLL_INCREMENT can land as a tap, so an uncovered
    // target with less room than that left on a touch screen is as far in as it gets.
    // Room is a difference of frame edges: room equal to the floor can come out a
    // hair under it.
    const touch = !isPointerDesktop(env.device);
    const movable = room !== undefined && room > (touch ? MIN_SCROLL_INCREMENT : EDGE_EPS) - 1e-9;
    if (room !== undefined && touch && !movable && cover === undefined) {
      const r = await accept(frame!);
      // A read again sends no swipe: the next round is not one after a scroll.
      if (r === "wait") continue;
      return r;
    }
    prevShown = shown;
    // A target that shows needs no swipe, so `from` is resolved only here.
    if (from && fromPoint === undefined && anchor === undefined && !anchorSpent) {
      const got = await from();
      if (!("x" in got)) return { ...got, ...warnedBy(warning, withinWarning, got.warning) };
      if (container && !frameContains(container.frame, got.x, got.y)) {
        return {
          reason:
            `scroll-to.from (${got.x}, ${got.y}) is outside ${describeSelector(within!)}: ` +
            "the swipe must start inside the container it scrolls",
          ...warnedBy(warning, withinWarning),
        };
      }
      fromPoint = got;
    }
    let startAt = anchor ?? fromPoint ?? (picked ? (secondStart ?? pick()[0]!.p) : undefined);
    // Room too small to move by (a covered target that would otherwise pass) does
    // not limit the increment.
    const limit = movable ? room : Infinity;

    // Fingerprint only the scrolled content: a continuously-animating node
    // outside it (a spinner, a ticking clock) would keep a wider fingerprint
    // changing on every read, so a container that stopped moving would never
    // read as "end of scroll" and the loop would burn all its iterations. The
    // scope is \`region\` when \`within\` is named, otherwise the union of the
    // visible scroll containers under the point where the increment goes down
    // (not the innermost; see anchorScrollFrames). Only when the tree surfaces none there does the scope
    // stay the whole screen, where a screen-level animator can still mask
    // end-of-scroll and the loop falls back to the iteration cap. Text stays in
    // the fingerprint — a snapping list recycles identical frames with new
    // content, so structure alone would misread real progress as a stuck scroll
    // — which leaves an animating node INSIDE the scrolled content a known
    // limitation.
    // The scope is that of the point where the next increment goes down, and
    // the last round's tree is compared in this round's scope.
    // Where this round's increment goes down: a cut target's anchor as it is,
    // any other start fitted to its region (see fittedStart).
    const swipeAt = (): { x: number; y: number } =>
      anchorSpent
        ? scrollAnchor(container?.frame ?? region)
        : anchor !== undefined
          ? scrollAnchor(region, anchor)
          : fittedStart(env, direction, region, startAt!);
    const scopeAt = picked || fromPoint ? swipeAt() : getDescribeTapPoint(region);
    const scope = within ? [region] : anchorScrollFrames(tree, scopeAt);
    if (scope.length === 0) scope.push(FULL_SCREEN);
    const inScope = (node: DescribeNode): boolean =>
      scope.some((r) => framesOverlap(node.frame, r));
    // A scroller's own offset counts where the swipe goes down on it, and only
    // along the axis (`left,top`): a carousel that scrolls by itself elsewhere,
    // or across the axis, does not hide the end.
    const downAt = swipeAt();
    const alongSwipe: PositionPart = (value, f) =>
      !frameContains(f, downAt.x, downAt.y) ? "" : (value.split(",")[vertical ? 1 : 0] ?? value);
    const fp = treeFingerprint(tree, inScope, alongSwipe);
    const before = prevTree && treeFingerprint(prevTree, inScope, alongSwipe);
    // A wheel taker the tree cannot see leaves the fingerprint as it was too.
    const suspected = !spentNow && before !== undefined && fp === before;
    let moving = false;
    if (suspected && !endWait) {
      const scoped: DescribeNode[] = [];
      const collect = (node: DescribeNode): void => {
        if (inScope(node)) scoped.push(node);
        node.children.forEach(collect);
      };
      collect(tree);
      const r = await stillMoving(scoped, swipeAt(), scope);
      if (r === undefined) return { aborted: true };
      verdict = r;
      moving = r !== "end" && r !== "stuck";
      // Before the end, one increment from a second start point: the first
      // can go to a scroller the tree does not show, or to one at its own end,
      // as when the scrollers say they go on and the tree stays. The scrollers'
      // word that they cannot go on needs none, and a point the screen has not
      // been seen to stop at, or saw move, keeps its swipes.
      if ((r === "stuck" || r === "offers") && picked && !retried) {
        retried = true;
        const next = nextFrom(startAt!);
        if (next) {
          stuckAt = startAt;
          secondStart = startAt = next;
          moving = true;
        }
      }
    } else if (!suspected) {
      endPixels = undefined;
      actionsSaidMore = false;
      endWait = false;
      if (before !== undefined && fp !== before) movedAny = true;
    }
    if (suspected && !moving) {
      // End of the scroll — accept the target wherever it landed (best effort),
      // unless something still covers it.
      if (frame) {
        if (cover) return coveredEnd(cover);
        const r = await accept(frame);
        if (r === "wait") {
          endWait = true;
          continue;
        }
        return r;
      }
      // A list that says it is at its end moved there, or never could.
      const none = stuckAt !== undefined && !movedAny && verdict !== "end";
      return missed(
        `reached the end of the scroll without finding ${describeSelector(target)}` +
          (none ? NO_SWIPE_MOVED : ""),
        true
      );
    }
    const scrolled: ScrollWindow = { frames: scope, vertical };
    if (
      touch &&
      !frame &&
      !turnsPages &&
      prevTree &&
      lastSwipe &&
      skippedContent(prevTree, tree, scrolled, lastSwipe.travel * towardEnd(direction))
    ) {
      const resumeAt = await goBack(tree, lastSwipe, scrolled);
      if (resumeAt === "aborted") return { aborted: true };
      // What the loop reads again does not count toward its limit.
      if (resumeAt !== "not-found") i = resumeAt;
      prevTree = undefined;
      lastSwipe = undefined;
      continue;
    }
    prevTree = tree;
    reads.push({ tree, swipes: i });

    // A cut target moves no further than its visible start is from the
    // window's, or one taller than half the window would be carried past it.
    const retry = container?.frame ?? region;
    const retryAt = getDescribeTapPoint(retry);
    if (spentNow && frame && axisCut && frameContains(frame, retryAt.x, retryAt.y)) {
      return cover ? coveredEnd(cover) : found(frame);
    }
    // The finger goes down at the scroll anchor. At the center of a `within`
    // container that something covers, or near it, it can land on the cover: a
    // swipe there can drag a sheet closed. A `from` point is the test's own
    // choice. The keyboard is checked by where it draws below.
    if (
      container?.coveredBy !== undefined &&
      container.coveredBy !== KEYBOARD_COVER &&
      (anchorSpent ||
        (anchor === undefined && fromPoint === undefined && region === container.frame))
    ) {
      return {
        reason:
          `scroll-to swipes at or near the center of ${describeSelector(within!)}, which ` +
          `${quotedCover(settled, env.device.id, container)} covers, so the swipe could land on the ` +
          `cover. Add a step before this one that dismisses the cover, set from: to a point ` +
          `of the container that the cover leaves free, or name in within: a scroll ` +
          `container whose center is free`,
        ...warnedBy(warning, withinWarning),
      };
    }
    // On the keyboard the finger would press or slide over the keys, not scroll.
    const at = swipeAt();
    if (keyboardDrawsAt(tree, at)) {
      const fromSet = fromPoint !== undefined && anchor === undefined && !anchorSpent;
      return {
        reason:
          `scroll-to would start its swipe at (${+at.x.toFixed(2)}, ${+at.y.toFixed(2)}) ` +
          `${fromSet ? "for scroll-to.from" : `in ${within ? describeSelector(within) : "the screen"}`}, ` +
          `where the on-screen keyboard is, so the swipe would land on the keyboard. Close the ` +
          `keyboard before this step, or ${fromSet ? "set from: above the keyboard" : "name in within: a scroll container above the keyboard"}`,
        ...warnedBy(warning, withinWarning),
      };
    }
    try {
      const sent = anchorSpent
        ? await scrollIncrement(env, direction, retry, limit)
        : await scrollIncrement(env, direction, region, limit, at);
      warning ??= sent;
      lastSwipe = { at, travel: incrementDistance(direction, region, limit) };
      i++;
      counter.scrolls++;
    } catch (err) {
      if (!(err instanceof Error && NO_SCROLLABLE_VIEW.test(err.message))) throw err;
      // Nothing scrolled there: the second start point first. No increment
      // went out, so the next round compares no trees.
      if (picked && !retried) {
        retried = true;
        const next = nextFrom(startAt!);
        if (next) {
          stuckAt = startAt;
          secondStart = next;
          prevTree = undefined;
          continue;
        }
      }
      if (frame) return cover ? coveredEnd(cover) : found(frame);
      // An earlier increment scrolled: the scroll ended where it could go on.
      if (i > 0) {
        const none = stuckAt !== undefined && !movedAny && verdict !== "end";
        return missed(
          `reached the end of the scroll without finding ${describeSelector(target)}` +
            (none ? NO_SWIPE_MOVED : ""),
          true
        );
      }
      const where =
        fromPoint !== undefined && anchor === undefined && !anchorSpent
          ? `at scroll-to.from (${+fromPoint.x.toFixed(2)}, ${+fromPoint.y.toFixed(2)})`
          : `where scroll-to swiped in ${within ? describeSelector(within) : "the screen"}` +
            (stuckAt ? " (2 start points)" : "");
      return {
        reason:
          `nothing scrolls ${where}, so ${describeSelector(target)} cannot be scrolled into ` +
          "view; name its scroll container in within:, or set from: to a point on it",
        ...warnedBy(warning, withinWarning),
      };
    }
  }
  return missed(
    `${describeSelector(target)} not found after ${MAX_SCROLL_ITERATIONS} scroll attempts`
  );
}

// `tap`/`type` auto-wait but deliberately do NOT auto-scroll: an implicit
// scroll would widen a loose selector's match scope from the viewport to the
// whole page, mutate scroll state even when the step fails, and stretch a
// failure to the scroll search's worst case.
function offscreenHint(sel: FlowSelector): string {
  return `no visible element matched selector ${describeSelector(sel)} — if it is off-screen, add a scroll-to step before this one`;
}

const OLDER_FLOW =
  "an e2e test recorded on an iOS simulator by an older Argent can carry an id or role from the " +
  "view hierarchy, such as an SF Symbol name on an icon inside a button";

const RE_RECORD = "re-record the step, or target the control `e2e-tree` shows there.";

function isIosSimulatorEnv(env: ActionEnv): boolean {
  const { platform, kind } = env.device;
  return platform === "ios-remote" || (platform === "ios" && kind !== "device");
}

/** A role anywhere in the selector that passes `test` (given it lowercased). */
function selectorRole(
  sel: FlowSelector | undefined,
  test: (role: string) => boolean
): string | undefined {
  if (sel === undefined) return undefined;
  if (sel.role !== undefined && test(sel.role.toLowerCase())) return sel.role;
  for (const relation of SELECTOR_RELATIONS) {
    const role = selectorRole(sel[relation], test);
    if (role !== undefined) return role;
  }
  return undefined;
}

/** A role anywhere in the selector that the iOS simulator tree never gives a node. */
function unknownIosRole(sel: FlowSelector): string | undefined {
  return selectorRole(
    sel,
    (role) => !NATIVE_DESCRIBE_ROLES.some((r) => r.toLowerCase().includes(role))
  );
}

/**
 * An older Argent gave a switch the role AXAdjustable from its view class; the
 * simulator tree calls it AXSwitch. Sliders keep AXAdjustable, so this only
 * words a miss.
 */
function switchRoleReason(sel: FlowSelector, missed: string): string | undefined {
  const role = selectorRole(sel, (r) => r === "axadjustable");
  if (role === undefined) return undefined;
  return `${missed}, and a switch has the role "AXSwitch" on an iOS simulator, not "${role}": ${OLDER_FLOW}; ${RE_RECORD}`;
}

const IOS_ROLES = `${NATIVE_DESCRIBE_ROLES.slice(0, -1).join(", ")} and ${NATIVE_DESCRIBE_ROLES.at(-1)}`;

/**
 * On an iOS simulator, why a selector naming a role no element has can never
 * match. It does not name one cause: a role written by hand can be a guess or a
 * typo, so the reason lists the roles there are.
 */
function unknownRoleReason(
  env: ActionEnv,
  sel: FlowSelector,
  missed = `no visible element matched selector ${describeSelector(sel)}`
): string | undefined {
  const role = isIosSimulatorEnv(env) ? unknownIosRole(sel) : undefined;
  if (role === undefined) return undefined;
  return (
    `${missed}, and no element on an iOS simulator has the role "${role}". Its roles are ` +
    `${IOS_ROLES}. A role from another tree (the view hierarchy that an older Argent recorded ` +
    `on, a physical iPhone, or another platform) never matches here; ${RE_RECORD}`
  );
}

const COVERED_REMEDY = "Dismiss it first, or add an await step for it to close.";

// An `await` already waited for the cover to close.
const COVERED_WAITED_REMEDY =
  "Dismiss it first, or raise this step's `timeout:` if it closes by itself.";

const PERMISSION_REMEDY =
  "or grant the permission before the e2e test with the `settings-permissions` tool.";

// The Android packages whose dialog asks for a runtime permission: the
// package installer drew that dialog before API 29.
const PERMISSION_PACKAGES = new Set([
  "com.android.packageinstaller",
  "com.google.android.packageinstaller",
  "com.android.permissioncontroller",
  "com.google.android.permissioncontroller",
]);

/** How a miss came about, for the wording of {@link staleSelectorReason}. */
interface MissContext {
  /** The miss is a verdict that does not see the on-screen keyboard (a condition, `scroll-to`'s target). */
  ignoresKeys?: boolean;
  /**
   * The miss ends a `scroll-to` step; `within` says whether the step names its
   * scroll container, `end` whether the scroll stopped moving (else it ran out
   * of attempts).
   */
  scrollTo?: { within: boolean; end: boolean };
  /** The miss ends an `await` step, which already waited for the screen to change. */
  waited?: boolean;
  /**
   * The miss was judged on a read without an answer from the app's library:
   * an id the accessibility tree does not have can be a control only the
   * library finds, so it is not called stale.
   */
  noLibrary?: HitCheckMissing;
  /** The tree the miss was judged on was cut at a size limit; else the last read says. */
  cut?: boolean;
}

/**
 * Why a selector misses when what it targets is under a cover, judged on the
 * run's last read ({@link ActionEnv.lastRead}) with no new read; undefined when
 * that read found no cover or the selector misses there for another reason.
 *
 * Android only: the elements below a dialog are not in the tree at all, so any
 * miss while one is on top gets the text. A full-screen in-app sheet looks
 * like a screen, and gets none. A dialog of the app that scrolls may hold the
 * target further down, so the text gives the scroll remedy too: a `scroll-to`
 * step before this one, or on a `scroll-to` step, its `within:`, since a swipe
 * of half the screen passes a short list. A `scroll-to` step that names its
 * `within:` has scrolled that list to its end, and gets the dialog text alone.
 * A system sheet gets no scroll remedy: `scroll-to` swipes at or near the
 * center of the screen, above the share sheet, and closes it. Only a permission dialog
 * gets the permission remedy.
 */
function coverReason(
  env: ActionEnv,
  sel: FlowSelector,
  missed: string,
  { scrollTo, waited }: MissContext
): string | undefined {
  const remedy = waited ? COVERED_WAITED_REMEDY : COVERED_REMEDY;
  const tree = env.lastRead?.tree;
  const cover = env.lastRead?.cover;
  if (!tree || !cover) return undefined;
  if (flowFindAll(tree, sel).some(isVisible)) return undefined;
  const below = "is on top of the app, and Android leaves the elements below it out of the tree";
  if (cover.system) {
    const tap = `${missed}: a system dialog or sheet of ${cover.package} ${below}. Add a step before this one that taps a button of it`;
    return PERMISSION_PACKAGES.has(cover.package) ? `${tap}, ${PERMISSION_REMEDY}` : `${tap}.`;
  }
  if (!cover.scrolls || scrollTo?.within) return `${missed}: a dialog ${below}. ${remedy}`;
  const scroll = scrollTo
    ? "add within: with the dialog's scroll container to this step"
    : "add a scroll-to step before this one";
  const dismiss = waited
    ? "dismiss the dialog first, or raise this step's `timeout:` if it closes by itself."
    : "dismiss the dialog first, or add an await step for it to close.";
  return `${missed}: a dialog ${below}. If the element is in the dialog, ${scroll}. Else ${dismiss}`;
}

/**
 * The causes of an id that is in no tree, with a remedy that the step has not
 * done already: an `await` waited, and a `scroll-to` scrolled.
 */
function notThereRemedy({ scrollTo, waited }: MissContext): string {
  if (scrollTo?.end) {
    return (
      "(the list had not loaded its rows, or the element is in the other direction): add an " +
      "await step before this one for an element of the loaded list, or change `direction:`"
    );
  }
  if (scrollTo) {
    return (
      `(the list had not loaded its rows, the element is in the other direction, or it is more ` +
      `than ${MAX_SCROLL_ITERATIONS} swipes away): add an await step before this one for an ` +
      "element of the loaded list, change `direction:`, or add a scroll-to step for an element " +
      "on the way"
    );
  }
  if (waited) {
    return (
      "(a banner or sheet that already closed, a list row further down): for a list row, add a " +
      "scroll-to step before this one; for a slow load, raise this step's `timeout:`"
    );
  }
  return (
    "(a banner or sheet that already closed, a list row not loaded yet): add an await or " +
    "scroll-to step before this one"
  );
}

/**
 * Why a selector that matched nothing may be stale or covered; undefined when
 * nothing shows it. Off an iOS simulator only a cover the last read found
 * ({@link coverReason}) is looked for. A role the simulator tree never gives needs
 * no read. A miss on an `id` pays one more read of the accessibility tree,
 * hidden nodes included: the flow tree drops off-screen nodes, so only this
 * read can tell an id that is off the screen from one that is nowhere right
 * now. That still has two causes the read cannot tell apart, a transient
 * element that already left and a flow recorded on the injected view
 * hierarchy, so the reason names both. The read only words the reason, never
 * decides a match, and any failure of it gives undefined.
 *
 * With `ignoresKeys` (see {@link MissContext}) a key that carries the id
 * is not cited. A key that alone carries it gives undefined: the id is not
 * nowhere, and it is not stale either.
 */
async function staleSelectorReason(
  env: ActionEnv,
  sel: FlowSelector,
  missed = `no visible element matched selector ${describeSelector(sel)}`,
  context: MissContext = {}
): Promise<string | "aborted" | undefined> {
  const { ignoresKeys = false, scrollTo } = context;
  // The element shows in another state: no cover or stale id explains that. On a
  // cut tree the element in the wanted state can be past the cut.
  if (!(context.cut ?? env.lastRead?.truncated === true)) {
    const state = stateMissReason(env, sel, missed);
    if (state !== undefined) return withNoLibraryControls(state, context.noLibrary);
  }
  // A `scroll-to` whose target is covered did not reach the end of a scroll:
  // its swipe met the cover. Its cover texts lead with what failed instead.
  const coveredMissed = scrollTo ? `could not scroll to ${describeSelector(sel)}` : missed;
  if (!isIosSimulatorEnv(env)) return coverReason(env, sel, coveredMissed, context);
  const role = unknownRoleReason(env, sel, missed);
  if (role !== undefined) return role;
  const field = fieldTextReason(env, sel, missed);
  if (field !== undefined) return field;
  // Every alternative must be an id: a bare string also tries its text, which
  // the read below does not look for.
  const ids = selectorAlternatives(sel).map((alt) => alt.identifier);
  if (!ids.every((id): id is string => id !== undefined)) return switchRoleReason(sel, missed);
  const read = await settleWithin(
    readIosSimulatorUiTree(env.registry, env.device),
    undefined,
    env.signal
  );
  // Cancelled while this read was in flight.
  if (read.type === "aborted") return "aborted";
  // A cut-short walk cannot show the id is nowhere.
  if (read.type !== "value" || read.value.truncated) return undefined;
  const carriers: UiTreeNode[] = [];
  let keyCarrier = false;
  const collect = (nodes: UiTreeNode[], keyboard: boolean): void => {
    for (const n of nodes) {
      if (ids.some((id) => identifierMatches(n.identifier, id))) {
        if (ignoresKeys && keyboard) keyCarrier = true;
        else carriers.push(n);
      }
      collect(n.children, keyboard);
    }
  };
  for (const root of read.value.roots) {
    collect([{ ...root, children: [] }], false);
    for (const window of root.children) collect([window], holdsKeyboard(window));
  }
  if (carriers.length === 0 && (keyCarrier || context.noLibrary)) return undefined;
  if (carriers.length === 0) {
    return (
      `${missed}, and no element with this id is in the accessibility tree right now, on ` +
      `screen or off. Either the element is not there at this moment ${notThereRemedy(context)}. ` +
      `Or ${OLDER_FLOW}; ${RE_RECORD}`
    );
  }
  const wanted = sel.role?.toLowerCase();
  if (wanted !== undefined && carriers.every((n) => !n.role?.toLowerCase().includes(wanted))) {
    const roles = [...new Set(carriers.map((n) => `"${n.role}"`))].join(" or ");
    return `${missed}: the element with this id has the role ${roles}, not "${sel.role}"; ${OLDER_FLOW}; ${RE_RECORD}`;
  }
  return switchRoleReason(sel, missed);
}

/**
 * Why a selector misses when only a text field holds its text, which
 * `describe` prints as the field's value (see `resolveSelector`). Judged on the
 * tree of the run's last read, with no new read; undefined when there is none
 * or the selector misses for another reason.
 */
function fieldTextReason(env: ActionEnv, sel: FlowSelector, missed: string): string | undefined {
  // A cut tree cannot show that only a field holds the text.
  if (env.lastRead?.truncated) return undefined;
  const tree = env.lastRead?.tree;
  if (!tree) return undefined;
  // With the field values the index would count another list: judge every match.
  const { index: _index, ...every } = sel;
  if (flowFindAll(tree, every).some(isVisible)) return undefined;
  if (!flowFindAll(tree, every, true).some(isVisible)) return undefined;
  return (
    `${missed}: only a text field holds this text, and a selector does not match a text field ` +
    `by the text in it. To check the text in the field, use a \`text\` condition on the field. ` +
    `To act on the field, select it by its id, label or role`
  );
}

/**
 * Why a selector step found no element: on a whole tree, that the element
 * shows in another state when it does, else the stale reason when one shows (a
 * cover the last read found among them), else, when the tree the miss was
 * judged on was cut at a size limit (`cut`), that the element can be past the
 * cut, else the scroll-to hint. When that tree was read without the app's
 * library (`missing`), the reason adds that the element can be a control only
 * the library finds. `cut` and `missing` come from the judged tree, not the
 * run's last read: when a settle runs out of time, the last read can be a
 * failed one after it. An action targets keys, so a key that carries the id
 * counts here.
 */
async function selectorMissReason(
  env: ActionEnv,
  sel: FlowSelector,
  cut: boolean | undefined,
  missing: HitCheckMissing | undefined
): Promise<DirectiveOutcome> {
  const stale = await staleSelectorReason(env, sel, undefined, { noLibrary: missing, cut });
  if (stale === "aborted") return ABORTED_OUTCOME;
  if (stale !== undefined) return { ok: false, reason: stale };
  const reason = cut
    ? cutMissReason(`no visible element matched selector ${describeSelector(sel)}`)
    : offscreenHint(sel);
  return { ok: false, reason: withNoLibraryControls(reason, missing) };
}

/**
 * A miss on the selector's own state: the element shows, in another state.
 * Undefined when the selector has no state of its own, or nothing shows without it.
 */
function stateMissReason(env: ActionEnv, sel: FlowSelector, missed: string): string | undefined {
  // Without the states the index would count another list: judge every match.
  const { selected, checked, disabled, index: _index, ...rest } = sel;
  const states = { selected, checked, disabled };
  if (Object.values(states).every((v) => v === undefined)) return undefined;
  const tree = env.lastRead?.tree;
  // Shown, not only on screen: a covered or hidden element does not show.
  if (!tree || !flowFindAll(tree, rest).some(isShown)) return undefined;
  const wanted = Object.entries(states)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return (
    `${missed}: ${describeSelector(rest)} shows, but not with ${wanted}. ` +
    "Its marks in e2e-tree show its state"
  );
}

/** `reason`, and when the miss was judged without the app's library, {@link noLibraryControls}. */
function withNoLibraryControls(reason: string, missing: HitCheckMissing | undefined): string {
  if (!missing) return reason;
  return `${reason.endsWith(".") ? reason : `${reason}.`} ${noLibraryControls(missing)}`;
}

/**
 * Why a miss on a read without the app's library can be the library's: the
 * runner tree then has none of the controls only the library finds (`flow-ios-hit`).
 */
function noLibraryControls(missing: HitCheckMissing): string {
  const app = missing.bundleId;
  const [state, fix] =
    missing.cause === "too-old"
      ? ["is too old", `update argent, then relaunch the app with \`launch: ${app}\``]
      : missing.cause === "no-answer"
        ? ["did not answer in time", "run the e2e test again"]
        : ["is not connected", `start the e2e test with \`launch: ${app}\``];
  return (
    `The Argent library in ${app} ${state}, so the runner tree has none of the controls ` +
    `that only the library finds. If the target is such a control, ${fix}.`
  );
}

/**
 * Why an action's target did not resolve: it named several elements while
 * recording, its match was blocked (see {@link waitForFrames}), or
 * {@link selectorMissReason}.
 */
async function targetMissReason(env: ActionEnv, miss: FramesMiss): Promise<DirectiveOutcome> {
  if (miss.ambiguous)
    return { ok: false, reason: ambiguousReason(env, miss.unresolved, miss.ambiguous) };
  if (miss.indexCount !== undefined) {
    const missed = indexMissReason(miss.unresolved, miss.indexCount, miss.truncated);
    const reason = miss.truncated ? cutMissReason(missed) : missed;
    return { ok: false, reason: withNoLibraryControls(reason, miss.noLibrary) };
  }
  if (!miss.blocked) {
    return await selectorMissReason(env, miss.unresolved, miss.truncated, miss.noLibrary);
  }
  const { gesture, block } = miss.blocked;
  const target = describeSelector(miss.unresolved);
  const notSent = `no ${gesture} was sent`;
  if (block.kind === "no-library") {
    return {
      ok: false,
      error: true,
      reason: missingLibraryReason(
        block.missing,
        `so the runner cannot check what covers ${target}, and ${notSent}`,
        block.state
      ),
    };
  }
  if (block.kind === "disabled") {
    return {
      ok: false,
      reason:
        `${target} is disabled, so ${notSent}. Add a step before this one that waits for it ` +
        `to be enabled, or remove the step.`,
    };
  }
  return {
    ok: false,
    reason: `${target} is covered by ${block.name}, so ${notSent}. ${coverRemedy(block.by)}`,
  };
}

/** The most matches {@link ambiguousReason} lists. */
const AMBIGUOUS_LISTED = 10;

/**
 * Why a recorded action did not run: its selector names several elements.
 * The matches as `e2e-tree` lines, in reading order, with no selector for
 * them: the agent writes the scope. When `index` can tell them apart, the
 * list is the one it counts ({@link offeredPlaces}), numbered as it counts.
 * With `index`, the matches are those of the place it names, which no number
 * tells apart.
 */
function ambiguousReason(
  env: ActionEnv,
  selector: FlowSelector,
  { gesture, data, matches, pick }: NonNullable<FramesMiss["ambiguous"]>
): string {
  const indexed = selector.index !== undefined;
  const places = indexed ? undefined : offeredPlaces(pick);
  const shown = places ?? matches;
  const listed = shown.slice(0, AMBIGUOUS_LISTED);
  const more = shown.length - listed.length;
  const quote = textQuoter(data, env.device.id);
  const head = indexed
    ? `${describeSelector(selector)} names a place with ${shown.length} matches`
    : `${describeSelector(selector)} matches ${shown.length} elements`;
  return [
    `${head}, so no ${gesture} was sent. The matches:`,
    ...listed.map(
      (node, k) => `${String(k).padStart(2)}. ${elementLine(data, env.device.id, node, quote)}`
    ),
    ...(more > 0 ? [`and ${more} more.`] : []),
    ...(data.truncated ? [`${TREE_CUT}, so more elements past the cut can match.`] : []),
    ...(indexed
      ? [
          "The step takes the larger match only while the smaller one is covered or hidden, " +
            "so index cannot tell them apart.",
        ]
      : []),
    `Send the step again with a selector that matches only the one you mean: ` +
      (selector.any
        ? `use a scope that leaves one element, such as next.`
        : `add within, next, has, or a role.`) +
      (places ? indexSentence(selector, pick) : "") +
      (indexed && waitsForCover(matches)
        ? " Or add an await step before this one for the covered match, with a selector " +
          "that does not match the larger one (such as its role), then send this step again."
        : ""),
  ].join("\n");
}

/**
 * Whether the refused matches of a place a cover decides can take the action
 * after a wait: a cover can go, while Android can keep a hidden match hidden.
 */
function waitsForCover(matches: readonly DescribeNode[]): boolean {
  return matches.some((m) => m.coveredBy !== undefined) && !matches.some((m) => m.hidden === true);
}

/**
 * The list a selector's `index` counts ({@link indexPlaces}) for the refused
 * selector, or its map form for a bare string, when that list holds several
 * places and only the lookup of `pick`. Undefined when a lookup passed over
 * (`passed`: a bare string's id and text, or those of a bare-string scope)
 * adds its matches: such a list changes when a cover goes. Undefined too when
 * no place has one element that takes the action: an index there is refused
 * as well (see {@link severalMatches}).
 */
function offeredPlaces(pick: SelectorPick): DescribeNode[] | undefined {
  if (pick.passed.length > 0) return undefined;
  const places = indexPlaces(pick.tree, pick.alt, pick.node, pick.matchFieldValues);
  const named = (p: IndexPlace) => !p.coverDecides || p.matches.length === 1;
  if (places.length < 2 || !places.some(named)) return undefined;
  return places.map((p) => p.at);
}

/**
 * The refusal's last resort: `index` with a number from its list. A bare
 * string takes no `index`, so it names the map form of the lookup that
 * matched.
 */
function indexSentence(selector: FlowSelector, pick: SelectorPick): string {
  const lead = " If none tells them apart, ";
  if (!selector.loose) return `${lead}add index with the number of the one you mean.`;
  const key = pick.alt.identifier !== undefined ? "id" : "text";
  const value = escapeInline(JSON.stringify(selector.text));
  return `${lead}send { ${key}: ${value}, index: <number> } with the number of the one you mean.`;
}

/** What a step that met `cover` over its target can do before it. */
function coverRemedy(cover: string): string {
  if (cover === KEYBOARD_COVER) {
    return "Close the keyboard before this step, or bring the element above it with a scroll-to step.";
  }
  if (cover.startsWith(`${SYSTEM_ALERT_COVER} `)) {
    return (
      "Add a step before this one that taps a button of the alert, such as " +
      `\`tap: { text: Allow }\`, ${PERMISSION_REMEDY}`
    );
  }
  return (
    "Add a step before this one that dismisses the cover, waits for it to close, or scrolls " +
    "the target away from it."
  );
}

/**
 * Execute one directive step: the selector-acting ones plus `idle`, which takes
 * no selector because stillness is a property of the whole screen.
 */
export async function runDirective(env: ActionEnv, step: DirectiveStep): Promise<DirectiveOutcome> {
  // Vega is remote-driven — there is no touch input. Fail upfront with
  // authoring guidance instead of a low-level gesture dispatch error after the
  // selector resolves.
  if (
    env.device.platform === "vega" &&
    (step.kind === "tap" ||
      step.kind === "long-press" ||
      step.kind === "swipe" ||
      step.kind === "type" ||
      step.kind === "scroll-to" ||
      step.kind === "pinch" ||
      step.kind === "rotate")
  ) {
    return {
      ok: false,
      reason: `${step.kind} is a touch directive and Vega is remote-driven — move focus with \`tool: tv-remote\` steps (and type via \`tool: keyboard\`) instead`,
    };
  }
  // The pointer desktops refuse both two-finger gestures, before the auto-wait
  // and before any input. Not "no backend" - CDP can dispatch two-finger touch,
  // but a mouse-driven desktop app has no uniform pinch-zoom mapping (and no
  // rotate-gesture idiom at all) for it to hit.
  if ((step.kind === "pinch" || step.kind === "rotate") && isPointerDesktop(env.device)) {
    const platform = env.device.platform;
    return {
      ok: false,
      reason:
        step.kind === "pinch"
          ? `pinch is unsupported on ${platform} — desktop apps have no uniform pinch-zoom mapping (they zoom via ctrl+wheel, a shortcut or their own controls); drive the app's zoom UI with tap/keyboard instead`
          : `rotate is unsupported on ${platform} — desktop apps have no rotate-gesture idiom; drive the app's rotate controls with tap/keyboard instead`,
    };
  }
  // HarmonyOS has no hold or arc backend; flow steps skip the capability gate,
  // so refuse with a reason the author can act on.
  if (env.device.platform === "harmony" && (step.kind === "long-press" || step.kind === "rotate")) {
    return {
      ok: false,
      reason:
        step.kind === "long-press"
          ? "long-press is unsupported on HarmonyOS — `uitest uiInput` has a `longClick` verb, but it takes no hold duration and argent drives holds through `gesture-custom`, which has no HarmonyOS backend; use `tap`"
          : "rotate is unsupported on HarmonyOS — `uinput -T -m` is the platform's only multi-contact injection and it moves each finger along ONE straight line per call, with no way to chain segments into an arc; drive the app's own rotate control with `tap`, or `pinch`, which is a straight-line gesture and does run here",
    };
  }
  // Reject Mac-only tap options before waiting for the target.
  if (step.kind === "tap" && step.button === "right" && env.device.platform !== "macos") {
    const platform = env.device.platform;
    return {
      ok: false,
      reason: renderFlagGated(
        platform === "chromium"
          ? `tap with button: right is a mouse right-click<flag:macos-apps>, which argent sends only to a Mac app</flag:macos-apps>; ` +
              `argent does not support it on chromium yet`
          : `tap with button: right is a mouse right-click<flag:macos-apps>, which only a Mac app takes</flag:macos-apps>; ` +
              `${platform} takes none` +
              // HarmonyOS refuses long-press too.
              (platform === "harmony"
                ? ""
                : ". On a touch screen, open a context menu with long-press"),
        isFlagOffered
      ),
    };
  }
  if (step.kind === "tap" && step.modifiers !== undefined && env.device.platform !== "macos") {
    const platform = env.device.platform;
    return {
      ok: false,
      reason: renderFlagGated(
        platform === "chromium"
          ? `tap with modifiers holds keyboard keys through a mouse click<flag:macos-apps>, which argent sends only to a Mac app</flag:macos-apps>; ` +
              `argent does not support it on chromium yet`
          : `tap with modifiers holds keyboard keys through a mouse click<flag:macos-apps>, which only a Mac app takes</flag:macos-apps>; ` +
              `${platform} takes none`,
        isFlagOffered
      ),
    };
  }
  // Without a flow tree source, idle can never be judged.
  if (step.kind === "idle" && !supportsFlowTree(env.device.platform)) {
    return {
      ok: false,
      indeterminate: true,
      reason:
        `\`await: { idle }\` cannot run on ${env.device.platform}: e2e tests have no UI-tree source on ` +
        `this platform, so screen stillness can never be judged. Replace this step with an explicit ` +
        `\`wait:\`.`,
    };
  }
  switch (step.kind) {
    case "tap":
      return runTap(env, step);
    case "long-press":
      return runLongPress(env, step);
    case "swipe":
      return runSwipe(env, step);
    case "type":
      return runType(env, step);
    case "await":
      return waitForCondition(env, step, step.timeout ?? DEFAULT_ACTION_TIMEOUT_MS, {
        waited: true,
      });
    case "assert":
      return waitForCondition(env, step, DEFAULT_ASSERT_TIMEOUT_MS, {});
    case "idle":
      return waitForIdle(env, step);
    case "scroll-to": {
      // A role no element has needs no swiping to fail.
      const role = unknownRoleReason(env, step.target);
      if (role) return { ok: false, reason: role };
      // The finger goes down on `from` where it is on the read before the first
      // swipe, and the point stays: the element scrolls away with the list.
      const fromSpec = step.from;
      let fromWarning: string | undefined;
      const missed = (o: DirectiveOutcome): ScrollResolve =>
        o.aborted ? { aborted: true } : { reason: o.reason, ...(o.error ? { error: true } : {}) };
      const from =
        fromSpec &&
        (async (): Promise<{ x: number; y: number } | ScrollResolve> => {
          const selector = "selector" in fromSpec ? fromSpec.selector : undefined;
          // A recording checks `from` for several matches only before the first swipe.
          const fromEnv = counter.scrolls === 0 ? env : { ...env, recording: false };
          const frames = await waitForFrames(fromEnv, [selector], false, ["swipe"]);
          if (frames === "aborted") return { aborted: true };
          if (!("frames" in frames)) return missed(await targetMissReason(env, frames));
          fromWarning = frames.warning;
          const p = targetPointFromFrame(fromSpec, frames.frames[0]);
          if ("fail" in p) return missed(p.fail);
          if (!(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)) {
            return {
              reason: `scroll-to.from resolved outside the normalized screen: (${p.x}, ${p.y}); both coordinates must be between 0 and 1`,
            };
          }
          return p;
        });
      const counter = { scrolls: 0 };
      const scrolled = () =>
        `scrolled ${counter.scrolls} ${counter.scrolls === 1 ? "time" : "times"}`;
      let r: Awaited<ReturnType<typeof scrollToVisible>>;
      try {
        r = await scrollToVisible(
          env,
          step.target,
          step.direction,
          step.within,
          from,
          counter,
          fromSpec && "selector" in fromSpec ? fromSpec.selector : undefined
        );
      } catch (err) {
        throw counter.scrolls > 0 ? markActed(err, scrolled()) : err;
      }
      if (r.aborted) return ABORTED_OUTCOME;
      return {
        ok: Boolean(r.frame),
        reason: r.reason,
        ...(r.error ? { error: true } : {}),
        ...warnedBy(fromWarning, r.warning),
        ...(!r.frame && counter.scrolls > 0 ? { acted: scrolled() } : {}),
      };
    }
    case "pinch":
      return runPinch(env, step);
    case "rotate":
      return runRotate(env, step);
  }
}

/**
 * What a selector-less gesture's settle leaves behind: an abort flag, and the
 * warning it owes the step report.
 */
type GestureSettle = { aborted?: true; warning?: string };

/**
 * Settle the screen for a gesture that resolves no selector — raw coordinates,
 * or a centre-anchored `pinch`/`rotate`. A selector target gets its settle from
 * `waitForFrame`; without one there is nothing to resolve, so the gesture would
 * go out against whatever motion was in flight and a coordinate tap could land
 * mid-fling — the very race the settle exists to close.
 *
 * Best-effort where the selector path is not: no frame is being read out of the
 * tree here, so a source outage must not fail this gesture, which would break
 * the escape hatch coordinates exist to be (an element the tree cannot see).
 * Swallowing it is not hiding it — the returned `warning` rides the step report,
 * and every gesture the memo spares carries it, not just the one that proved the
 * outage. Only the outage path warns; a window that expired without converging
 * did settle.
 *
 * `press` is the point the gesture presses (a coordinate tap, where a swipe
 * puts the finger down): the settle holds it while the app would drop a touch
 * there (see {@link settleTree}).
 *
 * It is also the caller `skipProvenOutage` exists for: an app the tree source
 * refuses fails every read (an Apple system app, which flows drive by
 * coordinates for exactly that reason), so every step of such a flow arrives
 * here and would otherwise be charged a window for the same verdict.
 *
 * The other cost is a screen that never holds still: nothing converges, so every
 * selector-less gesture pays the whole window, and the memo buys no relief
 * because a window that read the tree proves no outage. The fingerprint cannot
 * be narrowed the way `scrollToVisible` narrows its own either — that one knows
 * which motion it is waiting on, where a gesture waits on motion of unknown
 * origin that can move what sits under the point without touching it.
 */
async function settleForGesture(
  env: ActionEnv,
  press?: { x: number; y: number }
): Promise<GestureSettle> {
  let warning: string | undefined;
  if (supportsFlowTree(env.device.platform)) {
    try {
      await settleTree(env, {
        skipProvenOutage: true,
        ...(press ? { presses: () => [press] } : {}),
      });
    } catch (err) {
      // tree-source outage — this gesture needs no frame from it, so dispatch
      // anyway. Untyped because a settle has nothing else to throw: every read
      // is validated by `parseDescribeResult` before `treeFingerprint` walks it,
      // so the walk's own unguarded recursion is unreachable on every adapter.
      warning = unsettledGestureWarning(err);
    }
  }
  if (env.signal?.aborted) return { aborted: true };
  return warning !== undefined ? { warning } : {};
}

/** Spread a settle's warning onto an outcome, leaving no `warning: undefined` key behind. */
function warned(settle: { warning?: string }): { warning?: string } {
  return settle.warning !== undefined ? { warning: settle.warning } : {};
}

/**
 * The warning a dispatched tool's result carries, if any: a gesture on a
 * foldable whose panel could not be resolved, so it went to the cover panel.
 * The step owes it to the report like a settle's warning.
 */
function toolWarning(result: unknown): string | undefined {
  const warning = (result as { warning?: unknown } | null | undefined)?.warning;
  return typeof warning === "string" && warning.length > 0 ? warning : undefined;
}

/** Every warning a step owes, joined, leaving no `warning: undefined` key behind. */
function warnedBy(...warnings: Array<string | undefined>): { warning?: string } {
  const text = warnings.filter((w): w is string => w !== undefined).join(" ");
  return text.length > 0 ? { warning: text } : {};
}

/** What a gesture reports when an outage left it unsettled, in the source's own words. */
function unsettledGestureWarning(err: unknown): string {
  const reason = err instanceof Error ? err.message : String(err);
  return (
    `dispatched without settling the screen first: the UI tree could not be read (${reason}), so ` +
    `there was no way to tell whether anything was moving. The gesture went out against whatever ` +
    `was in flight, and one aimed at a moving element can miss it entirely - this step passing ` +
    `says it was sent, not that it landed. Restore the tree source, or put an explicit \`wait:\` ` +
    `in front of gestures that follow a transition.`
  );
}

/**
 * Resolve a gesture target (`tap`/`long-press`/`swipe`) to a normalized point: a
 * selector resolves to its frame centre (settled tree + auto-wait); raw
 * coordinates need no resolution, but still settle before they are used.
 * Coordinates are the fallback for elements with no stable selector.
 *
 * The point is nested rather than returned bare so a `warning` from the settle
 * cannot ride the resolved coordinates into the gesture's tool args.
 */
async function resolveTargetPoint(
  env: ActionEnv,
  target: { selector?: FlowSelector; x?: number; y?: number },
  gesture: "tap" | "long-press"
): Promise<{ point: { x: number; y: number }; warning?: string } | { fail: DirectiveOutcome }> {
  if (target.selector) {
    const resolved = await waitForTouchFrame(env, target.selector, gesture);
    if ("fail" in resolved) return resolved;
    return { point: getDescribeTapPoint(resolved.frame), ...warned(resolved) };
  }
  const point = targetPointFromFrame(target, undefined);
  if ("fail" in point) return point;
  const settle = await settleForGesture(env, point);
  if (settle.aborted) return { fail: ABORTED_OUTCOME };
  return { point, ...warned(settle) };
}

/**
 * The tree-free half of {@link resolveTargetPoint}, for callers that resolved
 * the selector themselves (a swipe resolves both ends on one tree). Reading no
 * tree, it settles none: the coordinate branch's {@link settleForGesture} stays
 * in `resolveTargetPoint`, around this call.
 */
function targetPointFromFrame(
  target: { selector?: FlowSelector; x?: number; y?: number },
  frame: DescribeFrame | undefined
): { x: number; y: number } | { fail: DirectiveOutcome } {
  if (frame) return getDescribeTapPoint(frame);
  if (typeof target.x === "number" && typeof target.y === "number") {
    return { x: target.x, y: target.y };
  }
  return { fail: { ok: false, reason: "gesture needs a selector or x/y coordinates" } };
}

/**
 * Tap a resolved target point. `times` rides the gesture-tap tool's
 * `clickCount`: one dispatched multi-tap gesture, never N separate calls, whose
 * RPC gaps could fall outside the OS double-tap window. Pass `button` and
 * `modifiers` through to `gesture-tap`.
 */
async function runTap(
  env: ActionEnv,
  target: Extract<DirectiveStep, { kind: "tap" }>
): Promise<DirectiveOutcome> {
  const resolved = await resolveTargetPoint(env, target, "tap");
  if ("fail" in resolved) return resolved.fail;
  const sent = await invokeOnDevice(env, "gesture-tap", {
    ...resolved.point,
    ...(target.times !== undefined ? { clickCount: target.times } : {}),
    ...(target.button !== undefined ? { button: target.button } : {}),
    ...(target.modifiers !== undefined ? { modifiers: target.modifiers } : {}),
  });
  return { ok: true, ...warnedBy(resolved.warning, toolWarning(sent)) };
}

/**
 * Long-press defaults comfortably past both platforms' recognizers — iOS
 * UILongPressGestureRecognizer's 500ms minimum and Android's ~400ms long-press
 * timeout — without dragging every step out.
 */
const DEFAULT_LONG_PRESS_MS = 800;

/**
 * Press-and-hold on a target (same resolution as tap) for `duration` ms. Touch
 * platforms dispatch ONE `gesture-custom` train (Down, then Up delayed by the
 * duration) so the hold length is exact. On a physical iOS device the train
 * maps to the runner longPress. The pointer desktops (Chromium, macOS) have no
 * touch, so the closest honest mapping is a mouse press-hold-release
 * (`gesture-drag` with from == to) - apps implementing pointer-based long-press
 * respond, anything else sees a slow click. A desktop context menu is a
 * *right*-click, deliberately not aliased here.
 */
async function runLongPress(
  env: ActionEnv,
  step: { selector?: FlowSelector; x?: number; y?: number; duration?: number }
): Promise<DirectiveOutcome> {
  const resolved = await resolveTargetPoint(env, step, "long-press");
  if ("fail" in resolved) return resolved.fail;
  const point = resolved.point;
  const duration = step.duration ?? DEFAULT_LONG_PRESS_MS;
  let sent: unknown;
  if (isPointerDesktop(env.device)) {
    try {
      await invokeOnDevice(env, "gesture-drag", {
        fromX: point.x,
        fromY: point.y,
        toX: point.x,
        toY: point.y,
        durationMs: duration,
      });
    } catch (err) {
      // gesture-drag rejects when cancelled mid-hold; per ABORTED_OUTCOME that
      // must read as an aborted skip, never a step failure with the tool's message.
      if (env.signal?.aborted) return ABORTED_OUTCOME;
      throw err;
    }
  } else {
    sent = await invokeOnDevice(env, "gesture-custom", {
      events: [
        { type: "Down", x: point.x, y: point.y, delayMs: 0 },
        { type: "Up", x: point.x, y: point.y, delayMs: duration },
      ],
    });
  }
  return { ok: true, ...warnedBy(resolved.warning, toolWarning(sent)) };
}

/**
 * Pinch-zoom by `scale` centered on a selector's frame (settled tree +
 * auto-wait, like tap) or on the screen center when no selector is given. Both
 * branches settle first; the centre one through {@link settleForGesture}, which
 * is best-effort and adds an abort checkpoint. The scale decomposes into
 * equal-ratio sub-gestures chained with a recognizer reset delay; per
 * sub-gesture, a horizontal and a vertical candidate are built from the
 * axis-matching frame dimension and the better one dispatched (see
 * flow-pinch-geometry). Open-loop by design: there is no "current zoom" to read
 * back, so flows assert on the result, not the multiplier.
 */
async function runPinch(
  env: ActionEnv,
  step: { selector?: FlowSelector; scale: number }
): Promise<DirectiveOutcome> {
  let center = { x: 0.5, y: 0.5 };
  let frame: DescribeFrame | undefined;
  let settle: GestureSettle;
  if (step.selector) {
    const resolved = await waitForTouchFrame(env, step.selector, "pinch");
    if ("fail" in resolved) return resolved.fail;
    frame = resolved.frame;
    center = getDescribeTapPoint(resolved.frame);
    settle = warned(resolved);
  } else {
    settle = await settleForGesture(env);
    if (settle.aborted) return ABORTED_OUTCOME;
  }

  const { n, per } = decomposePinch(step.scale);
  // Resolved once per directive; geometry only ever receives guards as data.
  const guards = systemEdgeGuards(env.device);
  const candidates = [
    buildAxisCandidate({ angle: 0, center, targetSpan: frame?.width, per, guards }),
    buildAxisCandidate({ angle: 90, center, targetSpan: frame?.height, per, guards }),
  ].filter((c): c is PinchCandidate => c !== undefined);
  const selected = selectPinchCandidate(candidates);
  if (!selected) {
    // The only geometry failure: literally no room to move the fingers —
    // never "target too small" (a tiny target is still attempted).
    return {
      ok: false,
      reason: `pinch found no on-screen finger travel around (${center.x}, ${center.y})`,
    };
  }

  const args: Record<string, unknown> = {
    centerX: center.x,
    centerY: center.y,
    startDistance: selected.start,
    endDistance: selected.end,
    angle: selected.angle,
  };
  // Centroid drift rides the gesture only on the moving axis, and only when
  // the clamp actually moved it.
  const startCenter = selected.angle === 0 ? center.x : center.y;
  if (selected.endCenter !== startCenter) {
    args[selected.angle === 0 ? "endCenterX" : "endCenterY"] = selected.endCenter;
  }

  let sentWarning: string | undefined;
  for (let i = 0; i < n; i++) {
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    const sent = toolWarning(await invokeOnDevice(env, "gesture-pinch", args));
    sentWarning ??= sent;
    if (i < n - 1 && !(await sleepOrAbort(PINCH_SETTLE_MS, env.signal))) return ABORTED_OUTCOME;
  }
  return { ok: true, ...warnedBy(settle.warning, sentWarning) };
}

/**
 * Best-effort screen aspect (width / height) for the rotate directive's
 * physical-circle geometry. One dedicated tree read instead of threading
 * dimensions through settleTree/waitForFrame, which leaves the resolution path
 * every other directive shares untouched.
 *
 * The one read {@link ActionEnv.treeOutage} must not spare, unlike the whole
 * settle {@link settleForGesture} skips: this answer is DISPATCHED, not waited
 * on. A stale verdict would degrade a centre rotate on a phone from the
 * edge-safe vertical placement the real aspect picks (Down points at
 * y = 0.278 / 0.722) to the aspect-1 fallback, which puts both fingers 0.48 off
 * centre on whichever axis wins: on iOS the candidates tie and horizontal takes
 * it (x = 0.02 / 0.98, inside the 0.08 side guard), while Android's wider side
 * guards pick vertical (y = 0.02 / 0.98, inside the top/bottom one). Either way
 * both fingers start in a guard.
 *
 * A true verdict costs one failed read instead, which the caller degrades past
 * exactly as it degrades past a skip — but this read carries no budget and no
 * signal, so on iOS it is the 15s hierarchy tier.
 */
async function fetchScreenAspect(env: ActionEnv): Promise<number | undefined> {
  try {
    const { screen } = await readFlowTree(env);
    return screen && screen.width > 0 && screen.height > 0
      ? screen.width / screen.height
      : undefined;
  } catch {
    return undefined; // fail soft: the caller falls back to the legacy ellipse
  }
}

/**
 * Rotate by `by` degrees (+ clockwise) about a selector's frame centre (settled
 * tree + auto-wait, like tap) or the screen centre. Both branches settle first;
 * the centre one through {@link settleForGesture}, which is best-effort and adds
 * an abort checkpoint. One continuous gesture — fingers orbit the fixed centroid
 * at a constant physical radius, so any angle dispatches without decomposition
 * or settle delays, and the angular delta is exact with zero pan/pinch coupling.
 * The initial finger axis is the safer of horizontal and vertical (see
 * flow-rotate-geometry); duration derives from the angle at the fixed ~90°/300ms
 * pace, and `by` is bounded at parse. NOT the `rotate` tool — that changes
 * device orientation.
 */
async function runRotate(
  env: ActionEnv,
  step: { selector?: FlowSelector; by: number }
): Promise<DirectiveOutcome> {
  let center = { x: 0.5, y: 0.5 };
  let frame: DescribeFrame | undefined;
  let settle: GestureSettle;
  if (step.selector) {
    const resolved = await waitForTouchFrame(env, step.selector, "rotate");
    if ("fail" in resolved) return resolved.fail;
    frame = resolved.frame;
    center = getDescribeTapPoint(resolved.frame);
    settle = warned(resolved);
  } else {
    settle = await settleForGesture(env);
    if (settle.aborted) return ABORTED_OUTCOME;
  }

  // Unknown aspect (source without dimensions, or a failed read) degrades to
  // aspect 1: the legacy normalized-space orbit — a physical ellipse — rather
  // than a hard error.
  const aspect = await fetchScreenAspect(env);

  // Resolved once per directive; geometry only ever receives guards as data.
  const guards = systemEdgeGuards(env.device);
  const candidates = [
    buildRotateCandidate({
      startAngle: 0,
      center,
      targetSpan: frame?.width,
      guards,
      aspect: aspect ?? 1,
    }),
    buildRotateCandidate({
      startAngle: 90,
      center,
      targetSpan: frame?.height,
      guards,
      aspect: aspect ?? 1,
    }),
  ].filter((c): c is RotateCandidate => c !== undefined);
  const selected = selectRotateCandidate(candidates);
  if (!selected) {
    // The only geometry failure: no positive on-screen orbit radius — never
    // "target too small" (a tiny target is still attempted).
    return {
      ok: false,
      reason: `rotate found no on-screen orbit radius around (${center.x}, ${center.y})`,
    };
  }

  if (env.signal?.aborted) return ABORTED_OUTCOME;
  let sent: unknown;
  try {
    sent = await invokeOnDevice(env, "gesture-rotate", {
      centerX: center.x,
      centerY: center.y,
      ...(aspect === undefined
        ? { radius: selected.radiusX }
        : { radiusX: selected.radiusX, radiusY: selected.radiusY }),
      startAngle: selected.startAngle,
      // endAngle > startAngle = clockwise in the tool, matching +by.
      endAngle: selected.startAngle + step.by,
      durationMs: deriveRotateDurationMs(step.by),
    });
  } catch (err) {
    // The tool rejects when cancelled mid-gesture; per ABORTED_OUTCOME that must
    // read as an aborted skip, never a step failure with the tool's message.
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    throw err;
  }
  return { ok: true, ...warnedBy(settle.warning, toolWarning(sent)) };
}

/**
 * Per-direction swipe geometry, byte-for-byte Maestro's table. The asymmetries
 * are edge-gesture avoidance: a `down` swipe starting at the very top would grab
 * the notification shade, and an `up` swipe starting near the bottom lands in the
 * home-indicator zone. Each entry is a default start point and the end line that
 * start travels to on the travel axis; an explicit `from` replaces the start,
 * keeps its own cross-axis coordinate, and travels the line's signed magnitude
 * rather than landing on it.
 */
const SWIPE_GEOMETRY: Record<
  SwipeDirection,
  { start: { x: number; y: number }; axis: "x" | "y"; end: number }
> = {
  left: { start: { x: 0.9, y: 0.5 }, axis: "x", end: 0.1 },
  right: { start: { x: 0.1, y: 0.5 }, axis: "x", end: 0.9 },
  down: { start: { x: 0.5, y: 0.2 }, axis: "y", end: 0.9 },
  up: { start: { x: 0.5, y: 0.5 }, axis: "y", end: 0.1 },
};

/**
 * One semantic finger travel (dismiss a card, page a carousel, open a drawer),
 * distinct from goal-seeking `scroll-to`. The start is `from` or the travel
 * spec's default; the end comes from exactly one of `direction`
 * ({@link SWIPE_GEOMETRY}, clamped short at the screen edge), `by` (signed
 * relative delta delivered exactly: an unanchored start slides on-screen to fit
 * it, an authored anchor fails instead), or `to`. Touch dispatches one
 * `gesture-swipe`; the pointer desktops (Chromium, macOS) have no touch, so a
 * swipe is a mouse drag (`gesture-drag`), where a `from` on a draggable node
 * hands the gesture to the app's own drag-and-drop exactly as a real mouse
 * would. `momentum` rides both dispatches.
 */
async function runSwipe(
  env: ActionEnv,
  step: {
    from?: GestureTarget;
    direction?: SwipeDirection;
    to?: GestureTarget;
    by?: { x?: number; y?: number };
    momentum?: boolean;
    duration?: number;
  }
): Promise<DirectiveOutcome> {
  // Both selector ends come from ONE settled tree, so neither is read before the
  // other's auto-wait. `from` leads the pair so a swipe where NEITHER end ever
  // appears is blamed on the anchor, the element the finger needs first.
  const ends = [step.from, step.to] as const;
  const selectors = ends.map((end) => (end && "selector" in end ? end.selector : undefined));
  // The finger goes down on `from`, so nothing may cover it there; `to` is
  // where it lifts, and a swipe that ends over a cover still moves the view
  // it started in.
  // Where the finger goes down when no selector names it: an authored point,
  // or the default start below (before an unanchored `by` slides it).
  const down =
    step.from && "x" in step.from
      ? { x: step.from.x, y: step.from.y }
      : !step.from
        ? step.direction
          ? SWIPE_GEOMETRY[step.direction].start
          : { x: 0.5, y: 0.5 }
        : undefined;
  const frames = await waitForFrames(env, selectors, false, ["swipe", undefined], down);
  if (frames === "aborted") return ABORTED_OUTCOME;
  if (!("frames" in frames)) return await targetMissReason(env, frames);
  const [fromFrame, toFrame] = frames.frames;

  // A selector end already resolved against a settled tree; with neither end
  // carrying one, `waitForFrames` read no tree, so this is the only wait between
  // the touch-down and whatever motion earlier steps left behind.
  let settle: GestureSettle = warned(frames);
  if (selectors.every((selector) => selector === undefined)) {
    settle = await settleForGesture(env, down);
    if (settle.aborted) return ABORTED_OUTCOME;
  }

  let toPoint: { x: number; y: number } | undefined;
  if (step.to) {
    const p = targetPointFromFrame(step.to, toFrame);
    if ("fail" in p) return p.fail;
    toPoint = p;
  }

  let start: { x: number; y: number };
  if (step.from) {
    const p = targetPointFromFrame(step.from, fromFrame);
    if ("fail" in p) return p.fail;
    start = p;
  } else if (step.direction) {
    // A fresh object: SWIPE_GEOMETRY is shared by every swipe in the process,
    // and the unanchored `by` arm below slides the local start in place.
    start = { ...SWIPE_GEOMETRY[step.direction].start };
  } else {
    start = { x: 0.5, y: 0.5 };
  }

  // Selector frames come from the platform's layout tree, so their centres are
  // not covered by parseTarget's [0, 1] validation - describeFrameSchema bounds
  // each field independently, so a conformant frame can still centre off-screen.
  // Never dispatch an off-screen touch-down, and never silently move an element
  // anchor to make the gesture valid.
  if (
    !Number.isFinite(start.x) ||
    start.x < 0 ||
    start.x > 1 ||
    !Number.isFinite(start.y) ||
    start.y < 0 ||
    start.y > 1
  ) {
    return {
      ok: false,
      reason: `swipe.from resolved outside the normalized screen: (${start.x}, ${start.y}); both coordinates must be between 0 and 1`,
    };
  }

  let end: { x: number; y: number };
  if (step.direction) {
    const g = SWIPE_GEOMETRY[step.direction];
    const travelVector =
      g.axis === "x" ? { x: g.end - g.start.x, y: 0 } : { x: 0, y: g.end - g.start.y };
    const axis = g.axis;
    const startOnTravelAxis = start[axis];
    // The preset line is the endpoint only for the unanchored default start; any
    // other anchor travels the preset's signed magnitude from where the finger
    // goes down, so an element in the last band of the axis still swipes in the
    // requested direction instead of reversing.
    const endOnTravelAxis = step.from ? clamp01(startOnTravelAxis + travelVector[axis]) : g.end;
    end = axis === "x" ? { x: endOnTravelAxis, y: start.y } : { x: start.x, y: endOnTravelAxis };
    // Clamping can only shorten travel, never flip its sign, so a below-floor
    // result means the anchor sits too near the edge to swipe.
    const travel = Math.abs(endOnTravelAxis - startOnTravelAxis);
    if (travel < SWIPE_MIN_TRAVEL) {
      return {
        ok: false,
        reason: `cannot swipe ${step.direction} from ${axis}=${startOnTravelAxis}: only ${travel} of travel to the screen edge, less than the minimum swipe travel of ${SWIPE_MIN_TRAVEL} — a tap, not a swipe`,
      };
    }
  } else if (step.by) {
    // `by` is a QUANTITATIVE delta — magnitude AND angle are the authored intent
    // — so it lands the exact vector or fails, never truncating an axis or
    // rotating a diagonal to fit. An axis overflows when start + by leaves [0, 1].
    const overflowAxis = (["x", "y"] as const).find((axis) => {
      const d = step.by![axis];
      return d !== undefined && (start[axis] + d < 0 || start[axis] + d > 1);
    });
    if (overflowAxis === undefined) {
      // Deliverable as authored: land the exact endpoint, an absent axis staying
      // put. No clamp touches it, so a delta one ulp inside the bound survives.
      end = {
        x: step.by.x !== undefined ? start.x + step.by.x : start.x,
        y: step.by.y !== undefined ? start.y + step.by.y : start.y,
      };
    } else if (step.from) {
      // A fixed anchor can't absorb the overflow: delivering the delta runs
      // off-screen, and clamping would truncate its magnitude or rotate its angle.
      const requested = step.by[overflowAxis]!;
      const raw = start[overflowAxis] + requested;
      return {
        ok: false,
        reason: `swipe.by.${overflowAxis} of ${requested} from ${overflowAxis}=${start[overflowAxis]} lands at ${raw}, off the normalized screen; reduce the delta so from + by stays within [0, 1]`,
      };
    } else {
      // Unanchored default start: slide each overflowing axis's start→end segment
      // into [0, 1], preserving the exact delta. The parser bounds |by[axis]| ≤ 1,
      // so a shift always exists.
      end = { x: start.x, y: start.y };
      for (const axis of ["x", "y"] as const) {
        const d = step.by[axis];
        if (d === undefined) {
          end[axis] = start[axis];
          continue;
        }
        const s = start[axis];
        const lo = Math.min(s, s + d);
        const hi = Math.max(s, s + d);
        const shift = lo < 0 ? -lo : hi > 1 ? 1 - hi : 0;
        start[axis] = s + shift;
        end[axis] = s + d + shift;
      }
    }
  } else {
    end = toPoint!;
    // The start guard's twin at the other end: `to` is the only spelling whose
    // endpoint can leave the screen, and only through a SELECTOR - an authored
    // `to: {x, y}` was already bounded by parseTarget. It runs before the travel
    // gate so an off-screen endpoint is reported as off-screen rather than as a
    // distance verdict it only incidentally passes.
    if (
      !Number.isFinite(end.x) ||
      end.x < 0 ||
      end.x > 1 ||
      !Number.isFinite(end.y) ||
      end.y < 0 ||
      end.y > 1
    ) {
      return {
        ok: false,
        reason: `swipe.to resolved outside the normalized screen: (${end.x}, ${end.y}); both coordinates must be between 0 and 1`,
      };
    }
    // A selector endpoint only resolves at run time, so the parser cannot see it
    // landing within tap range of the start. Gate on the travel VECTOR's
    // magnitude, so the boundary matches `by`/`direction` and stays monotonic in
    // distance.
    if (Math.hypot(end.x - start.x, end.y - start.y) < SWIPE_MIN_TRAVEL) {
      return {
        ok: false,
        reason: `swipe.to (${end.x}, ${end.y}) resolved within the minimum swipe travel of the start point (${start.x}, ${start.y}); aim it at a point or element farther from the start`,
      };
    }
  }

  const travel = {
    fromX: start.x,
    fromY: start.y,
    toX: end.x,
    toY: end.y,
    ...(step.duration !== undefined ? { durationMs: step.duration } : {}),
    ...(step.momentum === false ? { momentum: false } : {}),
  };
  let sent: unknown;
  try {
    sent = await invokeOnDevice(
      env,
      isPointerDesktop(env.device) ? "gesture-drag" : "gesture-swipe",
      travel
    );
  } catch (err) {
    // Both tools reject when cancelled mid-gesture; per ABORTED_OUTCOME that must
    // read as an aborted skip, never a step failure with the tool's message.
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    throw err;
  }

  // The momentum this swipe created is this step's business: a following point
  // target would otherwise touch down mid-deceleration, where the scroll view
  // eats the touch and both steps still report pass. Unconditional, since
  // `momentum: false` zeroes the finger's release velocity, not the app's
  // animations.
  if (supportsFlowTree(env.device.platform)) {
    try {
      await settleTree(env);
    } catch {
      // Tree-source outage AFTER the gesture landed: proceed as runSnapshot's
      // settle does rather than fail a swipe that happened.
    }
  }
  // settleTree returns undefined only on abort, which must read as the uniform
  // aborted skip, never a pass.
  if (env.signal?.aborted) return ABORTED_OUTCOME;
  return { ok: true, ...warnedBy(settle.warning, toolWarning(sent)) };
}

/** What a step changed on the device before it threw, by the error it threw. */
const actedBeforeThrow = new WeakMap<object, string>();

/** What the step that threw `err` changed on the device before it threw. */
export function actedOnThrow(err: unknown): string | undefined {
  return typeof err === "object" && err !== null ? actedBeforeThrow.get(err) : undefined;
}

function markActed(err: unknown, acted: string): unknown {
  if (typeof err === "object" && err !== null && !actedBeforeThrow.has(err)) {
    actedBeforeThrow.set(err, acted);
  }
  return err;
}

/**
 * Resolve `into` → tap to focus → wait for focus to land → type text via the
 * keyboard tool. With `clear: true`, the same keyboard call first empties the
 * field, so the text replaces the old value instead of joining it; the step
 * fails instead when focus stayed on another field. Unless
 * `submit` is explicitly `false`, a trailing Enter commits the value and
 * dismisses the keyboard so it can't obscure later steps (chained form fields
 * ending in an explicit submit `tap` should pass `submit: false`).
 */
async function runType(
  env: ActionEnv,
  step: { into: FlowSelector; text: string; clear?: boolean; submit?: boolean }
): Promise<DirectiveOutcome> {
  const resolved = await waitForTouchFrame(env, step.into, "text", true);
  if ("fail" in resolved) return resolved.fail;
  const { frame } = resolved;
  // The tree `into` was resolved on, read before the tap: the `clear` guard
  // below tells a tap that moved focus (a web `<label for>` moves it to its
  // field, which need not overlap the label) from one that left it on another
  // field. No tree keeps the guard on.
  const before = env.lastRead?.tree;
  const focusTap = await invokeOnDevice(env, "gesture-tap", getDescribeTapPoint(frame));
  // Keys are injected at the HID level and go to whatever holds focus, so the
  // tap→type gap must cover the app's focus round-trip (see the constants).
  if (!(await sleepOrAbort(TYPE_FOCUS_SETTLE_MS, env.signal))) {
    return ABORTED_OUTCOME;
  }
  let acted = "tapped its field";
  try {
    const elsewhere = await waitForFocus(env, step.into, frame);
    // waitForFocus returns undefined on abort as well as on focus — re-check
    // before every keyboard dispatch (the keyboard tool has no abort handling of
    // its own), so a cancelled run can never type into whatever the app has
    // focused after the caller gave up.
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    // `clear` empties whichever field has focus. When the tap left focus on
    // another field, clearing would destroy that field's value while the step
    // passed.
    if (
      step.clear &&
      elsewhere !== undefined &&
      (before === undefined ||
        collectFocused(before, []).some((n) => framesOverlap(n.frame, elsewhere.node.frame)))
    ) {
      const holder = elementLine(elsewhere.data, env.device.id, elsewhere.node);
      return {
        ok: false,
        reason:
          `the tap on ${describeSelector(step.into)} left focus on ${holder}, so nothing ` +
          "was cleared or typed. Point `into` at the editable field itself",
        acted,
      };
    }
    // The keyboard backends still clear and then type as two edits, but one
    // call lets iOS, Android, and Chromium refuse un-typeable text before they
    // clear the field.
    acted = step.clear
      ? "may have cleared its field or typed a part of its text"
      : "may have typed a part of its text";
    await invokeOnDevice(env, "keyboard", {
      text: step.text,
      ...(step.clear === true ? { clear: true } : {}),
    });
  } catch (err) {
    throw markActed(err, acted);
  }
  if (step.submit !== false) {
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    // Enter goes in its own keyboard call because the tool rejects a combined
    // `{ text, key }` outright (see ../keyboard/index.ts). On an Android TV
    // target this call is also the one that fails: `typeTv` rejects `key`
    // unconditionally, so the text lands and the submit errors. (Android TV is
    // the TV kind that reaches here at all — an Apple TV stops at the focus tap
    // above, whose `gesture-tap` resolves simulator-server, which rejects a tvOS
    // UDID.)
    try {
      await invokeOnDevice(env, "keyboard", { key: "enter" });
    } catch (err) {
      // An error, as a throw from the step is: the text is in the field.
      return {
        ok: false,
        error: true,
        reason: err instanceof Error ? err.message : String(err),
        acted: "typed its text",
      };
    }
  }
  return { ok: true, ...warnedBy(resolved.warning, toolWarning(focusTap)) };
}

/**
 * The warning a condition's result owes a cut tree ({@link DescribeTreeData.truncated})
 * when the part past the cut could change it; undefined on a tree with no cut.
 *
 * No shown element before the cut matched: the absence warning, for a `hidden` that
 * passes and a `when:` guard that is not met (`absence`). A `text` check: the
 * container warning, unless it passes on the element's own text. The rest of
 * the text holds only the elements before the cut, and a `contains` can pass
 * on two parts the cut was between. On Chromium the walk marks each element
 * whose text the cut shortened (`cutInside`), so only those warn, with or
 * without hoisted text; the native walkers have one flag for many cut points,
 * so there each container (`subtreeText`) warns.
 */
function cutConditionWarning(
  data: DescribeTreeData,
  step: {
    condition: WaitCondition;
    selector: FlowSelector;
    expectedText?: string;
    textMatch?: TextMatchMode;
  },
  matches: DescribeNode[],
  passed: boolean,
  absence: boolean,
  macos: boolean
): string | undefined {
  if (!data.truncated) return undefined;
  if (!matches.some(isShown)) {
    if (!absence) return undefined;
    const indexCount =
      step.selector.index !== undefined && matches.length === 0
        ? indexedPick(withoutKeyboard(data.tree), step.selector).count
        : 0;
    return cutAbsenceWarning(step.selector, indexCount);
  }
  if (step.condition !== "text" || step.expectedText === undefined) return undefined;
  const node = textCheckTarget(matches, macos);
  if (node === undefined || macFieldText(node, macos) !== undefined) return undefined;
  const cut = data.source === "cdp-dom" ? node.cutInside === true : node.subtreeText !== undefined;
  if (!cut) return undefined;
  const mode = step.textMatch ?? "contains";
  if (passed && textMatches(nodeText(node), step.expectedText, mode)) return undefined;
  return cutContainerWarning(step.selector);
}

/**
 * Whether the covers the app's library names could change a condition's
 * result on a read that has none of them. A cover only takes a match off the
 * screen, so `visible` that fails and `hidden` that passes stand, as does a
 * `text` with no match; `exists` ignores covers.
 */
function coversCouldChange(
  condition: WaitCondition,
  result: boolean,
  matches: readonly DescribeNode[]
): boolean {
  switch (condition) {
    case "exists":
      return false;
    case "visible":
      return result;
    case "hidden":
      return !result;
    case "text":
      return matches.length > 0;
  }
}

/**
 * Poll a condition against the flow tree until it holds or `timeoutMs` passes.
 * One engine behind both conditional directives — they differ only in budget:
 *
 * - `await` (action-length default, overridable per step via `timeout:`) — a
 *   real wait for a transition. Evaluating it here rather than delegating to the
 *   `await-ui-element` tool gives it the same loose bare-string semantics and
 *   the same full-hierarchy tree source as every other selector directive; the
 *   raw `tool: await-ui-element` step remains the escape hatch for custom
 *   poll/bundleId.
 * - `assert` ({@link DEFAULT_ASSERT_TIMEOUT_MS}) — a correctness check that only
 *   absorbs the latency of an update landing a frame after an action.
 *
 * Applies the shared blind-read guard ({@link isBlindRead}), the same one
 * `await-ui-element` polls with: an EMPTY tree is not
 * trustworthy evidence for `hidden` (the only condition an empty tree satisfies)
 * when the adapter flagged the read as degraded or the selector had matched on
 * an earlier poll — a transient blank frame mid-navigation must not confirm the
 * element left.
 *
 * A read the source cut at a size limit is trusted like any other: the cut
 * never changes a result. When the part past the cut could change it, the
 * outcome carries a warning ({@link cutConditionWarning}), and a miss of
 * `await`/`assert` says that the element can be past the cut.
 *
 * A read with no answer from the app's library (`hitCheckMissing`) judges
 * only a result that covers could not change ({@link coversCouldChange}), and
 * only with a match: with none, the element may be a control that only the
 * library adds to the tree. Otherwise the poll goes on, to the connect
 * budget while the library is not connected or the service not running (with
 * an old library, to the condition's own deadline: the element can still
 * go), and the step errors when the last
 * read is still such a read: the app was not judged.
 */
async function waitForCondition(
  env: ActionEnv,
  step: {
    condition: WaitCondition;
    selector: FlowSelector;
    expectedText?: string;
    textMatch?: TextMatchMode;
  },
  timeoutMs: number,
  // Word a stale selector's miss (an extra read): `await` and `assert` only,
  // never a `when:` guard, whose unmet condition is a clean skip.
  explain?: MissContext
): Promise<DirectiveOutcome> {
  const explainMiss = explain !== undefined;
  const started = Date.now();
  const deadline = started + timeoutMs;

  // The last TRUSTED read's matches.
  let lastMatches: ReturnType<typeof findAll> = [];
  // The read `lastMatches` came from, for the reason that quotes its text.
  let lastData: DescribeTreeData | undefined;
  let fetchError: string | undefined;
  let everMatched = false;
  // Date.now() of the most recent TRUSTED read — undefined until one lands.
  // Post-loop it anchors the dark-tail measurement.
  let lastTrustedReadAt: number | undefined;
  // Whether the LAST completed read attempt was trusted — assigned on every pass
  // through the loop, so post-loop it describes the final poll.
  let lastReadTrusted: boolean;
  // The hint of the last read when it was a `hidden` read of a Mac app's
  // fallback walk, which is always blind: it names the cause, which the
  // reasons below must not call an empty tree.
  let fallbackHint: string | undefined;
  let finalPoll = false;
  const macos = env.device.platform === "macos";
  // The record of the last read that judged nothing for want of the app's
  // library. Only a judged read clears it: a read that fails or comes back
  // blind (the app relaunching) says nothing about the library.
  let unjudged: HitCheckMissing | undefined;
  let measured = false;
  let libraryState: string | undefined;

  for (;;) {
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    try {
      const data = await readFlowTree(env);
      const matches = flowFindAll(data.tree, step.selector);
      everMatched ||= matches.length > 0;
      fetchError = undefined;
      let blind = isBlindRead(data, everMatched, step.condition);
      if (
        !blind &&
        data.hitCheckMissing &&
        // With no match, the element may be a control only the library adds.
        (matches.length === 0 ||
          coversCouldChange(
            step.condition,
            evaluateCondition(step.condition, step.expectedText, matches, step.textMatch, macos),
            matches
          ))
      ) {
        unjudged = data.hitCheckMissing;
        blind = true;
      } else if (!blind) {
        unjudged = undefined;
      }
      if (!blind) {
        lastMatches = matches;
        lastData = data;
        lastTrustedReadAt = Date.now();
        // The element the condition judges: a `text` check's target, else the
        // first shown match, else the first match.
        const node =
          step.condition === "text"
            ? textCheckTarget(matches, macos)
            : (firstInReadingOrder(matches.filter(isShown)) ?? firstInReadingOrder(matches));
        const partText = env.onResolve
          ? partTextOf(env, data, step.selector, step.condition, matches, node)
          : undefined;
        env.onResolve?.({
          selector: step.selector,
          data,
          node,
          ...(partText !== undefined ? { partText } : {}),
        });
      }
      lastReadTrusted = !blind;
      fallbackHint =
        blind && step.condition === "hidden" && data.source === "macos-fallback"
          ? data.hint
          : undefined;
      if (
        !blind &&
        evaluateCondition(step.condition, step.expectedText, matches, step.textMatch, macos)
      ) {
        return {
          ok: true,
          ...warnedBy(
            cutConditionWarning(data, step, matches, true, step.condition === "hidden", macos)
          ),
        };
      }
    } catch (err) {
      fetchError = err instanceof Error ? err.message : String(err);
      // A throw is as blind as an empty tree — `lastMatches` still holds the
      // previous trusted read, which must not pass for current evidence.
      lastReadTrusted = false;
    }
    // The library dials seconds after the app shows: a short `timeout` or the
    // assert grace waits for it, and is then judged on the first read it
    // answers. No wait updates a library; a service can still start.
    const waitUntil =
      unjudged !== undefined && unjudged.cause !== "too-old"
        ? Math.max(deadline, started + NATIVE_DEVTOOLS_CONNECT_BUDGET_MS)
        : deadline;
    if (Date.now() >= waitUntil) {
      if (!finalPoll) {
        finalPoll = true;
        continue;
      }
      if (unjudged !== undefined && unjudged.cause !== "too-old" && !measured) {
        measured = true;
        const m = await measureLibrary(env, unjudged);
        if (m === undefined) return ABORTED_OUTCOME;
        if (m === "connected") continue;
        unjudged = m.missing;
        libraryState = m.state;
      }
      break;
    }
    const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(0, waitUntil - Date.now()));
    if (!(await sleepOrAbort(sleepMs, env.signal))) {
      return ABORTED_OUTCOME;
    }
  }

  if (unjudged) {
    return {
      ok: false,
      indeterminate: true,
      error: true,
      reason: missingLibraryReason(
        unjudged,
        `so the runner cannot judge ${step.condition} on ${describeSelector(step.selector)}`,
        libraryState
      ),
    };
  }

  // Post-timeout verdict — unknown must not masquerade as false. Three tiers of
  // evidence quality:
  //
  // 1. No trusted read in the whole window: every fetch threw or returned a
  //    blind tree. Such a probe cannot vouch for "condition false" for ANY
  //    condition.
  // 2. Trusted reads existed but the window went dark at the end: the FINAL read
  //    attempt was blind or threw AND the last trusted read lies more than
  //    {@link CONDITION_DARK_TAIL_TOLERANCE_MS} behind the loop's exit. The
  //    condition becoming true is exactly the transition being waited on, so an
  //    observation from before the darkness says nothing about the deadline — a
  //    determinate verdict built from it would let a dying tree source fake a
  //    clean report. `hidden` is held to a stricter bar: there "condition false"
  //    means the element was VISIBLE, and the element leaving is the transition
  //    itself — so ANY untrusted final read leaves gone-ness unconfirmable.
  // 3. Dark tail within the tolerance — a genuine last-poll blip: the trusted
  //    reads still describe the window, so a transient error on the trailing
  //    poll must not flip a clean skip into a hard error. The determinate
  //    verdict stands, with the failed final read appended rather than dropped.
  const fallbackReason = `could not confirm the element is hidden: ${fallbackHint}`;
  if (lastTrustedReadAt === undefined) {
    return {
      ok: false,
      indeterminate: true,
      reason: fetchError
        ? `could not read the UI tree: ${fetchError}`
        : fallbackHint
          ? fallbackReason
          : "could not evaluate the condition — every read of the UI tree was empty or degraded",
    };
  }
  if (!lastReadTrusted) {
    // `hidden` with an evidence gap: the element matched on an earlier trusted
    // read and the FINAL read attempt was blind or threw, so gone-ness can't be
    // confirmed — no blip tolerance here (tier 2's stricter bar). A trusted
    // read WITHOUT a visible match would have satisfied `hidden` inside the
    // loop, so a trusted final read falls through to the determinate "still
    // visible" below with `lastMatches` fresh from that read.
    if (step.condition === "hidden") {
      return {
        ok: false,
        indeterminate: true,
        reason: fetchError
          ? `could not confirm the element is hidden — it was visible earlier, but the last UI read failed: ${fetchError}`
          : fallbackHint
            ? fallbackReason
            : "could not confirm the element is hidden — it was visible earlier, but the last UI reads were empty",
      };
    }
    const darkTailMs = Date.now() - lastTrustedReadAt;
    if (darkTailMs > CONDITION_DARK_TAIL_TOLERANCE_MS) {
      return {
        ok: false,
        indeterminate: true,
        reason: fetchError
          ? `could not evaluate the condition — the UI tree was unreadable for the final ${darkTailMs}ms of the window: ${fetchError}`
          : `could not evaluate the condition — the UI tree reads were empty or degraded for the final ${darkTailMs}ms of the window`,
      };
    }
  }
  // Tier 3 (or a trusted final read): the verdict is determinate; a blip's
  // failed final read is appended, not dropped.
  const blipNote =
    !lastReadTrusted && fetchError
      ? ` (the final poll could not read the UI tree: ${fetchError})`
      : "";
  // The index named none of the matches: say how many there are. On a cut
  // tree more can match past the cut: an `await`/`assert` says so, and a
  // `when:` guard gets the absence warning.
  if (lastMatches.length === 0 && step.condition !== "hidden" && lastData !== undefined) {
    const count =
      step.selector.index === undefined
        ? 0
        : indexedPick(withoutKeyboard(lastData.tree), step.selector).count;
    if (count > 0) {
      const cut = lastData.truncated === true;
      const missed = indexMissReason(step.selector, count, cut);
      if (explainMiss || !cut) {
        return { ok: false, reason: (cut ? cutMissReason(missed) : missed) + blipNote };
      }
      return {
        ok: false,
        reason: missed + blipNote,
        ...warnedBy(cutConditionWarning(lastData, step, lastMatches, false, true, macos)),
      };
    }
  }
  // Nothing matched: say so when the selector looks stale.
  if (explainMiss && lastMatches.length === 0 && step.condition !== "hidden") {
    const stale = await staleSelectorReason(env, step.selector, undefined, {
      ...explain,
      ignoresKeys: true,
    });
    if (stale === "aborted") return ABORTED_OUTCOME;
    if (stale) return { ok: false, reason: stale + blipNote };
  }
  const reason = assertReason(
    step.condition,
    step.selector,
    step.expectedText,
    step.textMatch,
    lastMatches,
    macos,
    // The text of an element is the only part of a reason that comes off
    // the screen, where a field shows a typed secret.
    (node, read) => (lastData ? quotedText(lastData, env.device.id, node, read) : read(node)),
    (node) => (lastData ? quotedCover(lastData, env.device.id, node) : (node.coveredBy ?? ""))
  );
  // An `await`/`assert` miss on a cut tree: the element can be past the cut. A
  // `when:` guard is not met, and gets the absence warning instead.
  const cutMiss =
    explainMiss &&
    lastData?.truncated === true &&
    step.condition !== "hidden" &&
    !lastMatches.some(isShown);
  return {
    ok: false,
    reason: (cutMiss ? cutMissReason(reason) : reason) + blipNote,
    ...warnedBy(
      lastData && !cutMiss
        ? cutConditionWarning(lastData, step, lastMatches, false, !explainMiss, macos)
        : undefined
    ),
  };
}

// `await: { idle: true }` asks one question a selector condition cannot: has
// the screen stopped moving? It is deliberately NOT an identity check — a
// dropped tap leaves the source screen perfectly idle — so it belongs next to
// the element check that says WHICH screen, never instead of it.
//
// It never fails a run. A screen that keeps moving is usually a property of the
// app rather than a regression — a video, a shimmer, a carousel — and on Android
// it is also routine: that tree carries live text, so a ticking timer or a
// relative timestamp moves it on every read, where the iOS tree cannot see
// either. Hard-failing on a signal that sensitive, and that different per
// platform, turns one flow file into two verdicts. So a screen that never
// settles is reported as a WARNING on a passing step, naming what to look at.

/**
 * The cadence, the interval count and the defaults live in flow-utils beside the
 * parser, which needs every one of them to reject a wait that could never
 * contain the settle it asks for. Aliased here for readability.
 */
const MIN_STILL_INTERVALS = IDLE_MIN_STILL_INTERVALS;

/**
 * How much budget must be left for another round to be worth STARTING — checked
 * before the poll sleep, so it is spent on the sleep and the round that follows
 * begins with whatever is left. What it rules out is starting a round in the
 * last few milliseconds of the step, where the capture is skipped and the read
 * abandoned, and both absences used to be recorded as facts about the device
 * rather than as the step running out of time. The first round always runs, so
 * an unusually short `timeout:` still buys one honest look.
 */
const MIN_ROUND_BUDGET_MS = IDLE_POLL_MS;

/**
 * The screen settled, but something small on it moved while it did. A spinner is
 * the case that matters: far too small to move the screen (a stock one measured
 * 50-66 changed pixels of a phone capture — see LOCALIZED_MOTION_MIN_PIXELS) and
 * it does not move the tree either, since it spins in a layer without its box
 * ever changing — so both halves of the check agree the screen is at rest while
 * it is still loading.
 *
 * The claim is about the settle being reported, not the whole step: the flag is
 * set by ANY interval of the winning hold and cleared with the hold.
 */
const LOCALIZED_MOTION_WARNING =
  `the screen settled, but a small part of it was still changing while it did — a spinner, a ` +
  `caret, a progress dot. If it is a loading spinner then the screen had not finished loading, ` +
  `and stillness cannot tell those apart: look at what is moving, and gate the next action on ` +
  `the element the loading produces rather than on this settle.`;

/**
 * How long a tree read may go unanswered before the SOURCE is what stopped
 * working, rather than the step running out of time.
 *
 * A read is still given the whole remaining budget — a tree read on a busy
 * screen genuinely takes seconds, and Android's `uiautomator dump` allows itself
 * twenty — so this is not a bound on the read. It is the size of the gap that
 * separates the two reasons a read fails to come back: the last read of a step
 * routinely times out with a couple of hundred milliseconds to its name, and
 * that is the step ending; one abandoned with seconds of budget in hand is a
 * source that has wedged.
 *
 * The budget alone cannot make that split, because every read here is abandoned
 * at the deadline: how much it had is a fact about the step's arithmetic, not
 * about the source. So this is also the margin an abandoned read must beat the
 * SLOWEST read that came back by. A source answering in 2.5s has proved a 2.1s
 * read means nothing; one answering in 100ms has proved a 6.9s read is a wedge.
 */
const HUNG_TREE_READ_MS = 2_000;

/**
 * Evidence-gap bound for the post-loop verdict, and the idle twin of
 * {@link CONDITION_DARK_TAIL_TOLERANCE_MS}: how much of the end of the wait the
 * tree source may have spent failing before "the source stopped answering" is
 * the better account of the window than whatever the screen was doing. A blip is
 * expected mid-settle — the loop restarts the hold and carries on — and the read
 * that happens to END the step is no more meaningful than any other.
 *
 * Counted in ROUNDS rather than in milliseconds, unlike its `waitForCondition`
 * twin, because a round here is not a poll: it is `Promise.all([read, capture])`
 * and lasts `max(read, capture)`, neither half held to a poll —
 * `capturePixelsWithin` grants a capture seconds of its own
 * (PIXEL_CAPTURE_TIMEOUT_MS) and the read gets what is left of the step. A
 * wall-clock tolerance therefore expired whenever a round merely ran long, which
 * a capture backend that is slow but working is enough to do.
 *
 * One unanswered round is what a blip costs. Consecutive ones mean the source
 * went dark, which is the window this step cannot describe.
 */
const IDLE_TOLERATED_DARK_READS = 1;

/** How the last tree read ended. Only `value` licenses a verdict about the app. */
type TreeReadOutcome = "value" | "error" | "timeout" | "blind";

/**
 * Whether a read that ARRIVED still cannot be reasoned from: an empty tree that
 * the reader itself flagged as degraded.
 *
 * The same guard `waitForCondition` applies, minus its `everMatched` term. That
 * one exists so an empty read cannot confirm an element left the screen; this
 * check has no such claim to protect, and an ordinary blank screen has to stay
 * an observation here — it is what resets both holds, and what the "the UI tree
 * stayed empty" warning is about.
 *
 * What is left is the flags the reader attaches when it could not see the app:
 * an unattached Vega automation toolkit surfaces exactly this way
 * (`flow-vega-tree.ts`), and so does an AX service asking to be relaunched.
 */
function isBlindTreeRead(data: DescribeTreeData): boolean {
  return data.tree.children.length === 0 && Boolean(data.hint || data.should_restart);
}

/**
 * Wait until the screen has content and stops moving — in the UI tree AND in the
 * rendered pixels.
 *
 * Both signals are required because each is blind to what the other sees. The
 * tree cannot see presentation-layer motion: an iOS push or modal dismissal
 * commits its hierarchy up front and then animates a layer, and a cross-fade or
 * a scrim moves no node at all. Pixels cannot see a tree that is still churning
 * behind an unchanged-looking surface, and anything genuinely animated forever
 * (a video, a shimmer) would make a pixel-only settle unsatisfiable on a screen
 * the tree calls ready.
 *
 * This is `await-screen-idle`'s question asked against the tree the directives
 * actually resolve against. It returns early the moment the screen is still.
 *
 * A screen that never settles spends the whole timeout and then passes with a
 * warning (see the section note above). Only an unreadable window is a hard
 * stop, and it is `indeterminate` — the check could not run, which is not a
 * verdict about the app.
 *
 * Every verdict is drawn from the LAST round that observed something, never from
 * a latch remembering that the screen was once still.
 */
async function waitForIdle(
  env: ActionEnv,
  step: Extract<FlowStep, { kind: "idle" }>
): Promise<DirectiveOutcome> {
  const timeoutMs = step.timeout ?? IDLE_DEFAULT_TIMEOUT_MS;
  const stableFor = step.stableFor ?? IDLE_DEFAULT_STABLE_FOR_MS;
  // Resolved once: it depends only on the device, and on iOS it costs a
  // runtime probe the capture path memoizes anyway.
  const maskTopFraction = await statusBarMaskFraction(env.device);
  const deadline = Date.now() + timeoutMs;

  // Two hold clocks, because the tree can settle while the pixels have not.
  // The combined one decides; the tree-only one feeds the degraded report at
  // the bottom, for a run whose captures never produced a comparable pair.
  let treeSignature: string | undefined;
  let treeSince = 0;
  let treeStillIntervals = 0;
  let treeSettledAtLastRead = false;
  let previousFrame: PixelFrame | undefined;
  let bothSince = 0;
  let stillIntervals = 0;
  // How long the hold running at the last observed interval had lasted, so the
  // report at the bottom can say what the wait reached rather than asserting it
  // reached nothing — a settle needs an interval COUNT as well as a duration,
  // and the count is the term a short wait usually misses.
  let heldForMs = 0;
  // Small, persistent motion seen across the intervals that produced the current
  // hold. Cleared with the hold, so it only describes the settle being reported.
  let localizedMotionDuringHold = false;

  let readsSucceeded = 0;
  // Reads that came back with a tree AND something in it. Only these can measure
  // an interval, so this — not readsSucceeded — is what the "too few reads to
  // judge" guard at the bottom counts. A blank read is an observation (it resets
  // both holds) but never evidence about motion.
  let contentReads = 0;
  // Definitely assigned: the loop below always completes at least one round,
  // and every arm of that round sets it.
  let lastRead!: TreeReadOutcome;
  let treeErrorMessage: string | undefined;
  // Whether the last read that CAME BACK was a degraded one, and the repair it
  // named if it named one. Both are cleared by a read that carried a tree and
  // survive an abandoned one, exactly as treeErrorMessage does, so a degraded
  // tail is not thrown away by a closing round that merely ran out of budget.
  // `should_restart` arrives without a hint, so the flag cannot be inferred from
  // the message.
  let treeReadBlind = false;
  let blindHint: string | undefined;
  // Rounds since the last read that ANSWERED. Post-loop this is the dark tail. A
  // blank read clears it — it is an observation; see the blank branch.
  let darkReads = 0;
  let treeReadHung = false;
  // The slowest read that came back at all. A source cannot be called wedged
  // over a read cut off in less time than it has already been seen to need.
  let slowestAnsweredReadMs = 0;
  let sawContent = false;
  let pixelsEverMoved = false;
  // Whether two captures were ever put side by side. NOT "a capture failed": the
  // warning below is about a screen no pair could be read from, and one dropped
  // frame in a run of twenty says nothing about that.
  let comparedAPair = false;
  let firstCapture = true;
  // What the captures had to say: on a foldable whose panel could not be
  // resolved, that they are of the cover panel.
  let panelWarning: string | undefined;

  for (;;) {
    if (env.signal?.aborted) return ABORTED_OUTCOME;
    // The tree read is bounded by what is left of the step's budget, the same
    // way the capture is. Without that bound `timeout:` was not an upper bound
    // at all: no describe path takes a signal, and a wedged one (a hung
    // ViewInspector RPC, an `adb` that has stopped answering) ran the round past
    // the deadline.
    const roundBudget = Math.max(1, deadline - Date.now());
    const roundStartedAt = Date.now();
    // Timed on the read itself rather than on the round: a round is the SLOWER
    // of its two halves, and the hung-source check compares how long this source
    // takes to answer, not how long the capture beside it took.
    let answeredReadMs: number | undefined;
    // Read both signals from as close to one instant as possible: they describe
    // the same screen, and any gap between them is a window motion hides in.
    // They travel over different channels, so serializing them would double the
    // round without buying anything.
    const [read, frame] = await Promise.all([
      settleWithin(readFlowTree(env), roundBudget, env.signal).then((r) => {
        answeredReadMs = Date.now() - roundStartedAt;
        return r;
      }),
      capturePixelsWithin(env, deadline, firstCapture),
    ]);
    firstCapture = false;
    panelWarning ??= frame?.warning;
    // A capture abandoned by an abort comes back indistinguishable from one that
    // failed, and no verdict may be derived from a run that was cancelled.
    if (env.signal?.aborted || read.type === "aborted") return ABORTED_OUTCOME;

    // Every read that CAME BACK — with a tree or with a failure — is evidence
    // of how slow this source can be while still answering. That is the only
    // yardstick an abandoned read can be measured against; see
    // HUNG_TREE_READ_MS.
    if (read.type !== "timeout" && answeredReadMs !== undefined) {
      slowestAnsweredReadMs = Math.max(slowestAnsweredReadMs, answeredReadMs);
    }

    if (read.type === "timeout") {
      // The read did not come back inside the round. That is the absence of an
      // observation, not an observation: it neither refutes the last known
      // tree state nor stands in for one, so the hold state is left as it was
      // and the bottom decides what, if anything, it means.
      lastRead = "timeout";
      darkReads += 1;
      // ...except for one thing it may say. A read abandoned with seconds of
      // budget left, AND with seconds more than this source has ever needed to
      // answer, is a source that has wedged rather than a step that ran out of
      // time. A read cut off before it beat the source's own slowest answer
      // proves nothing about it.
      if (
        roundBudget >= HUNG_TREE_READ_MS &&
        roundBudget > slowestAnsweredReadMs + HUNG_TREE_READ_MS
      ) {
        treeReadHung = true;
      }
    } else if (read.type === "value" && isBlindTreeRead(read.value)) {
      // A read that arrived but cannot be reasoned from. Counted with the dark
      // reads, not with the answers: the source responded, but not about the
      // app. Like an abandoned read it is the absence of an observation, so the
      // hold state is left as it was.
      lastRead = "blind";
      darkReads += 1;
      treeReadBlind = true;
      blindHint = read.value.hint;
    } else if (read.type === "error") {
      // A tree-source blip mid-animation is expected; keep polling. Only its
      // presence on the LAST read is reportable.
      lastRead = "error";
      darkReads += 1;
      treeErrorMessage = read.error;
      treeSignature = undefined;
      previousFrame = undefined;
      treeSince = 0;
      treeStillIntervals = 0;
      treeSettledAtLastRead = false;
      bothSince = 0;
      stillIntervals = 0;
    } else {
      lastRead = "value";
      readsSucceeded += 1;
      darkReads = 0;
      treeErrorMessage = undefined;
      treeReadBlind = false;
      blindHint = undefined;
      // It answered, so whatever wedged it has cleared.
      treeReadHung = false;
      const tree = read.value.tree;
      if (tree.children.length === 0) {
        // Blank or still loading, and undegraded — the reader vouches for the
        // emptiness (the branch above took the reads it does not). Never
        // "settled", and it resets both holds. Unlike a failed read this IS an
        // observation, so it also clears the tree-only verdict.
        treeSignature = undefined;
        previousFrame = undefined;
        treeSince = 0;
        treeStillIntervals = 0;
        treeSettledAtLastRead = false;
        bothSince = 0;
        stillIntervals = 0;
      } else {
        sawContent = true;
        contentReads += 1;
        const signature = treeFingerprint(tree);
        const now = Date.now();

        // Stillness is a property of an INTERVAL, so no verdict comes from one
        // observation — and, per MIN_STILL_INTERVALS, none from one interval
        // either. `stableFor: 0` therefore still means three reads: a single
        // agreeing pair can be two points of an animation that reversed between
        // them.
        const treeHeld = signature === treeSignature;
        treeSignature = signature;
        if (!treeHeld) {
          treeSince = now;
          treeStillIntervals = 0;
        } else {
          treeStillIntervals += 1;
        }
        treeSettledAtLastRead =
          treeStillIntervals >= MIN_STILL_INTERVALS && now - treeSince >= stableFor;

        // A missing frame is the ABSENCE of visual evidence — evidence neither of
        // stillness nor of motion. Hence three states rather than two: `true` a
        // compared pair held, `false` a compared pair moved, `undefined` no pair
        // to compare. Only the middle one may break the hold. Reading the
        // absence as `false` made a dropped frame DESTROY the hold rather than
        // merely fail to extend it, so a backend dropping the odd frame could
        // serve no hold longer than the gap between drops.
        let pixelsHeld: boolean | undefined;
        let localizedThisInterval = false;
        if (frame !== undefined) {
          if (previousFrame !== undefined) {
            comparedAPair = true;
            const change = comparePixels(previousFrame, frame, maskTopFraction);
            if (change === "moving") {
              pixelsEverMoved = true;
              pixelsHeld = false;
            } else {
              pixelsHeld = true;
              localizedThisInterval = change === "localized";
            }
          }
          // Only a frame that arrived replaces the reference. Overwriting it
          // with `undefined` on a missed capture cost the NEXT round its
          // comparison too, so one slow capture blinded two intervals. Holding
          // the last good frame asks the same question across the gap, over a
          // longer interval.
          previousFrame = frame;
        }

        if (!treeHeld || pixelsHeld === false) {
          // Something was seen to move. Only an observation breaks the hold.
          bothSince = now;
          stillIntervals = 0;
          heldForMs = 0;
          localizedMotionDuringHold = false;
        } else if (pixelsHeld === true) {
          stillIntervals += 1;
          heldForMs = now - bothSince;
          if (localizedThisInterval) localizedMotionDuringHold = true;
          if (stillIntervals >= MIN_STILL_INTERVALS && heldForMs >= stableFor) {
            return {
              ok: true,
              ...warnedBy(
                localizedMotionDuringHold ? LOCALIZED_MOTION_WARNING : undefined,
                panelWarning
              ),
            };
          }
        }
        // Otherwise the tree held and no pair could be compared: this round
        // measured no interval and refutes none, so the hold state is left as it
        // was. It cannot settle the screen on its own — an interval is only ever
        // counted from a compared pair — so a run whose captures all go missing
        // still ends at the bottom, never in a pass.
      }
    }

    if (env.signal?.aborted) return ABORTED_OUTCOME;
    const left = deadline - Date.now();
    if (left < MIN_ROUND_BUDGET_MS) break;
    if (!(await sleepOrAbort(Math.min(IDLE_POLL_MS, left), env.signal))) return ABORTED_OUTCOME;
  }

  // An unreadable window is never a verdict about the app. Which flavour of
  // unreadable it was decides the repair, so they stay apart.
  const unreadable = (underlying: string): DirectiveOutcome => ({
    ok: false,
    indeterminate: true,
    // The underlying reader reports an instrumentation failure, whose remedy
    // (relaunch the app) is the wrong repair for the commonest cause here: the
    // app is simply not in the foreground, which reads exactly the same from the
    // tree source. Name that first.
    reason:
      `could not read the UI tree while waiting for the screen to settle — check the app is ` +
      `still in the foreground (a backgrounded app reads the same as an uninstrumented one). ` +
      `Underlying error: ${underlying}`,
  });

  // The other flavour: the source answered, and said it could not see the app.
  // Its own repair is the right one here — an unattached toolkit or a dropped AX
  // service is exactly what this shape means — so it is quoted, not replaced.
  const degraded = (): DirectiveOutcome => ({
    ok: false,
    indeterminate: true,
    reason:
      `the UI tree read back empty and degraded while waiting for the screen to settle, so the ` +
      `screen was never observed — this is the reader reporting it could not see the app, not ` +
      `the app rendering nothing` +
      (blindHint === undefined ? "" : `. ${blindHint}`),
  });

  if (readsSucceeded === 0) {
    if (treeErrorMessage !== undefined) return unreadable(treeErrorMessage);
    if (treeReadBlind) return degraded();
    return {
      ok: false,
      indeterminate: true,
      reason:
        `the tree source never answered within the step's ${timeoutMs}ms — raise this step's ` +
        `\`timeout:\` if it is merely slow (a tree read on a busy screen can take seconds), or ` +
        `repair it if it has stopped answering altogether`,
    };
  }
  // Reads worked, then stopped: a backgrounded app, a dropped instrumentation
  // session. One early success does not license a verdict drawn from a window
  // that went dark afterwards. (A read that merely ran out of budget is NOT this
  // case — it is the step ending, and the evidence below still stands.)
  //
  // Measured as a tail, not as a single read: the source failing on the last
  // poll and the source having stopped answering are different windows, and only
  // the second is unreadable. See IDLE_TOLERATED_DARK_READS.
  //
  // The tail is what decides, NOT how its last round happened to end: a round
  // that runs out of budget mid-read ends as a `timeout` however dead the source
  // is, so requiring `error` here would discard the whole accumulated tail.
  // `treeErrorMessage` survives an abandoned read and is cleared by a successful
  // one, so it means exactly "the last read that came back did so as a failure".
  if (treeErrorMessage !== undefined && darkReads > IDLE_TOLERATED_DARK_READS) {
    return unreadable(treeErrorMessage);
  }
  // A degraded tail is the same window, reached the other way: the reads kept
  // arriving and kept saying nothing about the app. One is a blip like any other
  // and rides out on the same tolerance.
  if (treeReadBlind && darkReads > IDLE_TOLERATED_DARK_READS) {
    return degraded();
  }
  // The same window going dark the other way: the source answered, then stopped
  // answering with seconds of budget still in hand. A failing read has a
  // dedicated error above; a HANGING one would otherwise fall through to the
  // motion warning and tell the author a frozen screen was a carousel.
  if (lastRead === "timeout" && treeReadHung) {
    return {
      ok: false,
      indeterminate: true,
      reason:
        `the UI tree source answered and then stopped: a read given at least ` +
        `${HUNG_TREE_READ_MS}ms never came back, so the screen could not be observed for the ` +
        `rest of the wait — check the app is still in the foreground and responding (a wedged ` +
        `app reads the same as a backgrounded one)`,
    };
  }
  // A tolerated blip is not a silently dropped error: whichever warning below
  // describes the window carries the failed read with it, the way
  // waitForCondition appends its own. (The tree-only settle cannot be reached
  // with a failed final read — that read cleared `treeSettledAtLastRead` — so it
  // is left without a note it could never print.)
  const blipNote =
    treeErrorMessage !== undefined
      ? ` (the last read that came back failed: ${treeErrorMessage})`
      : "";

  // Readable throughout and never once carrying content: the screen rendered
  // nothing, which is not the same claim as "it never stopped moving".
  //
  // A warning, not a stop. The tree read back fine, and it is not always the
  // app's fault: a screen legitimately renders no accessible content (a bare
  // canvas, a video surface, a splash image), and stopping the flow there would
  // take every later step with it, including the element check that would have
  // said what was actually wrong.
  if (!sawContent) {
    return {
      ok: true,
      warning:
        `the UI tree stayed empty for ${timeoutMs}ms — the screen never rendered content, so ` +
        `there was nothing to settle. If the screen is meant to render accessible content, this ` +
        `is where it did not; if it is a canvas or a video surface, it has none to read. Gate ` +
        `the next action on an element check either way.` +
        blipNote,
    };
  }
  // Too few reads to have judged anything. A settle needs three of them spanning
  // two intervals, so a step that got fewer has no evidence either way. The
  // parser rejects a `timeout:` too short to fit a settle, so what reaches here
  // is a source slow enough to eat the wait, or a window blank for most of it.
  //
  // Counted in reads that CARRIED CONTENT, not in reads that answered: a blank
  // one resets both holds and measures no interval, and counting it let a window
  // blank for all but its last two reads sail past this guard and assert instead
  // that the screen never held still — motion claimed from one measured
  // interval.
  if (contentReads <= MIN_STILL_INTERVALS) {
    return {
      ok: true,
      warning:
        `the screen came back with content on ${contentReads} read` +
        `${contentReads === 1 ? "" : "s"} in ${timeoutMs}ms, and a settle takes ` +
        `${MIN_STILL_INTERVALS + 1} of them spanning ${MIN_STILL_INTERVALS} ${IDLE_POLL_MS}ms ` +
        `polls — so this step ended without ever being able to tell whether the screen was ` +
        `moving. Raise its \`timeout:\`, and gate the next action on a stable element rather ` +
        `than on stillness.` +
        blipNote,
    };
  }
  // The tree was settled as of the last read and no pair of captures ever showed
  // motion, yet the combined hold never completed. Once a pair has been compared
  // this is unreachable: a pair either agrees — and the tree was holding, so the
  // hold would have run — or disagrees, which sets pixelsEverMoved. So a run
  // that never got a pair is what is left, and it is required here rather than
  // assumed: "never got a PAIR", not "a capture failed once", since a latch set
  // by any single drop would fire for authors whose every compared pair read
  // still.
  //
  // The hierarchy genuinely held still, so this is a pass; half of the proof is
  // missing, so it is a warned one.
  if (treeSettledAtLastRead && !pixelsEverMoved && !comparedAPair) {
    return {
      ok: true,
      warning:
        `settled on the UI tree alone — this screen could not be screenshotted on enough polls ` +
        `to compare a pair of them, so animation that moves pixels without moving nodes (a push, ` +
        `a fade, a dismissing modal) was not waited out. Follow this with the element check the ` +
        `next step actually needs.`,
    };
  }
  // The wait ended while a hold was running. A settle needs BOTH an interval
  // count and a duration, so naming only the duration reported a screen that had
  // demonstrably held still as one that never did — and with `stableFor: 0` it
  // read as "never held still for 0ms", which nothing can fail. Name the term
  // that was actually short: the wait ran out, which is not the same as the
  // screen never stopping.
  if (stillIntervals > 0) {
    const shortOf =
      stillIntervals < MIN_STILL_INTERVALS
        ? `a settle takes ${MIN_STILL_INTERVALS} consecutive ones — a single agreeing interval ` +
          `can be two samples either side of an animation's turning point`
        : `the hold asks for ${stableFor}ms of it`;
    return {
      ok: true,
      warning:
        `the screen was still for the last ${heldForMs}ms of the ${timeoutMs}ms wait, over ` +
        `${stillIntervals} ${IDLE_POLL_MS}ms interval${stillIntervals === 1 ? "" : "s"} — but ` +
        `${shortOf}, so the wait ran out before the settle could be confirmed rather than ` +
        `because the screen never stopped. Raise this step's \`timeout:\`, and gate the next ` +
        `action on a stable element rather than on stillness.` +
        blipNote,
    };
  }
  return {
    ok: true,
    warning:
      `the screen never held still for ${MIN_STILL_INTERVALS} consecutive ${IDLE_POLL_MS}ms ` +
      `intervals${stableFor > 0 ? ` spanning ${stableFor}ms` : ""} within ${timeoutMs}ms, and ` +
      `was moving again on the last one, so this step went ahead without waiting it out. Either ` +
      `something on it never stops (a video, a looping animation, a carousel, live-updating ` +
      `text) or the screen never finished loading. Look at what is moving, and make sure the ` +
      `next action is gated on a stable element rather than on stillness.` +
      blipNote,
  };
}

/**
 * For a `hidden` failure: the whole text of the shown match when the
 * selector's plain `text` named only a part of it, so "Follow" still showing
 * reads as "Following".
 */
function longerText(
  selector: FlowSelector,
  matches: DescribeNode[],
  quoted: (node: DescribeNode, read: (node: DescribeNode) => string) => string
): string {
  if (selector.text === undefined) return "";
  const textOnly: Selector = { text: selector.text };
  const shown = firstInReadingOrder(matches.filter(isShown));
  if (!shown || matchesWholeText(conditionFields(shown), textOnly)) return "";
  // A bare string may have matched it by its id.
  if (selector.loose === true && identifierMatches(shown.identifier, selector.text)) return "";
  return `: its text is "${quoted(shown, matchedField(textOnly))}"`;
}

function assertReason(
  condition: WaitCondition,
  selector: FlowSelector,
  expectedText: string | undefined,
  textMatch: TextMatchMode | undefined,
  matches: ReturnType<typeof findAll>,
  macos: boolean,
  quoted: (node: DescribeNode, read: (node: DescribeNode) => string) => string,
  cover: (node: DescribeNode) => string
): string {
  const sel = describeSelector(selector);
  switch (condition) {
    case "exists":
      return `no element matched selector ${sel}`;
    case "visible": {
      if (matches.length === 0) return `no element matched selector ${sel}`;
      // No match is shown, so each one with an on-screen frame is covered or
      // hidden. A cover names what the user sees there instead.
      const covered = firstInReadingOrder(
        matches.filter((n) => isVisible(n) && n.coveredBy !== undefined)
      );
      if (covered) {
        return `element(s) matched ${sel} but none was visible: it is covered by ${cover(covered)}`;
      }
      return matches.some(isVisible)
        ? `element(s) matched ${sel} but none was visible: Android reports it as hidden from the ` +
            `user (transparent, or behind another window)`
        : `element(s) matched ${sel} but none was visible (zero-area frame)`;
    }
    case "hidden":
      // Reached only when the final read was trusted (waitForCondition returns
      // indeterminate when it was blind or threw), and a trusted read without a
      // visible match satisfies `hidden` inside the poll loop — so `matches`
      // holds what that read saw: the element, still on screen.
      return `an element matching ${sel} was still visible${longerText(selector, matches, quoted)}`;
    case "text": {
      // The same pick evaluateCondition made, so the reason quotes the element
      // the check read.
      const first = textCheckTarget(matches, macos);
      if (!first) return `no element matched selector ${sel}`;
      const wanted = describeTextExpectation(expectedText, textMatch, "infinitive");
      // The check accepts the element's own label/value as well as its hoisted
      // subtree text (see evaluateCondition), so quote both when they differ.
      const shown = quoted(first, (node) => macFieldText(node, macos) ?? assertText(node));
      // An empty text is no reading of a password field: a typed secret is
      // dropped from the tree (see evaluateCondition).
      if (first.password === true && shown === "") {
        return (
          `element matched ${sel}, but it is a password field. An e2e test does not read the ` +
          `text of a password field (wanted to ${wanted}).`
        );
      }
      const own = quoted(first, (node) => macFieldText(node, macos) ?? nodeText(node));
      const ownNote = own && own !== shown ? ` (own text "${own}")` : "";
      return `element matched ${sel} but its text was "${shown}"${ownNote} (wanted to ${wanted})`;
    }
    default:
      return `assertion failed for selector ${sel}`;
  }
}
