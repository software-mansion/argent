import { noteOpenEvent, type EventForm } from "./event-form";
import { setTimeout as sleep } from "node:timers/promises";
import type { MacosAppApi } from "../../blueprints/macos-app";
import {
  desktopState,
  isNoWindow,
  leanFingerprint,
  readDesktopLean,
} from "../../utils/macos-desktop-screen";
import { showsSecret } from "../../utils/macos-secret-fields";
import { macosWindowImage, type MacosScreenRect } from "../../utils/macos-input";
import type { OnlyFile, SelectedFiles } from "../../utils/macos-files";
import type { Point } from "../../utils/pointer-drag";
import type { PageLoad } from "../describe/platforms/macos";
import {
  LOADING_FLAG,
  comparable,
  walkLean,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import { findMatches, isRef, showsAnchor, type Match, type Query } from "./find";

import type { BrokenDate } from "./date-field";
import type { FocusMove } from "./focus";
import { isKnownStopped } from "./page-load";
import { holdsPage, isBrowserWindow, pageMark } from "./page";
import {
  closeOfTabMenu,
  isOfBrowser,
  withoutBrowserFields,
  withoutClosers,
  withoutStrays,
} from "./stray";

/** The app a script acts on, and the waits for what it shows. */

/** A text that Return ended. */
export interface Entry {
  text: string;
  /** The number of the field that held it then, when a read showed it. */
  field?: number;
  /** That field was in a popover, which the app can replace with a larger form. */
  inPopover: boolean;
  endedAt: number;
}

/** What the sharp pictures show: all of the window, or a part, in fractions of the whole. */
export interface CloseView {
  part?: MacosScreenRect;
}

export interface ButtonTurn {
  title?: string;
  until: number;
  /** The button, when it stands in a row that had another chosen one. */
  choice?: LeanNode;
}

export interface MacApp {
  api: MacosAppApi;
  /** The device id of the app, as the other tools take it. */
  udid: string;
  name: string;
  /** The script started it, so its first screen may still be loading. */
  starting: boolean;
  /** The script started it and has sent it no command yet. */
  awaitsCommand?: boolean;
  /** A Chromium or Electron app: it builds its accessibility tree once asked. */
  lazyTree: boolean;
  /** What the last screenshot of the app showed: its pixels are the points a step may name. */
  shot?: { width: number; height: number; frame: MacosScreenRect };
  /** Its pictures are sharp ones, so that all of them have the size the model names points in. */
  closeView?: CloseView;
  /** The entry that the text of the step ended with Return. */
  entry?: Entry;
  /** The last read, until a step acts. */
  seen?: LeanNode[];
  /** Its windows with what lies outside of them, when it is complete. */
  seenWindows?: readonly unknown[];
  /** When that read was made, as a time of `Date.now()`. */
  seenAt?: number;
  /** A window with nothing to press, as `leanFingerprint`, and when a look first showed it. */
  bare?: { shown: string; since: number };
  /** The page of a browser in the last read. */
  page?: string;
  /** Whether the last read showed a web page. */
  showsPage?: boolean;
  /** What the last step may have left. */
  leaving?: Leaving;
  /** The page that shows was still being loaded itself at the last read. */
  isPageUnfinished?: boolean;
  /** Safari's page was stopped at the last read, and a new one can take a moment to show there. */
  isPageStopped?: boolean;
  /** What a Chromium browser told of its page in the last read. */
  load?: PageLoad;
  /** The last read showed a Chromium browser that does not tell when it loads a page. */
  hidesLoading?: boolean;
  /** The title of System Settings before a click on a button, which may open another page until then. */
  turning?: ButtonTurn;
  /** The menu of the last choice, which stays on the screen while it fades out. */
  fadingMenu?: LeanNode;
  /** The popup that the last click opened. */
  openPopup?: LeanNode;
  /** Set by a step that can move the focus, for the guard of the next keys. */
  focusMove?: FocusMove;
  /** The date or time field that a failed step has left with another value. */
  brokenDate?: BrokenDate;
  /** The field of a page that the last step clicked while it held a text. */
  clickedField?: LeanNode;
  /** The step before selected text, or clicked what the app offers to type over. */
  isToTypeOver?: boolean;
  /** The field of an app that the last click was on, until a key can have left it. */
  clickedInput?: LeanNode;
  /** What the last step selected, as far as the step alone tells. */
  selection?: Selection;
  /** The last right click in Finder. */
  fileMenu?: FileMenu;
  /** How many files the step acts on in Finder, once it has counted them. */
  fileCount?: number;
  /** When the last click in a page went out, as a time of `Date.now()`. */
  pageClickedAt?: number;
  /** What had the focus when the guard let a Return through, as `TextFocus.element`. */
  judgedFocus?: number | null;
  /** A Return there can send the form of a page, which the guard has judged as well. */
  isInForm?: boolean;
  /** The form of a stored event that the guard judged for this step, as it was before. */
  judgedEdit?: EventForm;
  /** The form of a stored event that was open in the last read that could show it. */
  openEvent?: EventForm;
}

export interface FileMenu {
  at: Point;
  /** All that the menu is for, unless nothing tells their number. */
  files?: SelectedFiles;
}

export interface Selection {
  /** Where the last plain click went, which leaves one item selected. */
  at?: Point;
  /** What that click went to, unless the step gives a point. */
  clicked?: LeanNode;
  /** A hit test has found it there right before the click. */
  isConfirmed?: boolean;
  /** The file that this click has left as the only selected one in Finder. */
  only?: OnlyFile;
  /** The step can have selected several items. */
  isSeveral?: true;
}

export interface Leaving {
  /** The page that a click or Return can have replaced, or none before the first one of an address. */
  page?: string;
  /** How long a screen that stays the same shows that it has not. */
  stillMs?: number;
  /** The sheet whose button was pressed. */
  sheet?: number;
}

const POLL_MS = 20;
/** How long a weaker match waits for the exact text, which an opening window shows late. */
const EXACT_GRACE_MS = { press: 400, field: 400, see: 150 };
/** A screen that stays the same this long will not show what is missing. */
const STILL_MS = 1_200;
const STARTING_STILL_MS = 4_000;
const FIND_TIMEOUT_MS = 8_000;
/** A pane that still loads would scroll to where the element was. */
const REVEAL_AFTER_STILL_MS = 250;
/** A list that tells of rows out of view has loaded them. */
const REVEAL_IN_LIST_MS = 40;
/** A pane that grows while it is scrolled ends up elsewhere, so what still does not show is looked for again. */
const REVEAL_ATTEMPTS = 3;
const IMAGE = { maxSide: 900, scale: 1 };
/** For what a picture shows in detail: as many pixels as the model takes, two for a point on a Retina screen. */
const SHARP_IMAGE = { maxSide: 1568, scale: 2 };
const SMALLEST_PART = 0.02;
const BUSY_ROLES = /busyindicator|progressindicator/i;

export const tellsLoading = ({ load }: MacApp) => load?.reload !== undefined;

const isChromiumWindow = (window: LeanNode) => holdsPage([window]) && isBrowserWindow(window, true);

interface MemoryCount {
  at: number;
  /** How much memory had been packed or on the disk before. */
  count: number;
}

interface MemoryState {
  last?: MemoryCount;
  /** The counts of the last `BURST_MS`. */
  recent: MemoryCount[];
  /** When a read last found the Mac short of memory. */
  shortAt?: number;
  /** For the trace of the step: what came back during it. */
  told: string[];
}

/** Kept over an `open`, which makes a new `MacApp`. */
const memoryStates = new WeakMap<MacosAppApi, MemoryState>();

/** A page that comes in brings back a burst of memory that long, also on a Mac with enough of it. */
const BURST_MS = 300;
/** From one count to the next, and over several of them. A page alone brought back 2,500. */
const SHORT_OF_MEMORY = { perSecond: 5_000, inBurst: 3_000 };
const LEAST_TOLD = 300;
const MOST_TOLD = 4;

function showsShortage({ last, recent }: MemoryState, { at, count }: MemoryCount): boolean {
  if (!last) return false;
  const perSecond = ((count - last.count) * 1_000) / Math.max(BURST_MS, at - last.at);
  const isBurst = recent.length > 0 && count - recent[0]!.count >= SHORT_OF_MEMORY.inBurst;
  return perSecond >= SHORT_OF_MEMORY.perSecond || isBurst;
}

function noteMemory({ api }: MacApp, count: number | undefined, at: number): void {
  if (count === undefined) return;
  const state = memoryStates.get(api) ?? { recent: [], told: [] };
  memoryStates.set(api, state);
  const now = { at, count };
  state.recent = state.recent.filter((earlier) => at - earlier.at <= BURST_MS);
  const isShort = showsShortage(state, now);
  if (isShort) state.shortAt = at;
  const { last } = state;
  if (last && count - last.count >= LEAST_TOLD)
    state.told.push(`${count - last.count} back in ${at - last.at} ms${isShort ? ", short" : ""}`);
  state.last = now;
  state.recent.push(now);
}

export function takeMemoryTrace({ api }: MacApp): string | undefined {
  const told = (memoryStates.get(api)?.told.splice(0) ?? []).slice(-MOST_TOLD);
  return told.length > 0 ? `memory: ${told.join("; ")}` : undefined;
}

/** Whether a read found the Mac short of memory so recently, which makes a browser slow to tell of a new page. */
export function wasShortOfMemory({ api }: MacApp, withinMs: number): boolean {
  const shortAt = memoryStates.get(api)?.shortAt;
  return shortAt !== undefined && Date.now() - shortAt < withinMs;
}

function unmarkLoading(nodes: readonly LeanNode[]): void {
  walkLean(nodes, (node) => {
    node.flags = node.flags.filter((flag) => flag !== LOADING_FLAG);
  });
}

export async function readNodes(app: MacApp): Promise<LeanNode[]> {
  try {
    desktopState(app.api).hidesSecrets = true;
    const startedAt = Date.now();
    const { nodes, read } = await readDesktopLean(app.api);
    app.page = pageMark(nodes);
    app.showsPage = holdsPage(nodes);
    app.isPageUnfinished = read.pageUnfinished;
    app.isPageStopped = read.pageStopped ?? isKnownStopped(app, nodes);
    if (app.isPageStopped) unmarkLoading(nodes);
    app.load = read.pageLoad;
    noteMemory(app, read.memoryBackBefore, startedAt);
    noteMemory(app, read.memoryBack, Date.now());
    app.hidesLoading = app.lazyTree && !tellsLoading(app) && nodes.some(isChromiumWindow);
    app.seen = nodes;
    app.seenWindows = read.truncated ? undefined : read.windows;
    app.seenAt = Date.now();
    noteOpenEvent(app, nodes);
    return nodes;
  } catch (err) {
    if (isNoWindow(err)) return [];
    throw err;
  }
}

export interface AppState {
  /** An alert that keeps the user from the rest of the app. */
  alert: { text: string; buttons: string[] } | null;
  /** The name of another app that is in front. */
  otherInFront: string | null;
  /** The URL of the file or folder that the window shows. */
  document: string | null;
  title?: string | null;
}

export function stateOf(app: MacApp): Promise<AppState> {
  return app.api.call<AppState>("App.state", {});
}

/** The text of an element, whole. */
export async function wholeValue(app: MacApp, node: LeanNode): Promise<string | undefined> {
  if (node.handle === undefined) return undefined;
  const { value } = await app.api.call<{ value?: string | null }>("Element.value", {
    element: node.handle,
  });
  return value ?? undefined;
}

const BUSY_TEXT = /^(?:loading|wczytywanie|ładowanie)(?:…|\.{3})?$/i;

function isBusy(nodes: readonly LeanNode[]): boolean {
  let busy = false;
  walkLean(nodes, (node) => {
    const isLoading = BUSY_TEXT.test(node.label ?? node.value ?? "");
    if (isLoading || BUSY_ROLES.test(node.axRole) || node.flags.includes(LOADING_FLAG)) busy = true;
  });
  return busy;
}

export function sheetIn(nodes: readonly LeanNode[]): LeanNode | undefined {
  let sheet: LeanNode | undefined;
  walkLean(nodes, (node) => {
    if (node.role === "sheet") sheet ??= node;
  });
  return sheet;
}

/** The open menu, or the innermost one, which comes first. */
export function openMenu(nodes: readonly LeanNode[]): LeanNode | undefined {
  let menu: LeanNode | undefined;
  walkLean(nodes, (node) => {
    if (node.role === "menu" && node.children.some((item) => item.ref)) menu ??= node;
  });
  return menu;
}

/** An open menu takes the click before a control under it that has the same name. */
function menuFirst(matches: Match[], nodes: readonly LeanNode[], query: Query): Match[] {
  const items = new Set(openMenu(nodes)?.children);
  const best = matches[0]?.closeness;
  const isOfMenu = ({ node, closeness }: Match) => closeness === best && items.has(node);
  const ofMenu = matches.filter(isOfMenu);
  if (query.role || query.near || query.nth || ofMenu.length === 0) return matches;
  return [...ofMenu, ...matches.filter((match) => !isOfMenu(match))];
}

/** Some windows tell of progress for good, so one at work only has to stay the same for longer. */
const BUSY_FACTOR = 3;
/** Nothing else comes up under a sheet that waits for an answer. */
const SHEET_STILL_MS = 1_000;

/** Follows the reads of one wait, and says when the screen has stopped changing. */
class Stillness {
  private last?: string;
  private since = Date.now();
  private busy = false;
  private underSheet = false;

  constructor(private readonly stillMs: number) {}

  /** Counts from an earlier read, when nothing has acted on the app since. */
  static since({ seen, seenAt }: MacApp, stillMs: number): Stillness {
    const stillness = new Stillness(stillMs);
    if (seen && seenAt !== undefined) {
      stillness.note(seen);
      stillness.since = seenAt;
    }
    return stillness;
  }

  note(nodes: readonly LeanNode[]): void {
    const now = leanFingerprint(nodes);
    if (now !== this.last) this.since = Date.now();
    this.last = now;
    this.busy = isBusy(nodes);
    this.underSheet = sheetIn(nodes) !== undefined;
  }

  isOver(): boolean {
    return Date.now() - this.since >= this.neededMs();
  }

  private neededMs(): number {
    if (this.busy) return this.stillMs * BUSY_FACTOR;
    return this.underSheet ? Math.min(this.stillMs, SHEET_STILL_MS) : this.stillMs;
  }
}

export interface WaitOptions {
  /** Waits this long whatever the screen does, unless `stillMs` is given. */
  timeoutMs?: number;
  /** A screen that stays the same this long ends the wait. The default holds without a timeout. */
  stillMs?: number;
  signal?: AbortSignal;
  /** Whether more of the screen is still to come, so that it may stay the same for longer. */
  isIncomplete?: (nodes: readonly LeanNode[]) => boolean;
}

/**
 * Reads the screen until `reached` answers with something, or gives up. The
 * last read comes back either way.
 */
export async function readUntil<T>(
  app: MacApp,
  reached: (nodes: LeanNode[], elapsedMs: number) => T | undefined | Promise<T | undefined>,
  { timeoutMs, stillMs, signal, isIncomplete }: WaitOptions = {}
): Promise<{ found?: T; nodes: LeanNode[] }> {
  const started = Date.now();
  const stillness = new Stillness(stillMs ?? (app.starting ? STARTING_STILL_MS : STILL_MS));
  const endsWhenStill = timeoutMs === undefined || stillMs !== undefined;
  const isOver = (nodes: readonly LeanNode[]) =>
    Date.now() - started >= (timeoutMs ?? FIND_TIMEOUT_MS) ||
    (endsWhenStill && stillness.isOver() && !isIncomplete?.(nodes));
  while (true) {
    signal?.throwIfAborted();
    const nodes = await readNodes(app);
    const found = await reached(nodes, Date.now() - started);
    if (found !== undefined) {
      app.starting = false;
      return { found, nodes };
    }
    stillness.note(nodes);
    if (isOver(nodes)) return { nodes };
    await sleep(POLL_MS);
  }
}

/** Waits until the screen has not changed for `stillMs`, for `timeoutMs` at most. */
export async function waitUntilStill(
  app: MacApp,
  { stillMs, timeoutMs, signal }: { stillMs: number; timeoutMs: number; signal?: AbortSignal }
): Promise<void> {
  const stillness = new Stillness(stillMs);
  const isStill = (nodes: LeanNode[]) => {
    stillness.note(nodes);
    return stillness.isOver() || undefined;
  };
  await readUntil(app, isStill, { timeoutMs, signal });
}

/** The same before a step has acted, so that what showed since the last read counts as well. */
export async function waitUntilStillSinceRead(
  app: MacApp,
  { stillMs, timeoutMs, signal }: { stillMs: number; timeoutMs: number; signal?: AbortSignal }
): Promise<void> {
  const stillness = Stillness.since(app, stillMs);
  const isStill = (nodes: LeanNode[]) => {
    stillness.note(nodes);
    return stillness.isOver() || undefined;
  };
  await readUntil(app, isStill, { timeoutMs, signal });
}

/** Waits until a screen that tells of progress is done with it, or stays the same. */
export async function waitUntilDone(
  app: MacApp,
  { stillMs, timeoutMs, signal }: { stillMs: number; timeoutMs: number; signal?: AbortSignal }
): Promise<LeanNode[]> {
  const isDone = (nodes: LeanNode[]) => !isBusy(nodes) || undefined;
  return (await readUntil(app, isDone, { stillMs, timeoutMs, signal })).nodes;
}

const PAGE_TIMEOUT_MS = 8_000;
const SHEET_TIMEOUT_MS = 800;

function showsSheet(nodes: readonly LeanNode[], handle: number): boolean {
  let found = false;
  walkLean(nodes, (node) => {
    if (node.role === "sheet" && node.handle === handle) found = true;
  });
  return found;
}

/** Waits for the page that the last step opens, so that nothing on the old one passes for it. */
export async function letPageOpen(app: MacApp, signal?: AbortSignal): Promise<void> {
  const { page, stillMs } = app.leaving ?? {};
  if (page === undefined) return;
  app.leaving = undefined;
  const isNew = (nodes: LeanNode[]) => {
    const now = pageMark(nodes);
    return (now !== undefined && now !== page) || undefined;
  };
  const { found, nodes } = await readUntil(app, isNew, {
    timeoutMs: PAGE_TIMEOUT_MS,
    stillMs,
    signal,
  });
  if (!found && isBusy(nodes)) await readUntil(app, isNew, { timeoutMs: PAGE_TIMEOUT_MS, signal });
}

/** Waits for the sheet whose button was pressed to close: it takes keys until it has. */
export async function letSheetClose(app: MacApp, signal?: AbortSignal): Promise<void> {
  const sheet = app.leaving?.sheet;
  if (sheet === undefined) return;
  app.leaving = undefined;
  const isClosed = (nodes: LeanNode[]) => !showsSheet(nodes, sheet) || undefined;
  await readUntil(app, isClosed, { timeoutMs: SHEET_TIMEOUT_MS, signal });
}

const LIST_ROLES: ReadonlySet<string> = new Set(["outline", "table", "list", "scroll"]);

function hidesRows(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, ({ role, flags }) => {
    if (LIST_ROLES.has(role) && flags.some((flag) => flag.endsWith(" hidden"))) found = true;
  });
  return found;
}

/** Scrolls to what the query names, or first to what it has to be near. */
async function reveal(app: MacApp, query: Query, nodes: readonly LeanNode[]): Promise<void> {
  const { near } = query;
  const text = near && !showsAnchor(nodes, near, query) ? near : query.text;
  if (!text) return;
  await app.api.call("Element.reveal", { text }).catch(() => undefined);
}

/** Whether what a weaker match only resembles can be further down the page or the list. */
function mayHideExact({ use, text, near, nth }: Query, nodes: readonly LeanNode[]): boolean {
  if (use !== "press" || !text || isRef(text) || near || nth) return false;
  return holdsPage(nodes) || hidesRows(nodes);
}

/**
 * Scrolls to the element out of view that carries exactly the text of the query. Where the ones in
 * view only hold the text, the only control whose name goes on after it is meant as well.
 */
async function revealExact(
  app: MacApp,
  { text, role }: Query,
  shown: Match,
  matchesIn: (nodes: LeanNode[]) => Match[]
): Promise<{ matches: Match[]; nodes: LeanNode[] } | undefined> {
  const reply = await app.api
    .call<{ found?: boolean; goesOn?: string }>("Element.reveal", {
      text,
      role,
      exact: true,
      mayGoOn: shown.closeness > 1 || (shown.closeness === 1 && !shown.node.actionable),
    })
    .catch(() => undefined);
  if (!reply?.found) return undefined;
  const nodes = await readNodes(app);
  const matches = matchesIn(nodes);
  const [best] = matches;
  const goesOn = reply.goesOn && comparable(reply.goesOn);
  const isOnlyOne = goesOn && comparable(best?.node.label ?? "").startsWith(goesOn);
  return best?.closeness === 0 || isOnlyOne ? { matches, nodes } : undefined;
}

/** How long the page of a browser can be missing from its window, after a start or a reload. */
const PAGE_ARRIVAL_MS = 4_000;

/** Chromium tells of its window first and of the page in it some time later. */
function untilPageShows({ lazyTree }: MacApp): (nodes: readonly LeanNode[]) => boolean {
  const deadline = Date.now() + PAGE_ARRIVAL_MS;
  return (nodes) => lazyTree && Date.now() < deadline && !holdsPage(nodes);
}

/**
 * The elements a query names, once they show. An exact match is taken at once
 * and a weaker one after a moment; an element scrolled out of view is scrolled to.
 */
export async function waitForMatches(
  app: MacApp,
  query: Query,
  options: WaitOptions = {}
): Promise<{ matches: Match[]; nodes: LeanNode[] }> {
  const isIncomplete = untilPageShows(app);
  const matchesIn = (read: LeanNode[]): Match[] => {
    if (!query.inContent) return findMatches(read, query);
    const closeOfTab = query.use === "press" && closeOfTabMenu(openMenu(read), query);
    if (closeOfTab) return [{ node: closeOfTab, closeness: 0 }];
    const matches = menuFirst(findMatches(read, { ...query, nth: undefined }), read, query);
    const keep = query.use === "field" ? withoutBrowserFields : withoutStrays;
    const meant = keep(matches, read, query, app.lazyTree);
    const chosen = query.nth ? meant.slice(query.nth - 1, query.nth) : meant;
    return withoutClosers(chosen, read, query, app.lazyTree);
  };
  const mayBeInPage = (matches: Match[], read: LeanNode[]) =>
    query.inContent === true && isOfBrowser(matches, read, app.lazyTree);
  let reveals = 0;
  let stillness = new Stillness(REVEAL_AFTER_STILL_MS);
  const listStillness = new Stillness(REVEAL_IN_LIST_MS);
  const { found, nodes } = await readUntil(
    app,
    async (read, elapsedMs) => {
      const matches = matchesIn(read);
      const isLate = elapsedMs >= EXACT_GRACE_MS[query.use] && !isIncomplete(read);
      const isSure = matches[0]?.closeness === 0 || isLate;
      if (matches.length > 0 && isSure) {
        const isWeak = matches[0]!.closeness > 0 || mayBeInPage(matches, read);
        const mayHide = isWeak && mayHideExact(query, read);
        const revealed = mayHide && (await revealExact(app, query, matches[0]!, matchesIn));
        return revealed || { matches, nodes: read };
      }
      stillness.note(read);
      listStillness.note(read);
      const mayReveal =
        stillness.isOver() || (reveals === 0 && listStillness.isOver() && hidesRows(read));
      if (matches.length === 0 && reveals < REVEAL_ATTEMPTS && mayReveal) {
        reveals++;
        await reveal(app, query, read);
        stillness = new Stillness(REVEAL_AFTER_STILL_MS);
        const revealed = await readNodes(app);
        const [best, ...others] = matchesIn(revealed);
        if (best?.closeness === 0) return { matches: [best, ...others], nodes: revealed };
      }
      return undefined;
    },
    { ...options, isIncomplete }
  );
  return found ?? { matches: [], nodes };
}

interface Size {
  width: number;
  height: number;
}

export interface WindowShot {
  jpeg: Buffer;
  width: number;
  height: number;
  /** When it was taken, unless a step asked for it. */
  taken?: string;
  /** For a part of the window: its left, top, right, and bottom in the last picture of the whole. */
  corners?: number[];
}

export class SecretShown extends Error {
  constructor() {
    super("a password shows in the window, so no picture is taken");
  }
}

/**
 * A picture of the window, whose pixels later steps may name as points. A picture of a part names
 * none, as a model goes on with the points of the whole.
 */
export async function takeShot(app: MacApp): Promise<WindowShot> {
  if (showsSecret(await readNodes(app))) throw new SecretShown();
  const part = app.closeView?.part;
  const size = app.closeView ? SHARP_IMAGE : IMAGE;
  const { jpeg, ...shown } = await macosWindowImage(app.api, { ...size, part });
  const { width, height } = shown;
  if (part && app.shot) return { jpeg, width, height, corners: cornersIn(app.shot, part) };
  app.shot = shown;
  return { jpeg, width, height };
}

const cornersIn = ({ width, height }: Size, part: MacosScreenRect) =>
  [
    part.x * width,
    part.y * height,
    (part.x + part.width) * width,
    (part.y + part.height) * height,
  ].map(Math.round);

/** From now on the pictures of the app are sharp, and show the part between two corners. */
export function lookCloser(app: MacApp, corners?: readonly number[]): void {
  app.closeView = { part: corners && app.shot && partBetween(corners, app.shot) };
}

/** For an app that is opened again: its last picture still names its points. */
export function keepPictureOf(before: MacApp, app: MacApp): void {
  app.shot = before.shot;
  app.closeView = before.closeView;
}

export function showWholeWindow(app: MacApp): void {
  if (app.closeView) app.closeView = {};
}

function partBetween(
  [x1 = 0, y1 = 0, x2 = 0, y2 = 0]: readonly number[],
  { width, height }: Size
): MacosScreenRect | undefined {
  const across = [x1, x2].map((x) => Math.min(1, Math.max(0, x / width))).sort((a, b) => a - b);
  const down = [y1, y2].map((y) => Math.min(1, Math.max(0, y / height))).sort((a, b) => a - b);
  const shown = {
    x: across[0]!,
    y: down[0]!,
    width: across[1]! - across[0]!,
    height: down[1]! - down[0]!,
  };
  return Math.min(shown.width, shown.height) < SMALLEST_PART ? undefined : shown;
}

/** The place in the window, as a fraction of it, of a pixel of the last screenshot. */
export async function pointOfPixel(app: MacApp, [x, y]: readonly number[]): Promise<Point> {
  const { shot } = app;
  if (!shot) {
    throw new Error(
      `[${x}, ${y}] is a point in a screenshot, and none of ${app.name} was taken yet`
    );
  }
  if (x! < 0 || y! < 0 || x! > shot.width || y! > shot.height) {
    throw new Error(
      `[${x}, ${y}] is outside the last screenshot of the window (${shot.width}x${shot.height})`
    );
  }
  const frame = await app.api.call<MacosScreenRect>("Window.frame");
  const screenX = shot.frame.x + (x! / shot.width) * shot.frame.width;
  const screenY = shot.frame.y + (y! / shot.height) * shot.frame.height;
  return { x: (screenX - frame.x) / frame.width, y: (screenY - frame.y) / frame.height };
}
