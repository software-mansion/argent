import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { DescribeFrame, DescribeNode } from "../../contract";

export interface ParsedXmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: ParsedXmlNode[];
}

/** Minimal XML parser for `uiautomator dump`: attributes only, no CDATA, no dependency. */
export function parseUiAutomatorXml(xml: string): ParsedXmlNode | null {
  const body = xml.replace(/^\s*<\?xml[^?]*\?>\s*/, "");
  // Quoted attribute values may hold `>` (XML escapes only `<` and `&`), so the
  // attr block matches quoted runs; its unquoted class excludes `/` so the
  // trailing `\s*(\/?)` still recognises self-closing tags.
  const tagRe = /<(\/?)([A-Za-z_][\w.-]*)((?:"[^"]*"|'[^']*'|[^"'/<>])*?)\s*(\/?)>/gs;
  const stack: ParsedXmlNode[] = [];
  let root: ParsedXmlNode | null = null;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(body)) !== null) {
    const [, closing, tag, rawAttrs, selfClose] = match;
    if (closing) {
      if (stack.length > 0) stack.pop();
      continue;
    }
    const attrs = parseAttributes(rawAttrs ?? "");
    const node: ParsedXmlNode = { tag: tag!, attrs, children: [] };
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else if (root === null) {
      root = node;
    } else {
      // Malformed input lost the stack context (typically an extra `</node>`);
      // re-attach the orphan to the root so later siblings stay reachable.
      root.children.push(node);
    }
    if (!selfClose) stack.push(node);
  }
  return root;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]!] = decodeXmlEntities(m[2]!);
  }
  return attrs;
}

// One alternation, not chained per-entity replaces: those double-decode
// `&amp;lt;` (the encoding of the literal `&lt;`) all the way down to `<`.
function decodeXmlEntities(s: string): string {
  return s.replace(
    /&(?:#x([0-9A-Fa-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/g,
    (match, hex, dec, name) => {
      if (hex) return safeFromCodePoint(parseInt(hex, 16));
      if (dec) return safeFromCodePoint(parseInt(dec, 10));
      switch (name) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    }
  );
}

function safeFromCodePoint(n: number): string {
  // Numeric references can name values outside Unicode, or surrogate halves;
  // drop the glyph rather than throw.
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return "";
  if (n >= 0xd800 && n <= 0xdfff) return "";
  try {
    return String.fromCodePoint(n);
  } catch {
    return "";
  }
}

export function parseUiAutomatorBounds(
  bounds: string
): { x: number; y: number; w: number; h: number } | null {
  const m = bounds.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  if (!m) return null;
  const x1 = parseInt(m[1]!, 10);
  const y1 = parseInt(m[2]!, 10);
  const x2 = parseInt(m[3]!, 10);
  const y2 = parseInt(m[4]!, 10);
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

/**
 * Intersect a uiautomator-pixel rect with the screen rect. `parseUiAutomatorBounds`
 * keeps negative origins and out-of-range corners so callers can spot
 * partially-off-screen views; this returns the visible portion `describe`
 * normalises into [0,1].
 */
export function clipBoundsToScreen(
  b: { x: number; y: number; w: number; h: number },
  screenW: number,
  screenH: number
): { x: number; y: number; w: number; h: number } {
  if (screenW <= 0 || screenH <= 0) return { x: 0, y: 0, w: 0, h: 0 };
  const x1 = Math.max(0, Math.min(b.x, screenW));
  const y1 = Math.max(0, Math.min(b.y, screenH));
  const x2 = Math.max(0, Math.min(b.x + b.w, screenW));
  const y2 = Math.max(0, Math.min(b.y + b.h, screenH));
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

export function deriveUiAutomatorRole(className: string): string {
  const short = className.split(".").pop() ?? className;
  const lower = short.toLowerCase();
  // `radiobutton` contains `button`, so the specific classes must match first.
  if (lower.includes("radiobutton")) return "RadioButton";
  if (lower.includes("checkbox")) return "CheckBox";
  if (lower.includes("button")) return "Button";
  if (lower.includes("edittext") || lower.includes("textinput")) return "TextField";
  if (lower.endsWith("autocompletetextview")) return "TextField";
  if (lower.includes("textview") || lower === "text") return "StaticText";
  if (lower.includes("image")) return "Image";
  if (lower.includes("switch")) return "Switch";
  if (lower.includes("scrollview") || lower.includes("recyclerview") || lower.includes("listview"))
    return "ScrollView";
  if (lower.includes("webview")) return "WebView";
  return short || "View";
}

// v2 interactables-only trim: drop scaffolding and decoration, keep every
// clickable, text label, content-desc and resource-id.

const NOISY_CLASSES = new Set([
  // react-native-svg icon internals: never tappable, and the parent already
  // carries the icon's content-desc.
  "com.horcrux.svg.PathView",
  "com.horcrux.svg.GroupView",
  "com.horcrux.svg.SvgView",
]);

/** Whether a raw class is decorative implementation detail to drop with its subtree. */
export function isNoisyUiAutomatorClass(className: string): boolean {
  return NOISY_CLASSES.has(className);
}

const SYSTEM_PACKAGES = new Set([
  // Status bar, navigation bar, volume panel, heads-up notifications. Only
  // systemui is listed on purpose: a foreground system app (settings,
  // permission dialog) must still surface. A systemui window the user opened
  // stays (see `isOpenedSystemWindow`).
  "com.android.systemui",
]);

const SYSTEM_RID_PREFIXES = [
  "android:id/navigationBarBackground",
  "android:id/statusBarBackground",
  "com.android.systemui:id/",
];

const LAYOUT_CONTAINERS = new Set([
  "android.widget.FrameLayout",
  "android.widget.LinearLayout",
  "android.widget.RelativeLayout",
  "androidx.constraintlayout.widget.ConstraintLayout",
  "androidx.coordinatorlayout.widget.CoordinatorLayout",
  "android.view.ViewGroup",
  // Compose emits bare android.view.View for semantics nodes with no widget
  // mapping.
  "android.view.View",
]);

/** Whether a raw class is hierarchy scaffolding rather than a role target. */
export function isUiAutomatorLayoutContainer(className: string): boolean {
  return !className || LAYOUT_CONTAINERS.has(className);
}

const SCROLL_CLASSES = new Set([
  "android.widget.ScrollView",
  "android.widget.HorizontalScrollView",
  "androidx.recyclerview.widget.RecyclerView",
  "android.widget.ListView",
]);

/**
 * Whether a node scrolls its content — a known scroll class, or anything marked
 * `scrollable` (RN's ScrollView dumps as a scrollable ViewGroup). Its bounds become
 * the clip window for the scroll-clip prune. Shared with `flow-android-tree` so
 * both trees agree on which containers clip.
 */
export function isUiAutomatorScrollable(attrs: Record<string, string>, inWebView = false): boolean {
  // Inside a WebView the class is Chromium's mapping of an HTML tag, not a
  // scroll container: a `<ul>` arrives as `android.widget.ListView` with
  // `scrollable="false"` and does not scroll. Only the framework flag counts
  // there, or the list's box would clip the page around it.
  if (inWebView) return attrIsTrue(attrs, "scrollable");
  return SCROLL_CLASSES.has(attrs.class ?? "") || attrIsTrue(attrs, "scrollable");
}

export const WEBVIEW_CLASSES = new Set([
  "android.webkit.WebView",
  "android.webkit.WebViewChromium",
]);

/**
 * Whether a raw class is a text input: every EditText subclass, Compose fields
 * too, reports an EditText class. `TextInputLayout`, the Material wrapper, does
 * not match.
 */
export function isUiAutomatorTextInputClass(className: string): boolean {
  return className.endsWith("EditText") || className.endsWith("AutoCompleteTextView");
}

function hasGestureFlag(attrs: Record<string, string>): boolean {
  return (
    attrIsTrue(attrs, "clickable") ||
    attrIsTrue(attrs, "long-clickable") ||
    attrIsTrue(attrs, "checkable") ||
    attrIsTrue(attrs, "scrollable")
  );
}

/**
 * Role of a node Chromium published for an HTML element. A plain text run is a
 * labelled leaf `android.view.View` with no gesture flag (`focusable` says
 * nothing here — Chromium sets it on some text runs), and a `<ul>` is an
 * `android.widget.ListView` that does not scroll.
 */
function deriveWebRole(
  cls: string,
  attrs: Record<string, string>,
  label: string,
  hasRawChildren: boolean
): string {
  if (cls === "android.view.View" && label && !hasRawChildren && !hasGestureFlag(attrs)) {
    return "StaticText";
  }
  const role = deriveUiAutomatorRole(cls);
  if (role === "ScrollView" && !attrIsTrue(attrs, "scrollable")) return "List";
  return role;
}

interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Internal representation for the trim pass. Pixel bounds rather than [0,1] so
// the duplicate-wrapper and scroll-clip checks can use exact equality.
interface UiNode {
  role: string;
  pixelBounds: PixelRect | null;
  label?: string;
  identifier?: string;
  value?: string;
  hint?: string;
  hintDrawn?: boolean;
  clickable: boolean;
  longClickable: boolean;
  scrollable: boolean;
  checkable: boolean;
  checked: boolean;
  disabled: boolean;
  password: boolean;
  focused: boolean;
  selected: boolean;
  scrollHidden: number;
  clipped?: boolean;
  children: UiNode[];
  // Set on the node emitted for a `WEBVIEW_CLASSES` host, so the doubled
  // in-app pair can recognise its inner half. The role cannot: any class whose
  // name contains "webview" derives it. Never copied onto the public tree.
  webHost?: boolean;
}

interface PruneOptions {
  screenW: number;
  screenH: number;
  includeSystem: boolean;
}

export function attrIsTrue(attrs: Record<string, string>, key: string): boolean {
  return attrs[key] === "true";
}

function isInteractive(attrs: Record<string, string>): boolean {
  if (hasGestureFlag(attrs)) return true;
  // Focusable without a label is just a focus trap on a layout wrapper, unless
  // it holds focus: on a TV that is the D-pad cursor.
  if (attrIsTrue(attrs, "focusable") && (labelOf(attrs) !== "" || attrIsTrue(attrs, "focused"))) {
    return true;
  }
  return false;
}

export function labelOf(attrs: Record<string, string>): string {
  // Prefer `content-desc` so an EditText with content-desc="Email" text="x@y"
  // emits label="Email" and (via `makeUiNode`) value="x@y".
  const cd = (attrs["content-desc"] ?? "").trim();
  if (cd) return cd;
  return (attrs.text ?? "").trim();
}

// A helper with `treeVersion` 2 writes the attribute only when it is false.
function visibleToUser(attrs: Record<string, string>): boolean {
  return attrs["visible-to-user"] !== "false";
}

export function isVisibleRect(b: PixelRect | null, sw: number, sh: number): boolean {
  if (!b) return false;
  if (b.w <= 0 || b.h <= 0) return false;
  if (b.x >= sw || b.y >= sh || b.x + b.w <= 0 || b.y + b.h <= 0) return false;
  return true;
}

/** Whether a node is system UI chrome, dropped with its subtree unless `includeSystem`. */
export function isSystemChrome(attrs: Record<string, string>): boolean {
  if (SYSTEM_PACKAGES.has(attrs.package ?? "")) return true;
  const rid = attrs["resource-id"] ?? "";
  return SYSTEM_RID_PREFIXES.some((p) => rid.startsWith(p));
}

/**
 * Whether a window root of the helper's dump is a system UI window the user
 * opened: the notification shade, quick settings and their dialogs, the power
 * menu, the lock screen. It is the systemui window with input focus; the
 * status bar, the navigation bar, the volume panel and a heads-up notification
 * never take focus. Such a window keeps all its nodes. A root with no
 * `window-focused` (an older helper, the `uiautomator dump` fallback, the
 * `active-window` capture) is never one, so its system UI is dropped as before.
 */
export function isOpenedSystemWindow(attrs: Record<string, string>): boolean {
  return SYSTEM_PACKAGES.has(attrs.package ?? "") && attrs["window-focused"] === "true";
}

/**
 * Whether an ancestor, the window or the screen cuts the element. Android clips
 * `bounds` to every ancestor, so a cut row looks like a short one; argent's
 * helper adds `unclipped-size="[w,h]"`, the node's own size, where it differs
 * from `bounds`. Cut means that size exceeds the part on screen by more than a
 * pixel: under magnification Android rounds each edge of the two rects, so an
 * uncut node can differ by one. Without the attribute (uiautomator, an older
 * helper) nothing is known.
 */
function isCutOff(
  attrs: Record<string, string>,
  bounds: PixelRect | null,
  opts: PruneOptions
): boolean {
  const size = attrs["unclipped-size"]?.match(/^\[(\d+),(\d+)\]$/);
  if (!size || !bounds) return false;
  const shown = clipBoundsToScreen(bounds, opts.screenW, opts.screenH);
  return parseInt(size[1]!, 10) - shown.w > 1 || parseInt(size[2]!, 10) - shown.h > 1;
}

function rectsEqual(a: PixelRect, b: PixelRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * Whether a rect lies entirely outside a clip window — the scroll-clip test
 * `pruneSubtree` applies to views scrolled out of their container's viewport.
 * Exported so `flow-tree-flatten` agrees with describe on what "scrolled out" means.
 */
export function rectFullyOutside(
  kid: { x: number; y: number; w: number; h: number },
  clip: { x: number; y: number; w: number; h: number }
): boolean {
  return (
    kid.x + kid.w <= clip.x ||
    kid.x >= clip.x + clip.w ||
    kid.y + kid.h <= clip.y ||
    kid.y >= clip.y + clip.h
  );
}

/**
 * Concatenate every non-empty `text` / `content-desc` under `parsed`, deduped and
 * capped, so a clickable container with no label of its own can borrow its
 * descendants' (the "row-as-tap-target" pattern).
 */
export function descendantText(parsed: ParsedXmlNode, maxChars = 120): string {
  const parts: string[] = [];
  const stack: ParsedXmlNode[] = [parsed];
  while (stack.length > 0) {
    const x = stack.pop()!;
    const shown = visibleToUser(x.attrs);
    // A password field's `text` is the secret, and this walk reads the raw XML,
    // bypassing the "[password]" redaction applied to the node's own label.
    if (attrIsTrue(x.attrs, "password")) {
      if (shown) parts.push("[password]");
      continue;
    }
    if (shown) parts.push(x.attrs.text ?? "", x.attrs["content-desc"] ?? "");
    // Push in reverse so we pop in original document order.
    for (let i = x.children.length - 1; i >= 0; i--) {
      const c = x.children[i]!;
      if (c.tag === "node") stack.push(c);
    }
  }
  return joinDescendantText(parts, maxChars);
}

function isTappable(attrs: Record<string, string>): boolean {
  return attrIsTrue(attrs, "clickable") || attrIsTrue(attrs, "long-clickable");
}

function drawnTexts(parsed: ParsedXmlNode): string[] {
  return parsed.children
    .filter((c) => c.tag === "node" && visibleToUser(c.attrs) && !isTappable(c.attrs))
    .filter((c) => !attrIsTrue(c.attrs, "password"))
    .flatMap((c) => [c.attrs.text ?? "", c.attrs["content-desc"] ?? "", ...drawnTexts(c)]);
}

/**
 * A text field's placeholder: its hint, else the first text a Compose field
 * draws inside it, its label, which stays while its own text changes. `drawn`
 * tells the second, which can change with focus.
 */
function fieldHint(parsed: ParsedXmlNode): { hint: string; drawn: boolean } {
  const hint = (parsed.attrs.hint ?? "").trim();
  if (hint) return { hint, drawn: false };
  return { hint: (drawnTexts(parsed).find((t) => t.trim()) ?? "").trim(), drawn: true };
}

/**
 * The label a clickable with no label of its own borrows from the texts under
 * it, in document order: trimmed, empty and repeated ones left out, joined with
 * " / ", and cut at `maxChars` with "…". Shared with the e2e runner's Android
 * tree, so a borrowed label reads there as `describe` prints it.
 */
export function joinDescendantText(texts: Iterable<string>, maxChars = 120): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const t of texts) {
    const v = t.trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      parts.push(v);
    }
  }
  const s = parts.join(" / ");
  return s.length > maxChars ? s.slice(0, maxChars) + "…" : s;
}

function makeUiNode(
  attrs: Record<string, string>,
  role: string,
  pixelBounds: PixelRect | null,
  label: string,
  children: UiNode[]
): UiNode {
  const out: UiNode = {
    role,
    pixelBounds,
    children,
    clickable: attrIsTrue(attrs, "clickable"),
    longClickable: attrIsTrue(attrs, "long-clickable"),
    scrollable: attrIsTrue(attrs, "scrollable"),
    checkable: attrIsTrue(attrs, "checkable"),
    checked: attrIsTrue(attrs, "checked"),
    disabled: attrs.enabled === "false",
    password: attrIsTrue(attrs, "password"),
    focused: attrIsTrue(attrs, "focused"),
    selected: attrIsTrue(attrs, "selected"),
    scrollHidden: 0,
  };
  if (label) out.label = label;
  const rid = attrs["resource-id"];
  if (rid) out.identifier = rid;
  // Expose a diverging `text` as `value` (an EditText's content while the
  // placeholder lives in `content-desc`). Skipped for password fields: `label` is
  // redacted but `attrs.text` still holds the secret.
  if (!out.password) {
    const text = (attrs.text ?? "").trim();
    if (text && text !== label) out.value = text;
  }
  return out;
}

/**
 * Apply the v2 trim rules to `parsed`'s subtree, returning the UiNodes that take
 * its place in the output:
 *   []        — dropped
 *   [n]       — kept, possibly collapsed/aggregated
 *   [a,b,...] — passthrough wrapper; its kept children inline into the parent
 */
function pruneSubtree(root: ParsedXmlNode, opts: PruneOptions): UiNode[] {
  // Iterative post-order. Each frame carries the clip this node must enforce on
  // its own children, so the filter fires at the parent of the clipped node.
  type Frame = {
    parsed: ParsedXmlNode;
    scrollClip: PixelRect | null;
    // The clip my parent enforces on me.
    parentClip: PixelRect | null;
    // Everything below a WebView is web DOM Chromium mapped onto widget class
    // names, which the scroll and role rules read differently.
    inWebView: boolean;
    visited: boolean;
  };
  const stack: Frame[] = [
    { parsed: root, scrollClip: null, parentClip: null, inWebView: false, visited: false },
  ];
  const outputs = new Map<ParsedXmlNode, UiNode[]>();

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (!top.visited) {
      top.visited = true;
      const attrs = top.parsed.attrs;
      const myBounds = parseUiAutomatorBounds(attrs.bounds ?? "");
      const isScroll = isUiAutomatorScrollable(attrs, top.inWebView);
      // Children inherit my bounds if I scroll, else the clip I was handed.
      const childClip = isScroll && myBounds ? myBounds : top.scrollClip;
      const childInWebView = top.inWebView || WEBVIEW_CLASSES.has(attrs.class ?? "");
      for (let i = top.parsed.children.length - 1; i >= 0; i--) {
        const c = top.parsed.children[i]!;
        if (c.tag === "node") {
          stack.push({
            parsed: c,
            scrollClip: childClip,
            parentClip: top.scrollClip,
            inWebView: childInWebView,
            visited: false,
          });
        }
      }
    } else {
      outputs.set(
        top.parsed,
        computeNodeOutput(top.parsed, top.scrollClip, top.parentClip, top.inWebView, outputs, opts)
      );
      stack.pop();
    }
  }
  return outputs.get(root) ?? [];
}

function computeNodeOutput(
  parsed: ParsedXmlNode,
  scrollClip: PixelRect | null,
  parentClip: PixelRect | null,
  inWebView: boolean,
  outputs: Map<ParsedXmlNode, UiNode[]>,
  opts: PruneOptions
): UiNode[] {
  const attrs = parsed.attrs;
  const cls = attrs.class ?? "";

  if (NOISY_CLASSES.has(cls)) return [];
  if (!opts.includeSystem && isSystemChrome(attrs)) return [];

  const bounds = parseUiAutomatorBounds(attrs.bounds ?? "");
  const visible = isVisibleRect(bounds, opts.screenW, opts.screenH);

  let keptChildren: UiNode[] = [];
  let hiddenInScroll = 0;
  for (const c of parsed.children) {
    if (c.tag !== "node") continue;
    const kids = outputs.get(c);
    if (!kids) continue;
    for (const kid of kids) {
      if (scrollClip && kid.pixelBounds && rectFullyOutside(kid.pixelBounds, scrollClip)) {
        hiddenInScroll += 1;
        continue;
      }
      keptChildren.push(kid);
    }
  }

  // A 0x0 wrapper is not visible to the user even when its overflowing children
  // are, so only the node goes. A node scrolled out of `parentClip` stays for
  // the parent to count in `scrollHidden`.
  const scrolledOut =
    parentClip && bounds && bounds.w > 0 && bounds.h > 0 && rectFullyOutside(bounds, parentClip);
  if (!visibleToUser(attrs) && !scrolledOut) {
    return keptChildren;
  }

  // Chromium publishes the web DOM as the WebView's children, so the trim
  // above already ran over it. An app that hosts its own WebView dumps a nested
  // pair under the same class — the app's view, then Chromium's root web area
  // carrying the page <title> as text — so fold the inner half into the outer
  // node; a browser tab arrives as one node. Returning here keeps the label
  // dedupe below off the page: a heading repeating the title must survive.
  if (WEBVIEW_CLASSES.has(cls)) {
    if (!visible) return keptChildren;
    let label = labelOf(attrs);
    let children = keptChildren;
    const inner = children.length === 1 && children[0]!.webHost ? children[0]! : undefined;
    if (inner) {
      children = inner.children;
      if (!label && inner.label) label = inner.label;
    }
    // Chromium builds the tree on the first request for it, so a WebView with
    // nothing under it is usually a page not read yet — `describeAndroid`
    // re-reads once. Past that, the page has no accessible content.
    if (!label && children.length === 0) label = "(no web content exposed)";
    const node = makeUiNode(attrs, "WebView", bounds, label, children);
    node.webHost = true;
    if (inner) {
      node.clickable ||= inner.clickable;
      node.longClickable ||= inner.longClickable;
      node.scrollable ||= inner.scrollable;
      node.focused ||= inner.focused;
      if (!node.identifier && inner.identifier) node.identifier = inner.identifier;
    }
    const hidden = hiddenInScroll + (inner?.scrollHidden ?? 0);
    if (hidden > 0) node.scrollHidden = hidden;
    return [node];
  }

  const interactive = isInteractive(attrs);
  let label = labelOf(attrs);

  // Redact where the label is derived, not at `makeUiNode`: the collapse sites
  // below copy this label onto a surviving child and return early, so a later
  // redaction would be bypassed.
  if (attrIsTrue(attrs, "password")) {
    label = "[password]";
  }

  // A list that holds focus marks its D-pad cursor row selected.
  const selected = attrIsTrue(attrs, "selected");

  // Decorative ImageView — drop small unlabeled ones, passing surviving
  // descendants through. Keep large visible ImageViews (>= 15% screen area) so
  // `format-tree` and adaptive auto-screenshots can recognize hero photos and
  // artwork on Android, matching iOS, Chromium, and Vega.
  if (cls.endsWith(".ImageView") && !interactive && !label && !selected) {
    let clipped =
      visible && bounds && opts.screenW > 0 && opts.screenH > 0
        ? clipBoundsToScreen(bounds, opts.screenW, opts.screenH)
        : null;
    if (clipped && scrollClip) {
      const x1 = Math.max(clipped.x, scrollClip.x);
      const y1 = Math.max(clipped.y, scrollClip.y);
      const x2 = Math.min(clipped.x + clipped.w, scrollClip.x + scrollClip.w);
      const y2 = Math.min(clipped.y + clipped.h, scrollClip.y + scrollClip.h);
      clipped = { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
    }
    const areaRatio = clipped ? (clipped.w * clipped.h) / (opts.screenW * opts.screenH) : 0;
    if (areaRatio < 0.15) {
      return keptChildren;
    }
  }

  // Layout container with no own info — pass children through, flattening the
  // FrameLayout > LinearLayout > ConstraintLayout chains --compressed leaves.
  if (LAYOUT_CONTAINERS.has(cls) && !interactive && !label && !selected) {
    return keptChildren;
  }

  if (!visible && keptChildren.length === 0) return [];

  // Compound clickable with no label of its own: borrow descendant labels. Pure
  // scrollables are excluded — their descendants are a screenful of text.
  if (isTappable(attrs) && !label && keptChildren.length > 0) {
    const agg = descendantText(parsed);
    if (agg) label = agg;
  }

  // Duplicate-wrapper collapse: a clickable parent whose only kept descendant is
  // clickable with identical bounds is the same tap target twice; keep the inner.
  if (interactive && bounds && keptChildren.length === 1) {
    const c = keptChildren[0]!;
    if (c.clickable && c.pixelBounds && rectsEqual(c.pixelBounds, bounds)) {
      // The label can live ONLY on the outer wrapper (an RN `Pressable
      // accessibilityLabel` around a bare clickable native view), so fall back to
      // the wrapper's values instead of dropping them.
      if (!c.label && label) c.label = label;
      c.focused ||= attrIsTrue(attrs, "focused");
      c.selected ||= attrIsTrue(attrs, "selected");
      if (!inWebView && isCutOff(attrs, bounds, opts)) c.clipped = true;
      const rid = attrs["resource-id"];
      if (!c.identifier && rid) c.identifier = rid;
      return [c];
    }
  }

  // Drop child Text nodes whose label is already inside mine, so the agent doesn't
  // see both "Like (634 likes)" and a bare "634" as separate items.
  if (interactive && label) {
    const lower = label.toLowerCase();
    keptChildren = keptChildren.filter(
      (c) =>
        !(
          c.role === "StaticText" &&
          c.label &&
          lower.includes(c.label.toLowerCase()) &&
          !c.clickable
        )
    );
  }

  const role = inWebView
    ? deriveWebRole(
        cls,
        attrs,
        label,
        parsed.children.some((c) => c.tag === "node")
      )
    : deriveUiAutomatorRole(cls);
  const node = makeUiNode(attrs, role, bounds, label, keptChildren);
  if (isUiAutomatorTextInputClass(cls)) {
    const { hint, drawn } = fieldHint(parsed);
    if (hint) node.hint = hint;
    if (hint && drawn) node.hintDrawn = true;
  }
  if (hiddenInScroll > 0) node.scrollHidden = hiddenInScroll;
  // Chromium sets a web node's bounds in parent in CSS pixels, not screen ones.
  if (!inWebView && isCutOff(attrs, bounds, opts)) node.clipped = true;
  return [node];
}

/**
 * Lower a UiNode tree to the public DescribeNode contract. Iterative post-order so
 * deep trees (RN screens stacked ~30 levels) can't overflow the stack.
 */
function describeFromUiTree(root: UiNode, sw: number, sh: number): DescribeNode | null {
  const out = new Map<UiNode, DescribeNode | null>();
  type S = { node: UiNode; visited: boolean };
  const stack: S[] = [{ node: root, visited: false }];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (!top.visited) {
      top.visited = true;
      for (let i = top.node.children.length - 1; i >= 0; i--) {
        stack.push({ node: top.node.children[i]!, visited: false });
      }
    } else {
      const childDns: DescribeNode[] = [];
      for (const c of top.node.children) {
        const dn = out.get(c);
        if (dn) childDns.push(dn);
      }
      out.set(top.node, finalizeUiNode(top.node, childDns, sw, sh));
      stack.pop();
    }
  }
  return out.get(root) ?? null;
}

function finalizeUiNode(
  n: UiNode,
  children: DescribeNode[],
  sw: number,
  sh: number
): DescribeNode | null {
  let frame: DescribeFrame;
  if (n.pixelBounds) {
    // Clip before normalising: clamping `x` and `width` to [0,1] independently
    // lets `x + width` exceed 1 (bounds=[1090,0][1280,200] on a 1080-wide screen
    // gives x=1, width≈0.176, so the tap centre lands off-screen).
    const clipped = clipBoundsToScreen(n.pixelBounds, sw, sh);
    frame = {
      x: sw > 0 ? clipped.x / sw : 0,
      y: sh > 0 ? clipped.y / sh : 0,
      width: sw > 0 ? clipped.w / sw : 0,
      height: sh > 0 ? clipped.h / sh : 0,
    };
  } else {
    // Bounds-less Compose group containers: drop empty wrappers, pass through a
    // single-child scaffold, union the children's frames otherwise. A single-child
    // wrapper with its own label/identifier is kept, not flattened, so that label
    // survives.
    if (children.length === 0) return null;
    if (children.length === 1 && !n.label && !n.identifier) return children[0]!;
    const x1 = Math.min(...children.map((c) => c.frame.x));
    const y1 = Math.min(...children.map((c) => c.frame.y));
    const x2 = Math.max(...children.map((c) => c.frame.x + c.frame.width));
    const y2 = Math.max(...children.map((c) => c.frame.y + c.frame.height));
    frame = { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
  }
  const out: DescribeNode = {
    role: n.role,
    frame,
    children,
  };
  if (n.label) out.label = n.label;
  if (n.identifier) out.identifier = n.identifier;
  if (n.value) out.value = n.value;
  if (n.hint) out.hint = n.hint;
  if (n.hintDrawn) out.hintDrawn = true;
  if (n.clickable) out.clickable = true;
  if (n.longClickable) out.longClickable = true;
  if (n.scrollable) out.scrollable = true;
  if (n.checkable) out.checkable = true;
  if (n.checked) out.checked = true;
  if (n.focused) out.focused = true;
  if (n.selected) out.selected = true;
  if (n.disabled) out.disabled = true;
  if (n.password) out.password = true;
  if (n.scrollHidden > 0) out.scrollHidden = n.scrollHidden;
  if (n.clipped) out.clipped = true;
  return out;
}

/**
 * Parse `uiautomator dump` output into a DescribeNode tree matching the iOS
 * describe contract, so the same agent guidance about frames + tap points applies.
 * Applies the v2 interactables-only trim above.
 *
 * `includeSystem` defaults to false: SystemUI chrome is noise on app-level tasks.
 */
export function parseUiAutomatorDump(
  rawOutput: string,
  screenW: number,
  screenH: number,
  options: { includeSystem?: boolean } = {}
): DescribeNode {
  let xml = rawOutput;
  const xmlEnd = xml.lastIndexOf("</hierarchy>");
  if (xmlEnd !== -1) xml = xml.slice(0, xmlEnd + "</hierarchy>".length);
  const root = parseUiAutomatorXml(xml);
  if (!root) {
    const got = rawOutput.trim()
      ? `${rawOutput.length} chars: ${JSON.stringify(rawOutput.slice(0, 200))}`
      : "empty";
    throw new FailureError(`Failed to parse uiautomator dump output (${got})`, {
      error_code: FAILURE_CODES.ANDROID_UIAUTOMATOR_PARSE_FAILED,
      failure_stage: "android_uiautomator_parse_dump",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });
  }
  const includeSystem = options.includeSystem === true;
  const opts: PruneOptions = { screenW, screenH, includeSystem };
  const openedOpts: PruneOptions = { ...opts, includeSystem: true };
  const topChildren: DescribeNode[] = [];
  for (const c of root.children) {
    if (c.tag !== "node") continue;
    const ui = pruneSubtree(c, isOpenedSystemWindow(c.attrs) ? openedOpts : opts);
    for (const n of ui) {
      const dn = describeFromUiTree(n, screenW, screenH);
      if (dn) topChildren.push(dn);
    }
  }
  return {
    role: "Screen",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: topChildren,
  };
}
