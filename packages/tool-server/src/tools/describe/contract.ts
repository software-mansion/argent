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
  // A Mac app read from outside its process: the AX subrole (`AXSearchField`,
  // `AXTabButton`) and the role description the app gives a custom control.
  subrole?: string;
  roleDescription?: string;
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
  // `value` is the text a text field holds, typed or set by the app, not the
  // placeholder of an empty field. A selector does not match the field by this
  // text, except a `type` step's `into`. Set by the iOS simulator flow adapter
  // only; the describe tool leaves it unset.
  typedValue?: boolean;
  // `label` is not the element's own: a clickable view with no label took the
  // text of the views inside it, as `describe` does. A `text` check, a
  // `next` pick and a `next`/`after` anchor take a match inside it over it.
  // Set by the Android flow adapter and
  // Chromium's runner read (an element with a state named by the text inside
  // it); the describe tool leaves it unset.
  borrowedLabel?: boolean;
  // An element only because it takes a tap: the view has no id, label of its
  // own, role a selector names or focus (an Android row, a wrapper that closes
  // the keyboard). Like `borrowedLabel`, and also in the pick of a selector
  // with no field of its own (`any: true`), it gives way to a match inside it.
  // Set by the Android flow adapter only; the describe tool leaves it unset.
  tapOnly?: boolean;
  // Android reports the element as hidden from the user (`visible-to-user` is
  // false): it is fully transparent, or behind another window such as the
  // keyboard. It stays in the tree with its frame, so `exists` holds and an
  // action can take it, but the `visible` and `hidden` conditions do not count
  // it as shown, and an action takes a shown match before it. Not set on a
  // control drawn outside a parent with no height or no width: Android
  // reports every such control hidden, so the mark does not tell if it is
  // shown. Set by the Android flow adapter only; the
  // describe tool leaves it unset.
  hidden?: boolean;
  clickable?: boolean;
  longClickable?: boolean;
  scrollable?: boolean;
  /** Range/adjustable control (e.g., HTML `<input type="range">`) whose track bounds matter. */
  adjustable?: boolean;
  // A scroll container's content window: `frame` less borders and scrollbars,
  // where the source measures it (Chromium). Its content is clipped to this.
  clipFrame?: DescribeFrame;
  // Where scroll containers cut the element, along each axis they cut it, and the
  // whole screen along the other: on Chromium the part of their window the clips
  // above them leave showing; in the other flow trees the part that shows of the
  // innermost scroller that cuts it along the axis (see `scrollCut`).
  clipBounds?: DescribeFrame;
  // Per axis a scroll container cuts the element along, where a scroll moves it
  // against that scroller: on Chromium a point hit-tested on screen, else the
  // window's center, which the other flow trees use too.
  clipAnchors?: { x?: DescribePoint; y?: DescribePoint };
  checkable?: boolean;
  checked?: boolean;
  disabled?: boolean;
  // With `disabled`: only `aria-disabled` makes it so, and a click still
  // reaches the control, so an e2e tap goes ahead. Set by the Chromium runner
  // read only; the describe tool leaves it unset.
  ariaDisabled?: boolean;
  password?: boolean;
  // Children dropped for falling fully outside an ancestor scroll's clip rect
  // — the agent should swipe before tapping.
  scrollHidden?: number;
  // An ancestor or the screen edge cuts the element (Android, iOS simulator):
  // `frame` is only the part on screen, so the agent should scroll before tapping it.
  clipped?: boolean;
  // Distinct on D-pad UIs: input focus vs. the visually highlighted item.
  focused?: boolean;
  selected?: boolean;
  // A Mac menu item that holds a submenu which the read left closed.
  hasMenu?: boolean;
  // A Mac app's stacking: 1 in a sheet, alert or popover, one more in each one
  // attached over it, highest in an open menu, absent in a window. Of a
  // selector's matches, the frontmost layer wins.
  layer?: number;
  // An element of the on-screen keyboard: a key, the prediction bar, a button
  // or field of the keyboard. An e2e action takes an app element before it, and
  // the e2e conditions do not see it. Set by the e2e runner's tree adapters only; the
  // describe tool leaves it unset.
  keyboard?: boolean;
  // An element of a notification banner over the app (iOS simulator). An e2e
  // action takes an app element before it, also when it matches more exactly;
  // the e2e conditions see it. Set by the e2e runner's tree adapters only.
  banner?: boolean;
  // A cut of the walk (a size limit) left out text that this element's flow
  // text holds: its `subtreeText` holds only what came before the cut. A cut
  // only inside a descendant with an id or a password does not count, since
  // the flow flatten keeps that text off this element. Set by the Chromium
  // walk and carried by the flow flatten to the leaf whose `subtreeText` it
  // gives.
  cutInside?: boolean;
  // A tap at the center of this element goes to an unrelated element, which
  // this names in the form of `coverName` (`ui-tree-match.ts`), or a fixed name
  // such as "the keyboard". The `visible` and `hidden` conditions do not count
  // the element as shown. Set by the e2e runner's tree sources only; the
  // describe tool leaves it unset.
  coveredBy?: string;
  // With `coveredBy`: the cover is a presentation of its own above the
  // element's (a sheet, a dialog, an alert, a popover, a menu, another window
  // of the app), which a scroll of the element's list cannot move. Not the
  // keyboard, and never on Chromium. Set by the e2e runner's tree sources only.
  coverWindow?: boolean;
  // The number `argent-macos-helper` gave the element of a Mac app driven from
  // outside its process. Only that helper process knows it.
  handle?: number;
  // The `handle` of the web page that an open menu belongs to. The menu itself is lifted
  // to the top of the tree.
  page?: number;
  // Where a scroller's content shows, for the end check of `scroll-to`
  // (`treeFingerprint`'s `positions`). No selector reads them and no tree text
  // prints them. Set by the e2e runner's tree sources only.
  // On an iOS scroller: the on-screen frames of content that has no leaf.
  contentFrames?: DescribeFrame[];
  // On an iOS scroller, the values of its scroll bars ("22%"); on a Mac scroll
  // area, those of its own scroll bars. On the Chromium flow root, the scroll
  // offsets of the page and of each scroller, the scroller's entries with its
  // frame on the screen (`x,y,w,h@left,top`).
  scrollPosition?: string;
  // On an Android scroller: the scroll actions it offers now. `forward` and
  // `backward` follow the content's order; the others are directions.
  canScroll?: ScrollAction[];
}

export const SCROLL_ACTIONS = ["forward", "backward", "up", "down", "left", "right"] as const;
export type ScrollAction = (typeof SCROLL_ACTIONS)[number];

export const describeNodeSchema: z.ZodType<DescribeNode> = z.lazy(() =>
  z
    .object({
      role: z.string().min(1),
      subrole: z.string().optional(),
      roleDescription: z.string().optional(),
      frame: describeFrameSchema,
      tapPoint: describePointSchema.optional(),
      children: z.array(describeNodeSchema),
      label: z.string().optional(),
      hint: z.string().optional(),
      identifier: z.string().optional(),
      value: z.string().optional(),
      subtreeText: z.string().optional(),
      typedValue: z.boolean().optional(),
      borrowedLabel: z.boolean().optional(),
      tapOnly: z.boolean().optional(),
      hidden: z.boolean().optional(),
      clickable: z.boolean().optional(),
      longClickable: z.boolean().optional(),
      scrollable: z.boolean().optional(),
      adjustable: z.boolean().optional(),
      clipFrame: describeFrameSchema.optional(),
      clipBounds: describeFrameSchema.optional(),
      clipAnchors: z
        .object({ x: describePointSchema.optional(), y: describePointSchema.optional() })
        .optional(),
      checkable: z.boolean().optional(),
      checked: z.boolean().optional(),
      disabled: z.boolean().optional(),
      ariaDisabled: z.boolean().optional(),
      password: z.boolean().optional(),
      scrollHidden: z.number().int().nonnegative().optional(),
      clipped: z.boolean().optional(),
      focused: z.boolean().optional(),
      selected: z.boolean().optional(),
      hasMenu: z.boolean().optional(),
      layer: z.number().int().nonnegative().optional(),
      keyboard: z.boolean().optional(),
      banner: z.boolean().optional(),
      cutInside: z.boolean().optional(),
      coveredBy: z.string().min(1).optional(),
      coverWindow: z.boolean().optional(),
      handle: z.number().optional(),
      page: z.number().optional(),
      contentFrames: z.array(describeFrameSchema).optional(),
      scrollPosition: z.string().optional(),
      canScroll: z.array(z.enum(SCROLL_ACTIONS)).optional(),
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
  | "macos-fallback"
  // A Mac app read from outside its process, as lean text: one line per element
  // with a ref the input tools take.
  | "macos-desktop";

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
  // The source cut its walk short (a node, depth or time cap): what it found is
  // real, but an element past the cut reads as absent. Set by the flow trees
  // of the iOS simulator, a physical iPhone (its node cap only), Android,
  // Chromium and Mac apps. The describe tool does not send it. On the iOS
  // simulator a cut of the app under a system alert is not in it: every
  // element of that app is covered.
  truncated?: boolean;
  // What may hide a selector's target from `tree`, for the wording of a miss,
  // and the region `scroll-to` swipes in under an app's dialog: never matched,
  // never quoted. Set by the Android flow tree (see `FlowCover`).
  cover?: FlowCover;
  // The foreground app the iOS simulator flow tree was read from, and the
  // orientation its frames are upright in, so that a settle can ask its
  // injected library whether it would drop a touch at a point of the tree.
  foregroundApp?: string;
  interfaceOrientation?: UiOrientation;
  // The iOS simulator flow tree would have asked the app's injected library
  // what covers its elements, and the library could not answer: the read has
  // the keyboard's covers only. A runner gate waits on it, then reports
  // `error`. The describe tool never sets it.
  hitCheckMissing?: HitCheckMissing;
}

/**
 * Why the hit test of an iOS simulator read had no answer from the app's library.
 * `no-service`: the native devtools service of this tool-server does not run
 * for the simulator. `not-connected`: it runs, and the app has not connected
 * (yet). `too-old`: the app's library has no hit test method (`error` is its
 * refusal). `no-answer`: the app is connected, and the call failed or timed
 * out; the next read asks again.
 */
export interface HitCheckMissing {
  cause: "no-service" | "not-connected" | "too-old" | "no-answer";
  bundleId: string;
  error?: string;
}

/**
 * Why elements below a cover are not in a flow tree.
 *
 * `window` (Android): Android leaves the app's window out of the tree while
 * one of these windows is on top. The topmost application window, when it is
 * a system dialog or sheet (`system`, the test `alertVisible` uses) or a
 * window that starts below the top. `scrolls`: that window of the app holds a
 * view that scrolls on the screen, so the target may be further down its list.
 * Absent otherwise, and while apps show side by side.
 */
export type FlowCover =
  | { kind: "window"; system: true; package: string }
  | { kind: "window"; system: false; package: string; scrolls: boolean; frame?: DescribeFrame };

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
