import type { DescribeFrame } from "../describe/contract";
import type { UiTree, UiTreeNode } from "../ui-tree/index";
import {
  isSystemDialogWindow,
  TYPE_APPLICATION,
  TYPE_SYSTEM,
  type AndroidScreen,
  type AndroidWindow,
} from "../ui-tree/android";
import { FULL_SCREEN, intersect } from "../ui-tree/ios";
import { InvalidToolInputError } from "../../utils/capability";

export interface AlertButton {
  label: string;
  identifier?: string;
  frame: DescribeFrame;
  disabled?: boolean;
  key?: "back";
}

export interface FoundAlert {
  title?: string;
  message?: string;
  buttons: AlertButton[];
  source: "system" | "app";
  /** Closes the dialog without pressing any of its buttons. */
  cancel?: AlertButton;
  /** A popover that a tap outside it closes, where the keyboard leaves no point above or below it to tap. */
  coveredOutside?: true;
}

export type AlertAction = "accept" | "dismiss";

const IOS_SYSTEM_APP = "com.apple.springboard";

// Safari draws a web page's alert(), confirm(), and prompt() in this view, not in an Alert.
const SAFARI_DIALOG_ID = "SFDialogView";

// The region around a popover that dismisses it, and scroll bars: neither is dialog text.
const DISMISS_REGION_ID = "PopoverDismissRegion";
const SCROLL_BAR_ROLE = "AXAdjustable";

// An alert or a popover sits a few levels under its window, far above the app's content.
const DIALOG_MAX_DEPTH = 5;
const SCREEN_EDGE = 0.015;

// Keeps a tap outside a popover off the status bar and the home indicator.
const OUTSIDE_TAP_MIN_Y = 0.12;
const OUTSIDE_TAP_MAX_Y = 0.88;
// Keeps it off the edge of the keyboard: where the popover meets the keyboard, a tap between them hits either.
const OUTSIDE_TAP_KEYBOARD_GAP = 0.01;

const BAR_TYPES = new Set(["NavigationBar", "TabBar"]);

function readable(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed ? trimmed : undefined;
}

function visibleFrame(node: UiTreeNode): DescribeFrame | undefined {
  if (node.hidden || !node.frame || node.frame.width <= 0 || node.frame.height <= 0) {
    return undefined;
  }
  return node.frame;
}

function isButton(node: UiTreeNode): boolean {
  return node.role === "AXButton" || node.role === "Button";
}

function collect(nodes: UiTreeNode[]): { buttons: AlertButton[]; texts: string[] } {
  const buttons: AlertButton[] = [];
  const texts: string[] = [];
  const walk = (node: UiTreeNode): void => {
    if (node.covered || node.role === SCROLL_BAR_ROLE || node.identifier === DISMISS_REGION_ID) {
      return;
    }
    const frame = visibleFrame(node);
    const label = readable(node.label);
    if (isButton(node)) {
      if (frame && label) {
        buttons.push({
          label,
          frame,
          ...(node.identifier ? { identifier: node.identifier } : {}),
          ...(node.disabled ? { disabled: true } : {}),
        });
      }
      return;
    }
    const text = node.editable ? undefined : (label ?? readable(node.value));
    if (frame && text && node.children.length === 0 && !texts.includes(text)) texts.push(text);
    for (const child of node.children) walk(child);
  };
  for (const node of nodes) walk(node);
  return { buttons, texts };
}

function readAlert(nodes: UiTreeNode[], source: FoundAlert["source"]): FoundAlert {
  const { buttons, texts } = collect(nodes);
  const [title, message] = texts;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
    buttons,
    source,
  };
}

function toAlert(nodes: UiTreeNode[], source: FoundAlert["source"]): FoundAlert | undefined {
  const alert = readAlert(nodes, source);
  return alert.buttons.length > 0 ? alert : undefined;
}

function findNode(nodes: UiTreeNode[], test: (n: UiTreeNode) => boolean): UiTreeNode | undefined {
  for (const node of nodes) {
    if (node.covered) continue;
    if (test(node)) return node;
    const below = findNode(node.children, test);
    if (below) return below;
  }
  return undefined;
}

function dialogShaped(frame: DescribeFrame | undefined): boolean {
  return (
    !!frame && frame.width > 0 && frame.x >= SCREEN_EDGE && frame.x + frame.width <= 1 - SCREEN_EDGE
  );
}

interface Dialog {
  node: UiTreeNode;
  popover?: UiTreeNode;
}

function isButtonGroup(node: UiTreeNode): boolean {
  return node.type === "Group" && !!findNode([node], isButton);
}

function isAlertGroup(node: UiTreeNode): boolean {
  return isButtonGroup(node) && dialogShaped(node.frame);
}

function findShallow(node: UiTreeNode, depth: number): Dialog | undefined {
  if (node.covered || depth > DIALOG_MAX_DEPTH) return undefined;
  if (node.type === "Popover") {
    const alert = findNode([node], isButtonGroup);
    return alert && { node: alert, popover: node };
  }
  if (isAlertGroup(node)) return { node };
  for (const child of [...node.children].reverse()) {
    const found = findShallow(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function findDialog(root: UiTreeNode): Dialog | undefined {
  const typed = findNode(
    [root],
    (node) => node.type === "Alert" || node.identifier === SAFARI_DIALOG_ID
  );
  return typed ? { node: typed } : findShallow(root, 0);
}

function barFrames(node: UiTreeNode): DescribeFrame[] {
  const own = node.frame && BAR_TYPES.has(node.type ?? "") ? [node.frame] : [];
  return [...own, ...node.children.flatMap(barFrames)];
}

function spans(frame: DescribeFrame, y: number): boolean {
  return y >= frame.y && y <= frame.y + frame.height;
}

function holdsScreen(frame: DescribeFrame): boolean {
  return frame.x <= 0 && frame.y <= 0 && frame.x + frame.width >= 1 && frame.y + frame.height >= 1;
}

/**
 * The top edge of what the app draws in the windows in front of the popover's
 * window: the keyboard, with its predictions bar and the app's input accessory,
 * docked at the bottom. A tap there or below lands on them, not on the region
 * that closes the popover. Their windows and some containers hold the whole
 * screen and draw nothing of their own. A frame counts only within its
 * ancestors' frames: a container in the predictions bar reaches far above the
 * bar. 1 when nothing is in front.
 */
function frontTop(root: UiTreeNode, popover: UiTreeNode): number {
  const own = root.children.findIndex((window) => findNode([window], (node) => node === popover));
  if (own < 0) return 1;
  let top = 1;
  const walk = (node: UiTreeNode, clip: DescribeFrame): void => {
    const frame = visibleFrame(node);
    const shown = frame ? intersect(frame, clip) : clip;
    if (!shown) return;
    if (frame && !holdsScreen(shown)) top = Math.min(top, shown.y);
    for (const child of node.children) walk(child, shown);
  };
  for (const window of root.children.slice(own + 1)) walk(window, FULL_SCREEN);
  return top;
}

function outsideTap(
  root: UiTreeNode,
  popover: UiTreeNode
): Pick<FoundAlert, "cancel" | "coveredOutside"> {
  const frame = popover.frame;
  if (!frame || !findNode([root], (node) => node.identifier === DISMISS_REGION_ID)) return {};
  const front = frontTop(root, popover);
  const bottom = frame.y + frame.height;
  const above = frame.y / 2;
  const below = (bottom + front) / 2;
  const bars = barFrames(root);
  const y = (frame.y >= front - bottom ? [above, below] : [below, above])
    .map((middle) => Math.min(OUTSIDE_TAP_MAX_Y, Math.max(OUTSIDE_TAP_MIN_Y, middle)))
    .find(
      (y) =>
        y <= front - OUTSIDE_TAP_KEYBOARD_GAP &&
        !spans(frame, y) &&
        !bars.some((bar) => spans(bar, y))
    );
  // With nothing in front, the popover itself or the bars take both points: no
  // keyboard to blame, so dismiss falls back to the buttons as for any dialog.
  if (y === undefined) return front < 1 ? { coveredOutside: true } : {};
  return { cancel: { label: "outside the popover", frame: { x: 0.5, y, width: 0, height: 0 } } };
}

/** The subtrees after the last covered node: what the accessibility service found covering the app. */
function afterLastCovered(roots: UiTreeNode[]): UiTreeNode[] {
  let after: UiTreeNode[] = [];
  let seenCovered = false;
  const walk = (node: UiTreeNode): void => {
    if (node.covered) {
      seenCovered = true;
      after = [];
      return;
    }
    if (seenCovered) {
      after.push(node);
      return;
    }
    for (const child of node.children) walk(child);
  };
  for (const root of roots) walk(root);
  return after;
}

function sourceOf(root: UiTreeNode): FoundAlert["source"] {
  return root.bundleId === IOS_SYSTEM_APP ? "system" : "app";
}

function dialogIn(root: UiTreeNode): FoundAlert | undefined {
  const dialog = findDialog(root);
  const alert = dialog && toAlert([dialog.node], sourceOf(root));
  if (!dialog || !alert) return undefined;
  return dialog.popover ? { ...alert, ...outsideTap(root, dialog.popover) } : alert;
}

/**
 * The dialog on an iOS simulator: an alert or a permission prompt a few levels
 * under a window or in a popover, Safari's web page dialog, or a dialog-shaped
 * view that the accessibility service reports covering the app. The system
 * app's root holds system dialogs.
 */
export function findIosAlert(tree: UiTree): FoundAlert | undefined {
  if (tree.alertVisible) {
    const system = tree.roots.find((root) => root.bundleId === IOS_SYSTEM_APP && !root.covered);
    const alert = system && toAlert(system.children, "system");
    if (alert) return alert;
  }
  const roots = tree.roots.filter((root) => !root.covered);
  for (const root of roots) {
    const alert = dialogIn(root);
    if (alert) return alert;
  }
  for (const root of roots) {
    const covering = afterLastCovered([root]).filter(
      (node) => node.type !== "Popover" && dialogShaped(node.frame) && floats(node.frame)
    );
    const alert = toAlert(covering, sourceOf(root));
    if (alert) return alert;
  }
  return undefined;
}

const ANDROID_DIALOG_IDS = new Set([
  "android:id/button1",
  "android:id/button2",
  "android:id/button3",
  "android:id/alertTitle",
]);

const ANDROID_DIALOG_PANEL_ID = /:id\/(alertTitle|select_dialog_listview)$/;
const ANDROID_LIST_ID = /:id\/select_dialog_listview$/;
const ANDROID_PROGRESS_ID = "android:id/progress";

const ANDROID_BACK_KEY: AlertButton = {
  label: "back",
  key: "back",
  frame: { x: 0, y: 0, width: 0, height: 0 },
};

function holdsId(node: UiTreeNode, test: (id: string) => boolean): boolean {
  return Boolean(findNode([node], (n) => n.identifier !== undefined && test(n.identifier)));
}

function isDialogId(id: string): boolean {
  return ANDROID_DIALOG_IDS.has(id) || /:id\/permission_(allow|deny)/.test(id);
}

function isButtonlessDialogId(id: string): boolean {
  return id === ANDROID_PROGRESS_ID || ANDROID_DIALOG_PANEL_ID.test(id);
}

/** An app's own dialog ids can name views of a full-screen activity, so they count only in an inset window. */
function holdsPanelId(root: UiTreeNode): boolean {
  const frame = root.frame;
  const inset = !!frame && (frame.x > 0 || frame.x + frame.width < 1);
  return inset && holdsId(root, (id) => ANDROID_DIALOG_PANEL_ID.test(id));
}

const ANDROID_SYSTEM_UI = "com.android.systemui";
const ANDROID_CONTENT_ID = "android:id/content";

/** SystemUI opens a dialog from a Quick Settings tile in a full-screen window, with the dialog inset inside it. */
function holdsSystemUiDialog(root: UiTreeNode): boolean {
  if (root.bundleId !== ANDROID_SYSTEM_UI) return false;
  const content = findNode([root], (n) => n.identifier === ANDROID_CONTENT_ID);
  return dialogShaped(content?.frame);
}

function isSystemDialogRoot(bundleId: string, root: UiTreeNode): boolean {
  return isSystemDialogWindow(bundleId, root.frame) || holdsSystemUiDialog(root);
}

/** A window that floats in the middle of the screen: it neither starts at the top nor ends at the bottom. */
function floats(frame: DescribeFrame | undefined): boolean {
  return !!frame && frame.y > 0.1 && frame.y + frame.height < 0.9;
}

/**
 * A dialog takes input focus; the volume panel, a floating player, or a popup does not.
 * A system window counts only when the helper reports its focus, as older helpers do not.
 */
function takesFocus(window: AndroidWindow | undefined): boolean {
  return window?.type === TYPE_SYSTEM ? window.focused === true : window?.focused !== false;
}

function isSystemDialog(root: UiTreeNode, window: AndroidWindow | undefined): boolean {
  const bundleId = root.bundleId;
  if (!bundleId) return false;
  switch (window?.type) {
    case undefined:
    case TYPE_APPLICATION:
      return isSystemDialogRoot(bundleId, root);
    case TYPE_SYSTEM:
      return bundleId === "android" || (takesFocus(window) && isSystemDialogRoot(bundleId, root));
    default:
      return false;
  }
}

/** An app or system window that the helper does not report unfocused: not a keyboard or an overlay. */
function mayHoldDialog(window: AndroidWindow | undefined): boolean {
  switch (window?.type) {
    case undefined:
    case TYPE_APPLICATION:
      return true;
    case TYPE_SYSTEM:
      return window.focused !== false;
    default:
      return false;
  }
}

function floatingDialog(root: UiTreeNode, window: AndroidWindow | undefined): boolean {
  return floats(root.frame) && takesFocus(window);
}

/**
 * The dialog on Android: the topmost window that is a system dialog, holds the
 * ids of an AlertDialog or a permission prompt, or floats mid-screen with input
 * focus and a button, or a list or progress dialog without buttons. Back dismisses
 * all but the floating windows without dialog ids. Roots are in z-order, topmost first.
 */
export function findAndroidAlert({ tree, windows }: AndroidScreen): FoundAlert | undefined {
  for (const [i, root] of tree.roots.entries()) {
    if (root.covered) continue;
    const window = windows[i];
    const system = isSystemDialog(root, window);
    if (!system && !mayHoldDialog(window)) continue;
    const dialog = system || holdsId(root, isDialogId) || holdsPanelId(root);
    if (!dialog && !floatingDialog(root, window)) continue;
    const source = system ? "system" : "app";
    const alert = withAndroidTexts(readAlert([root], source), root);
    if (alert.buttons.length > 0) {
      const buttons = [...listChoices(root, { checkable: false }), ...alert.buttons];
      return dialog ? { ...alert, buttons, cancel: ANDROID_BACK_KEY } : { ...alert, buttons };
    }
    if (holdsId(root, isButtonlessDialogId)) return buttonlessDialog(root, source);
  }
  return undefined;
}

const ANDROID_TITLE_ID = /:id\/(alertTitle|permission_message)$/;
const ANDROID_MESSAGE_ID = "android:id/message";

function labelOf(root: UiTreeNode, test: (id: string) => boolean): string | undefined {
  const node = findNode([root], (n) => n.identifier !== undefined && test(n.identifier));
  return node && readable(node.label);
}

/** A row of a single-choice or multi-choice list: it holds a radio button or a check box. */
function isCheckable(row: UiTreeNode): boolean {
  return Boolean(findNode([row], (n) => n.checked !== undefined));
}

/**
 * The rows of a list dialog. Tapping a row of a setItems list answers the
 * dialog, as an iOS action sheet's buttons do, so the rows count as its buttons.
 * With `checkable: false`, the rows of a single-choice or multi-choice list are
 * left out: in a dialog with buttons they are form state, and a button answers.
 */
function listChoices(root: UiTreeNode, { checkable }: { checkable: boolean }): AlertButton[] {
  const list = findNode(
    [root],
    (n) => n.identifier !== undefined && ANDROID_LIST_ID.test(n.identifier)
  );
  return (list?.children ?? []).flatMap((row) => {
    // A row that is already a Button was collected into `alert.buttons`.
    if (row.covered || isButton(row)) return [];
    const frame = visibleFrame(row);
    const label = readable(row.label) ?? collect([row]).texts[0];
    if (!frame || !label || (!checkable && isCheckable(row))) return [];
    return [{ label, frame, ...(row.disabled ? { disabled: true } : {}) }];
  });
}

/** Only the texts with dialog ids: the other texts are list choices or a changing percentage. */
function buttonlessDialog(root: UiTreeNode, source: FoundAlert["source"]): FoundAlert {
  const texts = [
    labelOf(root, (id) => ANDROID_TITLE_ID.test(id)),
    labelOf(root, (id) => id === ANDROID_MESSAGE_ID),
  ].filter((text) => text !== undefined);
  const [title, message] = texts;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
    buttons: listChoices(root, { checkable: true }),
    source,
    cancel: ANDROID_BACK_KEY,
  };
}

/**
 * The title and message from their ids, when the dialog has them: a permission
 * prompt's other texts are its options, such as "Precise" and "Approximate".
 */
function withAndroidTexts(alert: FoundAlert, root: UiTreeNode): FoundAlert {
  const title = labelOf(root, (id) => ANDROID_TITLE_ID.test(id));
  if (title === undefined) return alert;
  const message = labelOf(root, (id) => id === ANDROID_MESSAGE_ID);
  return {
    title,
    ...(message !== undefined ? { message } : {}),
    buttons: alert.buttons,
    source: alert.source,
  };
}

function normalize(text: string): string {
  return text.replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
}

// Most preferred first. Accept keeps a permission for as long as the prompt
// offers without asking again; dismiss denies without opening settings.
const PREFERRED: Record<AlertAction, { ids: RegExp[]; labels: string[] }> = {
  accept: {
    ids: [
      /:id\/permission_allow_foreground_only_button$/,
      /:id\/permission_allow_button$/,
      /:id\/permission_allow_all_button$/,
    ],
    labels: [
      "allow while using app",
      "while using the app",
      "allow full access",
      "allow",
      "ok",
      "continue",
      "yes",
      "accept",
      "open",
      "allow once",
      "only this time",
    ],
  },
  dismiss: {
    ids: [
      /:id\/permission_deny_button$/,
      /:id\/permission_deny_and_dont_ask_again_button$/,
      /^android:id\/aerr_wait$/,
    ],
    labels: [
      "don't allow",
      "deny",
      "cancel",
      "not now",
      "no",
      "close",
      "dismiss",
      "later",
      "ask app not to track",
    ],
  },
};

const ACKNOWLEDGE_LABELS = ["ok", "okay", "got it", "done"];

const ANDROID_POSITIVE_ID = "android:id/button1";

const DECLINE_LABELS = new Set([
  ...PREFERRED.dismiss.labels,
  "no thanks",
  "no, thanks",
  "decline",
  "skip",
  "keep",
  "keep editing",
  "stay",
]);

function buttonList(alert: FoundAlert): string {
  return alert.buttons.length > 0 ? alert.buttons.map((b) => `"${b.label}"`).join(", ") : "none";
}

function assertEnabled(button: AlertButton): AlertButton {
  if (button.disabled) {
    throw new InvalidToolInputError(`"${button.label}" is disabled, so nothing was pressed.`);
  }
  return button;
}

function tapsOutsidePopover(alert: FoundAlert): boolean {
  return (
    alert.coveredOutside === true || (alert.cancel !== undefined && alert.cancel.key === undefined)
  );
}

function onlyButton(alert: FoundAlert, action: AlertAction): AlertButton | undefined {
  const [only] = alert.buttons;
  if (!only || alert.buttons.length > 1) return undefined;
  if (action === "accept") return only;
  return !tapsOutsidePopover(alert) && ACKNOWLEDGE_LABELS.includes(normalize(only.label))
    ? only
    : undefined;
}

function androidPositive(alert: FoundAlert): AlertButton | undefined {
  const button = alert.buttons.find((b) => b.identifier === ANDROID_POSITIVE_ID);
  return button && !DECLINE_LABELS.has(normalize(button.label)) ? button : undefined;
}

export function pickButton(alert: FoundAlert, action: AlertAction): AlertButton {
  const only = onlyButton(alert, action);
  if (only) return assertEnabled(only);
  const { ids, labels } = PREFERRED[action];
  for (const id of ids) {
    const match = alert.buttons.find((b) => b.identifier !== undefined && id.test(b.identifier));
    if (match) return assertEnabled(match);
  }
  for (const label of labels) {
    const match = alert.buttons.find((b) => normalize(b.label) === label);
    if (match) return assertEnabled(match);
  }
  const positive = action === "accept" ? androidPositive(alert) : undefined;
  if (positive) return assertEnabled(positive);
  if (action === "dismiss" && alert.cancel) return alert.cancel;
  if (action === "dismiss" && alert.coveredOutside) {
    throw new InvalidToolInputError(
      `Nothing was tapped: the keyboard and the bars leave no point above or below the popover to tap. Hide the keyboard and call alert again, or use action "press" with one of the buttons: ${buttonList(alert)}.`
    );
  }
  const next = alert.buttons.length > 0 ? ' Use action "press" with one of them.' : "";
  throw new InvalidToolInputError(
    `No button of the alert reads as "${action}". Buttons: ${buttonList(alert)}.${next}`
  );
}

export function findButtonByLabel(alert: FoundAlert, name: string): AlertButton {
  const wanted = normalize(name);
  const match = alert.buttons.filter((b) => normalize(b.label) === wanted || b.identifier === name);
  if (match.length === 1) return assertEnabled(match[0]!);
  const reason = match.length === 0 ? "has no button" : "has more than one button";
  throw new InvalidToolInputError(`The alert ${reason} "${name}". Buttons: ${buttonList(alert)}.`);
}
