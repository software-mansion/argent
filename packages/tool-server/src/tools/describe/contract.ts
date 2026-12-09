import { z } from "zod";

const describeFrameSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  width: z.number().finite().min(0).max(1),
  height: z.number().finite().min(0).max(1),
});

export type DescribeFrame = z.infer<typeof describeFrameSchema>;

const describePointSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});

type DescribePoint = z.infer<typeof describePointSchema>;

export interface DescribeNode {
  role: string;
  frame: DescribeFrame;
  // Where to tap when it is not the center of `frame`: an iOS simulator toggle
  // whose switch is only part of its frame.
  tapPoint?: DescribePoint;
  children: DescribeNode[];
  label?: string;
  // The element's VoiceOver hint (iOS simulator). Not the same thing as the
  // result-level `hint` on DescribeTreeData, which is a note about the read.
  hint?: string;
  identifier?: string;
  value?: string;
  // Descendant text hoisted onto container leaves by the flow adapters'
  // flatten (`flow-tree-flatten`): the flat shape drops the child that renders
  // the text, so a flow `text` condition reads this for a testID container.
  // The describe tool leaves it unset; the tree the await tools judge on a Mac
  // app carries the flow tree's value.
  subtreeText?: string;
  clickable?: boolean;
  longClickable?: boolean;
  scrollable?: boolean;
  /** Range/adjustable control (e.g., HTML `<input type="range">`) whose track bounds matter. */
  adjustable?: boolean;
  // A scroll container's content window: `frame` less borders and scrollbars,
  // where the source measures it (Chromium). Its content is clipped to this.
  clipFrame?: DescribeFrame;
  // Where scroll containers cut the element by more than a pixel (Chromium): the
  // part of their window the clips above them leave showing, along each axis they
  // cut it, and the whole screen along the other.
  clipBounds?: DescribeFrame;
  // Per axis a scroll container cuts the element along, where a wheel scrolls it
  // against that scroller: a point hit-tested on screen, else the window's centre.
  clipAnchors?: { x?: DescribePoint; y?: DescribePoint };
  // The screen edge cuts the element (iOS simulator): `frame` is only the part
  // on screen, so the agent should scroll before tapping it.
  screenClipped?: boolean;
  checkable?: boolean;
  checked?: boolean;
  disabled?: boolean;
  password?: boolean;
  // Children dropped for falling fully outside an ancestor scroll's clip rect
  // — the agent should swipe before tapping.
  scrollHidden?: number;
  // An ancestor or the screen cuts the element (Android): `frame` is only the
  // part on screen, so the agent should scroll before tapping it.
  clipped?: boolean;
  // Distinct on D-pad UIs: input focus vs. the visually highlighted item.
  focused?: boolean;
  selected?: boolean;
  // A Mac app's stacking: 1 in a sheet, alert or popover, one more in each one
  // attached over it, highest in an open menu, absent in a window. Of a
  // selector's matches, the frontmost layer wins.
  layer?: number;
}

export const describeNodeSchema: z.ZodType<DescribeNode> = z.lazy(() =>
  z
    .object({
      role: z.string().min(1),
      frame: describeFrameSchema,
      tapPoint: describePointSchema.optional(),
      children: z.array(describeNodeSchema),
      label: z.string().optional(),
      hint: z.string().optional(),
      identifier: z.string().optional(),
      value: z.string().optional(),
      subtreeText: z.string().optional(),
      clickable: z.boolean().optional(),
      longClickable: z.boolean().optional(),
      scrollable: z.boolean().optional(),
      adjustable: z.boolean().optional(),
      clipFrame: describeFrameSchema.optional(),
      clipBounds: describeFrameSchema.optional(),
      clipAnchors: z
        .object({ x: describePointSchema.optional(), y: describePointSchema.optional() })
        .optional(),
      screenClipped: z.boolean().optional(),
      checkable: z.boolean().optional(),
      checked: z.boolean().optional(),
      disabled: z.boolean().optional(),
      password: z.boolean().optional(),
      scrollHidden: z.number().int().nonnegative().optional(),
      clipped: z.boolean().optional(),
      focused: z.boolean().optional(),
      selected: z.boolean().optional(),
      layer: z.number().int().nonnegative().optional(),
    })
    .passthrough()
);

// Where the tree came from. "ax-service" / "native-devtools": iOS.
// "uiautomator" / "android-devtools": Android; with "+cdp", a Chrome tab's page
// came from the DOM walk over Chrome DevTools. "cdp-dom": the Chromium DOM walk
// over Chrome DevTools Protocol. "vega-automation": the Vega on-device
// automation toolkit. "harmony-uitest": the HarmonyOS device's own `uitest
// dumpLayout`. "tv-focus": the focus-driven view for a TV target (Apple TV /
// Android TV), which reports focused / focusable elements rather than a
// tap-oriented tree.
export type DescribeSource =
  | "ax-service"
  | "native-devtools"
  | "uiautomator"
  | "android-devtools"
  | "uiautomator+cdp"
  | "android-devtools+cdp"
  | "cdp-dom"
  | "vega-automation"
  | "harmony-uitest"
  | "tv-focus"
  // Physical iOS: the XCUITest runner accessibility snapshot.
  | "xcuitest-runner"
  // A native Mac app: the in-app library's tree, and the one it reads while the
  // Mac is locked.
  | "macos-devtools"
  | "macos-fallback";

// Adapter-internal: `tree` is rendered by `format-tree.ts` and then dropped —
// callers get `DescribeResult` below, i.e. only the rendered text.
export interface DescribeTreeData {
  tree: DescribeNode;
  source: DescribeSource;
  /** Frontmost app bundle id when known (used to identify web-backed iOS apps like Safari). */
  bundleId?: string;
  should_restart?: boolean;
  // "degraded" means boot-state on the simulator path and a truncated snapshot on the device path.
  // Each path writes this hint once.
  hint?: string;
  // Possibly not the live screen (a suspended HarmonyOS panel); `hint` says why.
  stale?: boolean;
  // Part of the screen was not read (e.g. system dialogs outside the iOS app),
  // so an element's absence proves nothing; `hint` says why.
  partial?: boolean;
  // Apple TV: the focused element is one the screen has left, as while the
  // keyboard opens or closes. The cursor has not landed on this screen yet.
  cursorNotLanded?: boolean;
  // Size the frames were normalized against, in the source's native units
  // (Android px, iOS pt), so only the aspect ratio compares across sources —
  // which is what the rotate directive's circle geometry reads it for. Set
  // only by the flow tree adapters that know it.
  screen?: { width: number; height: number };
  // `tree` as a result may quote it, node for node, from the iOS simulator
  // adapter once a secret was typed on the device: the text of each text input
  // withheld, each typed value in a label named by its placeholder (see
  // `utils/typed-secrets`). Checks read `tree`; only a quote reads this.
  quotableTree?: DescribeNode;
}

/** Interface orientation as UIKit names it, relative to the portrait-native screen. */
export type UiOrientation = "portrait" | "landscapeLeft" | "landscapeRight" | "portraitUpsideDown";

const UI_ORIENTATIONS: readonly UiOrientation[] = [
  "portrait",
  "portraitUpsideDown",
  "landscapeLeft",
  "landscapeRight",
];

export function asUiOrientation(v: unknown): UiOrientation | undefined {
  return typeof v === "string" && (UI_ORIENTATIONS as readonly string[]).includes(v)
    ? (v as UiOrientation)
    : undefined;
}

export interface DescribeResult {
  description: string;
  source: DescribeSource;
  bundleId?: string;
  should_restart?: boolean;
  hint?: string;
  partial?: boolean;
  stale?: boolean;
}

export function parseDescribeResult(input: unknown): DescribeNode {
  return describeNodeSchema.parse(input);
}

export function getDescribeTapPoint(frame: DescribeFrame): { x: number; y: number } {
  return {
    x: frame.x + frame.width / 2,
    y: frame.y + frame.height / 2,
  };
}
