import { OPAQUE_VISUAL_ROLES } from "@argent/registry";
import type { DescribeFrame, DescribeNode, DescribeSource } from "./contract";

// Token-efficient text rendering of a DescribeNode tree. Most pruning happens
// in the per-platform adapters (and the Android v2 trimmer in uiautomator-parser);
// this layer also omits display-only noise like iOS scroll indicators that stay
// in the tree for empty-read checks.
//
// Render mode comes from `source`, not the tree silhouette — a single
// accidental grandchild used to flip an ax-service response into nested mode,
// which broke callers diffing two close-in-time describes.

const CONTENT_ROLES = new Set([
  // The roles mapNativeTraitsToDescribeRole can return. AXGroup is excluded on
  // purpose: as its catch-all fallback, requiring it to carry its own
  // label/value before we emit a line keeps decorative groupings out.
  "AXButton",
  "AXSwitch",
  "AXStaticText",
  "AXImage",
  "AXLink",
  "AXTextField",
  "AXHeading",
  "AXTabBar",
  "AXAdjustable",
]);

// Vega UIToolkit roles: the toolkit emits these as undecorated leaves, which
// the nested renderer's content gate would otherwise drop. Kept separate from
// CONTENT_ROLES because the same lowercase roles occur on Chromium (an SVG
// `<text>`/`<image>`, `role="image"`), where counting small unlabeled nodes as
// content would print noise that is pruned today (large Chromium images are
// kept separately by `isLargeImage`).
const VEGA_CONTENT_ROLES = new Set([...CONTENT_ROLES, "button", "text", "image"]);

function clampFinite(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function fmtCoord(n: number): string {
  const rounded = clampFinite(n).toFixed(3);
  // Strip trailing fractional zeros while keeping the leading zero (`.5` is
  // invalid JSON if copied into a tool call) and normalizing `-0` to `0`.
  const trimmed = rounded.includes(".") ? rounded.replace(/\.?0+$/, "") : rounded;
  return trimmed === "-0" ? "0" : trimmed;
}

// A tree prints this on every row, so the numbers are not separated by spaces.
export function fmtFrame(f: DescribeFrame): string {
  return `(${fmtCoord(f.x)},${fmtCoord(f.y)},${fmtCoord(f.width)},${fmtCoord(f.height)})`;
}

function fmtTapPoint(n: DescribeNode): string {
  return n.tapPoint ? ` tap=(${fmtCoord(n.tapPoint.x)},${fmtCoord(n.tapPoint.y)})` : "";
}

const SWITCH_ROLE_RE = /switch|toggle/i;
const ADJUSTABLE_ROLE_RE = /slider|seekbar|ratingbar|incrementor|splitter/i;

// Modal/dialog/window containers separate foreground controls from the page or
// window behind them even without a label; collapsing them would merge modal
// buttons with background siblings.
const STRUCTURAL_CONTAINER_ROLES = new Set([
  "dialog",
  "alertdialog",
  "AlertDialog",
  "Dialog",
  "AXSheet",
  "AXWindow",
  "AXPopover",
]);

// Roles whose geometry matters beyond a single tap point (sliders, structural
// containers, and opaque graphical/web surfaces).
const BOUNDS_ROLES = new Set([
  ...STRUCTURAL_CONTAINER_ROLES,
  ...OPAQUE_VISUAL_ROLES,
  "AXAdjustable",
  "AXSlider",
  "AXIncrementor",
  "AXSplitter",
  "Slider",
  "SeekBar",
  "slider",
  "progressbar",
  "WebView",
  "AXWebArea",
]);

// Android reports no dialog role: an alert dialog's panel (platform, AppCompat,
// and Material) is the view with the framework's `parentPanel` id, under
// whatever widget class it has (AppCompat's reports as `LinearLayoutCompat`).
const ANDROID_DIALOG_PANEL_ID_RE = /:id\/parentPanel$/;

function crossesScreenEdge(f: DescribeFrame): boolean {
  return f.x < 0 || f.y < 0 || f.x + f.width > 1 || f.y + f.height > 1;
}

function isZeroArea(f: DescribeFrame): boolean {
  return f.width <= 0 || f.height <= 0;
}

function isLargeImage(n: DescribeNode): boolean {
  return (
    (n.role === "AXImage" || n.role === "Image" || n.role === "img" || n.role === "image") &&
    n.frame.width * n.frame.height >= 0.15
  );
}

function needsBounds(n: DescribeNode): boolean {
  if (
    n.scrollable ||
    n.clipped ||
    n.adjustable ||
    BOUNDS_ROLES.has(n.role) ||
    ANDROID_DIALOG_PANEL_ID_RE.test(n.identifier ?? "") ||
    ADJUSTABLE_ROLE_RE.test(n.role) ||
    crossesScreenEdge(n.frame) ||
    isZeroArea(n.frame)
  ) {
    return true;
  }
  // Wide toggle/switch rows without a computed tapPoint keep bounds so the
  // agent sees the full row span and can target the switch near the trailing edge.
  if (
    !n.tapPoint &&
    n.frame.width >= 0.35 &&
    (Boolean(n.checkable || n.checked) ||
      SWITCH_ROLE_RE.test(n.role) ||
      (n.role === "AXButton" && (n.value === "0" || n.value === "1")))
  ) {
    return true;
  }
  // Large images keep bounds so agents and adaptive screenshot checks can
  // distinguish full-bleed photos/canvases from small icons.
  if (isLargeImage(n)) {
    return true;
  }
  return false;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, clampFinite(n)));
}

function fmtLocation(n: DescribeNode, fullFrame: boolean): string {
  if (fullFrame || needsBounds(n)) {
    return `${fmtFrame(n.frame)}${fmtTapPoint(n)}`;
  }
  if (n.tapPoint) {
    return `@(${fmtCoord(clamp01(n.tapPoint.x))},${fmtCoord(clamp01(n.tapPoint.y))})`;
  }
  const x1 = clamp01(n.frame.x);
  const y1 = clamp01(n.frame.y);
  const x2 = clamp01(n.frame.x + n.frame.width);
  const y2 = clamp01(n.frame.y + n.frame.height);
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  return `@(${fmtCoord(cx)},${fmtCoord(cy)})`;
}

export function escapeForLine(s: string): string {
  // Escape rather than strip: a raw newline/tab breaks the one-line-per-node
  // shape callers grep, and escaping keeps the original character recoverable.
  return s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

function formatLabel(label: string | undefined): string {
  if (!label) return "";
  return `"${escapeForLine(label)}"`;
}

function formatAttr(name: string, value: string | undefined): string {
  if (!value) return "";
  return ` ${name}="${escapeForLine(value)}"`;
}

/** Sources whose platform cannot long-press, so `long-clickable` would be a dead end. */
const NO_LONG_PRESS_SOURCES: ReadonlySet<DescribeSource> = new Set(["harmony-uitest"]);

function flagsOf(n: DescribeNode, source: DescribeSource): string[] {
  const flags: string[] = [];
  if (n.clickable) flags.push("clickable");
  if (n.longClickable && !NO_LONG_PRESS_SOURCES.has(source)) flags.push("long-clickable");
  if (n.scrollable) flags.push("scrollable");
  // The Chromium walker reports `checked` without `checkable`, so the state
  // flag cannot be gated on the pair.
  if (n.checked) flags.push("checked");
  else if (n.checkable) flags.push("checkable");
  if (n.focused) flags.push("focused");
  if (n.selected) flags.push("selected");
  if (n.disabled) flags.push("disabled");
  if (n.password) flags.push("password");
  if (typeof n.scrollHidden === "number" && n.scrollHidden > 0) {
    flags.push(`scrollHidden=${n.scrollHidden}`);
  }
  return flags;
}

function formatFlags(flags: readonly string[]): string {
  return flags.length === 0 ? "" : ` [${flags.join(",")}]`;
}

function hasContent(n: DescribeNode): boolean {
  return Boolean(
    n.label ||
    n.value ||
    n.identifier ||
    n.clickable ||
    n.longClickable ||
    n.scrollable ||
    n.checkable ||
    n.checked ||
    (typeof n.scrollHidden === "number" && n.scrollHidden > 0)
  );
}

// The role check is what keeps unlabeled `AXImage`s, icon-only `AXButton`s, and
// visibly sized opaque graphical surfaces (`<canvas>`, `SurfaceView`, maps) in
// the output — without it, anything missing a label would silently vanish.
// On Android Chrome / WebView screens, the browser's full-screen compositor
// `SurfaceView` backs the already-captured web DOM and is suppressed unless it
// carries content of its own.
function isVisibleOpaqueSurface(n: DescribeNode, suppressBrowserSurface = false): boolean {
  if (suppressBrowserSurface && n.role === "SurfaceView") return false;
  return OPAQUE_VISUAL_ROLES.has(n.role) && n.frame.width >= 0.05 && n.frame.height >= 0.05;
}

function shouldEmit(
  n: DescribeNode,
  contentRoles: ReadonlySet<string>,
  suppressBrowserSurface = false
): boolean {
  return (
    hasContent(n) ||
    contentRoles.has(n.role) ||
    isVisibleOpaqueSurface(n, suppressBrowserSurface) ||
    isLargeImage(n)
  );
}

function hasPopulatedWebView(root: DescribeNode): boolean {
  const stack: DescribeNode[] = [...root.children];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ((node.role === "WebView" || node.role === "AXWebArea") && node.children.length > 0) {
      return true;
    }
    for (const child of node.children) stack.push(child);
  }
  return false;
}

// What an iOS simulator element can report with no label, value or id, which
// maps it to the AXGroup fallback. Only the flat renderer counts these: the tree
// sources also set `disabled` and `selected`, and counting them there would
// print leaves that are pruned today.
function hasIosState(n: DescribeNode): boolean {
  return Boolean(n.hint || n.disabled || n.selected);
}

function formatLine(
  n: DescribeNode,
  indent: number,
  source: DescribeSource,
  fullFrame: boolean
): string {
  const pad = "  ".repeat(indent);
  // With `AutomationEnabled` set (cloud iOS sims), a text input reports its
  // placeholder as both label and value; printing it twice costs bytes for no signal.
  const dedupedValue = n.value && n.value !== n.label ? n.value : undefined;
  // Safari reports an HTML `title` as the hint, and it is often the link's own text.
  const dedupedHint = n.hint && n.hint !== n.label ? n.hint : undefined;
  const labelPart = formatLabel(n.label);
  const valuePart = formatAttr("value", dedupedValue);
  const idPart = formatAttr("id", n.identifier);
  const hintPart = formatAttr("hint", dedupedHint);
  const flagPart = formatFlags(flagsOf(n, source));
  const annotations = `${labelPart}${valuePart}${idPart}${hintPart}${flagPart}`.trim();
  const annotated = annotations ? ` ${annotations}` : "";
  return `${pad}${n.role}${annotated} ${fmtLocation(n, fullFrame)}`;
}

// Views that only lay out others. With a tap handler, their label says it all.
const PLAIN_ROLE_RE =
  /^(LinearLayout|LinearLayoutCompat|FrameLayout|RelativeLayout|ConstraintLayout|ViewGroup|View|ComposeView|div|span|li)$/;
const TEXT_ROLE_RE = /^(StaticText|TextView|text)$/;
const TAPPABLE_ROLE_RE = /button|textfield|edittext|input|switch|toggle|check|radio|link/i;
const TAP_FLAGS = new Set(["clickable", "long-clickable"]);

// The release build of an Android app can rename every resource to this.
const OBFUSCATED_ID = "0_resource_name_obfuscated";

/** A selector matches an Android resource id without its `package:id/` prefix. */
function compactId(n: DescribeNode): string | undefined {
  const id = n.identifier?.replace(/^[\w.]+:id\//, "");
  return id === OBFUSCATED_ID || id === n.label ? undefined : id;
}

/**
 * One element of the compact tree: its role, label, state, and tap point. A
 * labeled line with no role is a plain view that takes a tap.
 */
function formatCompactLine(
  n: DescribeNode,
  indent: number,
  source: DescribeSource,
  fullFrame: boolean
): string {
  const role = n.role.replace(/^AX(?=[A-Z])/, "");
  const isText = TEXT_ROLE_RE.test(role);
  const isBareTapTarget = Boolean(n.clickable && n.label) && (isText || PLAIN_ROLE_RE.test(role));
  const impliesTap = isBareTapTarget || TAPPABLE_ROLE_RE.test(role);
  const flags = flagsOf(n, source).filter(
    (flag) =>
      !(impliesTap && flag === "clickable") && !(TAPPABLE_ROLE_RE.test(role) && TAP_FLAGS.has(flag))
  );
  const roleName = isText ? "text" : role;
  const name = [isBareTapTarget ? "" : roleName, formatLabel(n.label)].filter(Boolean).join(" ");
  const value = n.value !== n.label ? formatAttr("value", n.value) : "";
  const hint = n.hint !== n.label ? formatAttr("hint", n.hint) : "";
  const id = formatAttr("id", compactId(n));
  return `${"  ".repeat(indent)}${name}${value}${id}${hint}${formatFlags(flags)} ${fmtLocation(n, fullFrame)}`;
}

/** Whether a child only repeats text its parent's line already shows. */
function repeatsParent(parent: DescribeNode, child: DescribeNode, source: DescribeSource): boolean {
  if (!child.label || child.value || child.hint || compactId(child)) return false;
  if (flagsOf(child, source).length > 0) return false;
  return (
    child.label === parent.label || (parent.label?.split(" / ").includes(child.label) ?? false)
  );
}

/** Whether a node only wraps others: its line would name a container and nothing else. */
function isBareWrapper(n: DescribeNode, source: DescribeSource): boolean {
  return (
    n.children.length > 0 &&
    !n.label &&
    !n.value &&
    !n.hint &&
    flagsOf(n, source).length === 0 &&
    !needsBounds(n)
  );
}

// Small normalized tolerance (~2pt on a phone) for iOS cells whose inner
// text/button bounds touch or sit slightly inside the outer row bounds.
const CONTAIN_EPS = 0.005;

function frameContains(outer: DescribeFrame, inner: DescribeFrame): boolean {
  return (
    inner.x >= outer.x - CONTAIN_EPS &&
    inner.y >= outer.y - CONTAIN_EPS &&
    inner.x + inner.width <= outer.x + outer.width + CONTAIN_EPS &&
    inner.y + inner.height <= outer.y + outer.height + CONTAIN_EPS
  );
}

function normalizeLabel(s: string | undefined): string {
  return (s ?? "")
    .replace(/[\s,]+/g, " ")
    .trim()
    .toLowerCase();
}

const DECORATIVE_CHEVRON_RE = /^(chevron(\.(right|left|forward|backward))?|disclosure)$/i;

// A switch carries the button trait too, so it gets the rules of a button.
function isButtonRole(role: string): boolean {
  return role === "AXButton" || role === "AXSwitch";
}

/**
 * Drops redundant flat iOS elements whose content and tap target are already
 * represented by an enclosing control:
 * - Inner exact duplicates (same role/label/id/value/hint/flags inside another).
 * - Outer `AXGroup` cells shadowed by an inner `AXButton`/`AXLink` with the same
 *   identifier and normalized label (keeps the interactive button).
 * - Disabled decorative disclosure chevrons inside an `AXButton`.
 * - Non-interactive `AXStaticText`/`AXImage` nodes whose text is already
 *   contained in an enclosing `AXButton`/`AXGroup`/`AXLink` label (unless they
 *   carry a distinct identifier, value, hint, or state flag).
 * An `AXSwitch` counts as an `AXButton` in each rule.
 */
function pruneFlatDuplicates(nodes: DescribeNode[]): DescribeNode[] {
  const drop = new Set<number>();

  for (let i = 0; i < nodes.length; i++) {
    if (drop.has(i)) continue;
    const a = nodes[i]!;
    for (let j = 0; j < nodes.length; j++) {
      if (i === j || drop.has(j) || drop.has(i)) continue;
      const b = nodes[j]!;
      if (!frameContains(a.frame, b.frame)) continue;

      // Exact contained duplicate (only when named/identified so unlabeled icons survive).
      if (
        (a.label || a.identifier) &&
        a.role === b.role &&
        (a.label ?? "") === (b.label ?? "") &&
        (a.identifier ?? "") === (b.identifier ?? "") &&
        (a.value ?? "") === (b.value ?? "") &&
        (a.hint ?? "") === (b.hint ?? "") &&
        Boolean(a.disabled) === Boolean(b.disabled) &&
        Boolean(a.selected) === Boolean(b.selected) &&
        Boolean(a.focused) === Boolean(b.focused) &&
        Boolean(a.checked) === Boolean(b.checked)
      ) {
        // When frames are equal (mutual containment), keep the earlier element.
        if (!frameContains(b.frame, a.frame) || i < j) {
          drop.add(j);
        }
        continue;
      }

      // Outer AXGroup cell shadowing an identical interactive button/link.
      if (
        a.role === "AXGroup" &&
        (isButtonRole(b.role) || b.role === "AXLink") &&
        !a.value &&
        !a.hint &&
        !a.disabled &&
        !a.selected &&
        a.identifier &&
        a.identifier === b.identifier &&
        a.label &&
        b.label &&
        normalizeLabel(a.label) === normalizeLabel(b.label)
      ) {
        drop.add(i);
        break;
      }

      // Decorative disabled disclosure chevron inside a button row.
      if (
        isButtonRole(a.role) &&
        b.disabled &&
        !b.value &&
        !b.identifier &&
        b.label &&
        DECORATIVE_CHEVRON_RE.test(b.label.trim())
      ) {
        drop.add(j);
      }
    }
  }

  const stage1 = nodes.filter((_, idx) => !drop.has(idx));
  const drop2 = new Set<number>();

  for (let i = 0; i < stage1.length; i++) {
    const a = stage1[i]!;
    if ((!isButtonRole(a.role) && a.role !== "AXGroup" && a.role !== "AXLink") || !a.label) {
      continue;
    }
    const aNorm = normalizeLabel(a.label);
    if (!aNorm) continue;
    for (let j = 0; j < stage1.length; j++) {
      if (i === j || drop2.has(j)) continue;
      const b = stage1[j]!;
      if (
        (b.role === "AXStaticText" || b.role === "AXImage") &&
        b.label &&
        !b.value &&
        !b.hint &&
        !b.disabled &&
        !b.selected &&
        !b.focused &&
        (!b.identifier || b.identifier === a.identifier) &&
        frameContains(a.frame, b.frame)
      ) {
        const bNorm = normalizeLabel(b.label);
        const covered =
          a.role === "AXGroup"
            ? bNorm === aNorm || a.label.split(", ").map(normalizeLabel).includes(bNorm)
            : ` ${aNorm} `.includes(` ${bNorm} `);
        if (bNorm && covered) {
          drop2.add(j);
        }
      }
    }
  }

  return stage1.filter((_, idx) => !drop2.has(idx));
}

// UIKit exposes every UIScrollView's scroll indicators as adjustable elements
// ("Vertical scroll bar, 1 page" value="0%"), even for single-page containers
// and inside table cells. Scrolling goes through `gesture-swipe`, and macOS and
// HarmonyOS already drop scroll bars. Only the text omits them, so the
// DescribeNode tree keeps them for the empty-read checks. English-locale
// simulators only: other locales translate the label and may put a
// non-breaking space before `%`. Real adjustable controls (sliders, steppers)
// and anything with an identifier or hint stay.
const IOS_SCROLL_BAR_LABEL = /^(Vertical|Horizontal) scroll bar, .+\bpages?$/;
const PERCENT_VALUE = /^\d+(?:\.\d+)?%$/;

function isIosScrollBar(n: DescribeNode): boolean {
  return (
    n.role === "AXAdjustable" &&
    !n.identifier &&
    !n.hint &&
    typeof n.label === "string" &&
    IOS_SCROLL_BAR_LABEL.test(n.label) &&
    (n.value === undefined || PERCENT_VALUE.test(n.value))
  );
}

const KEY_GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const KEYBOARD_UTILITY_MARKERS = new Set([
  "shift",
  "more",
  "numbers",
  "letters",
  "space",
  "emoji",
  "globe",
  "next keyboard",
  "dictate",
  "dictation",
]);
const KEYBOARD_ACTION_MARKERS = new Set([
  "return",
  "search",
  "go",
  "done",
  "next",
  "send",
  "join",
  "continue",
  "route",
  "delete",
  "dismiss keyboard",
  "hide keyboard",
]);

function isSingleCharacter(label: string): boolean {
  return label.trim() !== "" && Array.from(KEY_GRAPHEMES.segment(label)).length === 1;
}

function isUnidentifiedKey(n: DescribeNode): boolean {
  return (
    (n.role === "AXGroup" || n.role === "AXButton") &&
    !!n.label &&
    !n.identifier &&
    !n.value &&
    n.frame.y >= 0.42 &&
    n.frame.width <= 0.16 &&
    n.frame.height <= 0.16
  );
}

function isKeyboardCharacterKey(n: DescribeNode): boolean {
  return isUnidentifiedKey(n) && typeof n.label === "string" && isSingleCharacter(n.label);
}

interface KeyRow {
  y: number;
  height: number;
  keys: DescribeNode[];
  characters: Set<string>;
}

function isInRow(row: KeyRow, f: DescribeFrame): boolean {
  return Math.abs(row.y - f.y) <= 0.015 && Math.abs(row.height - f.height) <= 0.015;
}

function unionFrame(frames: readonly DescribeFrame[]): DescribeFrame {
  const x = Math.min(...frames.map((f) => f.x));
  const y = Math.min(...frames.map((f) => f.y));
  const right = Math.max(...frames.map((f) => f.x + f.width));
  const bottom = Math.max(...frames.map((f) => f.y + f.height));
  return { x, y, width: right - x, height: bottom - y };
}

function matchingKeyboardMarker(n: DescribeNode, markers: ReadonlySet<string>): string | undefined {
  // Match by UIKit accessibility identifier only (not label): real iOS software
  // keyboards attach canonical identifiers (`shift`, `space`, `delete`, `more`,
  // `emoji`, `Search`, `Return`, ...) even in non-English locales, while
  // web/app-drawn keyboards only set button labels and cannot be driven via HID
  // `keyboard`.
  const idNorm = n.identifier?.trim().toLowerCase();
  return idNorm && markers.has(idNorm) ? idNorm : undefined;
}

function keyboardSummaryLine(keys: readonly DescribeNode[]): string {
  const frame = fmtFrame(unionFrame(keys.map((n) => n.frame)));
  return `  [software keyboard visible ${frame} — use \`keyboard\` tool]`;
}

/**
 * Collapses the character and modifier keys of an iOS system software keyboard
 * (any script, plus the digit and symbol pages) into a single summary line with
 * the keyboard's frame, while keeping submit/action keys (Return,
 * Search, Done, Go, Next, Send, delete, Dismiss). Requires UIKit system-keyboard
 * utility and action identifiers in the same band so app-drawn and web keyboards
 * (word games, custom PIN pads, A-Z filter chips) are never collapsed.
 * Every other node is printed with `formatNode`.
 */
function collapseSoftwareKeyboard(
  nodes: DescribeNode[],
  formatNode: (n: DescribeNode) => string
): string[] {
  const isCandidateBandKey = (n: DescribeNode): boolean =>
    n.frame.y >= 0.42 &&
    (n.role === "AXGroup" || n.role === "AXButton") &&
    n.frame.height <= 0.16 &&
    n.frame.width <= 0.6;

  // Require >= 2 distinct system utility keys (e.g. shift + space/more/emoji)
  // AND >= 1 action/delete key in the lower screen to avoid collapsing
  // app-drawn QWERTY keyboards where HID `keyboard` input does not work.
  const utilityMarkers = new Set<string>();
  let utilityMaxY = -Infinity;
  let hasActionKey = false;
  for (const n of nodes) {
    if (!isCandidateBandKey(n)) continue;
    const util = matchingKeyboardMarker(n, KEYBOARD_UTILITY_MARKERS);
    if (util) {
      utilityMarkers.add(util);
      if (n.frame.y > utilityMaxY) utilityMaxY = n.frame.y;
    }
    if (matchingKeyboardMarker(n, KEYBOARD_ACTION_MARKERS)) {
      hasActionKey = true;
      if (n.frame.y > utilityMaxY) utilityMaxY = n.frame.y;
    }
  }
  if (utilityMarkers.size < 2 || !hasActionKey) {
    return nodes.map(formatNode);
  }

  // Group single-character keys into horizontal rows (matching y and height
  // within 0.015 so thin app buttons sitting right above the top key row never
  // merge into it) and keep only contiguous key rows (>= 5 distinct characters
  // per row) stacked above the verified UIKit utility/action keys.
  const characterKeys = nodes.filter(isKeyboardCharacterKey);
  const rows: KeyRow[] = [];
  for (const k of characterKeys.slice().sort((a, b) => a.frame.y - b.frame.y)) {
    const row = rows.find((r) => isInRow(r, k.frame));
    if (row) {
      row.keys.push(k);
      row.characters.add(k.label!.toLowerCase());
    } else {
      rows.push({
        y: k.frame.y,
        height: k.frame.height,
        keys: [k],
        characters: new Set([k.label!.toLowerCase()]),
      });
    }
  }

  const matchedRows: KeyRow[] = [];
  let anchorY = utilityMaxY;
  for (const row of rows.filter((r) => r.characters.size >= 5).sort((a, b) => b.y - a.y)) {
    // iOS keyboards have 3 character rows on every page; stop once 3 rows are
    // matched so a row of app letter chips or quiz buttons directly above the
    // keyboard is never folded into it.
    if (matchedRows.length >= 3) break;
    if (row.y > utilityMaxY + 0.05) continue;
    const gap = anchorY - row.y;
    let maxGap: number;
    if (matchedRows.length === 0) {
      maxGap = 0.2;
    } else if (matchedRows.length === 1) {
      // Allow headroom for landscape iPhone (~0.11–0.125) and iPad (~0.10–0.11) row pitches.
      maxGap = 0.15;
    } else {
      const rowPitch = matchedRows[0]!.y - matchedRows[1]!.y;
      maxGap = Math.min(0.15, Math.max(0.03, rowPitch * 1.45));
    }
    if (gap > maxGap) break;
    anchorY = row.y;
    matchedRows.push(row);
  }
  if (new Set(matchedRows.flatMap((r) => [...r.characters])).size < 18) {
    return nodes.map(formatNode);
  }

  const keyRows = unionFrame(matchedRows.flatMap((r) => r.keys.map((k) => k.frame)));
  // A software keyboard spans most of the screen width; a narrow vertical A-Z
  // index strip does not.
  if (keyRows.width < 0.6) {
    return nodes.map(formatNode);
  }

  const bandTop = keyRows.y - 0.015;
  const isBandKey = (n: DescribeNode): boolean =>
    n.frame.y >= bandTop &&
    (n.role === "AXGroup" || n.role === "AXButton") &&
    n.frame.height <= 0.16 &&
    n.frame.width <= 0.6;

  const isWithinKeyRows = (f: DescribeFrame): boolean =>
    f.x >= keyRows.x - 0.015 && f.x + f.width <= keyRows.x + keyRows.width + 0.015;

  // Keys named in words (the `123` page's "ampersand") sit in the matched rows.
  const isCollapsedKey = (n: DescribeNode): boolean =>
    (isUnidentifiedKey(n) &&
      isWithinKeyRows(n.frame) &&
      matchedRows.some((r) => isInRow(r, n.frame))) ||
    (isBandKey(n) && matchingKeyboardMarker(n, KEYBOARD_UTILITY_MARKERS) !== undefined);

  const collapsed = new Set(nodes.filter(isCollapsedKey));
  const lines: string[] = [];
  let insertedSummary = false;
  for (const n of nodes) {
    if (collapsed.has(n)) {
      if (!insertedSummary) {
        lines.push(keyboardSummaryLine([...collapsed]));
        insertedSummary = true;
      }
      continue;
    }
    lines.push(formatNode(n));
  }
  return lines;
}

const ANDROID_MIN_CHARACTER_KEYS = 8;
const ANDROID_MIN_KEYS_IN_ROW = 3;
const GBOARD_KEY_ID = /:id\/key_pos_/;
const GBOARD_ACTION_KEY_ID = /:id\/key_pos_ime_action$/;
const ANDROID_ACTION_KEY_LABELS = new Set([
  "enter",
  "return",
  "search",
  "go",
  "done",
  "next",
  "send",
]);
// Buttons of the strip above the keys that open a page of the keyboard itself.
const ANDROID_TOOLBAR_ID = /:id\/(key_pos_header_\w+|bee_item_layout|toolbar_expand)$/;
const ANDROID_TOOLBAR_LABELS = new Set([
  "sticker keyboard",
  "gif keyboard",
  "clipboard",
  "settings",
  "theme settings",
  "expand toolbar",
]);

function flattenNodes(roots: readonly DescribeNode[]): DescribeNode[] {
  const out: DescribeNode[] = [];
  const stack = roots.slice().reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    stack.push(...node.children.slice().reverse());
  }
  return out;
}

function isAndroidToolbarButton(n: DescribeNode): boolean {
  return (
    ANDROID_TOOLBAR_ID.test(n.identifier ?? "") ||
    ANDROID_TOOLBAR_LABELS.has(n.label?.trim().toLowerCase() ?? "")
  );
}

/** Where the keys start. A word suggestion can be one character too, but not a row of them. */
function androidKeysTop(nodes: readonly DescribeNode[]): number | undefined {
  const characters = nodes.filter((n) => n.label !== undefined && isSingleCharacter(n.label));
  const identified = characters.filter((n) => GBOARD_KEY_ID.test(n.identifier ?? ""));
  const keys = identified.length > 0 ? identified : characters;
  if (keys.length < ANDROID_MIN_CHARACTER_KEYS) return undefined;
  const tops = keys
    .map((key) => key.frame.y)
    .filter(
      (top) =>
        keys.filter((other) => Math.abs(other.frame.y - top) <= CONTAIN_EPS).length >=
        ANDROID_MIN_KEYS_IN_ROW
    );
  return tops.length > 0 ? Math.min(...tops) : undefined;
}

/** What the keyboard offers above its keys: word suggestions, saved logins, one-time codes. */
function androidKeyboardOffers(roots: readonly DescribeNode[], keysTop: number): DescribeNode[] {
  const offers: DescribeNode[] = [];
  const stack = roots.slice().reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isAndroidToolbarButton(node)) continue;
    const isAboveKeys = node.frame.y + node.frame.height <= keysTop + CONTAIN_EPS;
    if (node.label && isAboveKeys) offers.push(node);
    else stack.push(...node.children.slice().reverse());
  }
  return offers;
}

/**
 * The summary line that stands for the keys of an Android keyboard, and the
 * elements that stay beside it. Undefined to print the window in full: an input
 * method without character keys (voice input, a password picker).
 */
function summarizeAndroidKeyboard(
  windowRoots: readonly DescribeNode[]
): { summary: string; kept: DescribeNode[] } | undefined {
  const nodes = flattenNodes(windowRoots);
  const keysTop = androidKeysTop(nodes);
  if (keysTop === undefined) return undefined;
  const keys = nodes.filter((n) => n.frame.y >= keysTop - CONTAIN_EPS);
  const actionKey =
    keys.find((n) => GBOARD_ACTION_KEY_ID.test(n.identifier ?? "")) ??
    keys
      .filter(
        (n) =>
          n.role !== "StaticText" &&
          ANDROID_ACTION_KEY_LABELS.has(n.label?.trim().toLowerCase() ?? "")
      )
      .at(-1);
  return {
    summary: keyboardSummaryLine(keys),
    kept: [...androidKeyboardOffers(windowRoots, keysTop), ...(actionKey ? [actionKey] : [])],
  };
}

const FLAT_CONTROL_ROLES = new Set(["AXButton", "AXLink", "AXTextField"]);

const FULL_SCREEN: DescribeFrame = { x: 0, y: 0, width: 1, height: 1 };

function isSameSize(a: DescribeFrame, b: DescribeFrame): boolean {
  return Math.abs(a.width - b.width) <= CONTAIN_EPS && Math.abs(a.height - b.height) <= CONTAIN_EPS;
}

/**
 * The iOS reads are flat and report no container roles: an alert, a popover, or
 * a web `<dialog>` arrives as an `AXGroup` whose frame encloses its controls
 * (Safari's "Close All Tabs" confirmation and the system location prompt are
 * two). That frame is the only trace of the container's extent, so such a group
 * keeps its bounds. Excluded:
 * - A group that spans the whole screen (the Settings toolbar, a popover's
 *   dismiss region): its frame tells nothing its point does not.
 * - A group with a same-sized `AXGroup` elsewhere on screen: that is a list row
 *   or a card, which is routine, while a container is one of a kind.
 * The read has no z-order, so the test is geometric: a control drawn over a
 * group (a floating toolbar over a web page) counts as enclosed.
 */
function isFlatContainerGroup(n: DescribeNode, nodes: readonly DescribeNode[]): boolean {
  if (n.role !== "AXGroup") return false;
  const f = n.frame;
  if (frameContains(f, FULL_SCREEN)) return false;
  if (!nodes.some((o) => o !== n && FLAT_CONTROL_ROLES.has(o.role) && frameContains(f, o.frame))) {
    return false;
  }
  return !nodes.some(
    (o) => o !== n && o.role === "AXGroup" && isSameSize(o.frame, f) && !frameContains(f, o.frame)
  );
}

function renderFlat(
  root: DescribeNode,
  contentRoles: ReadonlySet<string>,
  source: DescribeSource,
  detail: TreeDetail
): string[] {
  const raw = detail === "raw";
  const sorted = root.children
    .filter((n) => (raw || !isIosScrollBar(n)) && (shouldEmit(n, contentRoles) || hasIosState(n)))
    .slice()
    .sort((a, b) => a.frame.y - b.frame.y || a.frame.x - b.frame.x);
  if (raw) {
    return sorted.map((n) => formatLine(n, 1, source, true));
  }
  const kept = pruneFlatDuplicates(sorted);
  const containers = new Set(kept.filter((n) => isFlatContainerGroup(n, kept)));
  if (detail === "compact") {
    return collapseSoftwareKeyboard(kept, (n) =>
      formatCompactLine(n, 0, source, containers.has(n))
    ).map((line) => line.trimStart());
  }
  return collapseSoftwareKeyboard(kept, (n) => formatLine(n, 1, source, containers.has(n)));
}

function isRedundantChildImage(parent: DescribeNode, child: DescribeNode): boolean {
  if (child.children.length > 0) return false;
  if (child.role !== "Image" && child.role !== "AXImage" && child.role !== "img") return false;
  if (child.clickable || child.longClickable || child.identifier || child.value) return false;
  if (!parent.clickable || !parent.label || !child.label) return false;
  return normalizeLabel(child.label) === normalizeLabel(parent.label);
}

function renderNested(
  root: DescribeNode,
  contentRoles: ReadonlySet<string>,
  source: DescribeSource,
  detail: TreeDetail
): string[] {
  const raw = detail === "raw";
  const compact = detail === "compact";
  const lines: string[] = [];
  const suppressBrowserSurface =
    !raw &&
    (source === "uiautomator+cdp" ||
      source === "android-devtools+cdp" ||
      hasPopulatedWebView(root));
  // Iterative DFS so very deep Compose / RN trees can't overflow the stack.
  // Start at depth 1 so body lines keep their leading two-space indent. The
  // compact tree has no header to set them apart from.
  type Frame = { node: DescribeNode; depth: number; parent?: DescribeNode };
  const stack: Frame[] = [];
  const keyboardRoots = raw ? [] : root.children.filter((n) => n.inputMethodWindow);
  const keyboard = summarizeAndroidKeyboard(keyboardRoots);
  if (keyboard) lines.push(compact ? keyboard.summary.trimStart() : keyboard.summary);
  const printed = keyboard
    ? [...keyboard.kept, ...root.children.filter((n) => !n.inputMethodWindow)]
    : root.children;
  for (let i = printed.length - 1; i >= 0; i--) {
    stack.push({ node: printed[i]!, depth: compact ? 0 : 1 });
  }
  while (stack.length > 0) {
    const { node, depth, parent } = stack.pop()!;
    if (!raw && parent && isRedundantChildImage(parent, node)) {
      continue;
    }
    if (compact && parent && node.children.length === 0 && repeatsParent(parent, node, source)) {
      continue;
    }
    const meaningful =
      shouldEmit(node, contentRoles, suppressBrowserSurface) ||
      Boolean(node.focused || node.password) ||
      (node.children.length > 0 &&
        (STRUCTURAL_CONTAINER_ROLES.has(node.role) ||
          Boolean(node.selected || node.disabled || node.hint)));
    const emit = raw
      ? shouldEmit(node, contentRoles) || node.children.length > 0
      : meaningful && !(compact && isBareWrapper(node, source));
    if (emit) {
      lines.push(
        compact
          ? formatCompactLine(node, depth, source, false)
          : formatLine(node, depth, source, raw)
      );
    }
    const childDepth = emit ? depth + 1 : depth;
    const nextParent = emit ? node : parent;
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i]!, depth: childDepth, parent: nextParent });
    }
  }
  return lines;
}

/**
 * How much the text says: `raw` keeps bare structural wrappers and contained
 * duplicate child nodes; `compact` drops what repeats or what every tree says.
 */
type TreeDetail = "raw" | "full" | "compact";

interface FormatDescribeOptions {
  source: DescribeSource;
  raw?: boolean;
  /** For an agent that has the tool descriptions at hand. */
  compact?: boolean;
}

function isDefaultRoot(root: DescribeNode): boolean {
  return (
    !root.label &&
    !root.value &&
    !root.identifier &&
    !root.hint &&
    root.frame.x === 0 &&
    root.frame.y === 0 &&
    root.frame.width === 1 &&
    root.frame.height === 1
  );
}

function isMacosSource(source: DescribeSource): boolean {
  return source === "macos-devtools" || source === "macos-fallback";
}

/** What a frame of a tree from `source` is: on a Mac app, fractions of the app window. */
export function frameLegend(source: DescribeSource): string {
  return isMacosSource(source) ? "Frame: (x,y,w,h) [0,1] app window" : "Frame: (x,y,w,h) [0,1]";
}

export function formatDescribeTree(root: DescribeNode, opts: FormatDescribeOptions): string {
  const raw = opts.raw === true;
  const detail: TreeDetail = raw ? "raw" : opts.compact ? "compact" : "full";
  const isMacos = isMacosSource(opts.source);
  // The iOS providers emit a flat list of leaves under a synthetic root; the
  // sources below return a real parent/child tree, whose descendants beyond
  // depth 1 are only visible in nested mode.
  const mode: "flat" | "nested" =
    opts.source === "uiautomator" ||
    opts.source === "android-devtools" ||
    opts.source === "uiautomator+cdp" ||
    opts.source === "android-devtools+cdp" ||
    opts.source === "cdp-dom" ||
    opts.source === "vega-automation" ||
    opts.source === "harmony-uitest" ||
    // Physical iOS: the runner reports a parent/child tree. Nested mode keeps that structure.
    opts.source === "xcuitest-runner" ||
    // A Mac app: the library's accessibility tree, with web content under its web view.
    isMacos
      ? "nested"
      : "flat";
  const isVega = opts.source === "vega-automation";
  const header: string[] = [];
  const pushLegend = (line: string): void => {
    // The tool descriptions tell how to read coordinates, except for a Mac app's.
    if (detail !== "compact" || isMacos) header.push(line);
  };
  if (isVega) {
    pushLegend(
      raw
        ? `Source: ${opts.source} | Mode: ${mode} | Frame: (x,y,w,h) [0,1]`
        : `Source: ${opts.source} | Mode: ${mode} | Coords: @(x,y) center, (x,y,w,h) bounds [0,1]`
    );
    header.push(
      "Vega is remote-driven (no tap): plan `tv-remote` D-pad moves from `[focused]`/`[selected]`."
    );
  } else if (isMacos) {
    // A Mac app has no touch gestures at all.
    pushLegend(
      raw
        ? `Source: ${opts.source} | Mode: ${mode} | ${frameLegend(opts.source)}`
        : `Source: ${opts.source} | Mode: ${mode} | Coords: @(x,y) click, (x,y,w,h) bounds [0,1] app window`
    );
    header.push(
      "Mouse only (gesture-tap / gesture-drag / gesture-scroll / gesture-hover); menu bar via menu-bar."
    );
  } else {
    pushLegend(
      raw
        ? `Source: ${opts.source} | Mode: ${mode} | ${frameLegend(opts.source)}`
        : `Source: ${opts.source} | Mode: ${mode} | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]`
    );
  }
  if (raw || !isDefaultRoot(root)) {
    header.push(`ROOT ${root.role} ${fmtFrame(root.frame)}`);
  }

  // Vega's lowercase toolkit roles count as content only for its own source.
  const contentRoles = isVega ? VEGA_CONTENT_ROLES : CONTENT_ROLES;
  const body =
    mode === "flat"
      ? renderFlat(root, contentRoles, opts.source, detail)
      : renderNested(root, contentRoles, opts.source, detail);
  return [...header, ...body].join("\n").replace(/\n+$/, "\n");
}
