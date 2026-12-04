import type { DescribeNode } from "../describe/contract";
import { nodeText } from "../../utils/ui-tree-match";
// Shared with the describe path's scroll-clip prune so the two trees can never
// drift on what "scrolled out of a container's viewport" means.
import { rectFullyOutside } from "../describe/platforms/android/uiautomator-parser";

/**
 * Shared flatten + text-hoisting skeleton for the flow tree adapters (iOS,
 * Android, Chromium, Vega): descendant text is hoisted onto a container's leaf
 * so an `assert`/`text` check can read what the container visibly shows. Each
 * adapter only supplies a {@link NodeProjection}; the traversal, the (subtle)
 * hoisting/scoping invariant and the scroll-clip prune live here, in one place.
 */

/** Axis-aligned rect in an adapter's own device pixel/point space. */
export interface ClipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a platform adapter derives from one raw node for the shared traversal. */
export interface FlatNode<T> {
  /** Drop this node and its whole subtree (invisible / system chrome). */
  skip: boolean;
  children: T[];
  /**
   * Bounds in the adapter's device pixel/point space — UNCLIPPED, exactly as
   * the platform reports them — for the scroll-clip prune. Omit (or null) when
   * unknown: the node is then never scroll-pruned and, when it `scrolls`, adds
   * no clip of its own (mirroring `pruneSubtree`'s bounds-less case).
   */
  rect?: ClipRect | null;
  /**
   * True when the node is a scrolling container. Content it has scrolled out
   * of view is still in the raw tree with out-of-window (but often on-screen)
   * bounds, so its `rect` — intersected with any outer scroller's clip —
   * becomes the clip window its subtree is checked against.
   */
  scrolls?: boolean;
  /**
   * The node's own visible text (label plus any distinct value); "" if none.
   * INVARIANT: must be "" when the node has no on-screen frame — hoisted text
   * feeds `assert`/`text` checks, which guard what the screen shows, so text
   * from a mounted-but-scrolled-off or zero-area node must never bubble up.
   */
  ownText: string;
  /**
   * The texts `ownText` joins with a space, for a node whose own text is more
   * than one (a text field's label and the text it holds). Each is compared
   * with the descendant text on its own, so a view under the node that draws
   * one of them does not leave that one in the hoisted text twice. Omit when
   * `ownText` is one text.
   */
  ownTextParts?: readonly string[];
  /**
   * The leaf to emit for this node WITHOUT `subtreeText`, or null to emit none.
   * The traversal stamps `subtreeText` on it before pushing.
   */
  leaf: DescribeNode | null;
  /**
   * True when this node claims its subtree's text and contributes nothing
   * upward. This is what scopes hoisted text to a node's *nearest identified
   * ancestor*, so a broad container can't swallow the text of every
   * self-identified component in it.
   */
  shield: boolean;
  /**
   * True when the frames under this node need not lie inside their parents'
   * frames: the web content of an iOS web view, where WebKit puts a
   * screen-sized node at the top of the page above a child that covers the
   * whole page. Under it the scroll-clip prune checks each node on its own
   * (see {@link flattenHoisting}).
   */
  unboundedDescendants?: boolean;
  /**
   * True when the platform reports that no point of the node shows although
   * its frame is inside the clip: iOS web content that a CSS `overflow` clips
   * (WebKit's frames ignore that clipping) or that something covers. Honoured
   * only where the frames cannot be trusted: under an `unboundedDescendants`
   * node, below a node outside the clip (see {@link flattenHoisting}).
   */
  obscured?: boolean;
  /**
   * A cut of the source's walk left out text of this node's subtree
   * (Chromium's `cutInside`): the text holds only what came before the cut.
   * Carried to the node's leaf, with or without `subtreeText`; the source
   * marks the nearest ancestor leaf too.
   */
  cutInside?: boolean;
}

/**
 * Where a node sits relative to an `unboundedDescendants` node: not under one,
 * under one, or under one and below a node there that is outside the clip.
 */
export type Unbounded = "no" | "under" | "belowOutside";

/**
 * `scrollClip` is the clip the node itself is checked against and `unbounded`
 * where it sits relative to an `unboundedDescendants` node (see
 * {@link flattenHoisting}); a projection that flattens a subtree on its own
 * passes both on, so that subtree is clipped as it would be in place.
 */
export type NodeProjection<T> = (
  node: T,
  scrollClip: ScrollClip | null,
  unbounded: Unbounded
) => FlatNode<T>;

// How far (normalized) a frame must cross a scroll window's edge to count as
// cut there, about a point: the Chromium walk's "more than a pixel".
const CROSS_EPS = 0.001;
// How near a clipped frame's edge must come to the window's edge to count as
// cut: Android reports only the part that shows, so a cut row ends flush on
// the edge, the same as a row that just fits.
const FLUSH_EPS = 0.005;

/**
 * A scroll clip: the intersection of the enclosing scrollers' rects, and those
 * rects themselves, outermost first.
 */
export interface ScrollClip extends ClipRect {
  scrollers: readonly ClipRect[];
}

// The near (`lo`) and far (`hi`) edge of `s` along an axis, normalized by `scale`.
function lo(s: ClipRect, vertical: boolean, scale: number): number {
  return (vertical ? s.y : s.x) / scale;
}
function hi(s: ClipRect, vertical: boolean, scale: number): number {
  return (vertical ? s.y + s.h : s.x + s.w) / scale;
}

// Whether scroller `i`'s edge at `v` (its far one when `high`) lies on the
// same edge of a scroller around it. Android clips a scroller's bounds there,
// so the edge may not be the scroller's own. On the screen's edge, where
// Android clips every scroller that reaches it, any other scroller there
// counts, inside or around: the edge is the scroller's only where it alone
// reaches the screen's edge, and else the screen cuts what is flush there.
function clippedEdge(
  scrollers: readonly ClipRect[],
  i: number,
  v: number,
  vertical: boolean,
  high: boolean,
  scale: number
): boolean {
  const onScreenEdge = high ? v >= 1 - FLUSH_EPS : v <= FLUSH_EPS;
  const end = onScreenEdge ? scrollers.length : i;
  for (let j = 0; j < end; j++) {
    if (j === i) continue;
    const o = high ? hi(scrollers[j], vertical, scale) : lo(scrollers[j], vertical, scale);
    if (Math.abs(v - o) <= FLUSH_EPS) return true;
  }
  return false;
}

interface Window {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

// The part that shows of the innermost scroller that cuts `rect` along the
// axis: it and the scrollers around it, clamped to the screen. Undefined when
// none cuts it, or nothing of it shows (see `scrollCut`).
function cuttingWindow(
  rect: ClipRect,
  scrollers: readonly ClipRect[],
  vertical: boolean,
  scaleX: number,
  scaleY: number,
  clipped: boolean
): Window | undefined {
  const scale = vertical ? scaleY : scaleX;
  const r1 = lo(rect, vertical, scale);
  const r2 = hi(rect, vertical, scale);
  // Clipped across the whole screen (a full-width row, a pager's page): the
  // screen cuts it, which needs no stamp.
  if (clipped && r1 <= FLUSH_EPS && r2 >= 1 - FLUSH_EPS) return undefined;
  let inner = -1;
  for (let i = scrollers.length - 1; i >= 0 && inner < 0; i--) {
    const s1 = lo(scrollers[i], vertical, scale);
    const s2 = hi(scrollers[i], vertical, scale);
    const near = r1 <= s1 + FLUSH_EPS;
    const far = r2 >= s2 - FLUSH_EPS;
    // A clipped rect that fills the scroller from edge to edge shows all this
    // scroller can show of it: what cuts it is around the scroller.
    const cuts = clipped
      ? !(near && far) &&
        ((near && !clippedEdge(scrollers, i, s1, vertical, false, scale)) ||
          (far && !clippedEdge(scrollers, i, s2, vertical, true, scale)))
      : r1 < s1 - CROSS_EPS || r2 > s2 + CROSS_EPS;
    if (cuts) inner = i;
  }
  if (inner < 0) return undefined;
  const win = { x1: 0, x2: 1, y1: 0, y2: 1 };
  for (let j = 0; j <= inner; j++) {
    const s = scrollers[j];
    win.x1 = Math.max(win.x1, s.x / scaleX);
    win.x2 = Math.min(win.x2, (s.x + s.w) / scaleX);
    win.y1 = Math.max(win.y1, s.y / scaleY);
    win.y2 = Math.min(win.y2, (s.y + s.h) / scaleY);
  }
  if (win.x2 <= win.x1 || win.y2 <= win.y1) return undefined;
  // A clipped rect a scroller filling the screen cuts: the screen cuts it as
  // much, and the runner scrolls that from the screen's center already.
  const wholeScreen =
    win.x1 <= FLUSH_EPS &&
    win.y1 <= FLUSH_EPS &&
    win.x2 >= 1 - FLUSH_EPS &&
    win.y2 >= 1 - FLUSH_EPS;
  return clipped && wholeScreen ? undefined : win;
}

const centerOf = (w: Window) => ({ x: (w.x1 + w.x2) / 2, y: (w.y1 + w.y2) / 2 });

/**
 * The `clipBounds` and `clipAnchors` of a leaf whose `rect` an enclosing
 * scroller cuts (see `DescribeNode`), or undefined. A scroller cuts an
 * unclipped rect along an axis where the rect crosses its edge by more than
 * `CROSS_EPS`. A `clipped` rect, already cut to what shows, is cut where it
 * comes within `FLUSH_EPS` of a scroller's edge that is not on the same edge
 * of a scroller around it, where the scroller's bounds are clipped too and the
 * cut is the outer one's, unless it fills the scroller from edge to edge. On
 * the screen's edge, a scroller cuts it only where no other scroller around it
 * reaches that edge too. A
 * clipped rect is not stamped along an axis where it spans the screen, or where
 * its window is the whole screen: the runner sees the screen cut it. Along each cut axis,
 * the window is the part that shows of the innermost scroller that cuts the
 * rect along it: that scroller and the ones around it, clamped to the screen.
 * Scrollers inside it are left out: a carousel that holds a card whole along y
 * is not part of the card's y window, though the list around it is.
 * `clipBounds` is that window along each cut axis and the screen along the
 * other; each cut axis anchors its scroll at the center of its window, which
 * shows. Rects are in the adapter's space; dividing by `scaleX` and `scaleY`
 * makes them normalized. For a scroll container's own leaf, `scrollers` are
 * those around it. Runs for every leaf in a scroller, so it allocates nothing
 * until it finds a cut.
 */
export function scrollCut(
  rect: ClipRect,
  scrollers: readonly ClipRect[],
  scaleX = 1,
  scaleY = 1,
  clipped = false
): Pick<DescribeNode, "clipBounds" | "clipAnchors"> | undefined {
  const wx = cuttingWindow(rect, scrollers, false, scaleX, scaleY, clipped);
  const wy = cuttingWindow(rect, scrollers, true, scaleX, scaleY, clipped);
  if (!wx && !wy) return undefined;
  return {
    clipBounds: {
      x: wx ? wx.x1 : 0,
      y: wy ? wy.y1 : 0,
      width: wx ? wx.x2 - wx.x1 : 1,
      height: wy ? wy.y2 - wy.y1 : 1,
    },
    clipAnchors: { ...(wx ? { x: centerOf(wx) } : {}), ...(wy ? { y: centerOf(wy) } : {}) },
  };
}

// A scroller's clip for its content: its rect intersected with the clip of the
// scrollers around it (null = none), with its rect added to theirs.
function intersectClip(rect: ClipRect, clip: ScrollClip | null): ScrollClip {
  if (!clip) return { ...rect, scrollers: [rect] };
  const x1 = Math.max(rect.x, clip.x);
  const y1 = Math.max(rect.y, clip.y);
  const x2 = Math.min(rect.x + rect.w, clip.x + clip.w);
  const y2 = Math.min(rect.y + rect.h, clip.y + clip.h);
  return {
    x: x1,
    y: y1,
    w: Math.max(0, x2 - x1),
    h: Math.max(0, y2 - y1),
    scrollers: [...clip.scrollers, rect],
  };
}

// Whole-word, case-insensitive `includes`, for the own-label dedup in
// `flattenHoisting`. A bare substring test would also drop an own label that
// merely appears INSIDE a descendant word — "Save" inside "Saved
// successfully", "Setting" inside "Settings" — silently losing a label the
// screen does show. Word characters are Unicode letters and digits: "Submit"
// is word-contained in "Submit now" and "Submit!" but not in "Submitted".
function includesWordsCI(haystack: string, needle: string): boolean {
  const h = haystack.toLowerCase();
  const n = needle.toLowerCase();
  if (!n) return false;
  const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  for (let at = h.indexOf(n); at !== -1; at = h.indexOf(n, at + 1)) {
    if (!isWordChar(h[at - 1]) && !isWordChar(h[at + n.length])) return true;
  }
  return false;
}

/**
 * Flatten `node`'s subtree into `out`, hoisting descendant text onto container
 * leaves. Post-order: a node's children contribute their text first, then the
 * node's own text plus that child text becomes its `subtreeText` — each own
 * text (see `ownTextParts`) is dropped when the child text already contains it
 * as whole words, and the result is stamped only when it adds something over
 * the node's own text (so a plain leaf gets none).
 * Returns the text this node contributes to its parent: `""` when it shields.
 *
 * `scrollClip` is the viewport of the node's nearest scrollable ancestor (in
 * the adapter's pixel space), and `unbounded` where the node sits relative to
 * an ancestor that set `unboundedDescendants`; both are threaded down the
 * recursion — callers start with the defaults.
 */
export function flattenHoisting<T>(
  node: T,
  project: NodeProjection<T>,
  out: DescribeNode[],
  scrollClip: ScrollClip | null = null,
  unbounded: Unbounded = "no"
): string {
  const view = project(node, scrollClip, unbounded);
  if (view.skip) return "";

  // Scroll-clip prune — the flow-tree counterpart of the describe path's
  // `pruneSubtree` → `rectFullyOutside` → `scrollHidden`. A node fully outside
  // its nearest scrollable ancestor's window has been scrolled out of that
  // container's viewport even when its bounds still fall on the device screen:
  // keeping it would falsely fail an `assert { hidden }`, falsely pass
  // `visible`, hoist its text onto the container, and resolve a tap point
  // outside the scroller. Two deliberate divergences from `pruneSubtree`:
  //   - the clip applies from the scroll's DIRECT children down, one level
  //     earlier, because flows deliberately keep the testID-only containers
  //     describe's interactables trim discards — otherwise scrolled-out testID
  //     rows would survive. Non-scrollable parents never clip: an overlay or
  //     badge hanging outside its parent's bounds is kept;
  //   - a nested scroll INTERSECTS the inherited clip with its own rect where
  //     `pruneSubtree` replaces it. Replacing would re-admit everything inside
  //     an inner scroller whose rect extends past the outer viewport — a
  //     content-sized embedded RecyclerView / UICollectionView straddling the
  //     outer fold would report rows below the fold as visible.
  //
  // A view with no area has nothing to scroll out of the window: a 0x0 wrapper
  // whose children overflow it sits on the window's left or top edge whenever
  // its child does, and the edge-inclusive test would drop that visible child
  // with it. Its children are tested on their own.
  //
  // Under an `unboundedDescendants` node a child's frame can lie outside its
  // parent's: WebKit's screen-sized node at the top of a scrolled page is far
  // above the web view, and its child covers the whole page. There a node
  // fully outside the window is not shown (no leaf, no own text), but each
  // child is tested on its own. A scroller still takes its subtree with it:
  // it clips its own content, so nothing under it can show.
  //
  // Below such a node the frames cannot say what an outside ancestor hides:
  // the content an `overflow: hidden` block clips keeps its laid-out frame,
  // which is often inside the window, exactly like a `position: fixed` child
  // that does show. There a node the platform reports `obscured` is not shown
  // either. Elsewhere the flag is ignored, so nothing the frames alone kept
  // is dropped.
  const outside = Boolean(
    scrollClip &&
    view.rect &&
    view.rect.w > 0 &&
    view.rect.h > 0 &&
    rectFullyOutside(view.rect, scrollClip)
  );
  if (outside && (unbounded === "no" || view.scrolls)) return "";
  const shown = !outside && !(unbounded === "belowOutside" && view.obscured === true);
  const childClip = view.scrolls && view.rect ? intersectClip(view.rect, scrollClip) : scrollClip;
  const childUnbounded: Unbounded =
    unbounded === "no"
      ? view.unboundedDescendants === true
        ? "under"
        : "no"
      : outside
        ? "belowOutside"
        : unbounded;

  const childText: string[] = [];
  for (const child of view.children) {
    const t = flattenHoisting(child, project, out, childClip, childUnbounded);
    if (t) childText.push(t);
  }

  // A labelled container often wraps a child that renders the same text (a
  // testID button labelled "Submit" over a `<Text>Submit</Text>`): prepending
  // the own label unconditionally would hoist "Submit Submit", failing an
  // `equals` assert against exactly what the screen shows. Whole words, not a
  // bare substring: a label that only appears inside a descendant word ("Save"
  // over "Saved successfully") is information the child does not render and
  // must be kept, like the plainly additive label ("Volume" over "50%").
  //
  // Each own text on its own: an empty iOS text field labelled "Email" reads
  // "Email Required", and the view under it that draws the placeholder hoists
  // "Required". The child text never contains the joined own text, so comparing
  // that would hoist "Email Required Required".
  const descendantText = childText.join(" ");
  const ownParts = shown ? (view.ownTextParts ?? [view.ownText]) : [];
  const subtree = [
    ...ownParts.filter((part) => part && !includesWordsCI(descendantText, part)),
    descendantText,
  ]
    .filter(Boolean)
    .join(" ");
  const leaf = shown ? view.leaf : null;
  if (leaf) {
    // Against the leaf's own text, not `ownText`: a projection may leave part
    // of it out (a toggle's 0/1), and the text check must then read the rest.
    if (subtree && subtree !== nodeText(leaf)) leaf.subtreeText = subtree;
    // Also with no hoisted text: the cut can have dropped all of it.
    if (view.cutInside) leaf.cutInside = true;
    out.push(leaf);
  }
  return view.shield ? "" : subtree;
}
