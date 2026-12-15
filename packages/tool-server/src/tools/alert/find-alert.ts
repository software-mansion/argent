import type { DescribeFrame } from "../describe/contract";
import type { UiTree, UiTreeNode } from "../ui-tree/index";
import { isSystemDialogWindow } from "../ui-tree/android";
import { InvalidToolInputError } from "../../utils/capability";

export interface AlertButton {
  label: string;
  identifier?: string;
  frame: DescribeFrame;
}

export interface FoundAlert {
  title?: string;
  message?: string;
  buttons: AlertButton[];
  source: "system" | "app";
}

export type AlertAction = "accept" | "dismiss";

const IOS_SYSTEM_APP = "com.apple.springboard";

// Safari draws a web page's alert(), confirm(), and prompt() in this view, not in an Alert.
const SAFARI_DIALOG_ID = "SFDialogView";

// The region around a popover that dismisses it, and scroll bars: neither is dialog text.
const DISMISS_REGION_ID = "PopoverDismissRegion";
const SCROLL_BAR_ROLE = "AXAdjustable";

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

/** Buttons and texts of a dialog, in reading order. Covered nodes belong to what the dialog covers. */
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
        buttons.push({ label, frame, ...(node.identifier ? { identifier: node.identifier } : {}) });
      }
      return;
    }
    const text = label ?? readable(node.value);
    if (frame && text && node.children.length === 0 && !texts.includes(text)) texts.push(text);
    for (const child of node.children) walk(child);
  };
  for (const node of nodes) walk(node);
  return { buttons, texts };
}

function toAlert(nodes: UiTreeNode[], source: FoundAlert["source"]): FoundAlert | undefined {
  const { buttons, texts } = collect(nodes);
  if (buttons.length === 0) return undefined;
  const [title, message] = texts;
  return {
    ...(title !== undefined ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
    buttons,
    source,
  };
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

/**
 * The dialog on an iOS simulator: under a system alert the system app's root
 * holds it; an app alert is an element of type Alert, Safari's web page dialog,
 * or what the accessibility service reports covering the app.
 */
export function findIosAlert(tree: UiTree): FoundAlert | undefined {
  if (tree.alertVisible) {
    const system = tree.roots.find((root) => root.bundleId === IOS_SYSTEM_APP && !root.covered);
    const alert = system && toAlert(system.children, "system");
    if (alert) return alert;
  }
  const typed = findNode(
    tree.roots,
    (node) => node.type === "Alert" || node.identifier === SAFARI_DIALOG_ID
  );
  if (typed) return toAlert([typed], "app");
  return toAlert(afterLastCovered(tree.roots), "app");
}

const ANDROID_DIALOG_IDS = new Set([
  "android:id/button1",
  "android:id/button2",
  "android:id/button3",
  "android:id/alertTitle",
]);

function holdsDialogId(node: UiTreeNode): boolean {
  return Boolean(findNode([node], (n) => n.identifier !== undefined && isDialogId(n.identifier)));
}

function isDialogId(id: string): boolean {
  return ANDROID_DIALOG_IDS.has(id) || /:id\/permission_(allow|deny)/.test(id);
}

/** A window that floats in the middle of the screen: it neither starts at the top nor ends at the bottom. */
function floats(frame: DescribeFrame | undefined): boolean {
  return !!frame && frame.y > 0.1 && frame.y + frame.height < 0.9;
}

/**
 * The dialog on Android: the topmost window that is a system dialog, holds the
 * ids of an AlertDialog or a permission prompt, or floats mid-screen with a button.
 * Roots are in z-order, topmost first.
 */
export function findAndroidAlert(tree: UiTree): FoundAlert | undefined {
  for (const root of tree.roots) {
    if (root.covered) continue;
    const system = !!root.bundleId && isSystemDialogWindow(root.bundleId, root.frame);
    if (!system && !holdsDialogId(root) && !floats(root.frame)) continue;
    const alert = toAlert([root], system ? "system" : "app");
    if (alert) return withAndroidTexts(alert, root);
  }
  return undefined;
}

const ANDROID_TITLE_ID = /^android:id\/alertTitle$|:id\/permission_message$/;
const ANDROID_MESSAGE_ID = "android:id/message";

function labelOf(root: UiTreeNode, test: (id: string) => boolean): string | undefined {
  const node = findNode([root], (n) => n.identifier !== undefined && test(n.identifier));
  return node && readable(node.label);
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
      /^android:id\/button1$/,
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
      /^android:id\/button2$/,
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

function buttonList(alert: FoundAlert): string {
  return alert.buttons.map((b) => `"${b.label}"`).join(", ");
}

export function pickButton(alert: FoundAlert, action: AlertAction): AlertButton {
  if (alert.buttons.length === 1) return alert.buttons[0]!;
  const { ids, labels } = PREFERRED[action];
  for (const id of ids) {
    const match = alert.buttons.find((b) => b.identifier !== undefined && id.test(b.identifier));
    if (match) return match;
  }
  for (const label of labels) {
    const match = alert.buttons.find((b) => normalize(b.label) === label);
    if (match) return match;
  }
  throw new InvalidToolInputError(
    `No button of the alert reads as "${action}". Buttons: ${buttonList(alert)}. ` +
      `Use action "press" with one of them.`
  );
}

export function findButtonByLabel(alert: FoundAlert, name: string): AlertButton {
  const wanted = normalize(name);
  const match = alert.buttons.filter((b) => normalize(b.label) === wanted || b.identifier === name);
  if (match.length === 1) return match[0]!;
  const reason = match.length === 0 ? "has no button" : "has more than one button";
  throw new InvalidToolInputError(`The alert ${reason} "${name}". Buttons: ${buttonList(alert)}.`);
}
