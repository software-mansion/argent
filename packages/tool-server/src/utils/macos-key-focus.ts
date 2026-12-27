import { FAILURE_CODES } from "@argent/registry";
import type { MacosAppApi } from "../blueprints/macos-app";
import {
  focusedLean,
  leanLine,
  leanRole,
  quoted,
} from "../tools/describe/platforms/macos-desktop-lean";
import { InvalidToolInputError } from "./capability";
import {
  actOnMacosElement,
  countedElement,
  type MacosElementOutcome,
  type MacosTarget,
} from "./macos-element-target";
import { readDesktopLean } from "./macos-desktop-screen";
import { macosClick, type MacosKeyTaker } from "./macos-input";

/** The element that has the keyboard focus, checked again by the helper before it sends a key. */
export interface MacosKeyTarget {
  /** The element as its `describe` line. */
  line: string;
  /** The helper's number for the element, which a key request carries. */
  handle: number;
}

const TAKER_TEXT_CUT = 60;

/** What took the text of a request without a target, as a short `describe` line without a ref. */
export function keyTakerLine(
  taker: MacosKeyTaker | null | undefined,
  secret: boolean | undefined
): string | undefined {
  if (taker === undefined) return undefined;
  if (taker === null) return "nothing: no element has the keyboard focus";
  const parts = [leanRole(taker.role, taker.subrole)];
  if (taker.label) parts.push(quoted(taker.label, TAKER_TEXT_CUT));
  if (taker.value && !secret && !taker.secure) {
    parts.push(`=${quoted(taker.value, TAKER_TEXT_CUT)}`);
  }
  if (taker.secure) parts.push("secure");
  return parts.join(" ");
}

async function focusHolder(app: MacosAppApi, secret: boolean | undefined): Promise<string> {
  if (secret) return "";
  const read = await readDesktopLean(app).catch(() => undefined);
  const holder = read && focusedLean(read.nodes);
  return holder ? ` ${leanLine({ ...holder, focused: false })} has it.` : "";
}

async function focusRefused(
  app: MacosAppApi,
  element: string,
  secret: boolean | undefined
): Promise<InvalidToolInputError> {
  return new InvalidToolInputError(
    `Nothing was typed: ${element} did not take the keyboard focus.` +
      (await focusHolder(app, secret)),
    {
      error_code: FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED,
      failure_stage: "macos_desktop_focus_target",
      error_kind: "validation",
    }
  );
}

/** Clicks an element that accessibility did not focus, and says whether it takes the keys then. */
async function focusByClick(app: MacosAppApi, element: MacosElementOutcome): Promise<boolean> {
  if (element.handle === undefined) return false;
  await macosClick(app, element.center.x, element.center.y);
  const reply = await app.call<{ takesKeys?: boolean }>("Element.takesKeys", {
    element: element.handle,
  });
  return reply.takesKeys === true;
}

/**
 * Gives `target` the keyboard focus: through accessibility, else with a click
 * on it. Throws, with no key sent, when something else keeps the focus.
 */
export async function focusForKeys(
  app: MacosAppApi,
  target: MacosTarget,
  secret?: boolean
): Promise<MacosKeyTarget> {
  const element = await actOnMacosElement(app, target, "focus");
  const line = countedElement(element);
  // Some apps report a field as disabled that a click still focuses, so the click decides.
  const focused = element.performed !== null || (await focusByClick(app, element));
  if (!focused || element.handle === undefined) throw await focusRefused(app, line, secret);
  return { line, handle: element.handle };
}
