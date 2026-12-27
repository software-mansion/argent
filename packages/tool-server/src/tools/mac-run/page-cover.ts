import { setTimeout as sleep } from "node:timers/promises";
import { hitFor, type MacosHit, type MacosHitTest } from "../../utils/macos-element-target";
import { macosScroll } from "../../utils/macos-input";
import type { Point } from "../../utils/pointer-drag";
import { quoted, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { readNodes, type MacApp } from "./screen";

/**
 * Finds what lies over an element of a web page: a header or footer that stays in place, a cookie
 * banner, or a chat bubble.
 */

const NAME_CUT = 80;
/** Chromium first answers by the frames alone, whatever lies on top, and only then looks. */
const LATE_ANSWER_MS = 60;
/** How long the places of a page can be those from before a scroll. */
const LATE_TREE_MS = 400;
const AFTER_SCROLL_MS = 1_200;
const LOOK_EVERY_MS = 40;
const SAME_PLACE = 0.002;
const MIDDLE = 0.5;
/** They hold the whole page, so they say that something without a name is there. */
const HOLDS_PAGE: ReadonlySet<string> = new Set(["AXWebArea", "AXScrollArea", "AXWindow"]);

const isMeant = ({ isInside, holds, covers, role }: MacosHit) =>
  isInside || covers || (holds && !HOLDS_PAGE.has(role ?? ""));

const nameOf = ({ label, value, role }: LeanNode) => quoted(label ?? value ?? role, NAME_CUT);

const nameOfCover = ({ text, holds }: MacosHit) =>
  text && !holds ? quoted(text, NAME_CUT) : "another part of the page";

const isOther = ({ found, hit }: MacosHitTest) => !found && hit !== undefined && !isMeant(hit);

/** What a click at the point would go to in place of the element, by its name. */
async function coverAt(app: MacApp, node: LeanNode, point: Point): Promise<string | undefined> {
  const answer = await hitFor(app.api, node, point);
  if (!app.lazyTree && !isOther(answer)) return undefined;
  await sleep(LATE_ANSWER_MS);
  const later = await hitFor(app.api, node, point);
  return isOther(later) ? nameOfCover(later.hit!) : undefined;
}

function centerOf({ frame }: LeanNode): Point {
  return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

async function readAgain(app: MacApp, node: LeanNode): Promise<LeanNode | undefined> {
  let again: LeanNode | undefined;
  walkLean(await readNodes(app), (one) => {
    if (one.handle === node.handle && one.ownText === node.ownText) again = one;
  });
  return again;
}

interface Look {
  /** Where the element stands still and takes the click. */
  open?: Point;
  /** Where it was last, and what was over it. */
  last?: Point;
  cover?: string;
}

const isSamePlace = (one: Point, other?: Point) =>
  other !== undefined && Math.abs(one.x - other.x) + Math.abs(one.y - other.y) < SAME_PLACE;

/** Looks until the element is open: Chromium tells late where a scroll has moved it. */
async function lookUntilOpen(app: MacApp, node: LeanNode, timeoutMs: number): Promise<Look> {
  const deadline = Date.now() + timeoutMs;
  let look: Look = {};
  do {
    const now = await readAgain(app, node);
    if (!now) return look;
    const place = centerOf(now);
    const cover = await coverAt(app, now, place);
    if (cover === undefined && isSamePlace(place, look.last)) return { open: place };
    look = { last: place, cover };
    await sleep(LOOK_EVERY_MS);
  } while (Date.now() < deadline);
  return look;
}

/** Where a click reaches the element of a page. Scrolls it to the middle once when something is over it. */
export async function reachInPage(app: MacApp, node: LeanNode, point: Point): Promise<Point> {
  const cover = await coverAt(app, node, point);
  if (cover === undefined) return point;
  const before = await lookUntilOpen(app, node, app.lazyTree ? LATE_TREE_MS : 0);
  if (before.open) return before.open;
  const from = before.last ?? point;
  await macosScroll(app.api, { ...from, deltaY: from.y - MIDDLE });
  const after = await lookUntilOpen(app, node, AFTER_SCROLL_MS);
  if (after.open) return after.open;
  throw new Error(
    `${nameOf(node)} lies behind ${after.cover ?? before.cover ?? cover}, also after a scroll, so nothing was clicked`
  );
}

/** Throws when something of the page lies over the element, without a scroll. */
export async function requireOpenInPage(app: MacApp, node: LeanNode, point: Point): Promise<void> {
  const cover = await coverAt(app, node, point);
  if (cover === undefined) return;
  throw new Error(
    `${nameOf(node)} lies behind ${cover}, so nothing was done: scroll it free first`
  );
}
