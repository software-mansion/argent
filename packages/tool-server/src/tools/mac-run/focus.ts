import { setTimeout as sleep } from "node:timers/promises";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { LeanNode } from "../describe/platforms/macos-desktop-lean";
import type { MacApp } from "./screen";

/** What has the keyboard focus, also when it is in no window that accessibility tells of. */

export const lostFocus = (err: unknown) =>
  getFailureSignal(err)?.error_code === FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED;

export const FINDER = "com.apple.finder";

export interface TextSelection {
  start: number;
  /** 0 for an insertion point. */
  length: number;
}

export interface TextFocus {
  takesText?: boolean;
  empty?: boolean | null;
  /** All the text of the field is selected, so that typing replaces it. */
  allSelected?: boolean | null;
  /** The start of the text, and null for a secret one. */
  value?: string | null;
  /** All the text, when it was asked for. Null for a secret and for a very long one. */
  text?: string | null;
  selection?: TextSelection | null;
  label?: string | null;
  /** The field shows dots for its text. */
  secure?: boolean;
  identifier?: string | null;
  /** The accessibility role of the element that has the focus. */
  role?: string | null;
  /** How a date field of an app shows a day, such as "d/M/y". Null when nothing tells. */
  dateFormat?: string | null;
  /** A number of the element that has the focus. */
  element?: number | null;
  /** The app did not answer in time. */
  busy?: boolean;
  /** Whether the helper checks the focus again right before a key. An older one ignores that without a word. */
  checksFocus?: boolean;
}

export function textFocus({ api }: MacApp, asked: { whole?: true } = {}): Promise<TextFocus> {
  return api.call<TextFocus>("Input.textFocus", asked);
}

/** What a step did that can move the focus some time after it. */
export interface FocusMove {
  /** What had the focus before, as `TextFocus.element`. */
  from: number | null;
  /** As a time of `Date.now()`. */
  at: number;
  clicked?: LeanNode;
  /** The click was in a page while a field of the browser around it had the keyboard. */
  isOutside?: boolean;
  isTab?: boolean;
}

export const FOCUS_ARRIVAL_MS = 400;
const POLL_MS = 10;

export async function focusedElement(app: MacApp): Promise<number | null> {
  return (await textFocus(app)).element ?? null;
}

export function hasMoved({ element, busy }: TextFocus, { from }: FocusMove): boolean {
  return !busy && (element ?? null) !== from;
}

async function focusWhen(
  app: MacApp,
  isReached: (focus: TextFocus) => boolean,
  deadline: number
): Promise<TextFocus> {
  let focus = await textFocus(app);
  while (!isReached(focus) && Date.now() < deadline) {
    await sleep(POLL_MS);
    focus = await textFocus(app);
  }
  return focus;
}

/** The focus once the last step has moved it, or as it is when that does not happen. */
export function arrivedFocus(app: MacApp): Promise<TextFocus> {
  const { focusMove } = app;
  if (!focusMove) return textFocus(app);
  const isReached = (focus: TextFocus) => hasMoved(focus, focusMove);
  return focusWhen(app, isReached, focusMove.at + FOCUS_ARRIVAL_MS);
}

/** The same, and waits as long for a text field to have it. */
export function arrivedTextFocus(app: MacApp): Promise<TextFocus> {
  const { focusMove } = app;
  if (!focusMove) return textFocus(app);
  const isReached = (focus: TextFocus) => hasMoved(focus, focusMove) && focus.takesText === true;
  return focusWhen(app, isReached, focusMove.at + FOCUS_ARRIVAL_MS);
}

/** Whether such an element has the focus, or gets it within that time. */
export async function hasFocus(
  app: MacApp,
  isMeant: (focus: TextFocus) => boolean,
  withinMs: number
): Promise<boolean> {
  return isMeant(await focusWhen(app, isMeant, Date.now() + withinMs));
}

export const hasTextFocus = (app: MacApp, withinMs: number) =>
  hasFocus(app, ({ takesText }) => takesText === true, withinMs);

/** Whether the keys go to the element. A no takes the helper a quarter of a second. */
export async function takesKeys({ api }: MacApp, { handle }: LeanNode): Promise<boolean> {
  if (handle === undefined) return false;
  const reply = await api.call<{ takesKeys?: boolean }>("Element.takesKeys", { element: handle });
  return reply.takesKeys === true;
}
