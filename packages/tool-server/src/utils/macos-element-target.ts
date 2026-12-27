import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { MacosAppApi } from "../blueprints/macos-app";
import {
  closestLean,
  findLean,
  leanLine,
  quoted,
  type LeanNode,
  type LeanSelector,
} from "../tools/describe/platforms/macos-desktop-lean";
import { desktopState, readDesktopLean } from "./macos-desktop-screen";
import { InvalidToolInputError, MACOS_APPS_FLAG, isFlagOffered } from "./capability";
import { FLAG_META_KEY, renderFlagGated } from "./flag-gated-text";
import { selectorFieldsSchema } from "./ui-tree-match";

/**
 * Element targets of a Mac app that argent drives from outside its process: the
 * element a ref or a selector names, and the action on it through
 * `argent-macos-helper`.
 */

const macosTargetSchema = selectorFieldsSchema.extend({
  ref: z
    .string()
    .regex(/^e\d+$/)
    .optional()
    .describe("Element ref from `describe` (e.g. e12)."),
});

export type MacosTarget = z.infer<typeof macosTargetSchema>;

/** The optional `target` parameter of a tool, offered with the macos-apps flag. */
export function macosTargetParam(use: string) {
  return macosTargetSchema
    .optional()
    .describe(
      `Mac app driven from outside its process: ${use}, by \`ref\` or by \`role\` and \`text\`.`
    )
    .meta({ [FLAG_META_KEY]: MACOS_APPS_FLAG });
}

/**
 * The x and y of a tool that takes `target` in their place on a Mac app driven
 * from outside its process. `outcome` ends the refusal: "tapped", "scrolled".
 */
export function requirePoint(
  params: { x?: number; y?: number },
  tool: string,
  outcome: string
): { x: number; y: number } {
  if (params.x === undefined || params.y === undefined) {
    throw new InvalidToolInputError(
      renderFlagGated(
        `${tool} needs \`x\` and \`y\`<flag:macos-apps>, or \`target\` on a Mac app driven from ` +
          `outside its process</flag:macos-apps>, so nothing was ${outcome}.`,
        isFlagOffered
      )
    );
  }
  return { x: params.x, y: params.y };
}

/** The menu path of a ref that names an item of the menu bar, from any earlier read. */
export function desktopMenuPath(app: MacosAppApi, ref: string): string[] | undefined {
  return desktopState(app).refs.menuPath(ref);
}

// ── Acting on an element ────────────────────────────────────────────────────

export type MacosElementAction =
  "press" | "focus" | "showMenu" | "setValue" | "insertText" | "locate" | "grip";

export interface MacosElementOutcome {
  /** The element as its `describe` line. */
  element: string;
  /** The accessibility action or attribute that did the work; null when the pointer has to. */
  performed: string | null;
  /** The element's center, in fractions of the app window. */
  center: { x: number; y: number };
  enabled: boolean;
  /** The app did not answer the action in time, so it may have run or not. */
  unconfirmed?: true;
  /** How many elements a selector matched when more than one did. */
  matches?: number;
  /** The helper's number for the element it found, for a key request that only this element may take. */
  handle?: number;
}

/** The element's line, and how many others the selector matched. */
export function countedElement({ element, matches }: MacosElementOutcome): string {
  return matches ? `${element} (first of ${matches})` : element;
}

interface HelperReply {
  found?: boolean;
  performed?: string | null;
  unconfirmed?: boolean;
  enabled?: boolean;
  center?: { x: number; y: number };
  element?: number;
  hit?: MacosHit;
}

/** What answers at a point in place of the element that was looked for there. */
export interface MacosHit {
  role?: string;
  text?: string;
  /** It holds the element. */
  holds: boolean;
  isInside?: boolean;
  /** It is the link or button of a card, and answers all over the card that holds the element. */
  covers?: boolean;
}

function centerOf(node: LeanNode): { x: number; y: number } {
  return { x: node.frame.x + node.frame.width / 2, y: node.frame.y + node.frame.height / 2 };
}

type Point = { x: number; y: number };

const QUARTERS = [0.25, 0.75];

/** Where to look for an element when another one lies over its center. */
function quarterPointsOf(node: LeanNode): Point[] {
  const { x, y, width, height } = node.frame;
  return QUARTERS.flatMap((down) =>
    QUARTERS.map((across) => ({ x: x + width * across, y: y + height * down }))
  );
}

async function actAtPoint(
  app: MacosAppApi,
  node: LeanNode,
  point: Point,
  action: MacosElementAction,
  value: string | undefined,
  { handle, settle }: { handle?: number; settle?: boolean } = {}
): Promise<HelperReply> {
  return app.call<HelperReply>("Element.act", {
    ...point,
    role: node.axRole,
    label: node.ownText,
    element: handle,
    action,
    value,
    settle,
  });
}

function actAt(
  app: MacosAppApi,
  node: LeanNode,
  action: MacosElementAction,
  value: string | undefined,
  settle?: boolean
): Promise<HelperReply> {
  return actAtPoint(app, node, centerOf(node), action, value, { settle });
}

/** An element read this short a time ago is still the one that its number names. */
const FRESH_READ_MS = 500;

/**
 * Acts on an element of the last read. Where a hit test finds nothing, as in System Settings, its
 * number names it, for an action that needs no pointer.
 */
async function actOnKnown(
  app: MacosAppApi,
  node: LeanNode,
  action: MacosElementAction,
  value: string | undefined,
  settle: boolean | undefined
): Promise<HelperReply> {
  const reply = await actAt(app, node, action, value, settle);
  const isFresh = Date.now() - desktopState(app).readAt < FRESH_READ_MS;
  if (reply.found || !isFresh || node.handle === undefined || action !== "press") return reply;
  const { handle } = node;
  const byNumber = await actAtPoint(app, node, centerOf(node), action, value, { handle, settle });
  return byNumber.performed ? byNumber : reply;
}

/** Whether a hit test at the point answers with the element or with something in it. */
export async function liesAt(app: MacosAppApi, node: LeanNode, point: Point): Promise<boolean> {
  return (await actAtPoint(app, node, point, "locate", undefined)).found === true;
}

/** Whether the place where the last read saw the element still answers with that very one. */
export async function liesInPlace(app: MacosAppApi, node: LeanNode): Promise<boolean> {
  const { found, element } = await actAt(app, node, "locate", undefined, undefined);
  return found === true && element === node.handle;
}

export interface MacosHitTest {
  found: boolean;
  hit?: MacosHit;
}

/** The answer of a hit test for the element, with what is there in its place, if the helper tells it. */
export async function hitFor(
  app: MacosAppApi,
  node: LeanNode,
  { x, y }: Point
): Promise<MacosHitTest> {
  const { found, hit } = await app.call<HelperReply>("Element.act", {
    x,
    y,
    role: node.axRole,
    label: node.ownText,
    inPlaceOf: node.handle,
    action: "locate",
  });
  return { found: found === true, hit };
}

/**
 * Acts on an element of a new read. When something else answers at its center
 * (a Finder icon under its fresh copy), a quarter point that shows the element
 * takes the action and, for the pointer, the click. A hit test finds nothing in
 * a panel that another process draws, so there the handle names the element.
 */
async function actWhereShown(
  app: MacosAppApi,
  node: LeanNode,
  action: MacosElementAction,
  value: string | undefined
): Promise<HelperReply> {
  const atCenter = await actAt(app, node, action, value);
  if (atCenter.found) return atCenter;
  for (const point of quarterPointsOf(node)) {
    const reply = await actAtPoint(app, node, point, action, value);
    if (reply.found) return { ...reply, center: point };
  }
  if (node.handle === undefined) return atCenter;
  return actAtPoint(app, node, centerOf(node), action, value, { handle: node.handle });
}

const HIT_RETRIES = 2;
const HIT_RETRY_MS = 150;

/**
 * A window that is still opening reports its elements where a hit test does not
 * find them yet, so an element that no point shows is read and tried again.
 */
async function actOnceShown(
  app: MacosAppApi,
  target: MacosTarget,
  firstRead: LeanNode,
  action: MacosElementAction,
  value: string | undefined
): Promise<{ node: LeanNode; reply: HelperReply }> {
  let node = firstRead;
  let reply = await actWhereShown(app, node, action, value);
  for (let retry = 0; !reply.found && retry < HIT_RETRIES; retry++) {
    await sleep(HIT_RETRY_MS);
    const readAgain = findLean((await readDesktopLean(app)).nodes, selectorOf(target))[0];
    if (!readAgain) break;
    node = readAgain;
    reply = await actWhereShown(app, node, action, value);
  }
  return { node, reply };
}

function describeTarget(target: MacosTarget): string {
  if (target.ref) return target.ref;
  return [
    target.role,
    target.text && `"${target.text}"`,
    target.identifier && `#${target.identifier}`,
  ]
    .filter(Boolean)
    .join(" ");
}

const NAMED_CUT = 60;

/** What to call an element that the screen does not show: a ref by what it named. */
function missedName(app: MacosAppApi, target: MacosTarget): string {
  const known = target.ref ? desktopState(app).refs.identity(target.ref) : undefined;
  if (!known) return describeTarget(target);
  const name = known.text ?? known.identifier;
  return name ? `${target.ref} (${quoted(name, NAMED_CUT)})` : target.ref!;
}

/** Names the controls closest to one that is not there, so the agent needs no read to choose again. */
export function closestText(
  app: MacosAppApi,
  target: MacosTarget,
  nodes: readonly LeanNode[]
): string {
  const { refs } = desktopState(app);
  const closest = closestLean(nodes, (target.ref && refs.identity(target.ref)) || target);
  if (closest.length === 0) return "Nothing on the screen is close to it.";
  return `Closest:\n${closest.map((node) => ` ${leanLine(node)}`).join("\n")}`;
}

function targetMissed(
  app: MacosAppApi,
  target: MacosTarget,
  nodes: readonly LeanNode[]
): InvalidToolInputError {
  return new InvalidToolInputError(
    `No element matches ${missedName(app, target)} now, so nothing was done. ` +
      closestText(app, target, nodes)
  );
}

function selectorOf(target: MacosTarget): LeanSelector {
  return target.ref ? { ref: target.ref } : target;
}

function outcome(node: LeanNode, reply: HelperReply, matches: number): MacosElementOutcome {
  return {
    element: leanLine(node),
    performed: reply.found ? (reply.performed ?? null) : null,
    center: reply.found && reply.center ? reply.center : centerOf(node),
    enabled: reply.enabled !== false,
    ...(reply.found && reply.unconfirmed ? { unconfirmed: true as const } : {}),
    ...(matches > 1 ? { matches } : {}),
    ...(reply.found && reply.element !== undefined ? { handle: reply.element } : {}),
  };
}

/**
 * Chooses an item of the menu bar by its path. The helper presses it through
 * accessibility with the menus closed, so no pointer moves.
 */
export async function chooseMenuItem(
  app: MacosAppApi,
  path: readonly string[],
  action: MacosElementAction
): Promise<MacosElementOutcome> {
  const name = path.join(" > ");
  if (action !== "press") {
    throw new InvalidToolInputError(
      `${name} is an item of the menu bar, which takes only a plain tap, so nothing was done.`
    );
  }
  const reply = await app.call<{ path?: string[]; otherTitle?: boolean; unconfirmed?: boolean }>(
    "Menu.perform",
    { path, onlyAsNamed: true }
  );
  if (reply.otherTitle) {
    throw new InvalidToolInputError(
      `${name} is called "${reply.path?.at(-1)}" now, so nothing was done.`
    );
  }
  return {
    element: `item "${name}"`,
    performed: "AXPress",
    center: { x: 0, y: 0 },
    enabled: true,
    ...(reply.unconfirmed ? { unconfirmed: true as const } : {}),
  };
}

/** Asks the helper to scroll to the element; undefined when `target` names it by neither text nor identifier. */
async function revealRequest(
  app: MacosAppApi,
  target: MacosTarget
): Promise<HelperReply | undefined> {
  const named = target.ref ? desktopState(app).refs.identity(target.ref) : target;
  if (!named?.text && !named?.identifier) return undefined;
  return app.call<HelperReply>("Element.reveal", {
    role: named.role,
    text: named.text,
    identifier: named.identifier,
  });
}

/**
 * Scrolls to an element that the read does not show, such as a row scrolled
 * out of its table. True when the helper found it and scrolled.
 */
async function scrollIntoView(app: MacosAppApi, target: MacosTarget): Promise<boolean> {
  const reply = await revealRequest(app, target).catch(() => undefined);
  return reply?.found === true && typeof reply.performed === "string";
}

/**
 * Scrolls the element `target` names into view without acting on it. False when
 * the app holds the element and offers no way to scroll to it.
 */
export async function revealMacosElement(app: MacosAppApi, target: MacosTarget): Promise<boolean> {
  const reply = await revealRequest(app, target);
  if (!reply) {
    throw new InvalidToolInputError(
      `Scrolling to ${describeTarget(target)} needs its text or identifier, so nothing was scrolled.`
    );
  }
  if (!reply.found) throw targetMissed(app, target, (await readDesktopLean(app)).nodes);
  return typeof reply.performed === "string";
}

const APPEAR_TIMEOUT_MS = 1_000;
/** In a sequence the element can come from an earlier step, such as an app that loads. */
const APPEAR_IN_SEQUENCE_TIMEOUT_MS = 3_000;
const APPEAR_POLL_MS = 100;

/**
 * The elements `target` names on a new read, on one more after a scroll to an
 * element that is out of view, and for a selector on every read until one
 * appears or the wait ends. Throws when there is none.
 */
async function matchesOnScreen(app: MacosAppApi, target: MacosTarget): Promise<LeanNode[]> {
  let { nodes } = await readDesktopLean(app);
  let matches = findLean(nodes, selectorOf(target));
  if (matches.length > 0) return matches;
  const waitMs = desktopState(app).batching ? APPEAR_IN_SEQUENCE_TIMEOUT_MS : APPEAR_TIMEOUT_MS;
  const deadline = Date.now() + (target.ref ? 0 : waitMs);
  const isRevealed = await scrollIntoView(app, target);
  while (matches.length === 0 && (isRevealed || Date.now() < deadline)) {
    ({ nodes } = await readDesktopLean(app));
    matches = findLean(nodes, selectorOf(target));
    if (matches.length > 0 || Date.now() >= deadline) break;
    await sleep(APPEAR_POLL_MS);
  }
  if (matches.length === 0) throw targetMissed(app, target, nodes);
  return matches;
}

/**
 * Runs `action` on the element `target` names. A ref of the last read goes
 * straight to the helper, which finds the element where that read saw it. A
 * selector, and a ref whose element moved, are resolved on a new read first,
 * and on one more after a scroll to the element when it is out of view. An
 * item of the menu bar is chosen by its path.
 */
export async function actOnMacosElement(
  app: MacosAppApi,
  target: MacosTarget,
  action: MacosElementAction,
  value?: string,
  { settle }: { settle?: boolean } = {}
): Promise<MacosElementOutcome> {
  if (!app.outOfProcess?.()) {
    throw new InvalidToolInputError(
      `\`target\` works only on a Mac app that argent drives from outside its process, and ` +
        `${app.bundleId} runs the argent library. Pass x and y from describe.`
    );
  }
  const refPath = target.ref ? desktopMenuPath(app, target.ref) : undefined;
  if (refPath) return chooseMenuItem(app, refPath, action);
  const known = target.ref ? desktopState(app).refs.node(target.ref) : undefined;
  // The helper tells an element without text from its neighbors by role alone, so such a
  // ref is found on a new read, never where the last read saw it.
  if (known?.ownText) {
    const reply = await actOnKnown(app, known, action, value, settle);
    if (reply.found) return outcome(known, reply, 1);
  }
  const matches = await matchesOnScreen(app, target);
  const node = matches[0]!;
  if (node.menuPath) return chooseMenuItem(app, node.menuPath, action);
  const shown = await actOnceShown(app, target, node, action, value);
  return outcome(shown.node, shown.reply, matches.length);
}
