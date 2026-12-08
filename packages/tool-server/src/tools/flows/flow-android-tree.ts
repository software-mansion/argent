import type { DeviceInfo, Registry } from "@argent/registry";
import { androidDevtoolsRef, type AndroidDevtoolsApi } from "../../blueprints/android-devtools";
import {
  attrIsTrue,
  clipBoundsToScreen,
  deriveUiAutomatorRole,
  isNoisyUiAutomatorClass,
  isOpenedSystemWindow,
  isSystemChrome,
  isUiAutomatorLayoutContainer,
  isUiAutomatorScrollable,
  isUiAutomatorTextInputClass,
  isVisibleRect,
  joinDescendantText,
  parseUiAutomatorBounds,
  parseUiAutomatorXml,
  rectFullyOutside,
  WEBVIEW_CLASSES,
} from "../describe/platforms/android/uiautomator-parser";
import {
  endsAtBottom,
  isSystemDialogWindow,
  startsAtTop,
  TYPE_APPLICATION,
  TYPE_INPUT_METHOD,
} from "../ui-tree/android";
import { flattenHoisting, type FlatNode, scrollCut, type ScrollClip } from "./flow-tree-flatten";
import { buildStacking, drawnOver, type Stacking, stampCovers } from "./flow-android-hit";
import { stampKeyboardCovers } from "../../utils/ui-tree-match";
import {
  type DescribeFrame,
  type DescribeNode,
  type DescribeTreeData,
  type FlowCover,
  parseDescribeResult,
  SCROLL_ACTIONS,
  type ScrollAction,
} from "../describe/contract";

/**
 * Flow-owned Android tree fetch — the counterpart to `flow-ios-tree.ts`.
 *
 * The helper's `getHierarchy` dump already carries every view and its
 * `resource-id` (RN `testID`); what makes a testID unresolvable by the
 * agent-facing `describe` is purely host-side parsing — its interactables-only
 * trim collapses a testID-only container (no label, not clickable) into a
 * passthrough and discards the node carrying the id. This module parses the
 * same dump without that trim. The trim's scroll-clip prune IS preserved (see
 * `flattenHoisting`), so both trees agree on what is visible. Throws rather
 * than degrade to the trimmed uiautomator tree — see `fetchFlowTree`.
 */

// Above the helper's 5000 default: flows keep far more of the dump than the
// trimmed describe, so a dense screen would truncate mid-walk.
export const FLOW_MAX_NODES = 12_000;

interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Mirrors the trim's `labelOf` so both trees read the same field.
function labelOf(attrs: Record<string, string>): string {
  const cd = (attrs["content-desc"] ?? "").trim();
  if (cd) return cd;
  return (attrs.text ?? "").trim();
}

function normalizeRect(rect: PixelRect, screenW: number, screenH: number): DescribeFrame | null {
  const clipped = clipBoundsToScreen(rect, screenW, screenH);
  if (clipped.w <= 0 || clipped.h <= 0) return null;
  return {
    x: clipped.x / screenW,
    y: clipped.y / screenH,
    width: clipped.w / screenW,
    height: clipped.h / screenH,
  };
}

interface ParsedXmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: ParsedXmlNode[];
}

// Non-`node` tags are uiautomator noise, not views.
function childNodes(node: ParsedXmlNode): ParsedXmlNode[] {
  return node.children.filter((c) => c.tag === "node");
}

function isTappable(attrs: Record<string, string>): boolean {
  return attrIsTrue(attrs, "clickable") || attrIsTrue(attrs, "long-clickable");
}

// As `ui-tree` tells a text input.
function isTextField(attrs: Record<string, string>): boolean {
  return isUiAutomatorTextInputClass(attrs.class ?? "") || attrIsTrue(attrs, "editable");
}

/**
 * Whether Android reports the view as hidden from the user: it, or an
 * ancestor, is fully transparent, or another window (the keyboard, an opaque
 * navigation bar, a full-screen input method) covers all of it. The helper
 * writes the flag on each such view, its descendants included. `uiautomator
 * dump` leaves these views out; the helper keeps them.
 */
function isHiddenFromUser(attrs: Record<string, string>): boolean {
  return attrs["visible-to-user"] === "false";
}

// A tappable view over more of the screen than this is a full-screen wrapper or
// a scrim, not a row: the text under it is the whole screen's.
const BORROW_MAX_SCREEN_SHARE = 0.5;

/**
 * The label a tappable view with no label of its own borrows from the views
 * under it, joined as `describe` joins them. Only text the screen shows and the
 * view owns: a view with no on-screen frame and a password field give none, a
 * view the flatten prunes as scrolled out of `scrollClip` and a view hidden
 * from the user ({@link isHiddenFromUser}) give none from their whole
 * subtrees, and a view that can be tapped itself gives none from its whole
 * subtree (that text is the inner button's). "" when the view holds a text
 * field or a scroller (a wrapper that closes the keyboard around a form or a
 * list), so typed text and a screenful of rows never become a label. No
 * scroller lies between the view and the views it borrows from, so the clip
 * the view gets is the clip of each of them.
 */
function borrowedLabel(
  node: ParsedXmlNode,
  screenW: number,
  screenH: number,
  scrollClip: ScrollClip | null,
  keepSystem: boolean
): string {
  const texts: string[] = [];
  // False when the walk met a text field or a scroller.
  const visit = (n: ParsedXmlNode): boolean => {
    for (const c of childNodes(n)) {
      const a = c.attrs;
      if (isTextField(a) || isUiAutomatorScrollable(a)) return false;
      if (
        isTappable(a) ||
        attrIsTrue(a, "password") ||
        isHiddenFromUser(a) ||
        (!keepSystem && isSystemChrome(a)) ||
        isNoisyUiAutomatorClass(a.class ?? "")
      ) {
        continue;
      }
      const rect = parseUiAutomatorBounds(a.bounds ?? "");
      // As `flattenHoisting` prunes it: a view with area wholly outside the clip.
      if (scrollClip && rect && rect.w > 0 && rect.h > 0 && rectFullyOutside(rect, scrollClip)) {
        continue;
      }
      if (rect && normalizeRect(rect, screenW, screenH)) {
        texts.push(a.text ?? "", a["content-desc"] ?? "");
      }
      if (!visit(c)) return false;
    }
    return true;
  };
  return visit(node) ? joinDescendantText(texts) : "";
}

/** The known scroll actions of a `scroll-actions` list ("forward,down"). */
function scrollActions(list: string): ScrollAction[] {
  return list
    .split(",")
    .filter((a): a is ScrollAction => (SCROLL_ACTIONS as readonly string[]).includes(a));
}

/**
 * Project a uiautomator XML node for the shared flatten (`flow-tree-flatten`).
 * A password field never contributes its secret: its text is the `[password]`
 * placeholder and its raw `text` is never read into the leaf value.
 */
function projectAndroidNode(
  node: ParsedXmlNode,
  screenW: number,
  screenH: number,
  scrollClip: ScrollClip | null,
  keepSystem: boolean,
  leaves: Map<DescribeNode, ParsedXmlNode>,
  rebuilt: ReadonlyMap<ParsedXmlNode, PixelRect>
): FlatNode<ParsedXmlNode> {
  const attrs = node.attrs;
  // System chrome yields false matches (a system "Back"); SVG implementation
  // nodes add dozens of meaningless leaves per icon. Both go with their
  // subtrees, as the shared parser does. A system UI window the user opened
  // (`keepSystem`) keeps its system nodes.
  const skip = (!keepSystem && isSystemChrome(attrs)) || isNoisyUiAutomatorClass(attrs.class ?? "");

  const identifier = (attrs["resource-id"] ?? "").trim();
  const isPassword = attrs.password === "true";
  const isFocused = attrs.focused === "true";
  // A rebuilt control (see `rebuildZeroSizeControls`) is reported hidden
  // because its parent has no size, so the mark does not tell if it is shown.
  const rebuiltRect = rebuilt.get(node);
  const hidden = !rebuiltRect && isHiddenFromUser(attrs);
  const ownLabel = isPassword ? "[password]" : labelOf(attrs);
  const rawText = (attrs.text ?? "").trim();
  const hasValue = !isPassword && Boolean(rawText) && rawText !== ownLabel;
  const className = attrs.class ?? "";
  const role = deriveUiAutomatorRole(className);
  // Every non-layout class is a role target, including controls whose role is
  // only the class-name fallback (SeekBar, Spinner, ProgressBar).
  const hasSemanticRole = !isUiAutomatorLayoutContainer(className);

  // Mirrors what `nodeText` reads off the leaf (label plus a distinct value) —
  // never the secret behind a password. The view's own label, not a borrowed
  // one: the text under the view hoists on its own, so no container's text
  // changes and none is counted twice.
  const ownText = [ownLabel, hasValue ? rawText : ""].filter(Boolean).join(" ");

  // Not clamped to the screen, exactly as `pruneSubtree` compares them: the scroll-clip prune
  // needs raw bounds for every node, leaf-eligible or not. A rebuilt control's
  // rect is the one it is drawn at.
  const rect = rebuiltRect ?? parseUiAutomatorBounds(attrs.bounds ?? "");
  const frame: DescribeFrame | null = rect ? normalizeRect(rect, screenW, screenH) : null;

  // A view that takes a tap is what a tap lands on, so it is a leaf whatever
  // its class. With no label of its own it borrows the text under it, as
  // `describe` does (a Settings row around its title and summary), unless it
  // scrolls, hosts a WebView or covers most of the screen.
  const tappable = isTappable(attrs);
  // A state a selector can require: a tab or a D-pad cursor row can hold it with
  // no tap of its own and its title on a child view, as `describe` keeps it.
  const stateful = attrs.selected === "true" || attrs.checkable === "true";
  const borrowed =
    !skip &&
    (tappable || stateful) &&
    !ownLabel &&
    frame !== null &&
    frame.width * frame.height <= BORROW_MAX_SCREEN_SHARE &&
    childNodes(node).length > 0 &&
    !isUiAutomatorScrollable(attrs) &&
    !WEBVIEW_CLASSES.has(className)
      ? borrowedLabel(node, screenW, screenH, scrollClip, keepSystem)
      : "";
  const label = ownLabel || borrowed;
  // A leaf only for its tap: no id, label, role or focus of its own.
  const tapOnly = tappable && !(identifier || ownLabel || hasSemanticRole || isFocused);
  // A view that scrolls, whatever its class: a Compose lazy list or grid
  // reports a plain `android.view.View`, and `scroll-to` reads its frame and
  // scroll actions.
  const scrollable = attrs.scrollable === "true";

  let leaf: DescribeNode | null = null;
  // Keep any view a selector could address - resource-id (RN testID), label,
  // concrete role or a tap - plus the focused view, which the type directive's
  // focus wait needs even for an anonymous EditText, any view that scrolls, and
  // any view with a state.
  // Scaffolding is dropped but still walked, so a testID nested under it survives.
  if (
    !skip &&
    (identifier || label || hasSemanticRole || isFocused || tappable || scrollable || stateful)
  ) {
    if (frame) {
      leaf = { role, frame, children: [] };
      if (label) leaf.label = label;
      if (borrowed) leaf.borrowedLabel = true;
      if (tapOnly) leaf.tapOnly = true;
      if (identifier) leaf.identifier = identifier;
      if (hasValue) leaf.value = rawText;
      if (attrs.clickable === "true") leaf.clickable = true;
      if (attrs["long-clickable"] === "true") leaf.longClickable = true;
      if (scrollable) leaf.scrollable = true;
      // The scroll actions the view offers now, which Argent's helper writes on a
      // scroller in the runner's read (none: at its end both ways).
      const actions = attrs["scroll-actions"];
      if (actions !== undefined) leaf.canScroll = scrollActions(actions);
      if (attrs.checkable === "true") leaf.checkable = true;
      if (attrs.checked === "true") leaf.checked = true;
      if (attrs.selected === "true") leaf.selected = true;
      if (attrs.enabled === "false") leaf.disabled = true;
      if (isPassword) leaf.password = true;
      if (isFocused) leaf.focused = true;
      if (hidden) leaf.hidden = true;
      // Android clips the bounds to what shows, so a row a list cuts ends on its edge.
      if (rect && scrollClip) {
        Object.assign(leaf, scrollCut(rect, scrollClip.scrollers, screenW, screenH, true));
      }
      leaves.set(leaf, node);
    }
  }

  return {
    skip,
    children: childNodes(node),
    // Off-screen or hidden text must not hoist, or an ancestor text assert
    // would pass on content the screen doesn't show.
    ownText: frame && !hidden ? ownText : "",
    leaf,
    // A password field shields even when it carries no id, so nothing from it
    // bubbles into an ancestor's hoisted text.
    shield: Boolean(identifier) || isPassword,
    // Scroll-clip inputs (see `flattenHoisting`): a scroller's raw bounds clip
    // its subtree, so a row scrolled out of view — but still on the device
    // screen — is dropped, matching the describe path's prune.
    rect,
    scrolls: isUiAutomatorScrollable(attrs),
  };
}

/**
 * Flatten a full-hierarchy `uiautomator`-schema XML dump into the
 * flat-leaves-under-one-root shape the other describe adapters emit, keeping
 * only on-screen views with a `resource-id`, label or specific semantic role.
 * Layout scaffolding is dropped, its selectable descendants preserved.
 *
 * The helper dumps each window under its own root and writes `window-type` on
 * that root. Every leaf of the input method's window is marked `keyboard`: the
 * keys, the suggestion strip, the emoji and clipboard panels and the accent
 * popup the keyboard draws inside it, and its own navigation bar. A dump with
 * no `window-type` (the `active-window` capture, an older helper) marks none.
 *
 * A leaf whose center a tap would send to an unrelated view or window gets
 * `coveredBy` (see `flow-android-hit.ts`), and an app leaf where the keys draw
 * gets "the keyboard".
 */
export function adaptFullAndroidHierarchyToDescribeResult(
  xml: string,
  screenW: number,
  screenH: number
): DescribeNode {
  return adaptParsedHierarchy(parseDump(xml, screenW, screenH), screenW, screenH);
}

/** The parsed dump, or null when there is none or no screen to normalize against. */
function parseDump(xml: string, screenW: number, screenH: number): ParsedXmlNode | null {
  return screenW > 0 && screenH > 0 ? parseUiAutomatorXml(xml) : null;
}

function adaptParsedHierarchy(
  root: ParsedXmlNode | null,
  screenW: number,
  screenH: number
): DescribeNode {
  const children: DescribeNode[] = [];
  const windows = root ? childNodes(root) : [];
  // Every leaf the projection made, emitted or not, with its view.
  const leaves = new Map<DescribeNode, ParsedXmlNode>();
  // The stacking reads only the window roots, so it is built before the
  // flatten: the rebuild of a control with no size checks what is drawn over it.
  const stack = buildStacking(windows);
  const rebuilt = rebuildZeroSizeControls(stack, screenW, screenH);
  // The leaves of the windows listed before the input method's: the dump lists
  // the topmost window first, so these draw over the keyboard.
  const overKeyboard = new Set<DescribeNode>();
  const keyboardAt = windows.findIndex((c) => Number(c.attrs["window-type"]) === TYPE_INPUT_METHOD);
  for (const [index, c] of windows.entries()) {
    const first = children.length;
    const keepSystem = isOpenedSystemWindow(c.attrs);
    flattenHoisting(
      c,
      (n, clip) => projectAndroidNode(n, screenW, screenH, clip, keepSystem, leaves, rebuilt),
      children
    );
    if (Number(c.attrs["window-type"]) === TYPE_INPUT_METHOD) {
      for (let i = first; i < children.length; i++) children[i]!.keyboard = true;
    } else if (index < keyboardAt) {
      for (let i = first; i < children.length; i++) overKeyboard.add(children[i]!);
    }
  }
  // What a tap at each leaf's center reaches. The system windows the leaves
  // leave out stay in the stacking: the status bar covers an app leaf under it.
  const emitted = new Map<DescribeNode, ParsedXmlNode>();
  for (const leaf of children) emitted.set(leaf, leaves.get(leaf)!);
  stampCovers(stack, emitted, screenW, screenH);
  hoistWithoutCovered(windows, children, leaves, rebuilt, screenW, screenH);
  const screen: DescribeNode = {
    role: "Screen",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  };
  // The keyboard is above the app's windows, but not above a popup Android
  // puts over it (a `PopupWindow` that does not take focus): the popup takes
  // the tap.
  stampKeyboardCovers(screen, overKeyboard);
  return parseDescribeResult(screen);
}

/**
 * Hoist the text again, without the text of a leaf that something covers: its
 * own leaf keeps it, so a selector still finds it and names the cover, but a
 * `text` check on a container must not read it. The covers come after the
 * flatten, which already hoisted. A second flatten makes the same leaves in the
 * same order (no leaf depends on the hoisted text), so each leaf takes the
 * `subtreeText` of its counterpart. Runs only when a leaf is covered.
 */
function hoistWithoutCovered(
  windows: ParsedXmlNode[],
  leaves: DescribeNode[],
  views: ReadonlyMap<DescribeNode, ParsedXmlNode>,
  rebuilt: ReadonlyMap<ParsedXmlNode, PixelRect>,
  screenW: number,
  screenH: number
): void {
  const covered = new Set<ParsedXmlNode>();
  for (const leaf of leaves) if (leaf.coveredBy) covered.add(views.get(leaf)!);
  if (covered.size === 0) return;
  const again: DescribeNode[] = [];
  const scratch = new Map<DescribeNode, ParsedXmlNode>();
  for (const c of windows) {
    const keepSystem = isOpenedSystemWindow(c.attrs);
    flattenHoisting(
      c,
      (n, clip) => {
        const view = projectAndroidNode(n, screenW, screenH, clip, keepSystem, scratch, rebuilt);
        return covered.has(n) ? { ...view, ownText: "" } : view;
      },
      again
    );
  }
  if (again.length !== leaves.length) return;
  leaves.forEach((leaf, i) => {
    const text = again[i]?.subtreeText;
    if (text === undefined) delete leaf.subtreeText;
    else leaf.subtreeText = text;
  });
}

/** A view's edges as the dump writes them: a clipped axis can end before it starts. */
interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function rawEdges(bounds: string | undefined): Edges | null {
  const m = bounds?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
  return m
    ? { left: Number(m[1]), top: Number(m[2]), right: Number(m[3]), bottom: Number(m[4]) }
    : null;
}

/**
 * One axis of a view whose screen bounds are empty on it. Android clips the
 * screen bounds of a view edge by edge to each ancestor (start = max, end =
 * min), and the parent's own bounds went through the same ancestors, so they
 * are the clip. An edge off the clip is the view's own; the other is `length`
 * away. With both on the clip, the view starts where its parent does
 * (`parentStart`, the parent's own start where the parent was rebuilt too: an
 * ancestor can clip the parent's start edge, as for a parent above the screen).
 */
/**
 * Whether a view's axis is empty because the app shrank the view, not because
 * a parent clipped it. Android clips an axis edge by edge to the parent, so a
 * clipped axis keeps an edge on the parent's (`clipStart`, `clipEnd`). A view
 * at scale 0 is drawn as a point at its pivot, inside the parent.
 */
function shrunk(
  start: number,
  end: number,
  clipStart: number | undefined,
  clipEnd: number | undefined,
  length: number
): boolean {
  return end <= start && length > 0 && start !== clipStart && end !== clipEnd;
}

function span(
  start: number,
  end: number,
  clipStart: number,
  clipEnd: number,
  length: number,
  parentStart: number
): readonly [number, number] {
  if (start !== clipStart) return [start, start + length];
  if (end !== clipEnd) return [end - length, end];
  return [parentStart, parentStart + length];
}

/**
 * The rects of the controls an app draws outside a parent with no size, by
 * view. React Native draws a child outside its parent's bounds (`overflow:
 * visible`) and sends it the touch, but Android clips its screen bounds to the
 * parent, so they are empty (Bluesky's image viewer: "Close image" under a
 * header 0 px high). With `hitData` the helper writes such a view's own
 * `size`, and its rect is rebuilt from its edges and its parent's. Kept only
 * for a control a selector can name (`clickable` or `long-clickable`, with a
 * description, a text or an id) whose center (on the screen, as the runner
 * taps it) is inside the nearest ancestor with an area (a row scrolled out of
 * a list is not), and under no content drawn after it (`drawnOver`): a
 * collapsed section that clips its controls has the content after it drawn
 * there. A parent that clips with nothing drawn over the control, and a
 * control at alpha 0, read the same, so they are kept too. A view the app
 * scaled to 0 (`shrunk`) and every view in it are not rebuilt.
 */
function rebuildZeroSizeControls(
  stack: Stacking,
  screenW: number,
  screenH: number
): Map<ParsedXmlNode, PixelRect> {
  const out = new Map<ParsedXmlNode, PixelRect>();
  // Where each view with empty screen bounds lies, a view with no `size` as a
  // line. `places` is in walk order, so a parent comes before its children.
  const placed = new Map<ParsedXmlNode, Edges>();
  const shrunken = new Set<ParsedXmlNode>();
  for (const [node, place] of stack.places) {
    const attrs = node.attrs;
    const own = rawEdges(attrs.bounds);
    if (!own || (own.right > own.left && own.bottom > own.top)) continue;
    const size = attrs.size?.match(/^(\d+)x(\d+)$/);
    const w = size ? Number(size[1]) : 0;
    const h = size ? Number(size[2]) : 0;
    const clip = place.parent ? rawEdges(place.parent.attrs.bounds) : null;
    if (
      (place.parent && shrunken.has(place.parent)) ||
      shrunk(own.left, own.right, clip?.left, clip?.right, w) ||
      shrunk(own.top, own.bottom, clip?.top, clip?.bottom, h)
    ) {
      shrunken.add(node);
      continue;
    }
    const parent = (place.parent && placed.get(place.parent)) ?? clip;
    const [left, right] =
      own.right > own.left
        ? [own.left, own.right]
        : span(
            own.left,
            own.right,
            clip?.left ?? -Infinity,
            clip?.right ?? Infinity,
            w,
            parent?.left ?? own.left
          );
    const [top, bottom] =
      own.bottom > own.top
        ? [own.top, own.bottom]
        : span(
            own.top,
            own.bottom,
            clip?.top ?? -Infinity,
            clip?.bottom ?? Infinity,
            h,
            parent?.top ?? own.top
          );
    placed.set(node, { left, top, right, bottom });
    if (!size || !isTappable(attrs)) continue;
    if (!labelOf(attrs) && !(attrs["resource-id"] ?? "").trim()) continue;
    const rect = { x: left, y: top, w: right - left, h: bottom - top };
    // The runner taps the center of the frame on the screen.
    const shown = clipBoundsToScreen(rect, screenW, screenH);
    if (shown.w <= 0 || shown.h <= 0) continue;
    const cx = shown.x + shown.w / 2;
    const cy = shown.y + shown.h / 2;
    if (!insideNearestArea(stack, place.parent, cx, cy)) continue;
    if (drawnOver(stack, node, cx, cy)) continue;
    out.set(node, rect);
  }
  return out;
}

/** Whether `(x, y)` is in the bounds of `from` or its nearest ancestor whose bounds have an area. */
function insideNearestArea(
  stack: Stacking,
  from: ParsedXmlNode | undefined,
  x: number,
  y: number
): boolean {
  for (let n = from; n; n = stack.places.get(n)?.parent) {
    const r = parseUiAutomatorBounds(n.attrs.bounds ?? "");
    if (r && r.w > 0 && r.h > 0) return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
  }
  return true;
}

// AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER.
const TYPE_SPLIT_SCREEN_DIVIDER = 5;

/**
 * The topmost application window of a dump, when it is one Android hides the
 * app's window below (see `FlowCover`): a system dialog or sheet, or a window
 * that starts below the top (`startsAtTop`: an app window a cutout or a side
 * navigation bar insets in landscape is not a dialog) and is narrower than the
 * screen or reaches its bottom (a sheet). A window as wide as the screen that
 * ends well above its bottom is a landscape-only app the system letterboxes on
 * a portrait screen, centred, not a dialog. An app dialog that is as wide as
 * the screen and centred (a `match_parent` custom dialog) reads the same way,
 * so a miss under it keeps the plain scroll hint, as before. Undefined when the dump
 * has no window list (the `active-window` capture, an older helper: no root
 * has a `window-type`), the topmost application window is the app's screen, or
 * the screen shows apps side by side: split screen and freeform windows list a
 * window for each app, and split screen a divider (that alone while a split
 * starts). A dialog of one app in a split screen is missed this way, and its
 * step keeps the scroll hint.
 */
function topWindowCover(
  root: ParsedXmlNode | null,
  screenW: number,
  screenH: number
): FlowCover | undefined {
  const roots = root ? childNodes(root) : [];
  if (roots.some((c) => Number(c.attrs["window-type"]) === TYPE_SPLIT_SCREEN_DIVIDER)) {
    return undefined;
  }
  // Roots are in z-order, topmost first. As `ui-tree`, a root with no package is passed over.
  const apps = roots.filter(
    (c) => Number(c.attrs["window-type"]) === TYPE_APPLICATION && Boolean(c.attrs.package)
  );
  const top = apps[0];
  const pkg = top?.attrs.package;
  if (!top || !pkg || apps.length > 1) return undefined;
  const rect = parseUiAutomatorBounds(top.attrs.bounds ?? "");
  // Unclipped, as `ui-tree` frames a window root.
  const frame = rect
    ? {
        x: rect.x / screenW,
        y: rect.y / screenH,
        width: rect.w / screenW,
        height: rect.h / screenH,
      }
    : undefined;
  if (isSystemDialogWindow(pkg, frame)) return { kind: "window", system: true, package: pkg };
  if (startsAtTop(frame)) return undefined;
  const fullWidth = !!rect && rect.x <= 0 && rect.x + rect.w >= screenW;
  if (fullWidth && !endsAtBottom(frame)) return undefined;
  return {
    kind: "window",
    system: false,
    package: pkg,
    scrolls: holdsScroller(top, screenW, screenH),
    ...(frame ? { frame } : {}),
  };
}

/**
 * Whether a view under `node` scrolls and shows on the screen. Only the
 * `scrollable` flag counts, not the class `isUiAutomatorScrollable` also
 * reads: the Settings "Device name" dialog holds two `ScrollView`s that do not
 * scroll. A view hidden from the user (`visible-to-user="false"`) does not show.
 */
function holdsScroller(node: ParsedXmlNode, screenW: number, screenH: number): boolean {
  return childNodes(node).some(
    (c) =>
      (c.attrs.scrollable === "true" &&
        !isHiddenFromUser(c.attrs) &&
        isVisibleRect(parseUiAutomatorBounds(c.attrs.bounds ?? ""), screenW, screenH)) ||
      holdsScroller(c, screenW, screenH)
  );
}

/**
 * Query the Android view hierarchy via the android-devtools helper and adapt it
 * untrimmed. Throws with the reason when the helper is unavailable or errors:
 * flows never degrade to the trimmed uiautomator tree (see `fetchFlowTree`), so
 * the caller's retry loop either rides out a transient failure or surfaces this
 * message as the step's failure reason.
 */
export async function queryAndroidFullHierarchy(
  registry: Registry,
  device: DeviceInfo,
  options: { waitForIdleMs?: number } = {}
): Promise<DescribeTreeData> {
  let devtools: AndroidDevtoolsApi;
  try {
    const ref = androidDevtoolsRef(device);
    devtools = await registry.resolveService<AndroidDevtoolsApi>(ref.urn, ref.options);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`the argent android helper is unavailable: ${msg}`, { cause: err });
  }
  const [{ xml, captureMode, truncated }, size] = await Promise.all([
    // clearCache: await/assert polls must see text changes, not cached reads.
    // hitData: the window touch areas and the draw order the cover pass reads.
    devtools.getHierarchy({
      maxNodes: FLOW_MAX_NODES,
      clearCache: true,
      hitData: true,
      ...options,
    }),
    devtools.getScreenSize(),
  ]);
  const root = parseDump(xml, size.width, size.height);
  const tree = adaptParsedHierarchy(root, size.width, size.height);
  // No window list in this mode, so no window types (see `ui-tree`).
  const cover =
    captureMode === "active-window" ? undefined : topWindowCover(root, size.width, size.height);
  return {
    tree,
    ...(cover ? { cover } : {}),
    source: "android-devtools",
    ...(size.width > 0 && size.height > 0
      ? { screen: { width: size.width, height: size.height } }
      : {}),
    // The helper cut the dump at FLOW_MAX_NODES nodes or its depth limit.
    ...(truncated ? { truncated: true } : {}),
  };
}
