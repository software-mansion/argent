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
 * What gets a tap at the center of each element of the Android runner tree.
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

export interface PixelRect {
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
  /** `taps` by grid cell of the screen, each cell in draw order. */
  cells?: Map<number, Tap[]>;
}

/** Where a view sits: its window, its walk interval, and the web view it is in. */
interface Place {
  win: Win;
  start: number;
  end: number;
  web?: { start: number; end: number };
  parent?: ParsedXmlNode;
  /** Whether the draw order of its children is known (see {@link childOrderKnown}). */
  orderKnown: boolean;
}

export interface Stacking {
  wins: Win[];
  places: Map<ParsedXmlNode, Place>;
  /** Every view in the order of the walk: `order[place.start]` is the view. */
  order: ParsedXmlNode[];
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
 * helper older than 0.6.0) it takes none here, so it covers nothing.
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

/**
 * Whether a view's virtual children (each with `drawing-order` 0) are listed
 * in draw order: true under a `ComposeView`, which reports its class name, so
 * a minified app that renames it loses this. Any other host does not say:
 * Flutter (a `FrameLayout`) lists its nodes in reading order, and the hosts
 * of Compose dialogs and popups report only `android.view.ViewGroup`.
 * A real view (`drawing-order` above 0) ends the host above it. Web view
 * nodes need no order: they never cover each other (see {@link stampCovers}).
 */
function listsInDrawOrder(node: ParsedXmlNode, parentLists: boolean): boolean {
  if (node.attrs.class === "androidx.compose.ui.platform.ComposeView") return true;
  return drawingOrder(node) > 0 ? false : parentLists;
}

/**
 * Whether the dump tells in which order a view's children are drawn: each one
 * has a `drawing-order` above 0, or each one has 0 under a host that lists
 * them in draw order ({@link listsInDrawOrder}). With none (API 23), a mix,
 * or all 0 under another host, the dump does not list the children in draw
 * order, so neither covers the other here.
 */
function childOrderKnown(kids: readonly ParsedXmlNode[], hostLists: boolean): boolean {
  if (kids.length < 2) return true;
  const orders = kids.map((k) => k.attrs["drawing-order"]);
  if (orders.every((o) => o !== undefined && Number(o) > 0)) return true;
  return hostLists && orders.every((o) => o === "0");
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
  const stack: Stacking = { wins: [], places: new Map(), order: [] };
  let counter = 0;
  windowRoots.forEach((root, z) => {
    const win: Win = { root, z, area: touchArea(root), taps: [] };
    const visit = (
      node: ParsedXmlNode,
      web: Place["web"],
      hostLists: boolean,
      parent?: ParsedXmlNode
    ): void => {
      const start = counter++;
      const lists = listsInDrawOrder(node, hostLists);
      const place: Place = {
        win,
        start,
        end: start,
        ...(web ? { web } : {}),
        ...(parent ? { parent } : {}),
        orderKnown: childOrderKnown(childNodes(node), lists),
      };
      stack.places.set(node, place);
      stack.order.push(node);
      // The outermost web view: its nodes share this object, whose `end` is
      // set once its subtree is walked.
      const ownWeb =
        web ?? (WEBVIEW_CLASSES.has(node.attrs.class ?? "") ? { start, end: start } : undefined);
      // Pushed before the children, so `taps` stays in draw order.
      const tap = isTappable(node.attrs) ? tapOf(node, start) : undefined;
      if (tap) win.taps.push(tap);
      for (const k of drawnChildren(node)) visit(k, ownWeb, lists, node);
      place.end = counter;
      if (tap) tap.end = counter;
      if (ownWeb && !web) ownWeb.end = counter;
    };
    visit(root, undefined, false);
    stack.wins.push(win);
  });
  return stack;
}

/**
 * Whether content is drawn over the pixel `(x, y)` after `node`: a view of the
 * same window that comes later in the walk (drawn later; listed later where
 * the dump does not tell the draw order), is not inside `node`, the user sees
 * (no `visible-to-user="false"`), has a text, a description or takes a tap,
 * and holds the point in its bounds.
 */
export function drawnOver(stack: Stacking, node: ParsedXmlNode, x: number, y: number): boolean {
  const place = stack.places.get(node);
  if (!place) return false;
  for (let i = place.end; i < stack.order.length; i++) {
    const n = stack.order[i]!;
    if (stack.places.get(n)!.win !== place.win) return false;
    const a = n.attrs;
    if (a["visible-to-user"] === "false" || !(labelOf(a) || isTappable(a))) continue;
    const rect = parseUiAutomatorBounds(a.bounds ?? "");
    if (rect && inRect(rect, x, y)) return true;
  }
  return false;
}

/** Cells per side of the grid that indexes each window's tappable views. */
const GRID = 16;

function cellsOf(win: Win, screenW: number, screenH: number): Map<number, Tap[]> {
  if (win.cells) return win.cells;
  const cells = new Map<number, Tap[]>();
  const cw = screenW / GRID;
  const ch = screenH / GRID;
  for (const t of win.taps) {
    const c0 = Math.max(0, Math.floor(t.rect.x / cw));
    const c1 = Math.min(GRID - 1, Math.floor((t.rect.x + t.rect.w) / cw));
    const r0 = Math.max(0, Math.floor(t.rect.y / ch));
    const r1 = Math.min(GRID - 1, Math.floor((t.rect.y + t.rect.h) / ch));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const key = r * GRID + c;
        const list = cells.get(key);
        if (list) list.push(t);
        else cells.set(key, [t]);
      }
    }
  }
  win.cells = cells;
  return cells;
}

/** The nearest view around both `a` and `b` (either one itself), or undefined. */
function commonAncestor(
  stack: Stacking,
  a: ParsedXmlNode,
  b: ParsedXmlNode
): ParsedXmlNode | undefined {
  const around = new Set<ParsedXmlNode>();
  for (let n: ParsedXmlNode | undefined = a; n; n = stack.places.get(n)?.parent) around.add(n);
  for (let n: ParsedXmlNode | undefined = b; n; n = stack.places.get(n)?.parent) {
    if (around.has(n)) return n;
  }
  return undefined;
}

/**
 * What a tap at the pixel `(x, y)` reaches: the topmost window whose touch
 * area holds it, and in it the tappable view drawn last that holds it (none
 * when there is no such view: the window takes the tap).
 */
function receiverAt(
  stack: Stacking,
  x: number,
  y: number,
  screenW: number,
  screenH: number
): { win: Win; tap?: Tap } | undefined {
  const win = stack.wins.find((w) => w.area.some((r) => inRect(r, x, y)));
  if (!win) return undefined;
  const col = Math.floor(x / (screenW / GRID));
  const row = Math.floor(y / (screenH / GRID));
  const inGrid = col >= 0 && col < GRID && row >= 0 && row < GRID;
  const candidates = inGrid
    ? (cellsOf(win, screenW, screenH).get(row * GRID + col) ?? [])
    : win.taps;
  let tap: Tap | undefined;
  // In draw order, so the last hit is the one drawn last.
  for (const t of candidates) if (inRect(t.rect, x, y)) tap = t;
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

function isInputMethodWindow(win: Win): boolean {
  return Number(win.root.attrs["window-type"]) === TYPE_INPUT_METHOD;
}

/** The name of a window that takes a tap with no tappable view of its own at the point. */
function windowName(win: Win): string {
  const pkg = win.root.attrs.package;
  const kind =
    Number(win.root.attrs["window-type"]) === TYPE_SYSTEM ? "a system window" : "a window";
  return pkg ? `${kind} of ${pkg}` : kind;
}

/** What takes a tap meant for a view: a cover of its own app or the system, or the keyboard. */
export type TapCover = { keyboard: true } | { name: string; window: boolean; rect?: PixelRect };

/**
 * What takes a tap at the pixel `(x, y)` meant for `node`, when that is not
 * `node`: a window above the node's window, or a tappable view of its window
 * drawn after it that is neither inside it nor around it. A tappable view
 * drawn before the node is not a cover: a label on a clickable background
 * passes the touch down to it. A node in a web view takes no cover from a
 * node of its own web view, which does its own hit test on nodes that are not
 * in paint order. `window` marks a cover in another window of an app: a
 * dialog, a popup, or another window that stays where it is when the node's
 * list scrolls.
 */
export function tapCoverAt(
  stack: Stacking,
  node: ParsedXmlNode,
  x: number,
  y: number,
  screenW: number,
  screenH: number
): TapCover | undefined {
  const place = stack.places.get(node);
  if (!place) return undefined;
  const at = receiverAt(stack, x, y, screenW, screenH);
  if (!at) return undefined;
  if (at.win !== place.win) {
    if (isInputMethodWindow(at.win)) return { keyboard: true };
    // A window below does not cover: the node's own window does not take
    // touches at the point.
    if (at.win.z > place.win.z) return undefined;
    // A system window (the status and navigation bars) is drawn over the
    // app's edge like a bar of its own.
    const window = Number(at.win.root.attrs["window-type"]) === TYPE_APPLICATION;
    if (!at.tap) return { name: windowName(at.win), window };
    return { name: viewName(at.tap.node), window, rect: at.tap.rect };
  }
  const t = at.tap?.start;
  if (t === undefined || at.tap!.node === node) return undefined;
  const inside = t >= place.start && t < place.end;
  const around = place.start >= t && place.start < at.tap!.end;
  const sameWeb = place.web !== undefined && t >= place.web.start && t < place.web.end;
  if (inside || around || sameWeb || t < place.start) return undefined;
  // Siblings the dump does not list in draw order do not cover each other.
  const common = commonAncestor(stack, node, at.tap!.node);
  if (common && stack.places.get(common)?.orderKnown === false) return undefined;
  return { name: viewName(at.tap!.node), window: false, rect: at.tap!.rect };
}

/**
 * Give `coveredBy` to each leaf whose center, where the runner taps, goes to
 * an unrelated receiver ({@link tapCoverAt}). The input method's window gives
 * no mark and takes none: `stampKeyboardCovers` names the keyboard after this
 * pass, as the tap refusal sees it. `leaves` maps each emitted leaf to its
 * view.
 */
export function stampCovers(
  stack: Stacking,
  leaves: ReadonlyMap<DescribeNode, ParsedXmlNode>,
  screenW: number,
  screenH: number
): void {
  for (const [leaf, node] of leaves) {
    const win = stack.places.get(node)?.win;
    if (win && isInputMethodWindow(win)) continue;
    const cover = tapCoverAt(
      stack,
      node,
      (leaf.frame.x + leaf.frame.width / 2) * screenW,
      (leaf.frame.y + leaf.frame.height / 2) * screenH,
      screenW,
      screenH
    );
    if (!cover || "keyboard" in cover) continue;
    if (cover.window) leaf.coverWindow = true;
    leaf.coveredBy = cover.name;
  }
}
