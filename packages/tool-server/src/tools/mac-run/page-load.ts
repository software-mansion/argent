import type { MacosAppApi } from "../../blueprints/macos-app";
import type { PageLoad } from "../describe/platforms/macos";
import {
  LOADING_FLAG,
  focusedLean,
  walkLean,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import { readNodes, readUntil, tellsLoading, wasShortOfMemory, type MacApp } from "./screen";
import { secondsOf, type MacStep } from "./steps";

/** The page that a link opens in a browser, which shows the old one until the server answers. */

const ACT_LIMIT_MS = 5_000;
const LOOK_LIMIT_MS = 8_000;
/** How long after a press Safari and Chrome may take to tell of a new page. */
const SIGN_MS = { press: 80, pointer: 160, key: 160 };
/** The same while the Mac is short of memory. */
const SLOW_SIGN_MS = 1_000;
const SHORT_OF_MEMORY_MS = 2_000;
export type PressedBy = keyof typeof SIGN_MS;
/** How long after a press Safari may take to tell the next page from one that loads itself or was stopped. */
const UNCLEAR_MS = 250;

const HISTORY_BUTTONS: ReadonlySet<string> = new Set(["BackButton", "ForwardButton"]);

const STILL_THERE = "the page is still loading, and the one before still shows";

interface Page {
  /** The document, which another page never shares. */
  handle?: number;
  /** Safari only. */
  isLoading: boolean;
  /** Safari only: it is still being loaded itself, unlike one that waits for the next one. */
  isUnfinished?: boolean;
  /** Safari only: its load was stopped, or another one has begun just now. Missing without a sign of that. */
  isStopped?: boolean;
  /** Chromium browsers only. */
  load?: PageLoad;
}

export interface PageShown {
  handle: number;
  /** Safari only: it showed the sign itself, so that this tells nothing of the next one at first. */
  wasLoading: boolean;
  load?: PageLoad;
}

interface PageBefore extends PageShown {
  leftAt: number;
  /** How long after that the browser may take to tell of another page. */
  signMs: number;
  /** Whether a button was pressed whose name tells that it neither sends nor buys anything. */
  byPlainButton: boolean;
}

interface PageState {
  /** The page that the last step may have left. */
  left?: PageBefore;
  /** The page that still showed when a step gave up waiting for the next one. */
  stuck?: PageBefore;
  /** That page shows now, and the next one is still on its way. */
  showsStuck?: boolean;
  /** When the page must show that a step has stopped it, if it has. */
  stopShowsBy?: number;
  /** Safari only: a page whose load must be over, in a window without a sign of that. */
  stoppedPage?: number;
  /** For the trace: how long a step waited for the sign of a page that did not come. */
  waitedMs?: number;
}

/** Kept until the browser quits, as a user who hears that a page is loading often asks again. */
const pageStates = new WeakMap<MacosAppApi, PageState>();

/** A stuck page behind another one costs each step a read, so it is forgotten after a while. */
const STUCK_BEHIND_MS = 300_000;

function pageStateOf({ api }: MacApp): PageState {
  const state = pageStates.get(api) ?? {};
  pageStates.set(api, state);
  return state;
}

function pageOf(nodes: readonly LeanNode[], app: MacApp): Page {
  const { load, isPageUnfinished: isUnfinished, isPageStopped: isStopped } = app;
  const page: Page = { isLoading: false, isUnfinished, isStopped, load };
  walkLean(nodes, ({ axRole, handle, page: around, flags }) => {
    page.handle ??= axRole === "AXWebArea" ? handle : around;
    if (flags.includes(LOADING_FLAG)) page.isLoading = true;
  });
  return page;
}

/** Whether the page that shows is over, which the window itself does not tell. */
export function isKnownStopped(app: MacApp, nodes: readonly LeanNode[]): true | undefined {
  const { stoppedPage } = pageStateOf(app);
  if (stoppedPage === undefined) return undefined;
  return stoppedPage === pageOf(nodes, app).handle || undefined;
}

/** The page that shows at a press which can open another one. */
export function pageToLeave(app: MacApp, nodes: readonly LeanNode[]): PageShown | undefined {
  const { handle, isLoading, load } = pageOf(nodes, app);
  return handle === undefined ? undefined : { handle, wasLoading: isLoading, load };
}

const isSafari = ({ api }: MacApp) => api.bundleId.startsWith("com.apple.Safari");

/** A page can come in or finish while a step looks for its field, so an older read tells nothing. */
const READ_HOLDS_MS = 100;

/** The page that a Return can leave, to be called right before it. */
export async function pageBeforeReturn(app: MacApp): Promise<PageShown | undefined> {
  const { showsPage, lazyTree, seenAt = 0 } = app;
  if (showsPage && lazyTree && !tellsLoading(app)) return undefined;
  const isOld = (lazyTree || isSafari(app)) && Date.now() - seenAt > READ_HOLDS_MS;
  if (showsPage === false && !isOld) return undefined;
  const nodes = (!isOld && app.seen) || (await readNodes(app).catch(() => []));
  return pageToLeave(app, nodes);
}

/** Called right after the press, which the sign of a new page can follow a moment later. */
export function leavePage(
  app: MacApp,
  page: PageShown | undefined,
  by: PressedBy,
  byPlainButton = false
): void {
  const leftAt = Date.now();
  const usualMs = tellsLoading(app) || isSafari(app) ? SIGN_MS[by] : 0;
  const signMs = Math.max(usualMs, page?.wasLoading ? UNCLEAR_MS : 0);
  pageStateOf(app).left = page && { ...page, leftAt, signMs, byPlainButton };
}

export const isHistoryButton = ({ identifier = "" }: LeanNode) => HISTORY_BUTTONS.has(identifier);

export function mayOpenPage(node: LeanNode, app: MacApp): boolean {
  return node.page !== undefined || isHistoryButton(node) || tellsLoading(app);
}

/** Whether another page is on its way while the one before still shows, or nothing does in a new tab. */
function isOnItsWay(before: PageBefore, now: Page): boolean {
  if (now.handle !== undefined && now.handle !== before.handle) return false;
  if (before.load?.reload === undefined) {
    if (now.isStopped) return Date.now() - before.leftAt < UNCLEAR_MS;
    const isItself = before.wasLoading && now.isUnfinished;
    return now.isLoading && now.handle !== undefined && !isItself;
  }
  if (now.load?.reload === undefined) return false;
  const isOtherSign = now.load.reload !== before.load.reload;
  // The sign shows already while the page before loads, which ends once another one is on its way.
  return before.load.isLoaded === false ? !isOtherSign && now.load.isLoaded !== false : isOtherSign;
}

/** Whether the last read shows a page that a step has left, with the next one still on its way. */
export function showsPageLeft(app: MacApp, nodes: readonly LeanNode[]): boolean {
  const { left, stuck } = pageStateOf(app);
  const now = pageOf(nodes, app);
  return [left, stuck].some((before) => before !== undefined && isOnItsWay(before, now));
}

/** How long a step waits for the page, or undefined when it can do without. */
function limitOf({ action, text, timeout }: MacStep): number | undefined {
  if (action === "expect" || action === "read") return LOOK_LIMIT_MS;
  if (action === "gone" || action === "screenshot") return undefined;
  if (action !== "wait") return ACT_LIMIT_MS;
  if (secondsOf(text) !== undefined) return undefined;
  return Math.min(LOOK_LIMIT_MS, timeout === undefined ? LOOK_LIMIT_MS : timeout * 1_000);
}

/** These stop a page that never comes, and send nothing on the one before. */
const STOP_KEYS = /^(?:escape|esc|(?:command|cmd) ?\+ ?(?:\.|period))$/i;
const isStop = ({ action, text }: MacStep) => action === "key" && STOP_KEYS.test(text.trim());

/** Safari can miss a key that stops a page sooner than that after the press. */
const STOP_HEARD_MS = 300;
/** Safari shows that a page was stopped some 50 ms after the key, which can wait to be heard. */
const STOP_SHOWS_MS = 800;

/** Safari itself gives up on a page after that time. */
const GIVES_UP_AFTER_MS = 60_000;

/** A window without the button to stop a page never tells that its load is over. */
function noteStopped(app: MacApp, stuck: PageBefore, now: Page, step: MacStep): void {
  if (now.handle !== stuck.handle || !now.isLoading || now.isStopped !== undefined) return;
  if (!isStop(step) && Date.now() - stuck.leftAt <= GIVES_UP_AFTER_MS) return;
  pageStateOf(app).stoppedPage = stuck.handle;
  app.isPageStopped = true;
}

/** How long after the press the sign can still come, which a step that acts on the page waits for. */
function slowSignMsOf(app: MacApp, { signMs }: PageBefore): number {
  return signMs > 0 && wasShortOfMemory(app, SHORT_OF_MEMORY_MS)
    ? Math.max(signMs, SLOW_SIGN_MS)
    : signMs;
}

/** Waits while a browser loads the page that the last step opens, so that no step takes the old one for it. */
export async function letPageLoad(app: MacApp, step: MacStep, signal?: AbortSignal): Promise<void> {
  await requireLeft(app, step, signal);
  const state = pageStateOf(app);
  const isStuck = state.showsStuck && TEXT_CHECKS.has(step.action);
  const before = state.left ?? (isStuck ? state.stuck : undefined);
  if (isStop(step)) state.stopShowsBy = Date.now() + STOP_SHOWS_MS;
  const timeoutMs = limitOf(step);
  if (before === undefined || timeoutMs === undefined) return;
  const isPlainCheck = before.byPlainButton && TEXT_CHECKS.has(step.action);
  const signMsNow = () => (isPlainCheck ? before.signMs : slowSignMsOf(app, before));
  const isOver = (nodes: LeanNode[]) => {
    const now = pageOf(nodes, app);
    const sincePress = Date.now() - before.leftAt;
    if (isOnItsWay(before, now)) return (isStop(step) && sincePress >= STOP_HEARD_MS) || undefined;
    const isSettled = sincePress >= signMsNow();
    return now.handle !== before.handle || isSettled || undefined;
  };
  const startedAt = Date.now();
  const { found, nodes } = await readUntil(app, isOver, { timeoutMs, signal });
  const isStillThere = !found || isOnItsWay(before, pageOf(nodes, app));
  const isSame = pageOf(nodes, app).handle === before.handle;
  state.waitedMs = isSame && !isStillThere ? Date.now() - startedAt : undefined;
  const mayStillCome = isSame && Date.now() - before.leftAt < slowSignMsOf(app, before);
  state.left = isPlainCheck && !isStillThere && mayStillCome ? before : undefined;
  state.showsStuck = isStillThere;
  if (isStillThere) {
    state.stuck = before;
    noteStopped(app, before, pageOf(nodes, app), step);
  }
  if (isStillThere && step.action !== "wait" && !isStop(step)) throw new Error(STILL_THERE);
  const { handle } = pageOf(nodes, app);
  const isOther = handle !== undefined && handle !== before.handle;
  const opensAddress = app.leaving?.page === "";
  if (isOther && !opensAddress) app.leaving = undefined;
}

export function takeWaitTrace(app: MacApp): string | undefined {
  const state = pageStateOf(app);
  const { waitedMs } = state;
  state.waitedMs = undefined;
  return waitedMs === undefined ? undefined : `no page came: waited ${waitedMs} ms`;
}

/** Their texts can stand on the page before as well. */
const TEXT_CHECKS: ReadonlySet<string> = new Set(["expect", "read", "wait"]);
const PRESSES: ReadonlySet<string> = new Set(["type", "replace", "key", "drag"]);
/** Keys for the browser itself, as the ones that stop the page or go back. */
const BROWSER_KEYS = /^(?!.*\b(?:enter|return)\b)(?:.*\b(?:command|cmd)\b|(?:escape|esc)$)/i;

/** Refuses keys for a page that should be gone since an earlier step, so that nothing is sent twice. */
async function requireLeft(app: MacApp, step: MacStep, signal?: AbortSignal): Promise<void> {
  const state = pageStateOf(app);
  const { stuck } = state;
  if (!stuck) return;
  const isFree = (shown: LeanNode[]) => !isOnItsWay(stuck, pageOf(shown, app)) || undefined;
  const timeoutMs = Math.max(0, (state.stopShowsBy ?? 0) - Date.now());
  const { nodes } = await readUntil(app, isFree, { timeoutMs, signal });
  noteStopped(app, stuck, pageOf(nodes, app), step);
  const now = pageOf(nodes, app);
  state.showsStuck = isOnItsWay(stuck, now);
  const isBehind = now.handle !== stuck.handle;
  const isKept = isBehind && Date.now() - stuck.leftAt < STUCK_BEHIND_MS;
  if (!state.showsStuck && !isKept) state.stuck = undefined;
  if (!state.showsStuck || !PRESSES.has(step.action)) return;
  if (step.action === "key" && BROWSER_KEYS.test(step.text.trim())) return;
  const focused = focusedLean(nodes);
  const isInBrowser = focused !== undefined && focused.page === undefined && !step.into;
  if (!isInBrowser || step.action === "drag")
    throw new Error(`${STILL_THERE}, so nothing was sent`);
}

/** The same for a click, once it is known what it goes to. Without a node it goes to a point. */
export function requireClickOnNew(app: MacApp, node?: LeanNode): void {
  const { stuck, showsStuck } = pageStateOf(app);
  if (!stuck || !showsStuck || (node && node.page !== stuck.handle)) return;
  throw new Error(`${STILL_THERE}, so nothing was clicked`);
}
