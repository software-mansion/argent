/**
 * Tunables and predicates for what the MCP server and `argent run` append after
 * a successful interaction tool call: the auto-screenshot and the auto-describe
 * element tree. Each has its own tool list and opt-out flag.
 */

import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isFlagEnabled, type FlagsPathOptions } from "@argent/configuration-core";
import { OPAQUE_VISUAL_ROLES } from "@argent/registry";

export const AUTO_SCREENSHOT_TOOLS = new Set([
  "gesture-tap",
  "gesture-swipe",
  "gesture-scroll",
  "gesture-drag",
  "gesture-hover",
  "gesture-custom",
  "gesture-pinch",
  "gesture-rotate",
  "button",
  "fill",
  "keyboard",
  "paste",
  "rotate",
  "fold",
  "tv-remote",
  "launch-app",
  "restart-app",
  "open-url",
  "run-sequence",
  // A wait is almost always followed by a look at the screen it waited for.
  "await-ui-element",
  "file-panel",
  "menu-bar",
]);

/**
 * Per-tool cap (ms) on the `await-screen-idle` wait before capturing; the poll
 * usually returns well under it. Doubles as a blind sleep when the tool-server
 * offers no `await-screen-idle`.
 */
export const AUTO_SCREENSHOT_DELAY_MS_BY_TOOL: Record<string, number> = {
  "launch-app": 3000,
  "restart-app": 3000,
  "open-url": 2000,
  "gesture-swipe": 1500,
  "gesture-scroll": 1500,
  "gesture-drag": 1500,
  "gesture-hover": 1500,
  "gesture-custom": 1500,
  "gesture-tap": 1500,
  "gesture-pinch": 1500,
  "gesture-rotate": 1500,
  // Only the settle after the last step, which is an in-app action like a tap.
  "run-sequence": 1500,
  "button": 1500,
  "fill": 1500,
  "tv-remote": 1500,
  "rotate": 1000,
  // The fold tool already waits for the panel hand-over; the cap covers the
  // repaint after it.
  "fold": 1500,
  "keyboard": 300,
  "paste": 300,
  // The wait returns on the first match, often mid-transition; the cap must
  // leave `await-screen-idle` room to see two identical reads.
  "await-ui-element": 1500,
};

const DEFAULT_DELAY_MS = 1400;

/** Extra settle wait while `await-screen-idle` reports an app still launching. */
const LAUNCH_SETTLE_MS = 3000;

/**
 * The most the screenshot and the element tree may take together once the
 * settle wait is over; the settle call gets this on top of its own cap. A
 * capture call that times out is not sent again: the tool-server keeps reading
 * after the adapter gives up, so a retry queues behind the read it abandoned.
 * A frozen helper on a Huawei phone made the four retries of `describe` take
 * two minutes.
 * In the telemetry of the 14 days to 2026-10-28, 15 s cuts off 0.05-0.35% of
 * `describe` calls on iOS and Android, and 2.3% on Android TV emulators.
 */
export const CAPTURE_TIMEOUT_MS = 15_000;

// Opt-out only: the `disable-auto-screenshot` flag is off by default.
// `options` lets tests point flag storage at a temp dir.
export function autoScreenshotEnabled(options?: FlagsPathOptions): boolean {
  return !isFlagEnabled("disable-auto-screenshot", options);
}

// Opt-in: restore unconditional post-action screenshots in MCP responses.
export function alwaysAutoScreenshotEnabled(options?: FlagsPathOptions): boolean {
  return isFlagEnabled("always-auto-screenshot", options);
}

/**
 * Inherently spatial, visual, or layout-changing tools whose post-action state
 * always warrants a screenshot (unless `disable-auto-screenshot` is set).
 */
export const VISUAL_ACTION_TOOLS = new Set([
  "gesture-pinch",
  "gesture-rotate",
  "gesture-drag",
  "gesture-custom",
  "gesture-hover",
  "rotate",
  "fold",
]);

/**
 * True when `toolName` is itself a visual-spatial tool or is a `run-sequence`
 * containing at least one visual-spatial step.
 */
export function isVisualActionTool(toolName: string, args?: unknown): boolean {
  const canonical = normalizeToolName(toolName);
  if (VISUAL_ACTION_TOOLS.has(canonical)) return true;
  if (canonical !== "run-sequence" || !args || typeof args !== "object") return false;
  const steps = (args as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return false;
  return steps.some(
    (step) =>
      step !== null &&
      typeof step === "object" &&
      typeof (step as { tool?: unknown }).tool === "string" &&
      VISUAL_ACTION_TOOLS.has(normalizeToolName((step as { tool: string }).tool))
  );
}

/**
 * Tools in AUTO_SCREENSHOT_TOOLS that do not mutate UI state: an unchanged tree
 * after one is expected rather than a sign of occlusion or a visual-only effect.
 */
const NON_MUTATING_AUTO_CAPTURE_TOOLS = new Set(["await-ui-element"]);

// iOS Safari / SFSafariViewController omit `<canvas>` and unlabeled web buttons
// from the AX tree in every orientation, so post-action screenshots stay on for
// these bundle ids regardless of toolbar layout.
const IOS_WEB_CONTENT_APPS = new Set(["com.apple.mobilesafari", "com.apple.SafariViewService"]);

const UNLABELED_CONTROL_ROLES = new Set([
  "AXImage",
  "AXButton",
  "Image",
  "Button",
  "img",
  "button",
]);

const STATIC_TEXT_ROLES = new Set([
  "AXStaticText",
  "StaticText",
  "TextView",
  "text",
  "p",
  "span",
  "div",
  "time",
  "label",
]);

const CHROME_TAB_INFO_HINT =
  "The web content of this Chrome tab comes from the page DOM over Chrome DevTools, not from accessibility: roles and labels follow the HTML.";

const FLAT_OVERLAY_SKIP_ROLES = new Set(["AXImage", "AXGroup", "AXScrollArea", "AXToolbar"]);
const KEYBOARD_ACTION_LABELS = new Set([
  "return",
  "search",
  "done",
  "go",
  "next",
  "send",
  "join",
  "continue",
  "route",
  "delete",
  "dismiss keyboard",
  "hide keyboard",
  "dictate",
]);

const AT_POINT_TAIL_RE = /@\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)$/;
const BOUNDS_TAIL_RE =
  /\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)\)(?:\s+tap=\([^)]+\))?$/;
const COORD_TAIL_RE = /\s+(?:@\([^)]+\)|\([^)]+\)(?:\s+tap=\([^)]+\))?)$/;
const QUOTED_LABEL_RE = /^\S+\s+"((?:\\.|[^"\\])*)"/;
const KEYBOARD_SUMMARY_Y_RE = /^\[software keyboard visible \(-?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?),/;
const READABLE_TEXT_RE = /^\S+\s+"| (?:value|hint|id)="/;
// An `id="..."` names an element but says nothing about what it shows.
const TEXT_LABEL_RE = /^\S+\s+"| (?:value|hint)="/;
// SpringBoard shows an iOS app as a scene card while the app launches, returns
// from a system alert, or sits in the app switcher. The tree then holds the
// card but none of the app's own elements.
const IOS_SCENE_CARD_ID_RE = / id="card:[^"]*:sceneID:/;
const CLICKABLE_FLAG_RE = /\[[^\]]*\bclickable\b/;
const INTERACTIVE_STATE_RE = /\[[^\]]*\b(?:clickable|focused|checked|selected)\b/;

export type AdaptiveScreenshotReason =
  | "always-flag"
  | "visual-action"
  | "no-tree"
  | "unsettled"
  | "degraded-tree"
  | "tree-unchanged"
  | "sparse-tree"
  | "opaque-visual-surface"
  | "occluded-overlay"
  | "unlabeled-controls"
  | "rich-tree";

export interface AdaptiveScreenshotInput {
  toolName: string;
  args?: unknown;
  alwaysFlag?: boolean;
  settled: boolean;
  treeEnabled: boolean;
  describeResult?: unknown;
  treeText?: string;
  /** True when the post-action tree matched (or only ticked live digits vs) the previous turn. */
  treeUnchanged?: boolean;
}

export interface AdaptiveScreenshotDecision {
  capture: boolean;
  reason: AdaptiveScreenshotReason;
}

function isHeaderOrSummaryLine(trimmed: string): boolean {
  return (
    trimmed.length === 0 ||
    trimmed.startsWith("Hint: ") ||
    trimmed.startsWith("Source: ") ||
    trimmed.startsWith("ROOT ") ||
    trimmed.startsWith("Vega is remote-driven") ||
    trimmed.startsWith("Mouse only ") ||
    trimmed.startsWith("[software keyboard visible")
  );
}

// The `[eN]` element ref that `describe` puts before an actionable element's role.
const ELEMENT_REF_RE = /^(\s*)\[(e\d+)\] /;

/** The `[eN]` ref of a tree line, without its brackets. */
export function refOfLine(line: string): string | undefined {
  return ELEMENT_REF_RE.exec(line)?.[2];
}

export function withoutRef(line: string): string {
  return line.replace(ELEMENT_REF_RE, "$1");
}

function elementText(line: string): string {
  return withoutRef(line).trimStart();
}

function stripFocusedFlag(line: string): string {
  return line.replace(/ \[([^\]]+)\]/g, (_full, inner: string) => {
    const rest = inner
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && part !== "focused");
    return rest.length === 0 ? "" : ` [${rest.join(",")}]`;
  });
}

function parseLinePoint(trimmed: string): { x: number; y: number } | undefined {
  const pt = AT_POINT_TAIL_RE.exec(trimmed);
  if (pt) return { x: Number(pt[1]), y: Number(pt[2]) };
  const b = BOUNDS_TAIL_RE.exec(trimmed);
  if (b) {
    return { x: Number(b[1]) + Number(b[3]) / 2, y: Number(b[2]) + Number(b[4]) / 2 };
  }
  return undefined;
}

/**
 * True when an opaque surface (`iframe`, `video`, `canvas`, empty `WebView`,
 * etc.) occupies a meaningful portion of the visible `[0,1]` viewport. Ignores
 * zero-area / below-the-fold embeds (`(0.1,1,0.8,0)`) and tiny widgets such as
 * chat launchers or reCAPTCHA badges that would otherwise force a screenshot on
 * every interaction.
 */
function isSignificantOpaqueSurface(trimmed: string): boolean {
  const m = BOUNDS_TAIL_RE.exec(trimmed);
  if (!m) return true;
  const x = Number(m[1]);
  const y = Number(m[2]);
  const w = Number(m[3]);
  const h = Number(m[4]);
  if (w <= 0 || h <= 0) return false;
  // Preserve original width/height on unclipped axes to avoid IEEE-754
  // `(x + w) - x` drift (e.g. `0.4 + 0.1 - 0.4 < 0.1`).
  const vw = x >= 0 && x + w <= 1 ? w : Math.max(0, Math.min(1, x + w) - Math.max(0, x));
  const vh = y >= 0 && y + h <= 1 ? h : Math.max(0, Math.min(1, y + h) - Math.max(0, y));
  const eps = 1e-6;
  return vw + eps >= 0.1 && vh + eps >= 0.08 && vw * vh + eps >= 0.04;
}

/**
 * The tree without a single trailing newline and without the `Hint:` line that
 * {@link describedTree} puts first. The hint is a note about the read, not
 * screen content: it comes and goes as a read degrades and recovers. A tree
 * that carries one is captured as `degraded-tree` before this comparison counts.
 */
function comparableTree(tree: string): string {
  const body = tree.endsWith("\n") ? tree.slice(0, -1) : tree;
  if (!body.startsWith("Hint: ")) return body;
  const end = body.indexOf("\n");
  return end === -1 ? "" : body.slice(end + 1);
}

/**
 * True when `nextTree` matches `prevTree` or differs only in 1–2 lines that gained/lost
 * `[focused]` (such as a clicked button in Chromium) or non-interactive
 * static-text lines whose digits ticked (such as a live clock, timer, or
 * counter). It ignores a single trailing newline, the leading `Hint:` line,
 * and element refs, which a new describe can renumber.
 */
export function isEffectivelyUnchangedTree(
  prevTree: string | undefined,
  nextTree: string
): boolean {
  if (prevTree === undefined) return false;
  const a = comparableTree(prevTree);
  const b = comparableTree(nextTree);
  if (a === b) return true;

  const linesA = a.split("\n");
  const linesB = b.split("\n");
  if (linesA.length !== linesB.length) return false;

  let diffCount = 0;
  for (let i = 0; i < linesA.length; i++) {
    if (withoutRef(linesA[i]!) === withoutRef(linesB[i]!)) continue;
    diffCount++;
    if (diffCount > 2) return false;

    const ta = elementText(linesA[i]!);
    const tb = elementText(linesB[i]!);
    if (isHeaderOrSummaryLine(ta) || isHeaderOrSummaryLine(tb)) return false;
    // On Chromium, tapping a button that only changes visual styling/canvas
    // still adds `[focused]` to that button; treat lone focus flips as unchanged
    // so the visual-only action still gets an auto-screenshot.
    if (stripFocusedFlag(ta) === stripFocusedFlag(tb)) continue;

    const roleA = ta.split(" ", 1)[0] ?? "";
    const roleB = tb.split(" ", 1)[0] ?? "";
    if (roleA !== roleB || !STATIC_TEXT_ROLES.has(roleA)) return false;
    if (INTERACTIVE_STATE_RE.test(ta) || INTERACTIVE_STATE_RE.test(tb)) {
      return false;
    }

    const coordA = COORD_TAIL_RE.exec(ta)?.[0] ?? "";
    const coordB = COORD_TAIL_RE.exec(tb)?.[0] ?? "";
    const bodyA = coordA ? ta.slice(0, -coordA.length) : ta;
    const bodyB = coordB ? tb.slice(0, -coordB.length) : tb;
    if (bodyA.replace(/\d+/g, "#") !== bodyB.replace(/\d+/g, "#")) return false;
    if (coordA !== coordB) {
      // Proportional-digit fonts shift the center `@(x,y)` slightly when digits
      // tick (e.g. `11:11:11` vs `10:08:40`); tolerate tiny horizontal `@(x,y)`
      // jitter only when digits actually changed on the same row.
      if (bodyA === bodyB) return false;
      const ptA = AT_POINT_TAIL_RE.exec(ta);
      const ptB = AT_POINT_TAIL_RE.exec(tb);
      if (
        !ptA ||
        !ptB ||
        Math.abs(Number(ptA[1]) - Number(ptB[1])) > 0.02 ||
        Math.abs(Number(ptA[2]) - Number(ptB[2])) > 0.005
      ) {
        return false;
      }
    }
  }

  return true;
}

function inspectTreeForVisualNeed(
  treeText: string,
  source?: string
): AdaptiveScreenshotReason | null {
  const rawLines = treeText.split("\n");
  const elements: { indent: number; trimmed: string; role: string }[] = [];
  let isFlat = false;
  let keyboardMinY: number | undefined;
  for (const line of rawLines) {
    const trimmed = elementText(line);
    if (trimmed.startsWith("Source: ") && trimmed.includes("Mode: flat")) {
      isFlat = true;
    }
    const kb = KEYBOARD_SUMMARY_Y_RE.exec(trimmed);
    if (kb) {
      keyboardMinY = Number(kb[1]);
    }
    if (isHeaderOrSummaryLine(trimmed)) continue;
    const indent = line.length - line.trimStart().length;
    const spaceIdx = trimmed.indexOf(" ");
    const role = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
    elements.push({ indent, trimmed, role });
  }

  if (elements.length < 3) return "sparse-tree";

  let hasPopulatedWebView = false;
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    if (el.role === "WebView" || el.role === "AXWebArea") {
      const next = elements[i + 1];
      if (next && next.indent > el.indent) {
        hasPopulatedWebView = true;
        break;
      }
    }
  }
  const hasBrowserWebContent =
    hasPopulatedWebView || source === "uiautomator+cdp" || source === "android-devtools+cdp";

  let namedCount = 0;
  let unlabeledControls = 0;
  let hasLargeImage = false;
  let hasLargeUnlabeledImage = false;
  let webViewIndent: number | undefined;
  const flatPoints: { x: number; y: number; label: string }[] = [];
  let underKeyboardCount = 0;

  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    if (webViewIndent !== undefined && el.indent <= webViewIndent) webViewIndent = undefined;
    const inWebContent = webViewIndent !== undefined;
    if (OPAQUE_VISUAL_ROLES.has(el.role)) {
      if (
        !(hasBrowserWebContent && el.role === "SurfaceView") &&
        isSignificantOpaqueSurface(el.trimmed)
      ) {
        return "opaque-visual-surface";
      }
    }
    if (el.role === "WebView" || el.role === "AXWebArea") {
      const next = elements[i + 1];
      if ((!next || next.indent <= el.indent) && isSignificantOpaqueSurface(el.trimmed)) {
        return "opaque-visual-surface";
      }
      webViewIndent ??= el.indent;
    }
    if (IOS_SCENE_CARD_ID_RE.test(el.trimmed) && isSignificantOpaqueSurface(el.trimmed)) {
      return "opaque-visual-surface";
    }

    const readable = READABLE_TEXT_RE.test(el.trimmed);
    if (readable) {
      namedCount++;
    } else if (UNLABELED_CONTROL_ROLES.has(el.role) || CLICKABLE_FLAG_RE.test(el.trimmed)) {
      unlabeledControls++;
    }

    if (el.role === "AXImage" || el.role === "Image" || el.role === "img" || el.role === "image") {
      const m = BOUNDS_TAIL_RE.exec(el.trimmed);
      if (m) {
        const area = Number(m[3]) * Number(m[4]);
        if (area >= 0.35) {
          // Web content read through accessibility (Android Chrome without CDP)
          // exposes `<canvas>` as an image, often with only its HTML id. The
          // browser's own toolbar keeps `namedCount` high, so do not weigh it.
          if (inWebContent && !TEXT_LABEL_RE.test(el.trimmed)) return "opaque-visual-surface";
          hasLargeImage = true;
          if (!readable) hasLargeUnlabeledImage = true;
        }
      }
    }

    if (isFlat && !FLAT_OVERLAY_SKIP_ROLES.has(el.role)) {
      const pt = parseLinePoint(el.trimmed);
      const label = QUOTED_LABEL_RE.exec(el.trimmed)?.[1]?.trim().toLowerCase();
      if (pt) {
        if (label) {
          for (const prev of flatPoints) {
            if (
              prev.label !== label &&
              Math.abs(prev.x - pt.x) <= 0.04 &&
              Math.abs(prev.y - pt.y) <= 0.02
            ) {
              return "occluded-overlay";
            }
          }
          flatPoints.push({ x: pt.x, y: pt.y, label });
        }
        if (
          keyboardMinY !== undefined &&
          pt.y > keyboardMinY + 0.02 &&
          (!label || !KEYBOARD_ACTION_LABELS.has(label))
        ) {
          underKeyboardCount++;
        }
      }
    }
  }

  if (underKeyboardCount >= 2) return "occluded-overlay";
  if (hasLargeUnlabeledImage && namedCount < 8) return "opaque-visual-surface";
  if (hasLargeImage && namedCount < 5) return "opaque-visual-surface";
  if (namedCount < 2) return "unlabeled-controls";
  if (unlabeledControls >= 3 && unlabeledControls / elements.length >= 0.35) {
    return "unlabeled-controls";
  }

  return null;
}

function hasDegradedHint(hint: unknown): boolean {
  if (typeof hint !== "string") return false;
  const trimmed = hint.trim();
  if (trimmed.length === 0) return false;
  // Android Chrome tabs attach an informational CDP-source note on every healthy read.
  return trimmed !== CHROME_TAB_INFO_HINT;
}

/**
 * Decides whether a post-action MCP auto-screenshot is needed based on the
 * action kind, settle outcome, and accessibility tree quality.
 */
export function evaluateAdaptiveScreenshot(
  input: AdaptiveScreenshotInput
): AdaptiveScreenshotDecision {
  if (input.alwaysFlag) return { capture: true, reason: "always-flag" };
  const canonical = normalizeToolName(input.toolName);
  if (isVisualActionTool(canonical, input.args)) {
    return { capture: true, reason: "visual-action" };
  }
  if (!input.treeEnabled || input.treeText === undefined) {
    return { capture: true, reason: "no-tree" };
  }
  if (!input.settled) return { capture: true, reason: "unsettled" };

  const desc = (input.describeResult as Record<string, unknown> | null | undefined) ?? {};
  if (
    desc.should_restart === true ||
    desc.partial === true ||
    desc.stale === true ||
    desc.source === "macos-fallback" ||
    desc.source === "tv-focus" ||
    hasDegradedHint(desc.hint)
  ) {
    return { capture: true, reason: "degraded-tree" };
  }

  if (input.treeUnchanged && !NON_MUTATING_AUTO_CAPTURE_TOOLS.has(canonical)) {
    return { capture: true, reason: "tree-unchanged" };
  }

  const source = typeof desc.source === "string" ? desc.source : undefined;
  const bundleId = typeof desc.bundleId === "string" ? desc.bundleId : undefined;
  if (
    (source === "ax-service" || source === "xcuitest-runner") &&
    bundleId !== undefined &&
    IOS_WEB_CONTENT_APPS.has(bundleId)
  ) {
    return { capture: true, reason: "opaque-visual-surface" };
  }

  const treeReason = inspectTreeForVisualNeed(input.treeText, source);
  if (treeReason) return { capture: true, reason: treeReason };

  return { capture: false, reason: "rich-tree" };
}

/**
 * Tools whose result gets the accessibility element tree appended, so the
 * agent has fresh tap frames without a separate `describe` round-trip.
 * Independent of AUTO_SCREENSHOT_TOOLS; `describe` is absent because its own
 * result already is the tree.
 */
export const AUTO_DESCRIBE_TOOLS = new Set([
  "gesture-tap",
  "gesture-swipe",
  "gesture-scroll",
  "gesture-drag",
  "gesture-hover",
  "gesture-custom",
  "gesture-pinch",
  "gesture-rotate",
  "button",
  "fill",
  "keyboard",
  "paste",
  "rotate",
  "fold",
  "tv-remote",
  "launch-app",
  "restart-app",
  "open-url",
  "run-sequence",
  "await-ui-element",
  "file-panel",
  "menu-bar",
]);

// Opt-out only: the `disable-auto-describe` flag is off by default.
export function autoDescribeEnabled(options?: FlagsPathOptions): boolean {
  return !isFlagEnabled("disable-auto-describe", options);
}

/**
 * Appended instead of the screenshot and element tree while a profiler records
 * on the call's device (the tool-server flags the call's envelope).
 */
export const PROFILING_CAPTURE_SKIPPED_NOTE =
  "Auto-screenshot and element tree skipped while a profiler is recording on this device. Call screenshot or describe if you need to see the screen.";

/**
 * Appended instead of the screenshot and element tree after a call whose args
 * hold a secret placeholder. Every instruction must be safe to follow AFTER the
 * typing, since the call already typed the secret: hence it forbids re-sending
 * the typing step (a rebuilt `run-sequence` would type the secret a second time)
 * and states that only this call is skipped, the decision being per call's args.
 */
export const SECRET_CAPTURE_SKIPPED_NOTE =
  "Auto-screenshot and element tree skipped: the input contains a {{secret:…}} placeholder, and a capture of this screen could reveal the typed secret. The secret is already typed — do not send the typing step again, or the field will hold two copies of it. Submit or navigate away, then verify the resulting screen as usual. Only this call is covered: the next call is captured normally, and shows the secret if the field is still on screen. To cover the submit as well, put the typing and the submit in ONE `run-sequence` the next time you type a secret.";

/** Header line that introduces the element tree appended after an action. */
export const AUTO_DESCRIBE_HEADER = "--- Elements after action (describe) ---";

export function shouldAutoDescribe(toolName: string, args?: unknown): boolean {
  const canonical = normalizeToolName(toolName);
  return AUTO_DESCRIBE_TOOLS.has(canonical) && !isListCall(canonical, args);
}

/**
 * Marker of a server-side secret placeholder (`{{secret:NAME}}`, resolved by
 * the tool-server before typing). Copy of SECRET_PLACEHOLDER_MARKER in
 * packages/tool-server/src/utils/secrets.ts, which tools-client does not depend
 * on.
 */
const SECRET_PLACEHOLDER_MARKER = "{{secret:";

/**
 * Deep-scan tool args for a secret placeholder; when one is present the
 * auto-screenshot must be skipped, because a non-secure-entry field would hand
 * the resolved plaintext back to the model as pixels. JSON.stringify reaches
 * nested shapes (run-sequence steps) without knowing each tool's schema.
 */
export function containsSecretPlaceholder(args: unknown): boolean {
  try {
    return JSON.stringify(args)?.includes(SECRET_PLACEHOLDER_MARKER) ?? false;
  } catch {
    // Unserializable args can't have come from an MCP request; fail safe.
    return true;
  }
}

export function getUdidFromArgs(args: unknown): string | undefined {
  if (
    args &&
    typeof args === "object" &&
    "udid" in args &&
    typeof (args as { udid: unknown }).udid === "string"
  ) {
    return (args as { udid: string }).udid;
  }
  return undefined;
}

/** Strip the client's `mcp__server__` prefix so the allow-list sees canonical names. */
export function normalizeToolName(name: string): string {
  const idx = name.lastIndexOf("__");
  return idx === -1 ? name : name.slice(idx + 2);
}

export function shouldAutoScreenshot(toolName: string, args?: unknown): boolean {
  const canonical = normalizeToolName(toolName);
  return (
    canonical !== "screenshot" &&
    AUTO_SCREENSHOT_TOOLS.has(canonical) &&
    !isListCall(canonical, args)
  );
}

/** `menu-bar` and `file-panel` only read with `action: "list"`. */
function isListCall(canonical: string, args: unknown): boolean {
  return (
    (canonical === "menu-bar" || canonical === "file-panel") &&
    (args as { action?: unknown } | null | undefined)?.action === "list"
  );
}

export function getAutoScreenshotDelayMs(toolName: string): number {
  const canonical = normalizeToolName(toolName);
  const base = AUTO_SCREENSHOT_DELAY_MS_BY_TOOL[canonical] ?? DEFAULT_DELAY_MS;
  const envOverride = process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS;
  if (envOverride) {
    const envMs = parseInt(envOverride, 10);
    if (!Number.isNaN(envMs)) return Math.max(base, envMs);
  }
  return base;
}

/**
 * The tree of a `describe` result as the agent reads it after an action: the
 * hint line, then the tree. Undefined when the result has no tree.
 */
export function describedTree(result: unknown): string | undefined {
  const { description, hint } =
    (result as { description?: unknown; hint?: unknown } | null | undefined) ?? {};
  if (typeof description !== "string" || description.length === 0) return undefined;
  // The agent reads this tree in place of describe, so it needs describe's warnings too
  // (the TV description already carries its hint).
  const hintLine =
    typeof hint === "string" && hint && !description.includes(hint) ? `Hint: ${hint}\n` : "";
  return `${hintLine}${description}`;
}

/** The `changes` lines of a `describe` result, when it has them. */
export function describedChanges(result: unknown): string[] | undefined {
  const changes = (result as { changes?: unknown } | null | undefined)?.changes;
  return Array.isArray(changes) ? changes.map(String) : undefined;
}

/** Identifies a describe's text. Same as `describeFingerprint` in the tool-server. */
function describeFingerprint(description: string): string {
  return createHash("sha256").update(description).digest("base64url").slice(0, 12);
}

export interface DescribedRead {
  /** The fingerprint of this describe's text. */
  fingerprint?: string;
  changes?: string[];
  /** The fingerprint of the describe `changes` compare against. */
  changesSince?: string;
}

/** What an MCP server needs from a `describe` result to tell what changed. */
export function describedRead(result: unknown): DescribedRead {
  const { description, changesSince } =
    (result as { description?: unknown; changesSince?: unknown } | null | undefined) ?? {};
  return {
    fingerprint: typeof description === "string" ? describeFingerprint(description) : undefined,
    changes: describedChanges(result),
    changesSince: typeof changesSince === "string" ? changesSince : undefined,
  };
}

export type CaptureToolCall = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal
) => Promise<unknown>;

const deadlines = new WeakMap<AbortSignal, number>();

/**
 * Runs `work` with a signal that aborts at `signal` or after `ms`, a deadline
 * {@link signalDeadline} reads back for the caller to declare to the
 * tool-server, so a hang-up at it counts as a timeout, not a cancel. Node 20 and
 * 22 can collect an `AbortSignal.timeout()` that only `AbortSignal.any()`
 * references, which then never fires; the timer here keeps its controller alive.
 */
export async function withDeadline<T>(
  signal: AbortSignal,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    ms
  );
  const bounded = AbortSignal.any([signal, deadline.signal]);
  deadlines.set(bounded, performance.now() + ms);
  try {
    return await work(bounded);
  } finally {
    clearTimeout(timer);
  }
}

/** The `performance.now()` time a {@link withDeadline} signal times out at. */
export function signalDeadline(signal: AbortSignal): number | undefined {
  return deadlines.get(signal);
}

export interface ScreenSettledResult {
  settled: boolean;
  /** The `await-screen-idle` result, when the tool answered. */
  readiness?: Record<string, unknown>;
}

/**
 * Lets the screen settle before capturing, bounded by the per-tool budget:
 * `await-screen-idle` polls the tree server-side and usually returns well
 * under the cap, which grows by LAUNCH_SETTLE_MS while an app is still
 * launching after an action. If the call fails (e.g. a tool-server without that tool),
 * falls back to sleeping out the rest of the budget or until the call is
 * cancelled.
 */
export async function awaitScreenSettled(
  call: CaptureToolCall,
  udid: string,
  toolName: string,
  signal: AbortSignal,
  captureTimeoutMs: number
): Promise<ScreenSettledResult> {
  const maxWaitMs = getAutoScreenshotDelayMs(toolName);
  if (maxWaitMs === 0) return { settled: true };
  const started = Date.now();
  // The tool bounds its poll to timeoutMs; the rest covers its setup.
  const awaitIdle = async (timeoutMs: number) =>
    (await withDeadline(signal, timeoutMs + captureTimeoutMs, (s) =>
      call("await-screen-idle", { udid, timeoutMs }, s)
    )) as Record<string, unknown> | null;
  try {
    let idle = await awaitIdle(maxWaitMs);
    if (idle?.launching === true) {
      idle = await awaitIdle(LAUNCH_SETTLE_MS);
    }
    return {
      settled: idle?.settled === true,
      readiness: { maxWaitMs, ...idle },
    };
  } catch {
    await sleep(Math.max(0, maxWaitMs - (Date.now() - started)), undefined, { signal }).catch(
      () => {}
    );
    return { settled: false };
  }
}

interface SettledCaptureOptions<T> {
  call: CaptureToolCall;
  udid: string;
  toolName: string;
  signal: AbortSignal;
  captureTimeoutMs: number;
  screenshot?: (signal: AbortSignal) => Promise<T[]>;
  tree?: (signal: AbortSignal) => Promise<T[]>;
  onSettled?: (result: ScreenSettledResult) => Promise<void>;
  /**
   * When provided and the screen settled with `tree` enabled, `tree` runs first
   * (usually a fast cache hit from `await-screen-idle`) and `screenshot` runs
   * only if this predicate returns true. When the screen did not settle,
   * `screenshot` still runs before `tree` so an unsettled read never blocks a
   * concurrent physical-device read.
   */
  shouldCaptureScreenshotAfterTree?: () => boolean;
}

/**
 * Waits for the screen to settle, then runs the screenshot and tree captures
 * under one `captureTimeoutMs` deadline. The captures must not reject; their
 * parts are returned screenshot first.
 */
export async function captureSettledScreen<T>(options: SettledCaptureOptions<T>): Promise<T[]> {
  const { call, udid, toolName, signal, captureTimeoutMs } = options;
  const settledResult = await awaitScreenSettled(call, udid, toolName, signal, captureTimeoutMs);
  await options.onSettled?.(settledResult);
  if (
    settledResult.settled &&
    options.tree &&
    options.screenshot &&
    options.shouldCaptureScreenshotAfterTree
  ) {
    return withDeadline(signal, captureTimeoutMs, async (captureSignal) => {
      let screenshotPromise: Promise<T[]> | undefined;
      const startScreenshot = (): void => {
        if (!screenshotPromise && !captureSignal.aborted) {
          screenshotPromise = options.screenshot!(captureSignal);
        }
      };
      // Cap how long we wait for `describe` before starting the fallback
      // screenshot in parallel so a slow or hung `describe` still leaves most
      // of `captureTimeoutMs` (10s of 15s) for the screenshot to complete.
      const treeWaitCapMs = Math.min(5_000, Math.floor(captureTimeoutMs / 2));
      const reserveTimer = setTimeout(startScreenshot, treeWaitCapMs);
      const clearReserve = () => clearTimeout(reserveTimer);
      captureSignal.addEventListener("abort", clearReserve, { once: true });

      let treeParts: T[];
      try {
        treeParts = await options.tree!(captureSignal);
      } finally {
        clearReserve();
        captureSignal.removeEventListener("abort", clearReserve);
      }

      if (!screenshotPromise && options.shouldCaptureScreenshotAfterTree!()) {
        startScreenshot();
      }
      const screenshotParts = screenshotPromise ? await screenshotPromise : [];
      return [...screenshotParts, ...treeParts];
    });
  }
  return withDeadline(signal, captureTimeoutMs, async (captureSignal) => {
    const screenshot = options.screenshot?.(captureSignal) ?? Promise.resolve([]);
    // An unsettled screen can leave a tree read in flight, which a
    // concurrent describe would reuse (physical iPhone).
    if (!settledResult.settled) await screenshot;
    const tree = options.tree?.(captureSignal) ?? Promise.resolve([]);
    return [...(await screenshot), ...(await tree)];
  });
}
