import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import type { DeviceInfo, Registry } from "@argent/registry";
import {
  axDaemonCrashSignal,
  axServiceRef,
  axStartFailureDegraded,
  type AXServiceApi,
} from "../../blueprints/ax-service";
import {
  externalClaimForNativeId,
  externalSupportHint,
  isExternalId,
} from "../../utils/external-devices";
import {
  coverName,
  frameContains,
  isToggleValue,
  nodeText,
  stampKeyboardCovers,
} from "../../utils/ui-tree-match";
import { redactTypedSecrets, secretTypedOn, WITHHELD_INPUT_TEXT } from "../../utils/typed-secrets";
import { noteUiOrientation } from "../../utils/ios-ui-orientation";
import { clampToScreen, describeIosDevice } from "../describe/platforms/ios-device";
import { tcpArtifactHint } from "../describe/platforms/ios";
import { adaptAxTree } from "../ui-tree/ios";
import type { UiTree, UiTreeNode } from "../ui-tree";
import type { FlowTreeTarget } from "./flow-actions";
import { readIosHit, type AddedControl, type HitCover } from "./flow-ios-hit";
import {
  type ScrollClip,
  flattenHoisting,
  type FlatNode,
  type NodeProjection,
  scrollCut,
} from "./flow-tree-flatten";
import {
  type DescribeFrame,
  type DescribeNode,
  type DescribeTreeData,
  getDescribeTapPoint,
  parseDescribeResult,
} from "../describe/contract";

/**
 * Flow-owned iOS tree sources (per-platform dispatch: `flow-tree.ts`).
 *
 * Simulators (`queryIosSimulatorFlowTree`): the accessibility tree the
 * ax-service daemon walks — the tree `describe` shows, with the hidden and
 * covered elements describe drops and the unlabelled containers it does not
 * print. Recording and replay therefore read one tree, so a selector copied
 * from `describe` (id, text, role) resolves at replay. Frames are in the UI's
 * upright space, as `describe` frames them (`adaptAxTree`).
 *
 * Physical devices (`queryIosDeviceFlowTree`): the XCUITest runner accessibility
 * snapshot, the same tree `describe` serves, reshaped into the flow contract.
 *
 * Both sources honor the contract `fetchFlowTree` states: a read that isn't
 * the screen THROWS rather than hand back a degraded tree. An empty tree is the
 * one thing a `hidden`/absent check accepts, and `settleTree` fingerprints two
 * identical blind reads as a settled screen, so returning one would flip flow
 * outcomes; see `fetchFlowTree`.
 */

// XCUIElementType names of containers that scroll. `scroll-to` anchors its
// settle on them.
const SCROLLING_TYPES = new Set(["ScrollView", "Table", "CollectionView", "WebView"]);

/**
 * UIKit's scroll indicator ("Vertical scroll bar, 3 pages"): an adjustable
 * element of no type of its own and no id, in a scrolling container. Nobody
 * taps it or reads it as content, so it is neither a leaf nor hoisted text.
 * An app's own adjustable view with an id (a rating control) stays.
 */
function isScrollIndicator(node: UiTreeNode): boolean {
  return (
    node.type === "Other" &&
    node.traits?.length === 1 &&
    node.traits[0] === "adjustable" &&
    !node.identifier
  );
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function roundNormalized(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

/** The on-screen part of a frame, as describe's adapter clamps it; undefined when nothing is on screen. */
function onScreenFrame(frame: DescribeFrame): DescribeFrame | undefined {
  const x1 = clamp01(frame.x);
  const y1 = clamp01(frame.y);
  const x2 = clamp01(frame.x + frame.width);
  const y2 = clamp01(frame.y + frame.height);
  if (x2 - x1 <= 0 || y2 - y1 <= 0) return undefined;
  return {
    x: roundNormalized(x1),
    y: roundNormalized(y1),
    width: roundNormalized(x2 - x1),
    height: roundNormalized(y2 - y1),
  };
}

function isScroller(node: UiTreeNode): boolean {
  return node.type !== undefined && SCROLLING_TYPES.has(node.type);
}

/** Whether a node gets a leaf when it is on screen. */
function isAddressable(node: UiTreeNode): boolean {
  return (
    isScroller(node) ||
    Boolean(node.identifier || node.label || node.value || node.placeholder || node.focused) ||
    node.role !== "AXGroup"
  );
}

/**
 * Where a scroller's scroll bars say it is ("22%", one entry a bar, as the
 * Mac tree joins them), or "" when none gives a value.
 */
function scrollBarValues(node: UiTreeNode): string {
  return node.children
    .filter(isScrollIndicator)
    .flatMap((c) => (c.value ? [c.value] : []))
    .join(";");
}

/** A node's children, less the scroll bars of a scroller. */
function contentOf(node: UiTreeNode): UiTreeNode[] {
  return isScroller(node) ? node.children.filter((c) => !isScrollIndicator(c)) : node.children;
}

/**
 * Whether a frame runs past both edges of the screen along an axis. The leaf
 * of such a node is clamped at both ends, so it stays put while its content
 * scrolls.
 */
function spansScreen(f: DescribeFrame): boolean {
  return (f.y < 0 && f.y + f.height > 1) || (f.x < 0 && f.x + f.width > 1);
}

/**
 * The on-screen frames of what a scroller holds that gets no leaf: an image
 * tile with no label, a wrapper view. No selector reads them, but they move
 * when the scroller does, so its leaf carries them for the end check of
 * `scroll-to` (`treeFingerprint`): it then sees a grid of such tiles scroll.
 *
 * The walk stops at a child that gets a leaf of its own: that leaf's frame
 * moves the fingerprint already, and a nested scroller's leaf carries its own
 * content. It goes on into a leaf that spans the screen (a content view with
 * an id, taller than the screen), since that leaf does not move. A web view's
 * page is left out: it can hold thousands of containers, which every read
 * would then carry. So is what the accessibility service marks covered.
 */
function unnamedContentFrames(node: UiTreeNode, out: DescribeFrame[] = []): DescribeFrame[] {
  if (node.type === "WebView") return out;
  for (const child of contentOf(node)) {
    if (child.covered) continue;
    const raw = child.frame;
    const frame = raw && onScreenFrame(raw);
    if (raw && frame && isAddressable(child)) {
      if (isScroller(child) || !spansScreen(raw)) continue;
    } else if (frame) {
      out.push(frame);
    }
    unnamedContentFrames(child, out);
  }
  return out;
}

/**
 * Project one accessibility node for the shared flatten (see
 * `flow-tree-flatten`). A scroller's indicators are dropped; covered subtrees
 * are left to {@link adaptIosUiTreeForFlows}. What a scrolling
 * container has scrolled out of its frame is pruned by the flatten's scroll
 * clip (`rect` + `scrolls`). Only scrolling ancestors clip: a UIKit stack view
 * reports a frame smaller than its children, so clipping by every framed
 * ancestor (the tree's `hidden`) would drop buttons describe shows. A leaf is emitted for every node
 * describe would print — an id, a label, a value, a non-group role, input
 * focus — and for a scrolling container. An identifier shields hoisted text
 * to the nearest identified ancestor; a password never contributes its value.
 * A web view's content is unbounded: WebKit's frames do not nest, so the
 * clip checks each of its nodes on its own (`unboundedDescendants`), and the
 * daemon's `obscured` says which of them no point of shows.
 *
 * With `quoted` the node is projected as a result may quote it, on a device a
 * secret was typed on (see `utils/typed-secrets`): a text input's value is the
 * note that it is withheld, since the field can hold the secret in a form no
 * typed value matches (capitalized, corrected, formatted), and every other
 * label and value is what `quoted` makes of it. Which nodes become leaves does
 * not depend on either text, so the two projections of one tree give the same
 * nodes in the same order.
 *
 * `covers` names what a tap at the center of a node reaches instead of it
 * (see `flow-ios-hit`); the leaf carries it as `coveredBy`, its label quoted
 * like every other. `coveredBy` gives every leaf of the subtree that name
 * instead: what the accessibility service marks covered (see
 * {@link adaptIosUiTreeForFlows}).
 *
 * `clip` is the window of the scrollers around the node (see
 * `flattenHoisting`); a leaf it cuts gets `clipBounds` and `clipAnchors`
 * ({@link scrollCut}). The frame stays unclipped past the window, so a cut row
 * hangs out of its list.
 */
function projectAxNode(
  node: UiTreeNode,
  clip: ScrollClip | null,
  quoted?: (text: string) => string,
  covers?: ReadonlyMap<UiTreeNode | AddedControl, HitCover>,
  coveredBy?: string
): FlatNode<UiTreeNode> {
  const frame = node.frame && onScreenFrame(node.frame);
  const scrollable = isScroller(node);
  const addressable = isAddressable(node);
  // An empty input reports its placeholder as its value, as `describe` prints it.
  const read = node.value ?? (node.hintShowing ? node.placeholder : undefined);
  const value =
    quoted && read !== undefined ? (node.editable ? WITHHELD_INPUT_TEXT : quoted(read)) : read;
  const label = quoted && node.label !== undefined ? quoted(node.label) : node.label;
  const hit = covers?.get(node);
  const cover = coveredBy ?? (hit && hitCoverName(hit, quoted));
  // Scroll-clip inputs, unclamped and in the tree's normalized space.
  const rect = node.frame && {
    x: node.frame.x,
    y: node.frame.y,
    w: node.frame.width,
    h: node.frame.height,
  };
  let leaf: DescribeNode | null = null;
  if (frame && addressable) {
    const content = scrollable ? unnamedContentFrames(node) : [];
    const position = scrollable ? scrollBarValues(node) : "";
    leaf = {
      role: node.role,
      frame,
      children: [],
      ...(label !== undefined ? { label } : {}),
      // A secure field's placeholder is not its secret.
      ...(value !== undefined && (!node.password || node.hintShowing) ? { value } : {}),
      // The text a filled field holds names no element (see `resolveSelector`).
      // `node.value` is unset while the field shows its placeholder.
      ...(node.editable && node.value !== undefined && !node.password ? { typedValue: true } : {}),
      ...(node.identifier !== undefined ? { identifier: node.identifier } : {}),
      ...(node.focused ? { focused: true } : {}),
      ...(node.disabled ? { disabled: true } : {}),
      ...(node.selected ? { selected: true } : {}),
      ...(node.password ? { password: true } : {}),
      ...(node.checked !== undefined ? { checked: node.checked } : {}),
      ...(scrollable ? { scrollable: true } : {}),
      ...(content.length > 0 ? { contentFrames: content } : {}),
      ...(position ? { scrollPosition: position } : {}),
      ...(cover ? { coveredBy: cover } : {}),
      // The accessibility service's cover is an alert, a sheet, or a popover.
      ...(coveredBy ? { coverWindow: true } : {}),
      ...(rect && clip ? scrollCut(rect, clip.scrollers) : {}),
    };
  }
  return {
    skip: false,
    children: contentOf(node),
    // Off-screen text must not hoist: a `text` assert guards what the screen shows.
    // Neither does the text of an element that something covers: its own leaf
    // keeps it, so a selector still finds it and names the cover.
    ownText:
      leaf && !cover ? nodeText(isToggleValue(node) ? { ...leaf, value: undefined } : leaf) : "",
    leaf,
    shield: Boolean(node.identifier) || node.password === true,
    rect,
    scrolls: scrollable,
    unboundedDescendants: node.type === "WebView",
    obscured: node.obscured === true,
  };
}

/** The `coveredBy` of a hit cover, its label quoted like every other. */
function hitCoverName(hit: HitCover, quoted?: (text: string) => string): string {
  return coverName(quoted && hit.label !== undefined ? { ...hit, label: quoted(hit.label) } : hit);
}

/**
 * Whether a window of an app (a child of its root) is the on-screen keyboard:
 * it holds an element of type Keyboard. The whole window is keyboard, not only
 * that element's subtree: the prediction bar, the globe and dictation keys,
 * the iPad's undo/redo/Paste bar and the emoji search field sit beside it.
 * A Keyboard element that is itself the root's child holds itself. The
 * window with the app's input accessory and edit menu holds none.
 */
export function holdsKeyboard(node: UiTreeNode): boolean {
  return node.type === "Keyboard" || node.children.some(holdsKeyboard);
}

const SYSTEM_APP = "com.apple.springboard";

/**
 * The root that the accessibility service adds after the app's for the
 * notification banners over the app: a root of the system app that holds only
 * the banners. There is none while a system alert shows (the system app's root
 * is then the alert's) or while the system app is in front (its own root holds
 * the banners).
 */
function bannerRoots(tree: UiTree): ReadonlySet<UiTreeNode> {
  if (tree.alertVisible === true || tree.foregroundApp === SYSTEM_APP) return new Set();
  return new Set(tree.roots.filter((root) => root.bundleId === SYSTEM_APP));
}

/**
 * `covers`, plus a cover for each element of the app whose center is under a
 * notification banner, and for each control of `added` there: a tap there
 * opens the notification. The banner is above every window of the app, so its
 * cover replaces the one that the app's hit test found.
 */
function withBannerCovers(
  tree: UiTree,
  banners: ReadonlySet<UiTreeNode>,
  covers: ReadonlyMap<UiTreeNode, HitCover> | undefined,
  added: readonly AddedControl[]
): ReadonlyMap<UiTreeNode | AddedControl, HitCover> | undefined {
  const drawn = [...banners]
    .flatMap((root) => root.children)
    .flatMap((banner) => {
      const frame = banner.frame && onScreenFrame(banner.frame);
      return frame ? [{ banner, frame }] : [];
    });
  if (drawn.length === 0) return covers;
  const out = new Map<UiTreeNode | AddedControl, HitCover>(covers);
  const cover = (element: UiTreeNode | AddedControl, frame: DescribeFrame): void => {
    const { x, y } = getDescribeTapPoint(frame);
    const banner = drawn.find((d) => frameContains(d.frame, x, y))?.banner;
    if (banner) {
      out.set(element, {
        role: banner.role,
        label: readableLabel(banner),
        identifier: banner.identifier,
      });
    }
  };
  const walk = (node: UiTreeNode): void => {
    const frame = node.frame && onScreenFrame(node.frame);
    if (frame) cover(node, frame);
    for (const child of node.children) walk(child);
  };
  for (const root of tree.roots) {
    if (!banners.has(root)) for (const window of root.children) walk(window);
  }
  for (const control of added) {
    const frame = onScreenFrame(control.frame);
    if (frame) cover(control, frame);
  }
  return out;
}

const SKIPPED: FlatNode<UiTreeNode> = {
  skip: true,
  children: [],
  ownText: "",
  leaf: null,
  shield: false,
};

/** Flatten one window of an app into `out`, marking every leaf of a keyboard window. */
function flattenWindow(
  window: UiTreeNode,
  project: NodeProjection<UiTreeNode>,
  out: DescribeNode[]
): void {
  const first = out.length;
  flattenHoisting(window, project, out);
  if (holdsKeyboard(window)) {
    for (let i = first; i < out.length; i++) out[i]!.keyboard = true;
  }
}

/** How {@link daemonCoverName} starts the name of a system alert. */
export const SYSTEM_ALERT_COVER = "the system alert";

/** What {@link daemonCoverName} names when no element of the cover has a label. */
const UNNAMED_COVER = "an alert, sheet or popover";

/**
 * The id UIKit gives the region around a sheet or popover that dismisses it.
 * It comes before the cover's own elements, so it never names the cover.
 */
const DISMISS_REGION = "PopoverDismissRegion";

/** A label with something to read: not absent, not only white space. */
function readableLabel(node: UiTreeNode): string | undefined {
  return node.label?.trim() ? node.label : undefined;
}

/**
 * The name of what covers the elements the accessibility service marks
 * `covered`, for their `coveredBy`. The service marks no cover, so the name
 * comes from document order, not from a hit test (an alert box often does not
 * overlap the element at all):
 * - below a system alert (`alertVisible`): the first element of the system
 *   app (the first root) outside what is covered with a readable label, as
 *   `the system alert "<label>"`. On iOS 26.5 the first label there is the
 *   covered card of the app.
 * - else: the first element after the last covered one with a readable label
 *   that is not UIKit's dismiss region (the first element of every sheet and
 *   popover), in the form of {@link coverName}.
 * - with no such element: "an alert, sheet or popover".
 * A label longer than 40 characters is cut, as `coverName` cuts it.
 */
function daemonCoverName(tree: UiTree, quoted?: (text: string) => string): string {
  const name = (node: UiTreeNode, role: string, identifier?: string): string => {
    const label = readableLabel(node)!;
    return coverName({ role, label: quoted ? quoted(label) : label, identifier });
  };
  if (tree.alertVisible === true) {
    const first = (nodes: UiTreeNode[]): UiTreeNode | undefined => {
      for (const n of nodes) {
        if (n.covered) continue;
        if (readableLabel(n) !== undefined) return n;
        const below = first(n.children);
        if (below) return below;
      }
      return undefined;
    };
    const alert = first(tree.roots[0]?.children ?? []);
    if (alert) return name(alert, SYSTEM_ALERT_COVER);
    return UNNAMED_COVER;
  }
  let afterCovered = false;
  let named: UiTreeNode | undefined;
  const walk = (node: UiTreeNode): void => {
    if (node.covered) {
      afterCovered = true;
      named = undefined;
      return;
    }
    if (
      afterCovered &&
      named === undefined &&
      readableLabel(node) !== undefined &&
      node.identifier !== DISMISS_REGION
    ) {
      named = node;
    }
    for (const child of node.children) walk(child);
  };
  const banners = bannerRoots(tree);
  for (const root of tree.roots) if (!banners.has(root)) walk(root);
  return named ? name(named, named.role, named.identifier) : UNNAMED_COVER;
}

/**
 * Flatten the accessibility tree into the flow contract: flat leaves under one
 * synthetic root, descendant text hoisted onto container leaves. Each app root
 * (the daemon lists the system app first while an alert shows, and last for the
 * notification banners over the app) contributes its children; the Application
 * nodes themselves are not leaves. Every leaf of a keyboard window
 * ({@link holdsKeyboard}) is marked `keyboard`, and every leaf of a banner
 * `banner`. `quoted` builds the projection a result may quote (see
 * {@link projectAxNode}).
 *
 * What an alert, sheet or popover covers (`covered`, and the app below a
 * system alert, whose root is `covered`) stays in the tree where it is, each
 * leaf with `coveredBy` ({@link daemonCoverName}), as the elements a hit test
 * finds covered do: a condition counts it hidden, and an action on it is
 * refused and names the cover. Its text never hoists onto an uncovered
 * container. `describe` leaves it out.
 * `covers` gives leaves their `coveredBy` (see {@link projectAxNode}).
 * `added` are the controls the accessibility tree leaves out, which the app's
 * library found (see `flow-ios-hit`): each becomes a leaf after the tree's
 * own, its label quoted like every other, with its cover from `covers`. Reading order uses frames, so their
 * place in the list changes no `next` or `after`.
 */
export function adaptIosUiTreeForFlows(
  tree: UiTree,
  quoted?: (text: string) => string,
  covers?: ReadonlyMap<UiTreeNode | AddedControl, HitCover>,
  added: readonly AddedControl[] = []
): DescribeNode {
  const children: DescribeNode[] = [];
  let coverText: string | undefined;
  const covered: NodeProjection<UiTreeNode> = (node, clip) =>
    projectAxNode(node, clip, quoted, undefined, (coverText ??= daemonCoverName(tree, quoted)));
  const project: NodeProjection<UiTreeNode> = (node, clip, unbounded) => {
    if (!node.covered) return projectAxNode(node, clip, quoted, covers);
    flattenHoisting(node, covered, children, clip, unbounded);
    return SKIPPED;
  };
  const banners = bannerRoots(tree);
  for (const root of tree.roots) {
    const first = children.length;
    for (const window of root.children) {
      flattenWindow(window, root.covered ? covered : project, children);
    }
    if (banners.has(root)) for (let i = first; i < children.length; i++) children[i]!.banner = true;
  }
  for (const control of added) {
    const hit = covers?.get(control);
    children.push({
      ...control,
      ...(quoted && control.label !== undefined ? { label: quoted(control.label) } : {}),
      ...(hit ? { coveredBy: hitCoverName(hit, quoted) } : {}),
      children: [],
    });
  }
  return parseDescribeResult({
    role: "AXGroup",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  });
}

const UPDATE_REMEDY =
  "The accessibility service bundled with this argent is too old for e2e tests: update argent " +
  "(the `update-argent` tool or `npm i -g @swmansion/argent@latest`), then run " +
  "`argent server stop` so the new service starts.";

const BOOT_REMEDY =
  "Boot the simulator with `boot-device` (`force: true` when it is already booted), then " +
  "run the e2e test again.";

// A crash says nothing about how the simulator was booted, and on a host where
// the service crashes every time, a reboot or a tool-server restart starts the
// same binary into the same crash (see `axCrashHint` in describe).
const CRASH_REMEDY =
  "Every read starts the accessibility service again, so run the e2e test again. If it " +
  "crashes again, the crash is in the service on this host: rebooting the simulator or " +
  "restarting the tool-server starts the same binary and does not fix it.";

// A daemon that stopped is torn down by the registry, and the next read starts
// a new one, so a reboot is not the fix. For the stop to reach a reason, the
// reads failed until the end of the window, hence the exit.
const DAEMON_STOPPED_REMEDY =
  "The accessibility service stopped. Argent starts it again at the next read: run the e2e " +
  "test again. If it stops again, report the error.";

// A start that failed with the settings read as present: `describe` does not
// prescribe a reboot there either (see `axStartFailureDegraded`). The read
// sees the defaults as they are now, not whether SpringBoard had them at boot,
// so the text does not rule a reboot out.
const START_FAILED_REMEDY =
  "The accessibility service did not start. Run the e2e test again, and if it fails the same " +
  "way, report the error.";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A tree source too old for flows: the launch gate reports it without waiting. */
function unsupportedTree(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.AX_TREE_UNSUPPORTED,
    failure_stage: "flow_tree_read",
    failure_area: "tool_server",
    error_kind: "unknown",
  });
}

/**
 * The provider that owns the device, named as `boot-device` names it when it
 * refuses to boot one; undefined on a simulator argent owns.
 */
function providerHint(device: DeviceInfo): string | undefined {
  if (isExternalId(device.id)) {
    return externalSupportHint(device.id) ?? "This device is supplied by an external provider.";
  }
  const claim = externalClaimForNativeId(device.id);
  return claim ? `This device is supplied by ${claim.provider.name}.` : undefined;
}

/** The reboot remedy, which `boot-device` refuses on a provider's device. */
function rebootRemedy(device: DeviceInfo): string {
  const provider = providerHint(device);
  return provider === undefined
    ? BOOT_REMEDY
    : `${provider} Argent cannot reboot this device: restart it from that application, then ` +
        `run the e2e test again.`;
}

/** The daemon stopped after it started (not a start that failed), so the next read starts it again. */
function daemonStopped(err: unknown, code: string | undefined): boolean {
  return (
    code === FAILURE_CODES.AX_DAEMON_PROCESS_ERROR ||
    code === FAILURE_CODES.REGISTRY_SERVICE_TERMINATING ||
    // Its code, AX_QUERY_FAILED, is also the daemon's own RPC error.
    errMsg(err) === "ax-service not connected"
  );
}

/** The reason a tree read failed, followed by what to do about it. */
function treeUnavailable(device: DeviceInfo, err: unknown): Error {
  const code = getFailureSignal(err)?.error_code;
  if (code === FAILURE_CODES.AX_TREE_UNSUPPORTED) {
    return unsupportedTree(
      `the accessibility tree of ${device.id} cannot be read: ${errMsg(err)}. ${UPDATE_REMEDY}`
    );
  }
  // Some errors end with a period of their own.
  const unreadable = `the accessibility tree of ${device.id} could not be read: ${errMsg(err).replace(/\.$/, "")}.`;
  // Errors that already name their cause and remedy: Xcode's component install
  // is pending (boot-device is refused the same way), the provider did not
  // grant ax-service or withdrew the device, or a TCP artifact is not built.
  if (
    code === FAILURE_CODES.TOOL_XCODE_FIRST_LAUNCH_PENDING ||
    code === FAILURE_CODES.EXTERNAL_DEVICE_CAPABILITY_DENIED ||
    code === FAILURE_CODES.EXTERNAL_DEVICE_UNAVAILABLE ||
    tcpArtifactHint(err) !== undefined
  ) {
    return new Error(unreadable);
  }
  // Defined only for a start that failed, which can carry a process error too.
  const startDegraded = axStartFailureDegraded(err);
  // A crash also stops the daemon, so it goes first.
  const remedy =
    axDaemonCrashSignal(err) !== undefined
      ? CRASH_REMEDY
      : startDegraded === undefined && daemonStopped(err, code)
        ? DAEMON_STOPPED_REMEDY
        : startDegraded === false
          ? START_FAILED_REMEDY
          : code === FAILURE_CODES.AX_QUERY_TIMEOUT
            ? "The screen took too long to read: wait for the app to settle, or scroll a long list or " +
              "web page out of view, then run the e2e test again."
            : rebootRemedy(device);
  return new Error(`${unreadable} ${remedy}`);
}

/**
 * Added where a read that is `degraded` names no foreground app: without the
 * pre-boot accessibility settings, a system dialog can hide the app from the
 * tree (iOS 26.5 and later). The sentence says "can": the dialog does not hide
 * it on every boot, and the read cannot tell.
 */
export function degradedNoAppHint(device: DeviceInfo): string {
  const provider = providerHint(device);
  return provider === undefined
    ? "Argent could not verify this simulator's pre-boot accessibility settings, so a system " +
        "dialog on the screen can hide the app from the tree. If a dialog is on the screen, boot " +
        "the simulator with `boot-device` (`force: true`), then run the e2e test again."
    : `${provider} Argent could not verify its pre-boot accessibility settings, so a system ` +
        "dialog on the screen can hide the app from the tree. Argent cannot reboot this device: " +
        "restart it from that application.";
}

/**
 * One read of the simulator's accessibility tree, as `ui-tree` adapts it. Every
 * failure is rethrown with a remedy: an accessibility service too old for
 * flows (`AX_TREE_UNSUPPORTED`, also when it serves a tree without
 * `foregroundApp` or `interfaceOrientation`), a simulator the service cannot
 * reach, a read that timed out. Flows on a simulator have no other tree source.
 * `flowTruncated` is the service's `truncated`: a cut of the app under a system
 * alert (`coveredTruncated`) is not in it, since every element of that app is
 * covered.
 */
export async function readIosSimulatorUiTree(
  registry: Registry,
  device: DeviceInfo
): Promise<UiTree & { degraded: boolean; flowTruncated: boolean }> {
  const ref = axServiceRef(device);
  let ax: AXServiceApi;
  let tree: UiTree;
  let flowTruncated: boolean;
  try {
    ax = await registry.resolveService<AXServiceApi>(ref.urn, ref.options);
    const response = await ax.tree();
    // As `readIosUiTree` does: the next touch need not ask for the orientation.
    noteUiOrientation(device.id, response.interfaceOrientation, response.screenFrame);
    tree = adaptAxTree(response);
    flowTruncated = response.truncated;
  } catch (err) {
    throw treeUnavailable(device, err);
  }
  if (
    tree.unsupportedFields.includes("foregroundApp") ||
    tree.unsupportedFields.includes("interfaceOrientation")
  ) {
    throw unsupportedTree(
      `the accessibility tree of ${device.id} names no foreground app or interface ` +
        `orientation. ${UPDATE_REMEDY}`
    );
  }
  return { ...tree, degraded: ax.degraded, flowTruncated };
}

/**
 * Simulator flow tree from the ax-service accessibility tree. Throws, with a
 * remedy, when the tree cannot be read, when the launched app it expects is no
 * longer in the foreground (it crashed, or a tap opened another app), and on a
 * blind read: an app serving no accessible elements must not settle or satisfy
 * `hidden`. A walk the service cut short is returned flagged `truncated`.
 *
 * An element whose center a tap would not reach gets `coveredBy`: from the
 * app's own hit test when the injected library can answer (`flow-ios-hit`),
 * "the keyboard" where the on-screen keyboard draws, and the banner where a
 * notification banner draws, which need no library. The same call adds the
 * controls the accessibility tree leaves out (see `flow-ios-hit`). When the
 * read would ask the library and cannot, it says why in `hitCheckMissing`.
 */
export async function queryIosSimulatorFlowTree(
  registry: Registry,
  device: DeviceInfo,
  target?: FlowTreeTarget
): Promise<DescribeTreeData> {
  const tree = await readIosSimulatorUiTree(registry, device);
  if (target && tree.foregroundApp !== target.bundleId) {
    const hidden =
      tree.degraded && tree.foregroundApp === undefined ? ` ${degradedNoAppHint(device)}` : "";
    throw new Error(
      `${target.bundleId} is not the foreground app on ${device.id} ` +
        `(${tree.foregroundApp ? `${tree.foregroundApp} is` : "no app is"}). ` +
        `It may have crashed or opened another app. If the e2e test meant to leave it, switch apps ` +
        `with a \`tool: launch-app\` step first (a \`launch:\` step restarts the app).${hidden}`
    );
  }
  // A banner is not the app: an app that serves nothing under one is a blind read.
  const banners = bannerRoots(tree);
  const appRoots = tree.roots.filter((root) => !banners.has(root));
  if (appRoots.every((root) => root.children.length === 0)) {
    throw new Error(
      tree.degraded
        ? `the accessibility tree of ${device.id} is empty: argent could not verify the ` +
            `simulator's pre-boot accessibility settings, and without them its accessibility ` +
            `service cannot see the app. ${rebootRemedy(device)}`
        : `the accessibility tree of ${device.id} is empty: the foreground app ` +
            `(${tree.foregroundApp ?? "unknown"}) exposes no accessible elements. Wait for it to ` +
            `draw, or relaunch it with \`restart-app\`, then run the e2e test again.`
    );
  }
  // The keyboard and the banners are other processes: the app's hit test
  // answers as if they were absent, so the keyboard's windows are left to
  // `stampKeyboardCovers`, and the banners to `withBannerCovers`.
  const hit = await readIosHit(
    registry,
    device,
    tree,
    appRoots
      .filter((root) => !root.covered)
      .flatMap((root) => root.children)
      .filter((window) => !holdsKeyboard(window))
  );
  const answered = hit && "covers" in hit ? hit : undefined;
  const added = answered?.controls ?? [];
  const covers = withBannerCovers(tree, banners, answered?.covers, added);
  // A field can hold a typed secret in a form no value matches, so once a
  // secret was typed on the device a quote reads a second projection, in which
  // that text is never present (see `utils/typed-secrets`). It carries the
  // same covers, which a failed step can quote.
  const quotableTree = secretTypedOn(device.id)
    ? adaptIosUiTreeForFlows(tree, (text) => redactTypedSecrets(device.id, text), covers, added)
    : undefined;
  const flowTree = adaptIosUiTreeForFlows(tree, undefined, covers, added);
  stampKeyboardCovers(flowTree);
  if (quotableTree) stampKeyboardCovers(quotableTree);
  return {
    tree: flowTree,
    ...(quotableTree ? { quotableTree } : {}),
    source: "ax-service",
    screen: tree.screen,
    ...(tree.foregroundApp ? { foregroundApp: tree.foregroundApp } : {}),
    ...(tree.interfaceOrientation ? { interfaceOrientation: tree.interfaceOrientation } : {}),
    ...(tree.flowTruncated ? { truncated: true } : {}),
    ...(hit && "cause" in hit ? { hitCheckMissing: hit } : {}),
  };
}

/**
 * Project a runner node for the shared flatten (see `flow-tree-flatten`).
 */
function projectIosDeviceNode(node: DescribeNode, clip: ScrollClip | null): FlatNode<DescribeNode> {
  // The runner's frame runs on past the screen (see `queryIosDeviceFlowTree`),
  // as on the simulator: the leaf and the hoisted text take the part on the
  // screen, and the scroll clip and the cut the whole, so a list ending on the
  // screen's edge cuts the row hanging past it.
  const frame = clampToScreen(node.frame);
  const onScreen = frame.width > 0 && frame.height > 0;
  const rect = { x: node.frame.x, y: node.frame.y, w: node.frame.width, h: node.frame.height };
  const shown = { ...node, frame, children: [] };
  return {
    skip: false,
    children: node.children,
    // Off-screen text must not hoist.
    ownText: onScreen ? nodeText(shown) : "",
    leaf: { ...shown, ...(clip ? scrollCut(rect, clip.scrollers) : {}) },
    shield: Boolean(node.identifier),
    // Scroll-clip inputs (see `flattenHoisting`), in the adapter's normalized
    // space. The runner drops only what lies outside the Application frame: a
    // row scrolled out of a nested ScrollView whose own frame is still on
    // screen arrives with its raw frame, so the scroller's frame must clip its
    // subtree exactly as the simulator and Android projections do.
    rect,
    scrolls: node.scrollable === true,
    // No `unboundedDescendants` for a web view here, unlike the simulator: the
    // runner never sends WebKit's off-screen node at the top of a scrolled
    // page, and it has no visibility signal like the daemon's `obscured`. A
    // child of a block it keeps above the web view may be a fixed element that
    // shows or one the block's `overflow: hidden` clips; the frames cannot
    // tell, so the block takes its subtree with it, as for native content.
  };
}

/**
 * Flatten the runner tree into the flow contract (flat leaves, hoisted text).
 */
function adaptIosDeviceTreeForFlows(tree: DescribeNode): DescribeNode {
  const children: DescribeNode[] = [];
  // Children only, never the Application root.
  for (const child of tree.children) {
    flattenHoisting(child, projectIosDeviceNode, children);
  }
  return parseDescribeResult({
    role: tree.role,
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  });
}

/**
 * Physical-device flow tree from the XCUITest runner snapshot, with the nodes
 * of the keyboard's window marked `keyboard` (the runner keeps that boundary;
 * see `holdsKeyboard` in its snapshot code), and `coveredBy: "the keyboard"`
 * on each app element whose center is where the keys draw. No library runs in
 * the app, so the keyboard is the only cover a device read finds.
 * Throws on a blind read: an empty tree must not settle or satisfy hidden.
 * A snapshot the runner cut at its node budget comes flagged `truncated` (see
 * `describeIosDevice`).
 */
export async function queryIosDeviceFlowTree(
  registry: Registry,
  device: DeviceInfo
): Promise<DescribeTreeData> {
  return adaptIosRunnerTreeForFlows(
    await describeIosDevice(registry, device, { markKeyboard: true, unclamped: true })
  );
}

/**
 * The flow tree of an XCUITest runner read (a physical iPhone, or a WebDriver
 * device's XCUITest page source) taken with keyboard marks and unclamped frames.
 */
export function adaptIosRunnerTreeForFlows(data: DescribeTreeData): DescribeTreeData {
  // Empty children plus a hint is the describe blind-read shape. A quality
  // hint on a non-empty tree still has nodes.
  if (data.tree.children.length === 0 && data.hint) {
    throw new Error(
      `${data.hint} E2E tests resolve selectors against this runner tree, so the step fails ` +
        `rather than treating the unreadable screen as empty.`
    );
  }
  const tree = adaptIosDeviceTreeForFlows(data.tree);
  stampKeyboardCovers(tree);
  return { ...data, tree };
}
