import type { DescribeNode } from "../describe/contract";
import {
  attrIsTrue,
  deriveUiAutomatorRole,
  descendantText,
  labelOf,
  parseUiAutomatorBounds,
  type ParsedXmlNode,
  WEBVIEW_CLASSES,
} from "../describe/platforms/android/uiautomator-parser";
import { TYPE_APPLICATION, TYPE_INPUT_METHOD, TYPE_SYSTEM } from "../ui-tree/android";
import { coverName } from "../../utils/ui-tree-match";

/**
 * What gets a tap at the centre of each element of the Android runner tree.
 *
 * No tool can call the hit test of another app, so the answer is worked out
 * from the helper's dump:
 *   1. the window: the first window root of the dump (the topmost) whose touch
 *      area holds the point;
 *   2. inside it, the tappable view that holds the point and is drawn last. A
 *      parent is drawn before its children, and siblings in `drawing-order`
 *      when each has one above 0, else in the order of the dump.
 * Not seen: a view that takes touches with no `clickable` (a touch listener).
 * A false answer: a `clickable` view that lets touches through, and a window
 * with `FLAG_NOT_TOUCHABLE`, which reports its full frame as its region.
 */

interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A tappable view and its interval `[start, end)` of the draw-order walk. */
interface Tap {
  node: ParsedXmlNode;
  rect: PixelRect;
  start: number;
  end: number;
}

interface Win {
  root: ParsedXmlNode;
  /** Index in the dump, 0 = topmost. */
  z: number;
  /** Where the window takes touches; empty when it takes none. */
  area: PixelRect[];
  /** Tappable views in draw order. */
  taps: Tap[];
}

/** Where a view sits: its window, its walk interval, and the web view it is in. */
interface Place {
  win: Win;
  start: number;
  end: number;
  web?: { start: number; end: number };
}

export interface Stacking {
  wins: Win[];
  places: Map<ParsedXmlNode, Place>;
}

function childNodes(node: ParsedXmlNode): ParsedXmlNode[] {
  return node.children.filter((c) => c.tag === "node");
}

const inRect = (r: PixelRect, x: number, y: number): boolean =>
  x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

/**
 * The rects of a `window-region` (`[l,t][r,b]` repeated). Rects with no area
 * are left out, so an empty value is a window that takes no touches. Null when
 * the attribute is absent (API below 30, a read without `hitData`).
 */
function parseRegion(raw: string | undefined): PixelRect[] | null {
  if (raw === undefined) return null;
  const out: PixelRect[] = [];
  for (const m of raw.matchAll(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g)) {
    const r = parseUiAutomatorBounds(m[0]);
    if (r && r.w > 0 && r.h > 0) out.push(r);
  }
  return out;
}

/**
 * Where a window takes touches: its `window-region` (API 30 and up). Without
 * one, an application window (or the one root of an `active-window` capture)
 * uses the bounds of its root: on API 28 and 29 its `window-bounds` are moved
 * up and left by its surface insets, and elsewhere the two agree. Another
 * window uses its `window-bounds`: the root of the keyboard and of a heads-up
 * notification is near full screen while the window is not. Without them (a
 * helper older than 0.5.0) it takes none here, so it covers nothing.
 */
function touchArea(root: ParsedXmlNode): PixelRect[] {
  const region = parseRegion(root.attrs["window-region"]);
  if (region) return region;
  const type = root.attrs["window-type"];
  const bounds =
    type === undefined || Number(type) === TYPE_APPLICATION
      ? root.attrs.bounds
      : root.attrs["window-bounds"];
  const rect = parseUiAutomatorBounds(bounds ?? "");
  return rect && rect.w > 0 && rect.h > 0 ? [rect] : [];
}

function drawingOrder(node: ParsedXmlNode): number {
  return Number(node.attrs["drawing-order"] ?? 0);
}

/**
 * Children in draw order: by `drawing-order` when each has a value above 0
 * (Compose and WebView nodes have 0), else in the order of the dump.
 */
function drawnChildren(node: ParsedXmlNode): ParsedXmlNode[] {
  const kids = childNodes(node);
  if (kids.length < 2 || !kids.every((k) => drawingOrder(k) > 0)) return kids;
  return [...kids].sort((a, b) => drawingOrder(a) - drawingOrder(b));
}

function isTappable(attrs: Record<string, string>): boolean {
  return attrIsTrue(attrs, "clickable") || attrIsTrue(attrs, "long-clickable");
}

// A view the user does not see (an off-screen drawer's button) takes no tap.
function tapOf(node: ParsedXmlNode, start: number): Tap | undefined {
  if (node.attrs["visible-to-user"] === "false") return undefined;
  const rect = parseUiAutomatorBounds(node.attrs.bounds ?? "");
  return rect && rect.w > 0 && rect.h > 0 ? { node, rect, start, end: start } : undefined;
}

/** The windows of a dump, topmost first, and where each view sits in them. */
export function buildStacking(windowRoots: readonly ParsedXmlNode[]): Stacking {
  const stack: Stacking = { wins: [], places: new Map() };
  let counter = 0;
  windowRoots.forEach((root, z) => {
    const win: Win = { root, z, area: touchArea(root), taps: [] };
    const visit = (node: ParsedXmlNode, web: Place["web"]): void => {
      const start = counter++;
      const place: Place = { win, start, end: start, ...(web ? { web } : {}) };
      stack.places.set(node, place);
      // The outermost web view: its nodes share this object, whose `end` is
      // set once its subtree is walked.
      const ownWeb =
        web ?? (WEBVIEW_CLASSES.has(node.attrs.class ?? "") ? { start, end: start } : undefined);
      // Pushed before the children, so `taps` stays in draw order.
      const tap = isTappable(node.attrs) ? tapOf(node, start) : undefined;
      if (tap) win.taps.push(tap);
      for (const k of drawnChildren(node)) visit(k, ownWeb);
      place.end = counter;
      if (tap) tap.end = counter;
      if (ownWeb && !web) ownWeb.end = counter;
    };
    visit(root, undefined);
    stack.wins.push(win);
  });
  return stack;
}

/**
 * What a tap at the pixel `(x, y)` reaches: the topmost window whose touch
 * area holds it, and in it the tappable view drawn last that holds it (none
 * when there is no such view: the window takes the tap).
 */
function receiverAt(stack: Stacking, x: number, y: number): { win: Win; tap?: Tap } | undefined {
  const win = stack.wins.find((w) => w.area.some((r) => inRect(r, x, y)));
  if (!win) return undefined;
  let tap: Tap | undefined;
  // In draw order, so the last hit is the one drawn last.
  for (const t of win.taps) if (inRect(t.rect, x, y)) tap = t;
  return tap ? { win, tap } : { win };
}

/** The name of a view: its role, its label (else the text under it) and its id. */
function viewName(node: ParsedXmlNode): string {
  const attrs = node.attrs;
  const label = attrIsTrue(attrs, "password")
    ? "[password]"
    : labelOf(attrs) || descendantText(node);
  const identifier = (attrs["resource-id"] ?? "").trim();
  return coverName({
    role: deriveUiAutomatorRole(attrs.class ?? ""),
    ...(label ? { label } : {}),
    ...(identifier ? { identifier } : {}),
  });
}

/** The name of a window that takes a tap with no tappable view of its own at the point. */
function windowName(win: Win): string {
  const pkg = win.root.attrs.package;
  const kind =
    Number(win.root.attrs["window-type"]) === TYPE_SYSTEM ? "a system window" : "a window";
  return pkg ? `${kind} of ${pkg}` : kind;
}

/**
 * Give `coveredBy` to each leaf whose centre, where the runner taps, goes to
 * an unrelated receiver: a window above the leaf's window, or a tappable view
 * of its window drawn after it that is neither inside it nor around it. A
 * tappable view drawn before the leaf is not a cover: a label on a clickable
 * background passes the touch down to it. A receiver in the input method's
 * window gives no mark: `stampKeyboardCovers` names the keyboard after this
 * pass, as the tap refusal sees it. A web leaf takes no cover from a node of
 * its own web view, which does its own hit test on nodes that are not in
 * paint order. `leaves` maps each emitted leaf to its view.
 */
export function stampCovers(
  stack: Stacking,
  leaves: ReadonlyMap<DescribeNode, ParsedXmlNode>,
  screenW: number,
  screenH: number
): void {
  const names = new Map<ParsedXmlNode, string>();
  for (const [leaf, node] of leaves) {
    const place = stack.places.get(node);
    if (!place) continue;
    const at = receiverAt(
      stack,
      (leaf.frame.x + leaf.frame.width / 2) * screenW,
      (leaf.frame.y + leaf.frame.height / 2) * screenH
    );
    if (!at || Number(at.win.root.attrs["window-type"]) === TYPE_INPUT_METHOD) continue;
    if (at.win !== place.win) {
      // A window below does not cover: the leaf's own window does not take
      // touches at its centre.
      if (at.win.z > place.win.z) continue;
      if (!at.tap) {
        leaf.coveredBy = windowName(at.win);
        continue;
      }
    } else {
      const t = at.tap?.start;
      if (t === undefined || at.tap!.node === node) continue;
      const inside = t >= place.start && t < place.end;
      const around = place.start >= t && place.start < at.tap!.end;
      const sameWeb = place.web !== undefined && t >= place.web.start && t < place.web.end;
      if (inside || around || sameWeb || t < place.start) continue;
    }
    const cover = at.tap!.node;
    let name = names.get(cover);
    if (name === undefined) {
      name = viewName(cover);
      names.set(cover, name);
    }
    leaf.coveredBy = name;
  }
}
