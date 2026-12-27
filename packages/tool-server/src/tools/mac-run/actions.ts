import { setTimeout as sleep } from "node:timers/promises";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import { macosAppIdFromBundleId, resolveDevice } from "../../utils/device-info";
import {
  findInstalledMacosApp,
  macosDesktopWindowAppears,
  openOnMac,
  readMacosClipboard,
  type InstalledMacosApp,
  type OpenedMacosApp,
} from "../../utils/macos-desktop";
import { leanFingerprint } from "../../utils/macos-desktop-screen";
import { actOnMacosElement, chooseMenuItem } from "../../utils/macos-element-target";
import { fileAt, selectOnly } from "../../utils/macos-files";
import {
  macosClick,
  macosMouse,
  macosPressKeys,
  macosScroll,
  macosTypeText,
  resolveMacosApp,
  MACOS_DRAG_STILL,
  type MacosKeyTaker,
  type MacosScreenRect,
} from "../../utils/macos-input";
import { focusForKeys, keyTakerLine } from "../../utils/macos-key-focus";
import type { MacosModifier } from "../../utils/macos-modifiers";
import { runPointerDrag, type Point } from "../../utils/pointer-drag";
import {
  comparable,
  focusedLean,
  isRepeated,
  leanLine,
  quoted,
  walkLean,
  withoutMarks,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import { isCalendarEvent, requireNamedEvent, requireOneEvent, requireUncovered } from "./covered";
import { isPlainText, requireNamedText } from "./plain-text";
import { reachInPage, requireOpenInPage } from "./page-cover";
import { checkOfDrag, checkOfKeys, UNSURE_PLACE, type PlaceCheck } from "./file-place";
import { filesTakenAt } from "./selected-files";
import { isInState, isStateWord, OFF, ON } from "./state";
import {
  controlsBetween,
  elementToUse,
  findMatches,
  isChoice,
  isField,
  isRef,
  isSameName,
  onlyControlIn,
  takesText,
  type Match,
  type Query,
} from "./find";
import {
  arrivedTextFocus,
  FINDER,
  FOCUS_ARRIVAL_MS,
  focusedElement,
  hasFocus,
  hasMoved,
  hasTextFocus,
  lostFocus,
  takesKeys,
  textFocus,
  type FocusMove,
  type TextFocus,
} from "./focus";
import {
  answersDialogs,
  canSend,
  isPlainButton,
  isSearch,
  SEARCHES,
  mayNeedYes,
  NeedsConsent,
  QUIT_KEY,
  quitsApp,
  type ConsentGuard,
} from "./consent";
import {
  asWritten,
  canBeFrom,
  leftAsShown,
  dateEntry,
  entryArrival,
  halfApart,
  isDateFocus,
  isForSegment,
  isSegmentFocus,
  requireRealDate,
  requireUnbroken,
  stepsToFirstPart,
  shownDate,
  segmentsOf,
  textOfEntry,
  type DateEntry,
  withNumberInput,
  type DateArrival,
  withLeft,
} from "./date-field";
import {
  focusedPageDate,
  pageDateNamed,
  requirePageDate,
  typePageDate,
  type PageDate,
} from "./page-date";
import { alertHiding, alertText, sheetAround, sheetOver } from "./guard";
import { titlesToMake, type TitlesAhead } from "./new-reminders";
import { entryIn, formAfter, formLeaves, isUnsaved, leavesEdit } from "./open-edit";
import {
  isHistoryButton,
  leavePage,
  mayOpenPage,
  pageBeforeReturn,
  pageToLeave,
  requireClickOnNew,
  type PageShown,
} from "./page-load";
import { browserFields, canLeavePage, holdsPage } from "./page";
import {
  openMenu,
  pointOfPixel,
  readNodes,
  readUntil,
  stateOf,
  tellsLoading,
  waitForMatches,
  waitUntilDone,
  waitUntilStill,
  waitUntilStillSinceRead,
  wholeValue,
  type Entry,
  type Leaving,
  type MacApp,
  type WaitOptions,
  type AppState,
} from "./screen";
import { takeAhead, type StartedAhead } from "./ahead";
import {
  letClickTurnSettings,
  letSettingsTurn,
  settingsTitleBefore,
  type SettingsPanes,
} from "./settings-page";
import { hidesChoice, isChosen } from "./choice";
import { comesToRest, startOf } from "./ready";
import {
  choiceOutcome,
  itemOutcome,
  markOutcome,
  panelOutcome,
  saveOutcome,
  chosenOutcome,
  toggleOutcome,
  windowOutcome,
  type Outcome,
} from "./outcome";
import { isOfBrowser, toolsStartingWith, unclearPlace } from "./stray";
import {
  choiceProof,
  chosenProof,
  itemProof,
  panelProof,
  saveProof,
  toggleProof,
  windowProof,
} from "./proof";
import { forgetStart, letEventBeOffered, requireWholeLine } from "./quick-event";
import { processOf, requireQuit } from "./quit";
import { spareDateField } from "./day-field";
import { changesByMenu, isCalendar, isReminders } from "./entry-change";
import { menuPathOf, nameOfStep, secondsOf, targetOf, type MacStep, type MacTarget } from "./steps";
import type { LiveMenuItem } from "./commands/find";
import { excerpt, wholeOf } from "./whole-text";
import { hidesText } from "../../utils/macos-secret-fields";
import { holdsCopiedSecret, isForSecret, noteCopied, tellsNoContent } from "./hidden-text";

/** What each action of `mac-run` does. Each one returns what the caller has to know, if anything. */

export interface StepContext {
  app: MacApp;
  signal?: AbortSignal;
  /** The step before can have opened something that takes the next keys. */
  afterOpening: boolean;
  /** The app is still busy with what the step before told it, and could miss a command. */
  mayMissCommand: boolean;
  /** What had the focus before the command of the step before, which may still move it. */
  focusBefore?: string;
  /** The step before pressed keys that often open a panel. */
  dialogMayOpen?: boolean;
  /** When the command of the step before was done, if the app answered it and left the focus where it was. */
  focusKeptAt?: number;
  /** The next step needs no wait for the effect of these keys. */
  keysFollow: boolean;
  /** The entry that Return ended last. */
  entry?: Entry;
  /** Set by a click that leaves the form which the last text went into. */
  leavesEdit?: boolean;
  /** The last step that acted clicked or dragged at a point of the picture. */
  afterPoint?: boolean;
  /** The next step clicks another point of the picture. */
  clickFollows?: boolean;
  /** When the last text went out, as a time of `Date.now()`. */
  typedAt: number;
  /** Throws before a click that the user has to agree to. */
  consent?: ConsentGuard;
  menuItem?: MenuLookup;
  /** The caller asks for `proof`. */
  wantsProof?: boolean;
  /** The caller can ask at the end whether the result of this step still holds. */
  keepsOutcome?: boolean;
  /** Set by a step whose result can be read again. */
  outcome?: Outcome;
  /** What the next step waits to be gone, when the caller asks for `proof`. */
  goneNext?: string;
  /** The app ahead of the last step that acted. */
  stateBefore?: AppState;
  /** The page that showed right before the step sent its Return. */
  pageAtReturn?: PageShown;
  /** What had the focus right before the text of the step went out. */
  typedInto?: TextFocus;
  /** The text as it went out. */
  typedText?: string;
  /** The lists or reminders that the text is to make, when none of that name was there before. */
  titlesToMake?: readonly string[];
  /** The same, as the step right before found it. */
  titlesAhead?: TitlesAhead;
  /** What the last text of the script was, unless a key after it can have selected it. */
  ownText?: string;
  /** The element that took it, as `TextFocus.element`. */
  ownTextElement?: number | null;
  /** Set by a step that typed into a field for a date or a time, with what the field shows since. */
  typedDate?: { arrival: DateArrival; shown?: string };
  /** The step went behind the text of the field before it typed. */
  typedAtEnd?: boolean;
  /** The field is for a secret, so its text is not told. */
  typedHidden?: boolean;
  /** The field that took the text of the step, for a proof. Missing when the step names it only loosely. */
  typedField?: string;
  /** The handle of that field, when the step looked it up. */
  typedHandle?: number;
  /** The step before was to make something new, whose field gets the text. */
  afterNew?: boolean;
  /** Set by a click in a field whose text the app offers to type over. */
  clicksOffer?: boolean;
  /** Set by a step that saw its own result. */
  proof?: string;
  /** Set by an `expect` that found its text only as the input of a form that is open. */
  isUnsaved?: boolean;
  /** A step that tells the app to quit is only done once the app has. */
  checksQuit?: boolean;
  /** Set by a step that ended the app. */
  hasQuit?: boolean;
}

/** The item of a menu path as it is now, null when there is none, and undefined when unknown. */
export type MenuLookup = (
  path: readonly string[],
  app: string,
  waitMs?: number
) => Promise<LiveMenuItem | null | undefined>;

// ── Opening ─────────────────────────────────────────────────────────────────

const STARTED_WINDOW_MS = 3_000;
/** How long an app may take for its start before `open` fails. */
const START_LIMIT_MS = 15_000;
const START_POLL_MS = 100;
const LAZY_WINDOW_MS = 15_000;
const RUNNING_WINDOW_MS = 1_000;
const RUNNING_LAZY_WINDOW_MS = 4_000;
const FIRST_PAGE_STILL_MS = 2_000;
const IS_PATH = /^[~/]/;
const IS_WEB_PAGE = /^https?:/i;
const IS_URL = /^[a-z][a-z0-9+.-]*:/i;

async function installedApp(name: string): Promise<InstalledMacosApp> {
  const found = await findInstalledMacosApp(name);
  if (!("closest" in found)) return found;
  const closest = found.closest.length > 0 ? ` Installed: ${found.closest.join(", ")}.` : "";
  throw new Error(
    `No app is called "${name}".${closest} A file or folder needs its path, such as ~/Desktop/${name}.`
  );
}

/** Whether an `open` step names an app, and no file or URL. */
export function namesApp({ text }: MacStep): boolean {
  return /\.app\/?$/.test(text) || !(IS_PATH.test(text) || IS_URL.test(text));
}

export interface OpenOptions {
  registry: Registry;
  startedAhead: StartedAhead;
  settingsPanes?: () => SettingsPanes;
  signal?: AbortSignal;
}

export async function openTarget(
  step: MacStep,
  { registry, startedAhead, settingsPanes, signal }: OpenOptions
): Promise<MacApp> {
  const target = step.text;
  const isApp = namesApp(step);
  const withApp = isApp ? undefined : step.with;
  const byPath = isApp && IS_PATH.test(target);
  const appPath = byPath
    ? target
    : isApp || withApp
      ? (await installedApp(withApp ?? target)).path
      : undefined;
  const asked = { path: appPath, url: isApp ? undefined : target };
  const before = await settingsTitleBefore(target);
  const opened = await openOnMac(asked);
  try {
    const app = await takeOver({ registry, startedAhead, signal }, step, opened);
    const turn = { url: target, isStart: opened.started, before, panes: settingsPanes };
    await letSettingsTurn(app, turn, signal);
    return app;
  } catch (err) {
    if (opened.started || !hasQuit(err)) throw err;
    return takeOver({ registry, startedAhead, signal }, step, await openOnMac(asked));
  }
}

/** An app that was still quitting when it was asked to open is gone right after. */
function hasQuit(err: unknown): boolean {
  return getFailureSignal(err)?.error_code === FAILURE_CODES.MACOS_APP_NOT_RUNNING;
}

/** Brings the opened app to the point where it takes the next step. */
async function takeOver(
  { registry, startedAhead, signal }: OpenOptions,
  step: MacStep,
  opened: OpenedMacosApp
): Promise<MacApp> {
  const target = step.text;
  const device = resolveDevice(macosAppIdFromBundleId(opened.bundleId));
  const api = await resolveMacosApp(registry, device, "mac-run");
  if (!api.outOfProcess?.()) {
    throw new Error(
      `${opened.name} was started by argent with its library, so mac-run cannot drive it: use describe and gesture-tap with udid ${device.id}`
    );
  }
  const wasAhead = await takeAhead(opened.bundleId, startedAhead);
  const isStarting = opened.started || wasAhead;
  const [startedMs, runningMs] = opened.lazyTree
    ? [LAZY_WINDOW_MS, RUNNING_LAZY_WINDOW_MS]
    : [STARTED_WINDOW_MS, RUNNING_WINDOW_MS];
  const startLimit = Date.now() + START_LIMIT_MS;
  const windowMs = isStarting ? startedMs : runningMs;
  const showsWindow = await macosDesktopWindowAppears(opened.bundleId, windowMs);
  const app: MacApp = {
    api,
    udid: device.id,
    name: opened.name,
    starting: isStarting,
    awaitsCommand: isStarting,
    lazyTree: opened.lazyTree === true,
  };
  if (isStarting && !showsWindow) await letStart(app, opened.bundleId, startLimit, signal);
  await keepInFront(app, opened.path);
  if (IS_WEB_PAGE.test(target)) app.leaving = { page: "", stillMs: FIRST_PAGE_STILL_MS };
  // Until its first read, a Chromium or Electron app tells nothing of its focus.
  if (opened.lazyTree) await readNodes(app);
  if (!namesApp(step) && IS_PATH.test(target)) {
    const nodes = await windowOf(app, target);
    if (opened.bundleId === FINDER && showsColumns(nodes)) await goIntoColumn(app);
  }
  return app;
}

/** Waits on for the window of an app that is not through its start. Some apps never show one. */
async function letStart(
  app: MacApp,
  bundleId: string,
  limit: number,
  signal?: AbortSignal
): Promise<void> {
  let start = await startOf(app);
  if (start.isOver) return;
  while (!start.isOver && Date.now() < limit) {
    signal?.throwIfAborted();
    if (await macosDesktopWindowAppears(bundleId, START_POLL_MS)) return;
    start = await startOf(app);
  }
  if (!start.answers) throw new Error(`${app.name} started, but shows no window yet`);
  await macosDesktopWindowAppears(bundleId, Math.min(STARTED_WINDOW_MS, limit - Date.now()));
}

const FRONT_TRIES = 3;

/** Asks again for an app that lost the front while it opened, and fails when it can't keep it. */
async function keepInFront(app: MacApp, path: string): Promise<void> {
  let { otherInFront } = await stateOf(app);
  for (let tries = 1; otherInFront && tries < FRONT_TRIES; tries++) {
    await openOnMac({ path });
    ({ otherInFront } = await stateOf(app));
  }
  if (otherInFront) {
    throw new Error(`${app.name} opened, but ${otherInFront} has the front again`);
  }
}

function showsColumns(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, ({ axRole }) => {
    if (axRole === "AXBrowser") found = true;
  });
  return found;
}

/** In columns, Finder leaves the focus beside the folder it opened, so Select All would take its neighbors. */
async function goIntoColumn(app: MacApp): Promise<void> {
  await macosPressKeys(app.api, "arrow-right", { settle: true });
}

const FILE_WINDOW_MS = 3_000;

/** Waits for the window of the file, which an app shows some time after it came to the front. */
async function windowOf(app: MacApp, path: string): Promise<LeanNode[]> {
  const file = path.replace(/\/+$/, "").split("/").at(-1)!;
  const stem = comparable(file.replace(/\.[^.]+$/, ""));
  const isShown = (nodes: LeanNode[]) =>
    nodes.some((node) => node.axRole === "AXWindow" && comparable(node.label ?? "").includes(stem));
  const isThere = (nodes: LeanNode[]) => isShown(nodes) || showsColumns(nodes) || undefined;
  return (await readUntil(app, isThere, { timeoutMs: FILE_WINDOW_MS })).nodes;
}

// ── Finding ─────────────────────────────────────────────────────────────────

const OPTIONAL_WAIT_MS = 800;
const STARTING_OPTIONAL_WAIT_MS = 4_000;
/** A dialog can come seconds after the command that opens it. */
const OPENING_STILL_MS = 3_000;
/** What a step may go on without is given up once the screen stayed the same this long. */
const OPTIONAL_STILL_MS = 2_000;
/** A wait gives up on a screen that stays the same this long. */
const WAIT_STILL_MS = 2_500;
/** What a click on a point of a picture leads to shows soon, or the point was a wrong guess. */
const AFTER_POINT_STILL_MS = 1_200;
/** The part of the time a step names that the screen has to stay the same for the wait to end early. */
const TIMEOUT_STILL_SHARE = 0.25;

function waitOf(
  { timeout, optional }: MacStep,
  { app, signal, mayMissCommand, afterPoint }: StepContext
): WaitOptions {
  if (timeout === undefined && !optional) {
    return mayMissCommand && !app.starting ? { stillMs: OPENING_STILL_MS, signal } : { signal };
  }
  if (timeout === undefined) {
    return app.starting
      ? { timeoutMs: STARTING_OPTIONAL_WAIT_MS, stillMs: OPTIONAL_WAIT_MS, signal }
      : { timeoutMs: OPTIONAL_WAIT_MS, signal };
  }
  const timeoutMs = timeout * 1000;
  if (afterPoint) return { timeoutMs, stillMs: AFTER_POINT_STILL_MS, signal };
  const stillMs = Math.max(WAIT_STILL_MS, timeoutMs * TIMEOUT_STILL_SHARE);
  return { timeoutMs, stillMs: optional ? OPTIONAL_STILL_MS : stillMs, signal };
}

export class NotFound extends Error {}

function queryText(query: Query): string {
  const parts = [query.role, query.text && `"${query.text}"`, query.near && `near "${query.near}"`];
  return parts.filter(Boolean).join(" ");
}

function nothingMatches(query: Query): NotFound {
  return new NotFound(`nothing on the screen matches ${queryText(query)}`);
}

/** Names what a click did not take because it only resembles the text and is no content of the window. */
function onlyOutside(
  query: Query,
  nodes: readonly LeanNode[],
  { lazyTree }: MacApp
): NotFound | undefined {
  const strays = query.inContent ? findMatches(nodes, query) : [];
  const [stray] = strays;
  if (!stray) return undefined;
  const unclear = unclearPlace(strays, nodes, query, lazyTree);
  if (unclear) return new NotFound(`${queryText(query)} ${unclear}`);
  const tools = toolsStartingWith(strays, nodes, query, lazyTree);
  if (tools.length > 1) {
    const names = tools.map((tool) => leanLine({ ...tool, focused: false }, NOTE_CUT, false));
    return new NotFound(
      `${queryText(query)} fits ${tools.length} controls in the toolbar, so nothing was clicked: use the full name of one of ${names.join(", ")}`
    );
  }
  const place = holdsPage(nodes) ? "page" : "content of the window";
  const undone = query.use === "field" ? "typed" : "clicked";
  return new NotFound(
    `nothing in the ${place} matches ${queryText(query)}, only ${leanLine(stray.node)} outside it, so nothing was ${undone}`
  );
}

const TARGETS_TOLD = 5;

/** Names the controls that only together have the words of a step, since it can mean either. */
function severalControls(query: Query, nodes: readonly LeanNode[]): NotFound | undefined {
  if (!query.oneControl) return undefined;
  const controls = controlsBetween(nodes, query).slice(0, TARGETS_TOLD);
  if (controls.length === 0) return undefined;
  const names = controls.map((node) => leanLine({ ...node, focused: false }, NOTE_CUT, false));
  return new NotFound(
    `no one control is called ${queryText(query)}, so nothing was done: name one of ${names.join(", ")}`
  );
}

/** Tells of the alert as well that keeps the rest of the app from showing. */
async function missing(query: Query, app: MacApp): Promise<NotFound> {
  const refusal = nothingMatches(query);
  const alert = (await stateOf(app).catch(() => undefined))?.alert;
  return alert ? new NotFound(`${refusal.message}, and ${alertText(alert)}`) : refusal;
}

interface Found {
  node: LeanNode;
  /** The read that the node comes from. */
  nodes: LeanNode[];
  matches: Match[];
}

async function findElement(query: Query, step: MacStep, context: StepContext): Promise<Found> {
  const { matches, nodes } = await waitForMatches(context.app, query, waitOf(step, context));
  const best = matches[0];
  if (!best) {
    const refusal = onlyOutside(query, nodes, context.app) ?? severalControls(query, nodes);
    throw refusal ?? (await missing(query, context.app));
  }
  return { node: elementToUse(best.node, nodes, query), nodes, matches };
}

function queryOf(target: string, step: MacStep, use: Query["use"]): Query {
  const { role, near, nth } = step;
  return { text: target || undefined, role, near, nth, use };
}

function centerOf({ frame }: LeanNode): Point {
  return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

/** What to tell of a match that is not plainly what the step asked for. */
function tellMatch(text: string, { node, matches }: Found): string | undefined {
  const best = matches[0]!;
  const alike = matches.filter(({ closeness }) => closeness === best.closeness).length;
  if (best.closeness === 0 && alike === 1) return undefined;
  const line = leanLine({ ...node, focused: false }, NOTE_CUT, false);
  return alike > 1 && text ? `took ${line}, first of ${alike}` : `took ${line}`;
}

/** The state of a control that only resembles what the step names proves nothing about the step. */
function isNamedExactly({ matches }: Found): boolean {
  return matches[0]?.closeness === 0;
}

function rowOf({ node, nodes }: Found): LeanNode | undefined {
  let row: LeanNode | undefined;
  walkLean(nodes, (candidate) => {
    if (isRepeated(candidate) && candidate.label && holds(candidate, node.ref)) row = candidate;
  });
  return row;
}

/** The row that `near` led to. */
function tellRow(found: Found): string | undefined {
  const row = rowOf(found);
  return row && `in ${quoted(row.label!, NOTE_CUT)}`;
}

/** Whether the next step waits for the row of this control to go, as a list does with what is ticked off. */
function isRowToGo(found: Found, goneNext: string | undefined): boolean {
  if (!goneNext) return false;
  return comparable(rowOf(found)?.label ?? "").includes(comparable(goneNext));
}

const NOTE_CUT = 60;

// ── Pointer ─────────────────────────────────────────────────────────────────

export interface ClickKind {
  button?: "left" | "right";
  clickCount?: number;
}

const MODIFIERS: Record<string, MacosModifier> = {
  command: "command",
  cmd: "command",
  shift: "shift",
  option: "option",
  alt: "option",
  control: "control",
  ctrl: "control",
};

function modifiersOf(hold: readonly string[] | undefined): MacosModifier[] {
  return (hold ?? []).map((name) => {
    const modifier = MODIFIERS[name.toLowerCase()];
    if (!modifier) throw new Error(`hold takes command, shift, option or control, not "${name}"`);
    return modifier;
  });
}

/** Where accessibility confirms the element, or its center when it has no ref. A drag takes a row by its text. */
async function placeOf(
  app: MacApp,
  node: LeanNode,
  action: "locate" | "grip" = "locate"
): Promise<Point> {
  if (!node.ref || node.menuPath) return centerOf(node);
  return (await actOnMacosElement(app.api, { ref: node.ref }, action)).center;
}

const TAKES_POINTER: ReadonlySet<string> = new Set(["row", "cell", "text", "link", "image"]);
/** What only holds items can say that it is disabled while they take clicks. */
const HOLDS_ITEMS: ReadonlySet<string> = new Set(["list", "section", "group"]);

/** Rows and texts take the pointer: selecting a row through accessibility leaves some panes as they were. */
function takesPress(node: LeanNode): boolean {
  const isDisabledHolder = HOLDS_ITEMS.has(node.role) && node.flags.includes("disabled");
  return Boolean(node.ref) && !TAKES_POINTER.has(node.role) && !isDisabledHolder;
}

const ENABLED_WAIT = { timeoutMs: 1_500 };

function nodeOf(ref: string | undefined, nodes: readonly LeanNode[]): LeanNode | undefined {
  let found: LeanNode | undefined;
  walkLean(nodes, (node) => {
    if (node.ref === ref) found = node;
  });
  return found;
}

/** A control can be disabled for a moment, while the app or the page is at work. */
async function waitUntilEnabled(app: MacApp, { ref }: LeanNode): Promise<void> {
  const isEnabled = (nodes: LeanNode[]) =>
    !nodeOf(ref, nodes)?.flags.includes("disabled") || undefined;
  await readUntil(app, isEnabled, ENABLED_WAIT);
}

const RADIO_WAIT = { timeoutMs: 300 };

/** An app that is still busy with keys can drop the press, and a second one changes nothing. */
async function pressRadio(app: MacApp, radio: LeanNode): Promise<void> {
  const isChosen = (nodes: LeanNode[]) => {
    const now = nodeOf(radio.ref, nodes);
    return !now || now.flags.includes("checked") || now.flags.includes("selected") || undefined;
  };
  const { found } = await readUntil(app, isChosen, RADIO_WAIT);
  if (!found) await actOnMacosElement(app.api, { ref: radio.ref }, "press");
}

/** Replies whether the pointer clicked, unlike when accessibility pressed the element. */
async function clickNode(
  app: MacApp,
  node: LeanNode,
  kind: ClickKind,
  modifiers: MacosModifier[]
): Promise<boolean> {
  const isPlain = !kind.button && !kind.clickCount && modifiers.length === 0;
  let place: Point | undefined;
  if (isPlain && takesPress(node)) {
    if (node.flags.includes("disabled") && !isField(node)) await waitUntilEnabled(app, node);
    const pressed = await actOnMacosElement(app.api, { ref: node.ref }, "press");
    if (!pressed.enabled && !isField(node)) throw new Error(`${pressed.element} is disabled`);
    if (pressed.performed) {
      if (node.role === "radio") await pressRadio(app, node);
      return false;
    }
    if (pressed.handle !== undefined) place = pressed.center;
  }
  if (node.menuPath) {
    await chooseMenuItem(app.api, node.menuPath, "press");
    return false;
  }
  const shown = place ?? (await placeOf(app, node));
  const isInPage = node.page !== undefined;
  const point = isInPage ? await reachInPage(app, node, shown) : shown;
  const isConfirmed = !isInPage && (await requireUncovered(app, node, point));
  if (app.selection?.clicked === node) app.selection.isConfirmed = isConfirmed;
  await macosClick(app.api, point.x, point.y, { ...kind, modifiers });
  return true;
}

function selectedRows(nodes: readonly LeanNode[]): Set<string> {
  const refs = new Set<string>();
  walkLean(nodes, ({ role, ref, flags }) => {
    if (role === "row" && ref && flags.includes("selected")) refs.add(ref);
  });
  return refs;
}

/** Whether the click selected another row: a list that still loads moves its rows. */
async function missedRow(app: MacApp, { node, nodes }: Found): Promise<boolean> {
  if (node.role !== "row" || !node.ref) return false;
  const before = selectedRows(nodes);
  const after = selectedRows(await readNodes(app));
  return !after.has(node.ref) && [...after].some((ref) => !before.has(ref));
}

function middleOf({ frame }: LeanNode): Point {
  return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

async function clickAll(
  { app, consent }: StepContext,
  matches: readonly Match[],
  modifiers: MacosModifier[]
): Promise<string> {
  const { role } = matches[0]!.node;
  const alike = matches.filter(({ node }) => node.role === role).map(({ node }) => node);
  for (const node of alike) await consent?.beforePress(node, app);
  for (const [index, node] of alike.entries()) {
    const held: MacosModifier[] = index === 0 ? modifiers : [...modifiers, "command"];
    await clickNode(app, node, { clickCount: 1 }, held);
  }
  return `selected ${alike.length}: ${alike.map((node) => node.label ?? node.value ?? node.role).join("; ")}`;
}

const MENU_CLOSED = { stillMs: 100, timeoutMs: 1_000 };

/** An open menu flashes the chosen item before it closes, and only then does what the item says. */
async function letMenuClose(app: MacApp, menu: LeanNode): Promise<void> {
  await untilMenuIsGone(app, menu);
  await waitUntilStill(app, MENU_CLOSED);
}

async function untilMenuIsGone(app: MacApp, menu: LeanNode): Promise<void> {
  const [first] = menu.children;
  const isClosed = (nodes: LeanNode[]) => openMenu(nodes)?.children[0]?.ref !== first?.ref;
  await readUntil(app, (nodes) => isClosed(nodes) || undefined, {
    timeoutMs: MENU_CLOSED.timeoutMs,
  });
}

/** Waits for the menu of the last choice to fade out: until then it takes the keys and clicks. */
export async function letMenuFade(app: MacApp): Promise<void> {
  const { fadingMenu } = app;
  app.fadingMenu = undefined;
  if (fadingMenu) await untilMenuIsGone(app, fadingMenu);
}

const ICONS_STILL_MS = 400;

function showsIcons(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, ({ role, label }) => {
    if (role === "list" && label === "icon view") found = true;
  });
  return found;
}

/** Finder tells nothing of the icons scrolled out of view, so a missing one is scrolled for. */
async function findInFolder(query: Query, step: MacStep, context: StepContext): Promise<Found> {
  const { app } = context;
  const { text } = query;
  if (app.api.bundleId === FINDER && text && !isRef(text)) {
    const { matches, nodes } = await waitForMatches(app, query, { stillMs: ICONS_STILL_MS });
    if (matches.length === 0 && showsIcons(nodes)) {
      await scrollBothWaysTo(text, context).catch(() => undefined);
    }
  }
  return findElement(query, step, context);
}

/** The element to click. While a window has a sheet, only what is in the sheet takes a click. */
async function findToClick(query: Query, step: MacStep, context: StepContext): Promise<Found> {
  const found = await findInFolder(query, step, context);
  const sheet = sheetOver(found.node, found.nodes);
  if (!sheet) return found;
  const matches = findMatches([sheet], query);
  if (!matches[0]) {
    throw new Error(`a dialog is open over ${leanLine(found.node)}, so nothing was clicked`);
  }
  return { ...found, matches, node: elementToUse(matches[0].node, [sheet], query) };
}

/** What has the focus before the step moves it, for the guard of the next keys. */
async function focusToMove(context: StepContext): Promise<number | null | undefined> {
  const isJudged = context.consent && !context.clickFollows;
  return isJudged ? focusedElement(context.app) : undefined;
}

function noteFocusMove(
  app: MacApp,
  from: number | null | undefined,
  by: Omit<FocusMove, "from" | "at"> = {}
): void {
  app.focusMove = from === undefined ? undefined : { from, at: Date.now(), ...by };
}

/** Whether the element is in a page while a field of the browser around it has the keyboard. */
function isOutsidePage({ node, nodes }: Found): boolean {
  return node.page !== undefined && [...browserFields(nodes)].some(({ focused }) => focused);
}

/**
 * A press through accessibility moves the focus of a page only, so the page gets the keyboard
 * first. Chromium gives it only to an element in the page.
 */
async function enterPage(app: MacApp, node: LeanNode): Promise<void> {
  const target = app.lazyTree
    ? { role: node.axRole, element: node.handle }
    : { role: "AXWebArea", element: node.page };
  await app.api.call("Element.act", { ...centerOf(node), ...target, action: "focus" });
}

/**
 * Waits until the keys go where the last click leads: to the field that was clicked, or to
 * another one that the page went to.
 */
async function requireClickedFocus(app: MacApp, isText: boolean): Promise<void> {
  const { focusMove } = app;
  if (!focusMove?.clicked || !canSend(app)) return;
  const { clicked, isOutside } = focusMove;
  const isOnField = isField(clicked);
  if (isOnField && (await takesKeys(app, clicked))) {
    app.focusMove = undefined;
    return;
  }
  const focus = await (isOnField || isText ? arrivedTextFocus(app) : textFocus(app));
  if (hasMoved(focus, focusMove) && (focus.takesText || !isOnField)) return;
  if (isOnField) await focusForKeys(app.api, { ref: clicked.ref });
  else if (isOutside)
    throw new Error(
      `the keyboard stayed outside the page after the click on ${leanLine(clicked)}, so nothing was typed: name the field in \`into\``
    );
}

const isInput = (node: LeanNode) => TYPED_ROLES.has(node.role) || node.role === "date";

const takesInput = (focus: TextFocus) => focus.takesText === true || isDateFocus(focus);

/** A form that is still being laid out can drop the focus right after a click on one of its fields. */
async function requireClickedInput(app: MacApp): Promise<void> {
  const { clickedInput } = app;
  if (!clickedInput || (await hasFocus(app, takesInput, FOCUS_ARRIVAL_MS))) return;
  if (clickedInput.role === "date") {
    await focusForKeys(app.api, { ref: clickedInput.ref });
    if (await hasFocus(app, takesInput, FOCUS_ARRIVAL_MS)) return;
  }
  throw new Error(
    `the keyboard is in no field after the click on ${leanLine(clickedInput)}, so nothing was typed: name the field in \`into\``
  );
}

/** Finder leaves another file selected in some views, and an open menu hides what is selected. */
async function noteFileMenu(at: Point, app: MacApp): Promise<void> {
  app.fileMenu = undefined;
  app.fileMenu = { at, files: await filesTakenAt(at, "menu", app) };
}

async function leaveOnly(name: string, app: MacApp): Promise<void> {
  await selectOnly(app.api, name);
  app.selection = { ...app.selection, only: { name, since: Date.now() } };
}

export async function click(
  target: MacTarget,
  step: MacStep,
  context: StepContext,
  kind: ClickKind = {}
): Promise<string | undefined> {
  const modifiers = modifiersOf(step.hold);
  const { openPopup } = context.app;
  context.app.openPopup = undefined;
  const opens = kind.clickCount === 2;
  const isPlain = !kind.button && !kind.clickCount && modifiers.length === 0;
  const isInFinder = context.app.api.bundleId === FINDER;
  const opensMenu = isInFinder && (kind.button === "right" || modifiers.join() === "control");
  // The menu is for all selected files. Several are meant only when a step has selected them.
  const isForSeveral = opensMenu && context.app.selection?.isSeveral === true;
  const isForOne = opensMenu && !isForSeveral;
  const holdsMore = modifiers.length > 0 && !isForOne;
  const judge = async (node: LeanNode) => {
    await context.consent?.beforePress(node, context.app, opens);
    await context.consent?.beforeUnnamed(node, context.app);
    await context.consent?.beforeToggle(nameOfStep(step), node, context.app);
  };
  context.app.focusMove = undefined;
  context.app.clickedField = undefined;
  context.app.clickedInput = undefined;
  if (Array.isArray(target)) {
    requireClickOnNew(context.app);
    const { x, y } = await pointOfPixel(context.app, target);
    await context.consent?.beforePressAt({ x, y }, context.app, opens);
    const { clickFollows } = context;
    const from = await focusToMove(context);
    const file = isInFinder ? await fileAt(context.app.api, { x, y }) : undefined;
    if (opensMenu) await noteFileMenu({ x, y }, context.app);
    context.app.selection = holdsMore || isForSeveral ? { isSeveral: true } : { at: { x, y } };
    await macosClick(context.app.api, x, y, { ...kind, modifiers, clickFollows });
    if (file && isPlain) await leaveOnly(file, context.app);
    noteFocusMove(context.app, from);
    context.app.pageClickedAt = Date.now();
    return undefined;
  }
  const query = { ...queryOf(target, step, "press"), inContent: true, oneControl: true };
  let found = await findToClick(query, step, context);
  requireOneEvent(context.app, found.matches);
  requireNamedText(context.app, target, found.node, found.matches);
  requireClickOnNew(context.app, found.node);
  await judge(found.node);
  const file = isInFinder ? (found.node.label ?? found.node.value) : undefined;
  if (opensMenu) await noteFileMenu(await placeOf(context.app, found.node), context.app);
  const isSeveral = step.all || holdsMore || isForSeveral;
  context.app.selection = isSeveral
    ? { isSeveral }
    : { at: middleOf(found.node), clicked: found.node };
  if (step.all) return clickAll(context, found.matches, modifiers);
  const menu = openMenu(found.nodes);
  const isInMenu = menu?.children.some(({ ref }) => ref === found.node.ref);
  if (isPlain && isChoice(found.node)) context.app.openPopup = found.node;
  if (menu && isInMenu && isPlain && openPopup) {
    await judgeEdit(step, context, openPopup, found.node.label);
    await choose(openPopup, found.node, menu, target, context);
    return tellMatch(target, found);
  }
  if (menu && !isInMenu) await letMenuClose(context.app, menu);
  const panelName = isPlain ? panelNameIn(found.nodes) : undefined;
  const clickedAt = Date.now();
  const from = await focusToMove(context);
  const isOutside = isPlain && from !== undefined && isOutsidePage(found);
  if (isOutside) await enterPage(context.app, found.node);
  const clicked = isPlain ? await fieldToGoBehind(context, withNumberInput(found).node) : undefined;
  const page = pageToLeave(context.app, found.nodes);
  let byPointer: boolean;
  try {
    byPointer = await clickNode(context.app, found.node, kind, modifiers);
  } catch (err) {
    if (!(err instanceof InvalidToolInputError) || isRef(target)) throw err;
    found = await findToClick(query, step, context);
    await judge(found.node);
    byPointer = await clickNode(context.app, found.node, kind, modifiers);
  }
  if (opens) await requireNamedEvent(context.app, found.node);
  noteFocusMove(context.app, from, { clicked: found.node, isOutside });
  context.app.clickedField = clicked;
  const isOfApp = found.node.page === undefined;
  context.app.clickedInput = isPlain && isOfApp && isInput(found.node) ? found.node : undefined;
  context.app.pageClickedAt = found.node.page === undefined ? undefined : Date.now();
  if (isPlain && (await missedRow(context.app, found))) {
    found = await findToClick(query, step, context);
    await judge(found.node);
    const isSelected = found.node.flags.includes("selected");
    if (!isSelected) byPointer = await clickNode(context.app, found.node, kind, modifiers);
  }
  if (file && isPlain) await leaveOnly(file, context.app);
  if (isPlain) context.app.leaving = leavingBy(found, context.app);
  if (isPlain && !isField(found.node) && mayOpenPage(found.node, context.app)) {
    const isPlainPress = isPlainButton(found.node, context.app) && !isHistoryButton(found.node);
    leavePage(context.app, page, byPointer ? "pointer" : "press", isPlainPress);
  }
  if (isPlain) await letClickTurnSettings(context.app, found, context.signal);
  if (isPlain && isNamedExactly(found)) {
    context.outcome = toggleOutcome(context.app, found.node) ?? chosenOutcome(context.app, found);
  }
  const isAsked = context.wantsProof || isRowToGo(found, context.goneNext);
  if (isPlain && isAsked && isNamedExactly(found))
    context.proof =
      (await toggleProof(context.app, found.node)) ?? (await chosenProof(context.app, found));
  if (panelName && found.node.identifier === SAVE_BUTTON) {
    await noteSave(context, panelName, clickedAt);
  }
  context.leavesEdit = leavesEdit(found.node, found.nodes);
  if (menu && isInMenu) await letMenuClose(context.app, menu);
  if (kind.clickCount === 2 && context.app.api.bundleId === FINDER) {
    await waitForOpenedItem(context.app, found.nodes);
  }
  const mayBeIdle = isPlain && !context.proof && isPlainText(found.node);
  if (mayBeIdle && !isCalendarEvent(context.app, found.node)) {
    const isIdle = await changesNothing(context.app, found.nodes, found.node);
    if (isIdle) return `clicked ${leanLine(found.node, NOTE_CUT, false)}, and ${NO_REACTION}`;
  }
  const already = isPlain && isNamedExactly(found) && isChosen(found.node, found.nodes);
  const note = step.near ? tellRow(found) : tellMatch(target, found);
  const remark = already && `${JSON.stringify(found.node.label)} was selected already`;
  return [note, remark].filter(Boolean).join("; ") || undefined;
}

/** For a browser that tells when it loads a page, and for one that does not. */
const LINK_STILL_MS = { told: 400, untold: 1_000 };
/** Most buttons stay on the page, and Return in most fields does. */
const MAY_LEAVE_STILL_MS = 400;

/** What a click on the element can take off the screen some time later. */
function leavingBy({ node, nodes }: Found, app: MacApp): Leaving | undefined {
  const { page } = app;
  if (page !== undefined && canLeavePage(node, nodes)) {
    const isTold = !app.lazyTree || tellsLoading(app);
    const linkStillMs = isTold ? LINK_STILL_MS.told : LINK_STILL_MS.untold;
    return { page, stillMs: node.role === "link" ? linkStillMs : MAY_LEAVE_STILL_MS };
  }
  return node.role === "button" ? { sheet: sheetAround(node, nodes)?.handle } : undefined;
}

/** Return can open the page of an address or of a form. */
export function leavingByReturn({ page }: MacApp): Leaving {
  return { page, stillMs: MAY_LEAVE_STILL_MS };
}

const CHOICE_WAIT_MS = 400;
const CHOICE_POLL_MS = 10;

/** Whether the popup shows another value than before, which is the chosen one. */
async function showsChoice(app: MacApp, popup: LeanNode, choice: LeanNode): Promise<boolean> {
  const { value } = popup;
  if (!value || !choice.label || value === choice.label) return false;
  const deadline = Date.now() + CHOICE_WAIT_MS;
  while (Date.now() < deadline) {
    if ((await wholeValue(app, popup)) === choice.label) return true;
    await sleep(CHOICE_POLL_MS);
  }
  return false;
}

/** Chooses the item of an open menu. The popup that shows it proves it, so no wait comes before. */
async function chooseItem(app: MacApp, popup: LeanNode, item: LeanNode): Promise<void> {
  if (!takesPress(item) || item.flags.includes("disabled")) {
    await clickNode(app, item, {}, []);
    return;
  }
  const { performed } = await actOnMacosElement(app.api, { ref: item.ref }, "press", undefined, {
    settle: !popup.value,
  });
  if (!performed) await clickNode(app, item, {}, []);
}

/** Chooses the item, and waits for the popup to show it or else for the menu to close. */
async function choose(
  popup: LeanNode,
  item: LeanNode,
  menu: LeanNode,
  asked: string,
  context: StepContext
): Promise<void> {
  const { app } = context;
  await chooseItem(app, popup, item);
  if (!(await showsChoice(app, popup, item))) return letMenuClose(app, menu);
  app.fadingMenu = menu;
  if (!isSameName(item.label!, asked)) return;
  context.outcome = choiceOutcome(app, popup, item.label!);
  if (!context.wantsProof) return;
  // The popup shows the item before the app gets to act on it, which is once the menu is gone.
  await letMenuFade(app);
  context.proof = await choiceProof(app, popup, item.label!);
}

/** Opens the popup and clicks the item that a text names. */
async function chooseIn(
  { node: popup }: Found,
  text: string,
  context: StepContext
): Promise<string> {
  const { app } = context;
  await clickNode(app, popup, {}, []);
  const { found: menu } = await readUntil(app, openMenu);
  if (!menu) throw new Error(`${leanLine(popup)} opened no menu`);
  const leaveMenu = async () => {
    await macosPressKeys(app.api, "escape", { settle: true });
    await letMenuClose(app, menu);
  };
  const item = findMatches(menu.children, { text: text.trim(), use: "press" })[0]?.node;
  if (!item) {
    await leaveMenu();
    const offered = menu.children.flatMap(({ label }) => label ?? []).join(", ");
    throw new Error(`${leanLine(popup)} has no "${text.trim()}", only ${offered}`);
  }
  try {
    await context.consent?.beforePress(item, app);
  } catch (err) {
    await leaveMenu();
    throw err;
  }
  if (text.endsWith("\n")) context.pageAtReturn = await pageBeforeReturn(app);
  await choose(popup, item, menu, text, context);
  return `chose ${leanLine({ ...item, focused: false }, NOTE_CUT, false)}`;
}

const OPENED_WAIT_MS = 5_000;

function windowTitles(nodes: readonly LeanNode[]): string {
  return nodes.map(({ label }) => label ?? "").join("\n");
}

/** Opening an item of Finder shows its folder, or brings another app to the front some time later. */
async function waitForOpenedItem(app: MacApp, before: readonly LeanNode[]): Promise<void> {
  const deadline = Date.now() + OPENED_WAIT_MS;
  while (Date.now() < deadline) {
    const { otherInFront } = await stateOf(app);
    if (otherInFront || windowTitles(await readNodes(app)) !== windowTitles(before)) return;
    await sleep(FOCUS_POLL_MS);
  }
  throw new Error("the double click opened nothing");
}

interface DragEnd {
  point: Point;
  node?: LeanNode;
  /** A part of the browser around the page that is no field. */
  isBrowserControl?: boolean;
}

async function endOfDrag(target: MacTarget, step: MacStep, context: StepContext): Promise<DragEnd> {
  if (Array.isArray(target)) return { point: await pointOfPixel(context.app, target) };
  const query: Query = { text: target, use: "press", inContent: true, oneControl: true };
  const { node, nodes, matches } = await findInFolder(query, step, context);
  const point = await placeOf(context.app, node, "grip");
  if (node.page === undefined) await requireUncovered(context.app, node, point);
  else await requireOpenInPage(context.app, node, point);
  const isOfWindow = isOfBrowser(matches, nodes, context.app.lazyTree);
  return { point, node, isBrowserControl: isOfWindow && !isField(node) };
}

/** A browser opens or searches for what is dropped on its toolbar or a tab, and leaves the page for that. */
function requireNoLeavingDrop(from: DragEnd, to: DragEnd): void {
  if (from.node?.page === undefined || !to.isBrowserControl) return;
  throw new Error(
    `${leanLine({ ...to.node!, focused: false }, NOTE_CUT, false)} is a part of the browser, which would leave the page for what is dropped there, so nothing was dragged`
  );
}

const DRAG_MS = 400;
/** Finder can take more than a second to show what a drop moved. */
const DROP_WAIT = { timeoutMs: 2_000 };
export const NOT_MOVED = "still shows where it was, so the drag is not confirmed";

const isSameItem = (one: LeanNode, other: LeanNode) =>
  one.role === other.role &&
  one.label === other.label &&
  one.value === other.value &&
  one.frame.x === other.frame.x &&
  one.frame.y === other.frame.y;

/** Whether the dragged item stays where it was: an app can drop a drag without a word. */
async function staysPut(app: MacApp, item: LeanNode): Promise<boolean> {
  const hasMoved = (nodes: LeanNode[]) => {
    let isThere = false;
    walkLean(nodes, (node) => (isThere ||= isSameItem(node, item)));
    return !isThere || undefined;
  };
  return !(await readUntil(app, hasMoved, DROP_WAIT)).found;
}

/** Notes where the files are after the step, or answers that nothing tells it. */
async function placeAfter(check: PlaceCheck, context: StepContext): Promise<string | undefined> {
  const { app, stateBefore, signal } = context;
  context.proof = await check({ app, before: stateBefore, signal });
  return context.proof === undefined ? UNSURE_PLACE : undefined;
}

export async function drag(step: MacStep, context: StepContext): Promise<string | undefined> {
  if (step.to === undefined) throw new Error("drag needs `to`, the end of the drag");
  const { api } = context.app;
  await waitUntilStill(context.app, { ...MACOS_DRAG_STILL, signal: context.signal });
  const from = await endOfDrag(targetOf(step), step, context);
  const to = await endOfDrag(step.to, step, context);
  requireNoLeavingDrop(from, to);
  const item = from.node?.label ?? from.node?.value ?? nameOfStep(step);
  const asked = from.node && typeof targetOf(step) === "string" ? step.text : undefined;
  const isInFinder = api.bundleId === FINDER;
  const files = isInFinder ? await filesTakenAt(from.point, "drag", context.app) : undefined;
  context.app.fileCount = files?.count;
  const drop = { item, from: from.point, asked, point: to.point, target: to.node, files };
  await context.consent?.beforeDrop(drop, context.app);
  const isMove = context.keepsOutcome && from.node !== undefined && !step.hold;
  const check = isMove ? await checkOfDrag(item, context.app) : undefined;
  // Refused where the Dock or a notification would take the drop, while nothing is pressed yet.
  await macosMouse(api, { type: "move", ...to.point });
  await runPointerDrag(
    from.point,
    to.point,
    { durationMs: DRAG_MS, momentum: false, signal: context.signal },
    {
      down: (p) => macosMouse(api, { type: "down", ...p, clickCount: 1 }),
      move: (p) => macosMouse(api, { type: "move", ...p }),
      up: async (p) => {
        await macosMouse(api, { type: "move", ...p });
        await macosMouse(api, { type: "up", ...p, clickCount: 1 });
      },
    }
  );
  if (check) return placeAfter(check, context);
  const isLost = from.node && (await staysPut(context.app, from.node));
  return isLost
    ? `${leanLine({ ...from.node!, focused: false }, NOTE_CUT, false)} ${NOT_MOVED}`
    : undefined;
}

const PAGE = 0.7;
const DIRECTIONS: Record<string, Point> = {
  up: { x: 0, y: -PAGE },
  down: { x: 0, y: PAGE },
  left: { x: -PAGE, y: 0 },
  right: { x: PAGE, y: 0 },
};
const SCROLL_LIMIT = 40;
/** A scroll is asked for since the text is out of view, so it is not waited for as a new one is. */
const BEFORE_SCROLL_STILL_MS = 500;

async function scrollOnce(app: MacApp, at: Point, by: Point): Promise<void> {
  await macosScroll(app.api, { ...at, deltaX: by.x, deltaY: by.y });
}

const MIDDLE: Point = { x: 0.5, y: 0.5 };
const PAGE_WAIT = { timeoutMs: 100 };

/** Scrolls page by page until the text shows, or the end is reached and nothing moves anymore. */
async function scrollsTo(text: string, direction: Point, { app }: StepContext): Promise<boolean> {
  let shown = leanFingerprint(await readNodes(app));
  for (let page = 0; page < SCROLL_LIMIT; page++) {
    await scrollOnce(app, MIDDLE, direction);
    const { matches, nodes } = await waitForMatches(app, { text, use: "see" }, PAGE_WAIT);
    if (matches.length > 0) return true;
    const now = leanFingerprint(nodes);
    if (now === shown) return false;
    shown = now;
  }
  return false;
}

/** Scrolls to a text that accessibility could not bring into view. */
async function scrollBothWaysTo(text: string, context: StepContext): Promise<void> {
  if (await scrollsTo(text, DIRECTIONS.down!, context)) return;
  if (await scrollsTo(text, DIRECTIONS.up!, context)) return;
  throw new NotFound(`"${text}" did not come into view, neither further down nor up`);
}

export async function scroll(step: MacStep, context: StepContext): Promise<void> {
  const direction = DIRECTIONS[step.text.toLowerCase()];
  if (!direction) {
    const isLoading = context.app.starting || context.mayMissCommand;
    const { matches } = await waitForMatches(
      context.app,
      { text: step.text, role: step.role, use: "see" },
      isLoading ? waitOf(step, context) : { stillMs: BEFORE_SCROLL_STILL_MS }
    );
    if (matches.length === 0) await scrollBothWaysTo(step.text, context);
    return;
  }
  const over = step.near
    ? centerOf((await findElement({ text: step.near, use: "see" }, step, context)).node)
    : { x: 0.5, y: 0.5 };
  for (let page = 0; page < (step.times ?? 1); page++) {
    await scrollOnce(context.app, over, direction);
  }
}

// ── Keys ────────────────────────────────────────────────────────────────────

const FOCUS_WAIT_MS = 700;
const NO_FOCUS_WAIT_MS = 1_000;
const STARTING_FOCUS_WAIT_MS = 3_000;
/** An Electron app tells its focus two to three seconds after the first read. */
const LAZY_FOCUS_WAIT_MS = 4_000;
const BUSY_WAIT_MS = 10_000;
/** How long a command may take to move the focus, before its text goes where the focus was. */
const FOCUS_MOVE_MS = 500;
const LAZY_FOCUS_MOVE_MS = 1_200;
/** The same once the text in focus has answered the command. */
const FOCUS_KEPT_MS = 200;
/** A panel to open or save can take longer than that to come up and take the focus. */
const DIALOG_FOCUS_MOVE_MS = 1_500;
const FOCUS_POLL_MS = 20;
/** A window that opens hands the focus on: what is no text field counts once it kept it this long. */
const FOCUS_STILL_MS = 120;
/** A list keeps the focus until the field of its new or renamed entry opens. */
const LIST_FOCUS_STILL_MS = 1_000;
const WINDOW_ROLE = "AXWindow";
/** A view that replaces the field in focus leaves the focus to the window for a moment. */
const WINDOW_FOCUS_STILL_MS = 300;
const POPOVER_ROLE = "AXPopover";
const PANE_ROLES: ReadonlySet<string> = new Set(["AXSheet", "AXDialog"]);
const LIST_ROLES: ReadonlySet<string> = new Set([
  "AXOutline",
  "AXTable",
  "AXList",
  "AXBrowser",
  "AXGrid",
  "AXRow",
  "AXCell",
]);

const PRESSED_AX_ROLES: ReadonlySet<string> = new Set([
  "AXButton",
  "AXCheckBox",
  "AXRadioButton",
  "AXPopUpButton",
  "AXMenuButton",
  "AXDisclosureTriangle",
]);

function focusMark({ element, value }: TextFocus): string {
  return `${element} ${value}`;
}

/** Tells one focus from the next, to see whether a command moved it. */
export async function currentFocus(app: MacApp): Promise<string> {
  return focusMark(await textFocus(app));
}

const elementOf = (mark: string) => mark.split(" ", 1)[0];

/**
 * Whether the focus is still in a document, or where it was before the last command. A
 * panel takes it to a field. The text of a document can change when the last keys arrive
 * late, and a window that opened just before the panel moves the focus to its own document.
 */
function isFocusBefore(focus: TextFocus, { focusBefore, dialogMayOpen }: StepContext): boolean {
  if (focusBefore === undefined) return false;
  const mark = focusMark(focus);
  if (!dialogMayOpen) return mark === focusBefore;
  return focus.role === "AXTextArea" || elementOf(mark) === elementOf(focusBefore);
}

/** Whether the command before may still open another window, so the text went into the old one. */
export function mayBeMisplaced(context: StepContext): boolean {
  const { typedInto, focusKeptAt } = context;
  return focusKeptAt === undefined && (!typedInto || isFocusBefore(typedInto, context));
}

/** An app at work tells nothing of its focus, however long that takes. */
async function untilNotBusy(app: MacApp): Promise<void> {
  const deadline = Date.now() + BUSY_WAIT_MS;
  while ((await textFocus(app)).busy) {
    if (Date.now() > deadline) throw new Error(`${app.name} is busy and does not respond`);
  }
}

/** An Electron app loses a command that it gets before something in its window has the focus. */
async function waitForAnyFocus(app: MacApp): Promise<void> {
  const deadline = Date.now() + LAZY_FOCUS_WAIT_MS;
  while (!(await textFocus(app)).role && Date.now() < deadline) {
    await readNodes(app);
    await sleep(FOCUS_POLL_MS);
  }
}

/** Waits for an element to take the keys: a text field at once, another one after a moment. */
async function waitForKeyTaker(context: StepContext): Promise<void> {
  const { app, afterOpening, dialogMayOpen } = context;
  await untilNotBusy(app);
  const started = Date.now();
  const isKept = context.focusKeptAt !== undefined && !app.lazyTree;
  const commandMoveMs = isKept ? context.focusKeptAt! + FOCUS_KEPT_MS - started : FOCUS_MOVE_MS;
  const usualMoveMs = app.lazyTree ? LAZY_FOCUS_MOVE_MS : commandMoveMs;
  const moveMs = dialogMayOpen ? DIALOG_FOCUS_MOVE_MS : usualMoveMs;
  const noFocusWaitMs = app.lazyTree
    ? LAZY_FOCUS_WAIT_MS
    : app.starting
      ? STARTING_FOCUS_WAIT_MS
      : NO_FOCUS_WAIT_MS;
  let role: string | null | undefined;
  let since = started;
  while (true) {
    const focus = await textFocus(app);
    const mayMove = isFocusBefore(focus, context) && Date.now() - started < moveMs;
    if (focus.takesText && !mayMove) return;
    if (focus.role !== role) since = Date.now();
    role = focus.role;
    const stillMs = role && LIST_ROLES.has(role) ? LIST_FOCUS_STILL_MS : FOCUS_STILL_MS;
    const requiredMs = role === WINDOW_ROLE ? WINDOW_FOCUS_STILL_MS : afterOpening ? stillMs : 0;
    if (role && !mayMove && Date.now() - since >= requiredMs) return;
    // Only a read makes an Electron app complete its tree.
    if (!role && app.lazyTree) await readNodes(app);
    if (Date.now() - started >= (role ? stillMs + FOCUS_WAIT_MS : noFocusWaitMs)) break;
    await sleep(FOCUS_POLL_MS);
  }
  if (!role) {
    throw new Error(
      "nothing has the keyboard focus, so nothing was typed: name the field in `into`"
    );
  }
}

const NEW_FIELD_WAIT_MS = 1_500;

/** Whether the text can go there. A list may open a field for it, and an empty field may be the new one. */
function mayBeNew(focus: TextFocus, { focusBefore }: StepContext): boolean {
  if (!focus.takesText) return LIST_ROLES.has(focus.role ?? "");
  return focus.empty !== false || focusMark(focus) !== focusBefore;
}

/** Waits for the field of the item that the command before was to make. */
async function requireNewField(context: StepContext): Promise<void> {
  const { app } = context;
  const deadline = Date.now() + NEW_FIELD_WAIT_MS;
  while (!mayBeNew(await textFocus(app), context)) {
    if (Date.now() > deadline) {
      throw new Error(
        "the command before it brought up no new field, so nothing was typed: check whether it made something new"
      );
    }
    await sleep(FOCUS_POLL_MS);
  }
}

/** Outside a field, Reminders takes keys as commands: a space ticks off the selected reminder. */
async function requireFieldInReminders(app: MacApp, untyped = "nothing was typed"): Promise<void> {
  if (!isReminders(app) || (await hasTextFocus(app, NO_FOCUS_WAIT_MS))) return;
  throw new Error(
    `no text field is active, and Reminders would take the keys as commands for the selected reminder, so ${untyped}`
  );
}

/** Calendar drops what is typed outside its fields, and its forms can lose the focus while they open. */
async function requireFieldInCalendar(app: MacApp): Promise<void> {
  if (!isCalendar(app) || (await hasFocus(app, takesInput, FOCUS_ARRIVAL_MS))) return;
  throw new Error(
    "the keyboard is in no field of Calendar, so nothing was typed: name the field in `into`"
  );
}

/** Keeps a path meant for a panel out of the document that would get it when none came up. */
async function requirePanelFor(text: string, context: StepContext): Promise<void> {
  if (!context.dialogMayOpen || !IS_PATH.test(text)) return;
  if (isFocusBefore(await textFocus(context.app), context))
    throw new Error("no panel to open or save came up, so the path was not typed");
}

async function clearField(app: MacApp, element: number | undefined): Promise<void> {
  const { problem } = await app.api.call<{ problem?: string }>("Input.clearText", { element });
  if (problem === "no_field")
    throw new Error("no text field has the focus, so nothing was replaced");
  if (problem === "not_empty")
    throw new Error("only a part of the old text could be deleted, so look at the field");
  if (problem)
    throw new Error("the text of the field could not be selected, so nothing was replaced");
}

const NEXT_FIELD_WAIT_MS = 600;

/** After Return in a list of entries, waits for the empty field of the next entry. */
async function waitForEmptyField(app: MacApp): Promise<void> {
  const deadline = Date.now() + NEXT_FIELD_WAIT_MS;
  while (Date.now() < deadline) {
    const { takesText, empty } = await textFocus(app);
    if (takesText && empty) return;
    await sleep(FOCUS_POLL_MS);
  }
}

const SAVE_NAME_FIELD = "saveAsNameTextField";
const SAVE_BUTTON = "OKButton";
const GO_TO_FOLDER = "command+shift+g";
const OPEN_PANEL = "open-panel";
const PANEL_WAIT_MS = 3_000;

async function isSavePanelName(app: MacApp): Promise<boolean> {
  return (await textFocus(app)).identifier === SAVE_NAME_FIELD;
}

async function panelNameNow(app: MacApp): Promise<string | undefined> {
  const { identifier, value } = await textFocus(app);
  return identifier === SAVE_NAME_FIELD ? (value ?? undefined) : undefined;
}

/** The name in the save panel that the step can end, by the field that has it. */
function panelNameIn(nodes: readonly LeanNode[]): string | undefined {
  let name: string | undefined;
  walkLean(nodes, ({ identifier, value }) => {
    if (identifier === SAVE_NAME_FIELD) name = value;
  });
  return name;
}

async function noteSave(context: StepContext, name: string, sentAt: number): Promise<void> {
  const save = { name, sentAt };
  context.outcome = panelOutcome(context.app, save);
  if (context.wantsProof) context.proof = await panelProof(context.app, save);
}

async function showsOpenPanel(app: MacApp): Promise<boolean> {
  return (await readNodes(app)).some(({ identifier }) => identifier === OPEN_PANEL);
}

async function waitForPanelFocus(
  app: MacApp,
  isReached: (focus: TextFocus) => boolean
): Promise<void> {
  const deadline = Date.now() + PANEL_WAIT_MS;
  while (!isReached(await textFocus(app))) {
    if (Date.now() > deadline) throw new Error("the panel did not take the path: it may not exist");
    await sleep(FOCUS_POLL_MS);
  }
}

const DESKTOP_FILE = /^~\/Desktop\/([^/]+)$/;
const DESKTOP_WAIT = { timeoutMs: 600 };

/** Whether a save panel is set to the Desktop, which its shortcut does faster than a path. */
async function savesToDesktop(app: MacApp): Promise<boolean> {
  if (!(await isSavePanelName(app))) return false;
  await macosPressKeys(app.api, "command+d", { settle: false });
  const isSet = (nodes: LeanNode[]) => {
    const [where] = findMatches(nodes, { text: "Where", role: "popup", use: "press" });
    return where?.node.value === "Desktop" || undefined;
  };
  const { found } = await readUntil(app, isSet, DESKTOP_WAIT);
  return found === true && isSavePanelName(app);
}

/**
 * Types a path into the Go to Folder sheet of a save or open panel, which takes none
 * itself. Return after the path then saves or opens.
 */
async function typePanelPath(
  app: MacApp,
  text: string,
  isBack: (focus: TextFocus) => boolean
): Promise<MacosKeyTaker> {
  const path = text.replace(/\n$/, "");
  const nameOnly = DESKTOP_FILE.exec(path)?.[1];
  if (nameOnly && (await savesToDesktop(app))) {
    await clearField(app, undefined);
    const { into } = await macosTypeText(app.api, text.replace(path, nameOnly), { settle: true });
    return into!;
  }
  await macosPressKeys(app.api, GO_TO_FOLDER, { settle: true });
  await waitForPanelFocus(
    app,
    ({ takesText, identifier }) => takesText === true && identifier !== SAVE_NAME_FIELD
  );
  await clearField(app, undefined);
  await macosTypeText(app.api, path, { settle: true });
  await macosPressKeys(app.api, "enter", { settle: true });
  await waitForPanelFocus(app, isBack);
  if (path !== text) await macosPressKeys(app.api, "enter", { settle: true });
  return { role: "AXTextField", label: "Go to Folder" };
}

const EXTENSION = /\.\w{1,5}$/;

/**
 * Whether the field in focus holds a file name whose extension is left out of the
 * selection and would show twice after a whole file name: "a.txt" typed over "[b].txt".
 */
async function keepsExtension(app: MacApp, text: string): Promise<boolean> {
  const extension = EXTENSION.exec(text.trimEnd())?.[0];
  if (!extension || text.trimEnd().includes("\n")) return false;
  const { role, allSelected, value } = await textFocus(app);
  return (
    role === "AXTextField" &&
    allSelected === false &&
    value?.endsWith(extension) === true &&
    value !== extension
  );
}

/**
 * Judges what a step does after its first keys. A yes would run the whole step again, so here a
 * risk ends the step.
 */
async function judgeRest(judged: Promise<void> | undefined): Promise<void> {
  try {
    await judged;
  } catch (err) {
    if (!(err instanceof NeedsConsent)) throw err;
    throw new Error(
      `stopped before ${err.risk.what}, which needs the user's yes: make it a step of its own`,
      { cause: err }
    );
  }
}

interface SendOptions {
  /** The helper's number for the only element that may take the text. */
  element?: number;
  settle: boolean;
  /** Each line is an entry of a field, so the next one needs a field of its own. */
  asEntries?: boolean;
  /** Where to note what had the focus. */
  context?: StepContext;
  /** Judges a Return after the first line, which can go to another field. */
  beforeReturn?: () => Promise<void> | undefined;
  /** Judges every Return right before its press. */
  atReturn?: () => Promise<void>;
}

const RETURNS_APART = /(?<=\n)|(?=\n)/;

/**
 * Sends keys to the focus that the guard judged. A page can move the focus after that, and then
 * nothing goes out before the guard has judged the new one.
 */
async function sendWhereJudged<T extends { focusMoved?: boolean }>(
  app: MacApp,
  send: (focus?: number | null) => Promise<T>,
  judgeAgain: () => Promise<void>,
  consent: ConsentGuard | undefined,
  triesLeft = 2
): Promise<T> {
  let reply: T;
  try {
    reply = await send(app.judgedFocus);
  } catch (err) {
    if (app.judgedFocus === undefined || triesLeft === 0 || !lostFocus(err)) throw err;
    await judgeAgain();
    return sendWhereJudged(app, send, judgeAgain, consent, triesLeft - 1);
  }
  if (reply.focusMoved) await consent?.afterMovedReturn(app);
  return reply;
}

/** Types the text, with each Return on its own when that is judged. */
async function typeJudged(
  app: MacApp,
  text: string,
  { element, settle, context, atReturn }: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  const pieces = atReturn ? text.split(RETURNS_APART) : [text];
  let first: MacosKeyTaker | null | undefined;
  for (const [index, piece] of pieces.entries()) {
    const isLast = index === pieces.length - 1;
    const send = (focus?: number | null) =>
      macosTypeText(app.api, piece, {
        element: index === 0 ? element : undefined,
        focus,
        settle: isLast ? settle : true,
      });
    const judge = () => judgeRest(atReturn?.());
    const isJudged = piece === "\n" && atReturn !== undefined;
    if (isJudged) await judge();
    const { into } = isJudged
      ? await sendWhereJudged(app, send, judge, context?.consent)
      : await send();
    if (index === 0) first = into;
  }
  return first;
}

function linesIn(text: string): string[] {
  return text.split(/(?<=\n)(?=[^\n])/);
}

/** Each line is an entry, and a list keeps the last one only with a Return of its own, which sends a message. */
function entriesIn(text: string, app: MacApp): string[] {
  const lines = linesIn(text);
  if (!canSend(app) && lines.length > 1 && !text.endsWith("\n")) lines.push(`${lines.pop()}\n`);
  return lines;
}

const ONE_ENTRY = /^[^\n]+\n$/;
const SUGGESTIONS_STILL = { stillMs: 100, timeoutMs: 800 };

/** Return can choose from what a field suggests for its text, so it goes out once that shows. */
async function sendEntry(
  app: MacApp,
  text: string,
  { element, settle, context, atReturn }: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  const { into } = await macosTypeText(app.api, text.trimEnd(), { element, settle: true });
  await waitUntilStill(app, SUGGESTIONS_STILL);
  await letEventBeOffered(app, context?.signal);
  app.entry = entryIn(app.seen ?? []);
  await typeJudged(app, "\n", { settle, context, atReturn });
  return into;
}

const LIST_REACTION_MS = 300;

const startsWith = ({ label, value }: LeanNode, text: string) =>
  comparable(label ?? value ?? "").startsWith(comparable(text));

/** How many elements show the text, and whether the list went to an entry that starts with it. */
async function traceOf(app: MacApp, text: string): Promise<{ shown: number; isChosen: boolean }> {
  const nodes = await readNodes(app);
  let isChosen = false;
  walkLean(nodes, (node) => {
    if (node.flags.includes("selected") && startsWith(node, text)) isChosen = true;
  });
  return { shown: findMatches(nodes, { text, use: "see" }).length, isChosen };
}

/** Types into a list, which opens a field for the text, goes to the entry it names, or drops it. */
async function sendToList(
  app: MacApp,
  text: string,
  { element }: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  const before = await traceOf(app, text);
  const { into } = await macosTypeText(app.api, text, { element, settle: true });
  const deadline = Date.now() + LIST_REACTION_MS;
  do {
    if ((await textFocus(app)).takesText) return into;
    const { shown, isChosen } = await traceOf(app, text);
    if (isChosen || shown > before.shown) return into;
    await sleep(FOCUS_POLL_MS);
  } while (Date.now() < deadline);
  throw new Error(
    `the keys went to ${keyTakerLine(into, false) ?? "a list"}, which took no text: name the field in \`into\``
  );
}

/**
 * Types `text` where the focus is. In a one-line field each Return can end an
 * entry and start the next one, so the lines go out one by one.
 */
async function sendText(
  app: MacApp,
  text: string,
  options: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  if (IS_PATH.test(text) && (await isSavePanelName(app))) {
    return typePanelPath(app, text, ({ identifier }) => identifier === SAVE_NAME_FIELD);
  }
  if (await keepsExtension(app, text)) await clearField(app, options.element);
  if (text.startsWith("\n")) await requireWholeLine(app);
  else forgetStart(app);
  const focus = await textFocus(app, { whole: true });
  if (options.context) Object.assign(options.context, { typedInto: focus, typedText: text });
  if (options.context && isForSecret(focus)) options.context.typedHidden = true;
  if (options.context?.keepsOutcome && focus.empty) {
    const { titlesAhead: ahead } = options.context;
    options.context.titlesToMake =
      ahead?.text === text ? ahead.titles : await titlesToMake(app, text);
  }
  const { role } = focus;
  const pageDate = isSegmentFocus(focus) ? await focusedPageDate(app) : undefined;
  if (pageDate) return sendToPageDate(app, text, pageDate, focus, options);
  if (isForSegment(focus, text)) {
    throw new Error(
      "the date or time field with the keyboard does not tell what it shows, so nothing was typed"
    );
  }
  const before = await shownDate(app, focus);
  if (before) return sendToDate(app, text, { before, focus }, options);
  const isInList = role && LIST_ROLES.has(role);
  if (isInList && IS_PATH.test(text) && (await showsOpenPanel(app))) {
    return typePanelPath(app, text, ({ takesText }) => !takesText);
  }
  if (role && PRESSED_AX_ROLES.has(role)) {
    throw new Error(
      "a button or switch has the keyboard focus, which text could press, so nothing was typed: name the field in `into`"
    );
  }
  if (role === POPOVER_ROLE) {
    throw new Error(
      "the keyboard is in no field of the popover, so nothing was typed: name the field in `into`"
    );
  }
  if (role && PANE_ROLES.has(role)) {
    throw new Error(
      "a dialog has the keyboard focus and no text field in it, so nothing was typed: answer the dialog first"
    );
  }
  if (isInList && text.includes("\n")) {
    throw new Error(
      "a list has the keyboard focus and no text field, so nothing was typed: open the entry's field first or name it in `into`"
    );
  }
  if (isInList) return sendToList(app, text, options);
  const isDocument = role === "AXTextArea";
  if (!isDocument && ONE_ENTRY.test(text)) return sendEntry(app, text, options);
  if (isDocument) return sendToDocument(app, text, options);
  return sendLines(app, entriesIn(text, app), { ...options, asEntries: focus.takesText });
}

const DATE_ARRIVAL_MS = 500;
const LEAVES_FIELD = /[\n\t]+$/;

/** What the field shows once it holds the typed date or time, or has had the time for it. */
async function arrivedDate(app: MacApp, entry: DateEntry): Promise<string | undefined> {
  const deadline = Date.now() + DATE_ARRIVAL_MS;
  let shown = await shownDate(app, await textFocus(app));
  while (Date.now() < deadline && (!shown || isWrongDate(entry, shown))) {
    await sleep(FOCUS_POLL_MS);
    shown = await shownDate(app, await textFocus(app));
  }
  return shown;
}

const isWrongDate = (entry: DateEntry, shown: string | undefined) =>
  shown !== undefined && entryArrival(entry, shown) === "wrong";

interface DateField {
  /** What the field showed before. */
  before: string;
  focus: TextFocus;
}

/** Types again from the first part, for a field whose other part took the text. */
async function retypeDate(
  app: MacApp,
  entry: DateEntry,
  { before, focus: { element } }: DateField,
  first: string,
  options: SendOptions
): Promise<string | undefined> {
  const isInField = async () => (await textFocus(app)).element === element;
  const typed = textOfEntry(entry);
  let shown: string | undefined = first;
  for (const steps of stepsToFirstPart(typed, first, before)) {
    if (!isWrongDate(entry, shown) || !canBeFrom(shown ?? "", typed, before)) return shown;
    if (!(await isInField())) return shown;
    await macosPressKeys(app.api, "arrow-left", { focus: element, count: steps, settle: true });
    if (!(await isInField())) return shown;
    await sendLines(app, [typed], { ...options, settle: true });
    shown = await arrivedDate(app, entry);
  }
  return shown;
}

/** What the field shows after it has lost the focus. */
async function dateLeftIn(app: MacApp, { element }: TextFocus): Promise<string | undefined> {
  let shown: string | undefined;
  walkLean(await readNodes(app), ({ handle, value }) => {
    if (handle !== undefined && handle === element) shown = value;
  });
  return shown;
}

/** Types AM or PM into a field that has the digits, and nothing again when it doesn't arrive. */
async function sendHalf(
  app: MacApp,
  entry: DateEntry,
  { focus }: DateField,
  half: string,
  options: SendOptions
): Promise<string | undefined> {
  const isInField = (await textFocus(app)).element === focus.element;
  if (isInField) await sendLines(app, [half], { ...options, settle: true });
  const shown = isInField ? await arrivedDate(app, entry) : undefined;
  const left = shown ?? (await dateLeftIn(app, focus));
  if (left === undefined && !isInField) {
    throw new Error(
      `the field lost the focus before ${quoted(half, NOTE_CUT)} was typed, so the time may be in the wrong half of the day: read it, and click the field again`
    );
  }
  return left;
}

interface TypedInField {
  into: MacosKeyTaker | null | undefined;
  shown: string | undefined;
}

/** Types a date or time and tells what the field shows after it. */
async function typeDate(
  app: MacApp,
  entry: DateEntry,
  field: DateField,
  options: SendOptions
): Promise<TypedInField> {
  const apart = halfApart(entry.time, field.before, field.focus);
  const first = apart ? { ...entry, time: apart.digits } : entry;
  const into = await sendLines(app, [textOfEntry(first)], { ...options, settle: true });
  let shown = await arrivedDate(app, first);
  if (isWrongDate(first, shown)) shown = await retypeDate(app, first, field, shown!, options);
  const isIn = shown !== undefined && entryArrival(entry, shown) === "right";
  if (!apart || isIn || isWrongDate(first, shown)) return { into, shown };
  return { into, shown: await sendHalf(app, entry, field, apart.half, options) };
}

const otherOrder = (format: string) =>
  format.replace(/[dM]+/g, (letters) => (letters.startsWith("d") ? "M" : "d"));

/** What a step has typed into a field, and what the field shows because of that. */
interface LeftInField {
  left: string;
  typed: string;
}

interface PutBack {
  isBack: boolean;
  /** Something else than this step has changed the field since, as the user can. */
  isTheirs?: boolean;
  shown?: string;
}

/**
 * Types the old day and time over wrong ones, and tells what the field shows then. An app can take
 * the day in another order than the rest of the Mac.
 */
async function putDateBack(
  app: MacApp,
  { before, focus }: DateField,
  sent: LeftInField,
  options: SendOptions
): Promise<PutBack> {
  const format = focus.dateFormat ?? "";
  let [typed, was] = [sent.typed, before];
  let shown: string | undefined = sent.left;
  for (const dateFormat of [format, otherOrder(format)]) {
    const now = await textFocus(app);
    const isInField = now.element === focus.element;
    const value = isInField ? (now.value ?? undefined) : await dateLeftIn(app, focus);
    if (value === undefined || value !== shown || !canBeFrom(value, typed, was))
      return { isBack: false, isTheirs: true, shown: value };
    if (!isInField) break;
    const field = { before: value, focus: { ...focus, dateFormat } };
    const old = dateEntry(before, before, field.focus);
    ({ shown } = await typeDate(app, old, field, options));
    if (shown !== undefined && entryArrival(old, shown) === "right") return { isBack: true, shown };
    [typed, was] = [textOfEntry(old), value];
  }
  return { isBack: false, shown };
}

/** Tells what a field with a wrong day or time shows, once the old one is back. */
async function wrongDate(
  app: MacApp,
  text: string,
  field: DateField,
  sent: LeftInField,
  options: SendOptions
): Promise<Error> {
  const { left } = sent;
  const wrong = `the field shows ${quoted(left, NOTE_CUT)} and not the typed ${quoted(asWritten(text), NOTE_CUT)}`;
  if (left === field.before) return new Error(`${wrong}: click it again, or name it in \`into\``);
  const before = quoted(field.before, NOTE_CUT);
  const { isBack, isTheirs, shown } = await putDateBack(app, field, sent, options);
  if (isBack) return new Error(`${wrong}, so it was put back to ${before}`);
  app.brokenDate = { field: field.focus.element, shown };
  return new Error(`${wrong}. ${leftAsShown(before, shown && quoted(shown, NOTE_CUT), isTheirs)}`);
}

/** What stopped the typing, and what the field shows if that is another value than before. */
async function stoppedInDate(
  app: MacApp,
  { before, focus }: DateField,
  err: unknown
): Promise<unknown> {
  const shown = await dateLeftIn(app, focus).catch(() => undefined);
  if (shown === undefined || shown === before || !(err instanceof Error)) return err;
  app.brokenDate = { field: focus.element, shown };
  return withLeft(err, leftAsShown(quoted(before, NOTE_CUT), quoted(shown, NOTE_CUT)));
}

/** Such a field drops what it can't take without a word, so it is read before a Return leaves it. */
async function sendToDate(
  app: MacApp,
  text: string,
  field: DateField,
  options: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  const asked = text.replace(LEAVES_FIELD, "");
  if (asked === "") return sendLines(app, [text], options);
  requireUnbroken({ field: field.focus.element, shown: field.before }, app.brokenDate);
  requireRealDate(field.before);
  const entry = dateEntry(asked, field.before, field.focus);
  const { into, shown } = await typeDate(app, entry, field, options).catch(async (err) => {
    throw await stoppedInDate(app, field, err);
  });
  if (isWrongDate(entry, shown)) {
    throw await wrongDate(app, asked, field, { left: shown!, typed: textOfEntry(entry) }, options);
  }
  const arrival = shown === undefined ? "unknown" : entryArrival(entry, shown);
  if (options.context) options.context.typedDate = { arrival, shown };
  const rest = text.slice(asked.length);
  if (rest) await sendLines(app, [rest], { ...options, element: undefined });
  return into;
}

/** The same for a field of a web page. A Return behind the text goes out only once the text is right. */
async function sendToPageDate(
  app: MacApp,
  text: string,
  date: PageDate,
  focus: TextFocus,
  options: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  const asked = text.replace(LEAVES_FIELD, "");
  const rest = text.slice(asked.length);
  if (asked === "") return sendLines(app, [text], options);
  const { shown, arrival } = await typePageDate(app, asked, date);
  if (options.context) options.context.typedDate = { arrival, shown };
  if (rest) await sendLines(app, [rest], { ...options, element: undefined });
  return { role: focus.role ?? "", label: date.label };
}

const FIRST_LINE = /^[^\n]+\n(?=[^\n])/;

/**
 * Types into a text view. In some, as the outline of a presentation, each line is
 * a view of its own, and what comes too soon after Return is lost.
 */
async function sendToDocument(
  app: MacApp,
  text: string,
  options: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  const firstLine = app.lazyTree ? undefined : FIRST_LINE.exec(text)?.[0];
  if (!firstLine) return sendLines(app, [text], options);
  const { element } = await textFocus(app);
  const into = await sendLines(app, [firstLine], { ...options, settle: true });
  const rest = text.slice(firstLine.length);
  const isSameView = (await textFocus(app)).element === element;
  if (!isSameView) await waitForNextLine(app);
  const { settle, context, beforeReturn, atReturn } = options;
  if (rest.includes("\n")) await judgeRest(beforeReturn?.());
  await sendLines(app, isSameView ? [rest] : linesIn(rest), {
    settle,
    context,
    beforeReturn,
    atReturn,
  });
  return into;
}

async function waitForNextLine(app: MacApp): Promise<void> {
  await waitForEmptyField(app);
  await requireFieldInReminders(app, "the lines that are left were not typed");
}

const NEXT_ENTRY_WAIT_MS = 1_500;

function stillHolds({ value }: TextFocus, text: string): boolean {
  if (!value) return false;
  return value.endsWith("…") ? text.startsWith(value.slice(0, -1)) : value.endsWith(text);
}

/**
 * Waits for the field of the next entry. Without one, the next line would
 * replace the entry before it or go to something that is no field.
 */
async function requireNextEntry(
  app: MacApp,
  lines: readonly string[],
  sent: number
): Promise<void> {
  const text = lines[sent - 1]!.trimEnd();
  const started = Date.now();
  let elapsedMs = 0;
  while (elapsedMs < NEXT_ENTRY_WAIT_MS) {
    const focus = await textFocus(app);
    if (focus.takesText && focus.empty) return;
    elapsedMs = Date.now() - started;
    // A field that keeps its entries, as one for recipients, is never empty again.
    const isOther = focus.takesText && !stillHolds(focus, text);
    if (isOther && elapsedMs >= NEXT_FIELD_WAIT_MS) return;
    await sleep(FOCUS_POLL_MS);
  }
  app.entry = { text, inPopover: false, endedAt: started };
  throw new Error(
    `Return after line ${sent} of ${lines.length} opened no empty field for the next one, so nothing after it was typed: finish that entry first`
  );
}

async function sendLines(
  app: MacApp,
  lines: readonly string[],
  options: SendOptions
): Promise<MacosKeyTaker | null | undefined> {
  let first: MacosKeyTaker | null | undefined;
  for (const [index, line] of lines.entries()) {
    if (index > 0 && options.asEntries) {
      await requireNextEntry(app, lines, index);
    } else if (index > 0) await waitForNextLine(app);
    if (index > 0 && line.includes("\n")) await judgeRest(options.beforeReturn?.());
    const isLast = index === lines.length - 1;
    const element = index === 0 ? options.element : undefined;
    const settle = isLast ? options.settle : true;
    const into = await typeJudged(app, line, { ...options, element, settle });
    if (index === 0) first = into;
  }
  return first;
}

function holds(root: LeanNode, ref: string | undefined): boolean {
  let found = false;
  walkLean([root], (node) => {
    if (ref !== undefined && node.ref === ref) found = true;
  });
  return found;
}

interface FocusedField {
  handle?: number;
  /** The field that a click on the one the step names opened in its place. */
  opened?: LeanNode;
}

/** The field that has the focus now and that the read before the click did not show. */
async function newlyFocusedField(app: MacApp, before: Found): Promise<LeanNode | undefined> {
  const focused = focusedLean(await readNodes(app));
  if (!focused || !isField(focused) || focused.handle === undefined) return undefined;
  return before.nodes.some((root) => holds(root, focused.ref)) ? undefined : focused;
}

/** A view that slides in takes no click until it stands still. */
const FIELD_STILL = { stillMs: 250, timeoutMs: 1_000 };
const FOCUS_ATTEMPTS = 2;
const TYPED_ROLES: ReadonlySet<string> = new Set(["field", "textarea", "combo"]);

/** Gives the field the focus. Some open another field on a click, which takes the text then. */
async function focusField(app: MacApp, found: Found, secret: boolean): Promise<FocusedField> {
  let refusal: unknown;
  for (let attempt = 1; attempt <= FOCUS_ATTEMPTS; attempt++) {
    try {
      const { handle } = await focusForKeys(app.api, { ref: found.node.ref }, secret);
      app.focusMove = undefined;
      return { handle };
    } catch (err) {
      refusal = err;
      const opened = await newlyFocusedField(app, found);
      if (opened) return { handle: opened.handle, opened };
      if (attempt < FOCUS_ATTEMPTS) await waitUntilStill(app, FIELD_STILL);
    }
  }
  throw refusal;
}

const DOCUMENT_END = "command+arrow-down";
const LINE_END = "command+arrow-right";

/** In a field of one line, Chrome can show earlier entries, which take the arrow down. In one for numbers, it counts down. */
const endKeyOf = (isLine: boolean) => (isLine ? LINE_END : DOCUMENT_END);

const LINE_ROLES: ReadonlySet<string> = new Set(["AXTextField", "AXIncrementor"]);

const isLineOfPage = ({ role, page }: LeanNode) => page !== undefined && role !== "textarea";

async function isInLineOfBrowser(app: MacApp): Promise<boolean> {
  const isBrowser = app.lazyTree || app.page !== undefined;
  return isBrowser && LINE_ROLES.has((await textFocus(app)).role ?? "");
}

const holdsText = (node: LeanNode) =>
  TYPED_ROLES.has(node.role) && (Boolean(node.value) || hidesText(node)) && !isSearch(node);

/** The field of a page whose text the next one would go before, or replace. */
const filledPageField = (node: LeanNode) =>
  node.page !== undefined && holdsText(node) ? node : undefined;

const isLineOfApp = ({ role, page }: LeanNode) =>
  page === undefined && TYPED_ROLES.has(role) && role !== "textarea";

/**
 * An app selects a name that it offers in a field it has just opened: that of a panel to save, of a
 * file in Finder, or of a new item. The Tab key selects the text of any other field as well.
 */
async function offersText({ app, afterNew, focusBefore }: StepContext): Promise<boolean> {
  const focus = await textFocus(app);
  if (!focus.takesText || !focus.allSelected || focus.empty) return false;
  const isNew = afterNew === true && focusBefore !== undefined && focusMark(focus) !== focusBefore;
  return isNew || app.api.bundleId === FINDER || focus.identifier === SAVE_NAME_FIELD;
}

/**
 * Where a text goes in the filled field that has the focus: over what was selected for it, or behind
 * what the script typed there. Undefined when it would change a text that nobody has spoken of.
 */
async function placeAtFocus(context: StepContext): Promise<"over" | "behind" | undefined> {
  const { app, ownText, ownTextElement } = context;
  if (app.isToTypeOver || (await offersText(context))) return "over";
  const { element, allSelected } = await textFocus(app);
  const isOwn = ownText !== undefined && ownTextElement != null && element === ownTextElement;
  return isOwn && !allSelected ? "behind" : undefined;
}

/** The field behind whose text the next one goes. Asked before the click, which changes the selection. */
async function fieldToGoBehind(
  context: StepContext,
  node: LeanNode
): Promise<LeanNode | undefined> {
  if (!isLineOfApp(node)) return filledPageField(node);
  if (isTypedOver(node)) return undefined;
  context.clicksOffer = node.focused && (await offersText(context));
  return context.clicksOffer ? undefined : node;
}

/** What an app puts into an empty field that gets the focus, as Reminders does with a time, is to be typed over. */
function isProposal(field: LeanNode, focus: TextFocus): boolean {
  const wasEmpty = isLineOfApp(field) && !field.value && !hidesText(field);
  const text = wholeOf(focus);
  return wasEmpty && focus.allSelected === true && text !== undefined && text !== field.label;
}

const END_WAIT_MS = 300;

/** Null when the field does not tell it. */
function isAtEnd(focus: TextFocus): boolean | null {
  const { selection } = focus;
  const text = wholeOf(focus);
  if (!selection) return null;
  if (text === undefined) return selection.length === 0 && selection.start > 0 ? null : false;
  return selection.length === 0 && selection.start === text.length;
}

/**
 * A click selects all the text of a line in an app, or leaves the insertion point within it. It can
 * also open another field with that text.
 */
async function goBehindLineOfApp(app: MacApp, field: LeanNode): Promise<boolean> {
  let focus = await textFocus(app, { whole: true });
  if (!focus.takesText || focus.role === "AXTextArea" || isProposal(field, focus)) return false;
  if (wholeOf(focus) === "" || isAtEnd(focus)) return true;
  await macosPressKeys(app.api, LINE_END, { focus: focus.element, settle: false });
  const deadline = Date.now() + END_WAIT_MS;
  while (Date.now() < deadline) {
    focus = await textFocus(app, { whole: true });
    if (isAtEnd(focus) !== false) return true;
    await sleep(FOCUS_POLL_MS);
  }
  if (wholeOf(focus) === undefined) return false;
  throw new Error(
    "the insertion point did not go behind the text of the field, so nothing was typed: name the field in `into`, with | append or | replace"
  );
}

/**
 * Accessibility leaves the insertion point of a page's field ahead of its text, and Safari selects
 * all of it. A click of the user would do neither.
 */
async function goBehindText(app: MacApp, field: LeanNode | undefined): Promise<boolean> {
  if (!field || !(await takesKeys(app, field))) return false;
  const key = endKeyOf(isLineOfPage(field));
  await macosPressKeys(app.api, key, { element: field.handle, settle: false });
  return true;
}

async function goBehindClickedText(app: MacApp): Promise<boolean> {
  const { clickedField } = app;
  app.clickedField = undefined;
  if (clickedField && isLineOfApp(clickedField)) return goBehindLineOfApp(app, clickedField);
  return goBehindText(app, clickedField);
}

/** With its sign, separators, and a currency or unit. */
const NUMBER =
  /^[+\-\u2212]?\s*(?:\p{Sc}|[A-Z]{3})?\s*\d[\d\s.,'\u2019]*(?:\p{Sc}|[%°"]|\p{L}{1,4}\.?)?$/u;

/** Behind another number, the typed one would make a third that nobody means: 12 and 14 are not 1214. */
async function requireNoJoinedNumber(
  { app, ownText, ownTextElement }: StepContext,
  text: string,
  field: LeanNode
): Promise<void> {
  if (!NUMBER.test(text.trim())) return;
  const focus = await textFocus(app, { whole: true });
  if (isProposal(field, focus)) return;
  const held = (wholeOf(focus) ?? field.value ?? "").trim();
  const isSameField = ownTextElement != null && focus.element === ownTextElement;
  const isTypedInParts = isSameField && ownText !== undefined && held.endsWith(ownText);
  if (NUMBER.test(held) && !isTypedInParts) throw addOrReplace(field, held);
}

/** Dates and searches are typed over. In a document, a text has its place without a word about it. */
const isTypedOver = (node: LeanNode) => node.role === "date" || isSearch(node);
const isFilledLine = (node: LeanNode) =>
  TYPED_ROLES.has(node.role) && node.role !== "textarea" && Boolean(node.value);

function addOrReplace(
  node: Pick<LeanNode, "label" | "flags">,
  text: string | null | undefined
): Error {
  const held = text && !hidesText(node) ? excerpt(text) : "a text";
  return new Error(
    `${fieldName(node.label)} already holds ${held}, so nothing was typed: add | replace to type over it, or | append to go on behind it`
  );
}

/** An app can select what the steps have just typed, as Calendar does with a new title. */
async function requireOwnTextKept({ app, ownText }: StepContext): Promise<void> {
  if (!ownText || app.page !== undefined) return;
  const focus = await textFocus(app, { whole: true });
  const label = focus.label ?? undefined;
  const isSearched = SEARCHES.test([label, focus.identifier].filter(Boolean).join(" "));
  const isSelected = focus.takesText === true && focus.allSelected === true;
  if (!isSelected || isSearched || wholeOf(focus)?.trim() !== ownText) return;
  throw addOrReplace({ label, flags: focus.secure ? ["secure"] : [] }, ownText);
}

/** The focus itself can select the text of a field, which the next one would replace without a word. */
async function requireOwnSelection(app: MacApp, node: LeanNode): Promise<void> {
  const focus = await textFocus(app, { whole: true });
  if (isProposal(node, focus)) return;
  const { allSelected, empty, value, selection } = focus;
  // A field with dots tells no length, but where the insertion point is.
  const holdsSome =
    empty === false || (selection != null && selection.start + selection.length > 0);
  if ((allSelected || hidesText(node) || isLineOfApp(node)) && holdsSome)
    throw addOrReplace(node, value);
}

/** Puts the insertion point behind the text of the field, and leaves out a line break it already ends with. */
async function goToEnd(app: MacApp, text: string, node?: LeanNode): Promise<string> {
  const isLine = node ? isLineOfPage(node) : await isInLineOfBrowser(app);
  await macosPressKeys(app.api, endKeyOf(isLine), { settle: false });
  return node?.value?.endsWith("\n") ? text.replace(/^\n/, "") : text;
}

const FILE_NAME = /^(?:(?:save|export) as|(?:file ?)?name)\W*$/i;

/** Whether the step names the field of a save panel, which has the focus, by another name than the panel does. */
async function meansSavePanelName(step: MacStep, context: StepContext): Promise<boolean> {
  if (!FILE_NAME.test(step.into ?? "")) return false;
  await waitForKeyTaker(context).catch(() => undefined);
  return isSavePanelName(context.app);
}

const SAVE_AS = /^(?:save|export) as\W*$/i;

/** A copy that was never saved shows the popover to rename it where a script expects the panel to save it. */
async function openSavePanelOfCopy(app: MacApp): Promise<void> {
  if (!renamesDocument(await readNodes(app)) || (await stateOf(app)).document) return;
  await leaveRenaming(app);
  await macosPressKeys(app.api, "command+s", { settle: true });
}

/** A form that opens with the entry selects it, and the next text would replace it. */
async function keepEntry({ app, focusBefore }: StepContext, entry: Entry): Promise<void> {
  if (isDateFocus(await textFocus(app))) return;
  const field = await formAfter(app, entry);
  const isAfterCommand = focusBefore !== undefined;
  if (!field || (isAfterCommand && (await formLeaves(app, entry)))) return;
  throw new Error(
    `${leanLine(field)} still holds the last entry, which the text would replace, so nothing was typed: finish that form first, or name the field in \`into\``
  );
}

/** The document of an item that a command just made, when the list of items kept the focus. */
async function newDocumentBesideList({
  app,
  afterOpening,
}: StepContext): Promise<Found | undefined> {
  if (!afterOpening || !LIST_ROLES.has((await textFocus(app)).role ?? "")) return undefined;
  const nodes = await readNodes(app);
  const documents: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (node.role === "textarea" && node.ref) documents.push(node);
  });
  const [node] = documents;
  return node && documents.length === 1 && !node.value ? { node, nodes, matches: [] } : undefined;
}

/**
 * An open menu takes the keys: letters go to its items, and a space or Return runs one. The menu
 * of a page can show beside a field that has the keyboard, so it comes back for the guard.
 */
async function menuBesideText(app: MacApp, text: string): Promise<LeanNode | undefined> {
  if (!/\s/.test(text)) return undefined;
  const menu = openMenu(await readNodes(app));
  if (!menu || menu.page !== undefined) return menu;
  throw new Error(
    "a menu is open and takes the keys, so nothing was typed: click one of its items, or close it with `key escape`"
  );
}

const fieldName = (label: string | undefined) =>
  label ? `the field ${quoted(label, NOTE_CUT)}` : "the field with the keyboard";

/** Asks before a step that changes a stored entry of Calendar or Reminders, in focus or around an element. */
async function judgeEdit(
  step: MacStep,
  { app, consent }: StepContext,
  element?: LeanNode,
  to = step.text.trim()
): Promise<void> {
  await consent?.beforeEdit({ what: nameOfStep(step), to, element }, app);
}

/**
 * Finder keeps the name that is open for a change in a field that no read shows. Anything else there
 * that is no field takes letters as the start of a name to select.
 */
async function requireOpenName(app: MacApp, node: LeanNode): Promise<void> {
  const focus = await textFocus(app, { whole: true });
  if (focus.takesText && node.label && wholeOf(focus)?.startsWith(node.label)) return;
  const howTo = "to rename a file, click it, press `key enter`, and type the name";
  throw new Error(`${leanLine(node)} takes no text, so nothing was typed: ${howTo}`);
}

export async function typeText(
  step: MacStep,
  text: string,
  secret: boolean,
  context: StepContext
): Promise<string | undefined> {
  const { app, consent } = context;
  const settle = !context.keysFollow;
  const beforeReturn = () => consent?.beforeReturn(step, app);
  let menu: LeanNode | undefined;
  const judgeReturn = async () => {
    if (menu) await consent?.beforeChoice("enter", app);
    await consent?.atReturn(step, app);
  };
  const atReturn = consent && canSend(app) ? judgeReturn : undefined;
  const judge = async () => {
    menu = await menuBesideText(app, text);
    if (menu && text.startsWith("\n")) await consent?.beforeChoice("enter", app);
    if (text.includes("\n")) await beforeReturn();
    if (text.endsWith("\n")) context.pageAtReturn = await pageBeforeReturn(app);
  };
  if (SAVE_AS.test(step.into ?? "")) await openSavePanelOfCopy(app);
  if ((step.into === undefined && !step.role) || (await meansSavePanelName(step, context))) {
    if (app.clickedField && hidesText(app.clickedField)) context.typedHidden = true;
    await requireClickedInput(app);
    if (context.entry && !step.replace && !step.append) await keepEntry(context, context.entry);
    if (context.afterNew && !app.lazyTree) await requireNewField(context);
    await waitForKeyTaker(context);
    await requireClickedFocus(app, true);
    if (app.clickedField && !step.replace && !step.append)
      await requireNoJoinedNumber(context, text, app.clickedField);
    context.typedAtEnd = await goBehindClickedText(app);
    if (!step.replace && !step.append) await requireOwnTextKept(context);
    await requireFieldInReminders(app);
    await requireFieldInCalendar(app);
    await requirePanelFor(text, context);
    const document = secret ? undefined : await newDocumentBesideList(context);
    if (document) {
      const { handle } = await focusField(app, document, false);
      await judge();
      context.typedHandle = handle;
      await sendText(app, text, { element: handle, settle, context, beforeReturn, atReturn });
      return `went into ${leanLine(document.node)}`;
    }
    if (!context.afterNew) await judgeEdit(step, context);
    await judge();
    if (step.replace) await clearField(app, undefined);
    const added = step.append && !context.typedAtEnd ? await goToEnd(app, text) : text;
    context.typedAtEnd ||= step.append;
    const taker = await sendText(app, added, { settle, context, beforeReturn, atReturn });
    context.typedField = fieldName(taker?.label);
    context.typedHidden ||= hidesText({ label: taker?.label });
    return `went into ${keyTakerLine(taker, secret || context.typedHidden)}`;
  }
  const found = withNumberInput(
    await findElement(
      { ...queryOf(step.into ?? "", step, "field"), inContent: true },
      step,
      context
    )
  );
  const isSameName = comparable(found.node.label ?? "") === comparable(step.into ?? "");
  const isOtherField = isSameName && takesText(found.node);
  const mayBeDate = !step.append && !isOtherField;
  const pageDate = mayBeDate ? pageDateNamed(found.nodes, step.into ?? "") : undefined;
  if (pageDate) {
    await judgeEdit(step, context, pageDate);
    await clickNode(app, segmentsOf(pageDate)[0]!, {}, []);
    await requirePageDate(app, pageDate);
    await judge();
    await sendText(app, text, { settle, context, beforeReturn, atReturn });
    return `went into ${leanLine(pageDate)}`;
  }
  if (!takesText(found.node)) throw new Error(`${leanLine(found.node)} takes no text`);
  const isNamedChoice = isChoice(found.node) && isNamedExactly(found);
  const isNoField = !isField(found.node) && !TYPED_ROLES.has(found.node.role) && !isNamedChoice;
  if (app.api.bundleId === FINDER && isNoField) {
    await requireOpenName(app, found.node);
    return typeText({ ...step, into: undefined, role: undefined }, text, secret, context);
  }
  const { focused, value } = found.node;
  const isHidden = hidesText(found.node);
  if (isHidden) context.typedHidden = true;
  const isClickedLine = focused && isLineOfApp(found.node);
  const isClicked =
    app.clickedField !== undefined &&
    (isClickedLine || app.clickedField.handle === found.node.handle);
  const atFocus = focused ? await placeAtFocus(context) : undefined;
  const saysNothing = !step.replace && !step.append;
  const mustSay =
    saysNothing && !isClicked && !secret && !isTypedOver(found.node) && atFocus === undefined;
  if (mustSay && isFilledLine(found.node) && !isChoice(found.node))
    throw addOrReplace(found.node, value);
  await judgeEdit(step, context, found.node);
  if (isChoice(found.node) && !secret) return chooseIn(found, text, context);
  const { handle, opened } = await focusField(app, found, secret);
  await judge();
  if (found.node.role === "text" && !(await textFocus(app)).takesText) {
    throw new Error(`${leanLine(found.node)} opened no field for the text, so nothing was typed`);
  }
  if (mustSay && (focused || isHidden || !filledPageField(found.node)))
    await requireOwnSelection(app, opened ?? found.node);
  const isOldSearch = !focused && found.node.page !== undefined && isSearch(found.node) && value;
  const clears = step.replace || (isOldSearch && !step.append);
  const isBehindOwn = atFocus === "behind" && isLineOfApp(found.node);
  const hasOwnCaret = focused && !isClicked && !isBehindOwn;
  if (hasOwnCaret && !clears && !step.append) await requireOwnTextKept(context);
  if (isClicked && !clears && !step.append)
    await requireNoJoinedNumber(context, text, app.clickedField ?? found.node);
  if (clears && found.node.role !== "date") await clearField(app, handle);
  if (!clears && !step.append && !opened && !hasOwnCaret) {
    context.typedAtEnd =
      (isClicked && isClickedLine) || isBehindOwn
        ? await goBehindLineOfApp(app, app.clickedField ?? found.node)
        : await goBehindText(app, filledPageField({ ...found.node, handle }));
  }
  const added = step.append ? await goToEnd(app, text, found.node) : text;
  context.typedAtEnd ||= step.append;
  await sendText(app, added, { element: handle, settle, context, beforeReturn, atReturn });
  if (isNamedExactly(found) && !opened) {
    context.typedField = fieldName(found.node.label);
    context.typedHandle = handle;
  }
  if (opened) return `${leanLine(found.node)} opened ${leanLine(opened)}, which took the text`;
  return isField(found.node)
    ? tellMatch(step.into ?? "", found)
    : `went into ${leanLine(found.node)}`;
}

/** The key that a Mac calls Delete is the one that others call Backspace. */
const KEY_ALIASES: Record<string, string> = {
  "up": "arrow-up",
  "down": "arrow-down",
  "left": "arrow-left",
  "right": "arrow-right",
  "pageup": "page-up",
  "pagedown": "page-down",
  "delete": "backspace",
  "del": "backspace",
  "forward-delete": "delete",
  "spacebar": "space",
  "period": ".",
  "dot": ".",
  "comma": ",",
  "slash": "/",
  "backslash": "\\",
  "semicolon": ";",
  "quote": "'",
  "backtick": "`",
  "minus": "-",
  "equal": "=",
  "equals": "=",
  "plus": "=",
};

function normalizedKey(spec: string): string {
  const parts = spec.split("+");
  const last = parts.pop()!;
  return [...parts, KEY_ALIASES[last.toLowerCase()] ?? last].join("+");
}

/**
 * AppKit can hang for good when a document is told to save within milliseconds
 * of its first change, which no person does and a script would.
 */
const TYPED_TO_COMMAND_MS = 150;

async function letTextArrive(typedAt: number): Promise<void> {
  const left = typedAt + TYPED_TO_COMMAND_MS - Date.now();
  if (left > 0) await sleep(left);
}

const COMMAND_READY = { stillMs: 100, timeoutMs: 1_500 };
/** An app can show its window before it takes commands. */
const FIRST_COMMAND_STILL_MS = 500;
const FIRST_COMMAND_READY = { stillMs: FIRST_COMMAND_STILL_MS, timeoutMs: 3_000 };

async function letAppBeReady(context: StepContext, runsCommand = true): Promise<void> {
  if (runsCommand) await letTextArrive(context.typedAt);
  const { app, signal, mayMissCommand } = context;
  const isFirst = runsCommand && app.awaitsCommand === true;
  if (!isFirst && !mayMissCommand) return;
  const isAtRest = isFirst && (await comesToRest(app, signal));
  const ready = isFirst ? FIRST_COMMAND_READY : COMMAND_READY;
  if (!isAtRest) await waitUntilStillSinceRead(app, { ...ready, signal });
  if (isFirst) app.awaitsCommand = false;
}

const ENTER = /^(?:enter|return)$/i;
const WITH_ENTER = /(?:^|\+)(?:enter|return)$/i;
const JUST_TYPED_MS = 500;
const NEW_DOCUMENT = /^(?:command|cmd)\+n$/i;

interface MenuEntry {
  title: string;
  keyEquivalent?: string;
  modifiers?: string[];
  items?: MenuEntry[];
}

function pathOfShortcut(menus: readonly MenuEntry[], key: string): string[] | undefined {
  for (const { title, items = [], keyEquivalent, modifiers } of menus) {
    if (keyEquivalent === key && modifiers?.join() === "command") return [title];
    const below = pathOfShortcut(items, key);
    if (below) return [title, ...below];
  }
  return undefined;
}

/**
 * Runs the menu command that has the shortcut. In an Electron app the keys
 * themselves can mean something else where the focus is.
 */
async function chooseByShortcut(app: MacApp, key: string): Promise<boolean> {
  const { menus } = await app.api.call<{ menus?: MenuEntry[] }>("Menu.list");
  const path = pathOfShortcut(menus ?? [], key);
  if (!path) return false;
  await app.api.call("Menu.perform", { path });
  return true;
}

const EDITING_KEY =
  /^(?:command|cmd)\+(?:[acvxz]|(?:arrow-)?(?:up|down|left|right)|backspace|delete)$/i;
const COMMAND_KEY = /\b(?:command|cmd)\+/i;

/** Whether the field in focus is the one that renames a document, in a popover at the title of its window. */
function renamesDocument(nodes: readonly LeanNode[]): boolean {
  const field = focusedLean(nodes);
  return nodes.some(
    (window) =>
      field?.value !== undefined &&
      field.value === window.label &&
      window.children.some((child) => child.role === "popover" && holds(child, field.ref))
  );
}

const RENAMING_WAIT = { timeoutMs: 1_200 };
const DUPLICATE = /^(?:command|cmd)\+shift\+s$/i;

const titleOf = (nodes: readonly LeanNode[]) =>
  nodes.find(({ role }) => role === "window")?.label ?? "";

/** Whether the front window is new and named after the one before, as the copy of a document is. */
function isCopy(titleBefore: string, now: readonly LeanNode[]): boolean {
  const original = titleBefore.replace(EXTENSION, "");
  const title = titleOf(now);
  return original !== "" && title.startsWith(`${original} `) && title !== titleBefore;
}

/** The copy of a document opens the popover to rename it a moment after its window. */
async function letCopyBeNamed(app: MacApp, titleBefore: string): Promise<void> {
  if (!isCopy(titleBefore, await readNodes(app))) return;
  await readUntil(app, (nodes) => renamesDocument(nodes) || undefined, RENAMING_WAIT);
}

/** The popover that renames a copy swallows a command meant for the document. It closes unless a name was typed. */
async function leaveRenaming(app: MacApp): Promise<void> {
  const { takesText, allSelected } = await textFocus(app);
  if (!takesText || !allSelected || !renamesDocument(await readNodes(app))) return;
  await macosPressKeys(app.api, "escape", { settle: true });
}

const CUT = /^(?:command|cmd)\+x$/i;

/** Finder only beeps, and a script would then paste what was copied before. */
async function refuseToCutFiles(app: MacApp): Promise<void> {
  if (app.api.bundleId !== FINDER || (await textFocus(app)).takesText) return;
  throw new Error(
    "Finder cuts no files, so nothing was sent: copy them with command+c, then move them with command+option+v in the other folder"
  );
}

const TAB = /^(?:shift\+)?tab$/i;

/** An outline moves its line on a tab, and loses what comes before it is done with the last key. */
async function indents(app: MacApp, presses: readonly string[]): Promise<boolean> {
  if (!presses.some((press) => TAB.test(press))) return false;
  const deadline = Date.now() + WINDOW_FOCUS_STILL_MS;
  let { role } = await textFocus(app);
  while (role === WINDOW_ROLE && Date.now() < deadline) {
    await sleep(FOCUS_POLL_MS);
    ({ role } = await textFocus(app));
  }
  return role === "AXTextArea";
}

/** A chord whose command must show, unlike one that selects, moves the caret, copies, saves, or styles. */
const CHORD =
  /^(?:.*\+)?(?:command|cmd)\+(?:.*\+)?(?:[d-hj-rtv-z1-9]|enter|return|delete|backspace)$/i;
export const NO_REACTION = "nothing in the app changed after it";
const REACTION_WAIT = { timeoutMs: 400 };

/** What the app shows, from the last read when no step has acted since. */
async function shownNow(app: MacApp): Promise<LeanNode[] | undefined> {
  return app.seen ?? readNodes(app).catch(() => undefined);
}

/** Whether the app still shows the same a moment later. One that is gone or behind another has changed. */
/** Leaves out the buttons of the browser, which it changes by itself, as when it offers a translation. */
function fingerprintAroundPage(nodes: readonly LeanNode[]): string {
  const counted: LeanNode[] = [];
  walkLean(nodes, (node) => {
    const isOfBrowser = node.page === undefined && /button$/.test(node.role);
    if (!isOfBrowser) counted.push({ ...node, children: [] });
  });
  return leanFingerprint(counted);
}

async function changesNothing(
  app: MacApp,
  before: readonly LeanNode[],
  clicked?: LeanNode
): Promise<boolean> {
  const print = clicked?.page === undefined ? leanFingerprint : fingerprintAroundPage;
  const shown = print(before);
  try {
    const isChanged = (nodes: LeanNode[]) => print(nodes) !== shown || undefined;
    const { found } = await readUntil(app, isChanged, REACTION_WAIT);
    return !found && !(await stateOf(app)).otherInFront;
  } catch {
    return false;
  }
}

const SAVE = /^(?:command|cmd)\+s$/i;
const SAVE_ITEM = /^(?:save|zachowaj)$/i;
const TAB_KEY = /^(?:shift\+)?tab$/i;
const KEEPS_FOCUS = /^(?:(?:arrow-)?(?:up|down|left|right)|space|backspace|delete)$/i;

/** A page can move the focus on any key, and elsewhere only a Tab matters to the guard. */
function mayMoveFocus(press: string, app: MacApp): boolean {
  return (
    TAB_KEY.test(press) || (canSend(app) && !KEEPS_FOCUS.test(press) && !EDITING_KEY.test(press))
  );
}

/** An app that just started can miss the save, and a second one of the same text does no harm. */
async function saveAgainUnlessWritten(
  document: string,
  sentAt: number,
  context: StepContext
): Promise<void> {
  if (await saveProof(document, sentAt)) {
    context.app.awaitsCommand = false;
    return;
  }
  await letAppBeReady(context);
  await macosPressKeys(context.app.api, "command+s", { settle: true });
}

async function noteQuit(context: StepContext, pid: number): Promise<undefined> {
  context.proof = await requireQuit(context.app, pid);
  context.hasQuit = true;
}

const PASTES = /^(?:command|cmd)\+v$/i;
const COPIES = /^(?:command|cmd)\+[cx]$/i;

const STYLE_KEYS: Record<string, string> = {
  "command+b": "Bold",
  "command+i": "Italic",
  "command+u": "Underline",
};
/** The menus of an app that has just opened are read in the background. */
const MENUS_READ_MS = 300;
const MENU_LOOK_MS = 100;
const STYLE_MENUS = [
  ["Format", "Font"],
  ["Format", "Style"],
];

/** Null when the app has no such item, and undefined when its menus are not read yet. */
async function styleItem(
  name: string,
  { app, menuItem }: Pick<StepContext, "app" | "menuItem">,
  waitMs = MENUS_READ_MS
): Promise<LiveMenuItem | null | undefined> {
  const deadline = Date.now() + waitMs;
  while (menuItem) {
    const found = await Promise.all(
      STYLE_MENUS.map((menu) => menuItem([...menu, name], app.name, waitMs))
    );
    const item = found.find((candidate) => candidate && isSameName(candidate.title, name));
    const isRead = found.some((candidate) => candidate !== undefined);
    if (item) return item;
    if (isRead) return null;
    if (Date.now() >= deadline) return undefined;
    await sleep(FOCUS_POLL_MS);
  }
  return undefined;
}

interface Style {
  name: string;
  /** Its item before the key. Undefined when the menus are not read yet. */
  item?: LiveMenuItem;
}

/** The text style that the key is about to turn on. The key can also turn it off. */
async function styleToTurnOn(press: string, context: StepContext): Promise<Style | undefined> {
  const name = STYLE_KEYS[normalizedKey(press).toLowerCase()];
  const item = name === undefined ? null : await styleItem(name, context);
  return item === null || item?.marked ? undefined : { name: name!, item };
}

const CHANGES_FIELD =
  /^(?:.|space|spacebar|up|down|arrow-up|arrow-down|delete|del|backspace|forward-delete|(?:\w+\+)*(?:command|cmd)\+(?:\w+\+)*[vx])$/i;

async function spareDateFromKey(press: string, { app }: StepContext): Promise<void> {
  if (!CHANGES_FIELD.test(press)) return;
  await spareDateField(app, await textFocus(app));
}

/** `key` may hold several presses separated by spaces: "command+a backspace". */
export async function pressKeys(step: MacStep, context: StepContext): Promise<string | undefined> {
  const { app, keysFollow } = context;
  const presses = step.text.trim().split(/\s+/);
  await requireClickedFocus(app, false);
  if (app.clickedInput?.role === "date") await requireClickedInput(app);
  if (!presses.every((press) => KEEPS_FOCUS.test(press))) app.clickedInput = undefined;
  await goBehindClickedText(app);
  const isNewDocument = app.lazyTree && NEW_DOCUMENT.test(presses[0]!);
  if (app.lazyTree && context.mayMissCommand && !isNewDocument) await waitForAnyFocus(app);
  const runsCommand = (press: string) => COMMAND_KEY.test(press) && !EDITING_KEY.test(press);
  const saves = context.keepsOutcome && SAVE.test(step.text.trim());
  const saved = saves ? (await stateOf(app)).document : undefined;
  const isEarlySave = saved?.startsWith("file:") === true && app.awaitsCommand === true;
  if (isEarlySave) await letTextArrive(context.typedAt);
  else await letAppBeReady(context, presses.some(runsCommand));
  if (presses.some((press) => CUT.test(press))) await refuseToCutFiles(app);
  if (ENTER.test(presses[0]!) && Date.now() - context.typedAt < JUST_TYPED_MS) {
    await waitUntilStillSinceRead(app, SUGGESTIONS_STILL);
  }
  if (ENTER.test(presses[0]!)) await letEventBeOffered(app, context.signal);
  if (runsCommand(presses[0]!)) await leaveRenaming(app);
  const settle = !keysFollow || (await indents(app, presses));
  const beforeCopy = DUPLICATE.test(presses[0]!) ? await readNodes(app) : undefined;
  const before = settle && CHORD.test(presses.at(-1)!) ? await shownNow(app) : undefined;
  const times = step.times ?? 1;
  const { consent } = context;
  await spareDateFromKey(presses[0]!, context);
  for (const press of presses) await consent?.beforeKey(press, app, times);
  const check = context.keepsOutcome ? await checkOfKeys(presses.at(-1)!, app) : undefined;
  const quits = context.checksQuit && QUIT_KEY.test(presses.at(-1)!);
  const pid = quits ? await processOf(app) : undefined;
  const putsText = presses.some((press) => press.length === 1 || PASTES.test(press));
  const copies = presses.some((press) => COPIES.test(press));
  if (putsText || copies) {
    const focus = await textFocus(app, { whole: true });
    if (putsText) context.typedHidden = isForSecret(focus);
    if (copies) noteCopied(focus);
  }
  const isOnePress = presses.length === 1 && times === 1;
  const style = isOnePress ? await styleToTurnOn(presses[0]!, context) : undefined;
  const endsPanel = context.keepsOutcome && ENTER.test(presses.at(-1)!);
  const panelName = endsPanel ? await panelNameNow(app) : undefined;
  const sentAt = Date.now();
  let reacted: boolean | undefined;
  let isFirst = true;
  for (const [index, press] of presses.entries()) {
    if (index > 0) await judgeRest(consent?.beforeKey(press, app, times));
    const chosen = consent?.beforeChoice(press, app);
    await (index > 0 ? judgeRest(chosen) : chosen);
    await spareDateFromKey(press, context);
    if (ENTER.test(press)) await requireWholeLine(app);
    if (WITH_ENTER.test(press)) context.pageAtReturn = await pageBeforeReturn(app);
    if (app.lazyTree && NEW_DOCUMENT.test(press) && (await chooseByShortcut(app, "n"))) continue;
    const from = mayMoveFocus(press, app) ? await focusToMove(context) : undefined;
    if (press.length === 1) {
      await macosTypeText(app.api, press.repeat(times), { settle });
      isFirst = false;
      noteFocusMove(app, from);
      continue;
    }
    const isJudgedEach = times > 1 && consent !== undefined && answersDialogs(press);
    const send = async (count: number, settles: boolean) => {
      const pressIt = (focus?: number | null) =>
        macosPressKeys(app.api, normalizedKey(press), { count, focus, settle: settles });
      const judgeAgain = async () => {
        const judged = consent?.beforeKey(press, app, times);
        await (isFirst ? judged : judgeRest(judged));
      };
      const reply = ENTER.test(press)
        ? await sendWhereJudged(app, pressIt, judgeAgain, consent)
        : await pressIt();
      isFirst = false;
      noteFocusMove(app, from, { isTab: TAB_KEY.test(press) });
      reacted = reply?.reacted;
    };
    if (!isJudgedEach) {
      await send(times, settle);
      continue;
    }
    for (let sent = 1; sent <= times; sent++) {
      if (sent > 1) {
        await judgeRest(consent.beforeKey(press, app));
        await judgeRest(consent.beforeChoice(press, app));
      }
      await send(1, sent < times || settle);
    }
  }
  if (pid !== undefined) return noteQuit(context, pid);
  if (check) return placeAfter(check, context);
  if (beforeCopy) await letCopyBeNamed(app, titleOf(beforeCopy));
  if (isEarlySave) await saveAgainUnlessWritten(saved, sentAt, context);
  if (saved) context.outcome = saveOutcome(saved, sentAt);
  if (saved && context.wantsProof) context.proof = await saveProof(saved, sentAt);
  if (panelName) await noteSave(context, panelName, sentAt);
  if (style) {
    // By its name each time, as an app that has just opened gets its menus read twice.
    const read = () => styleItem(style.name, context, MENU_LOOK_MS);
    context.outcome = markOutcome(app, read);
    if (style.item && context.wantsProof) context.proof = await itemProof(style.item, read);
  }
  if (context.proof) return undefined;
  const isIgnored = before && reacted === false && (await changesNothing(app, before));
  return isIgnored ? NO_REACTION : undefined;
}

const OPENS_DIALOG = /(?:…|\.\.\.)$/;
const DIALOG_WAIT_MS = 1_500;
const DIALOG_RETRIES = 2;

/** The front window by its place, since a page that loads changes its title, and the text field in focus. */
async function dialogMark(app: MacApp): Promise<string> {
  const { takesText, element } = await textFocus(app);
  const roles = (await readNodes(app)).map(({ axRole }) => axRole);
  const frame = await app.api.call<MacosScreenRect>("Window.frame").catch(() => null);
  return JSON.stringify([takesText ? element : null, roles, frame]);
}

async function opensDialog(app: MacApp, before: string, waitMs = DIALOG_WAIT_MS): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if ((await dialogMark(app)) !== before) return true;
    await sleep(FOCUS_POLL_MS);
  }
  return false;
}

const SHARE_WAIT_MS = 3_000;
export const NOTHING_SHARED =
  "but nothing new was seen on the screen, so check that it opened what shares";

/** A sharing service answers the menu at once, also when it never shows its sheet. */
async function opensService(app: MacApp, before: string): Promise<boolean> {
  if ((await stateOf(app)).otherInFront) return true;
  if (await opensDialog(app, before, SHARE_WAIT_MS)) return true;
  return Boolean((await stateOf(app)).otherInFront);
}

interface MenuReply {
  path?: string[];
  /** The item is in a menu for sharing. */
  isInShareMenu?: boolean;
  /** The item that the path means has another title, so it was not pressed. */
  otherTitle?: boolean;
  /** What the app told while it settled. Missing when nothing was watching. */
  windowAppeared?: boolean;
  /** Whether the text in focus changed, so the command worked on it. */
  focusAnswered?: boolean;
}

const ITEM_TITLE_WAIT_MS = 15;

/**
 * Runs the command that the path means. The guard judges the title that the app gives it, which
 * can be longer than the one of the step, and only an item of that title is pressed.
 */
async function performMenu(
  path: readonly string[],
  { app, consent, keysFollow }: StepContext
): Promise<MenuReply> {
  const press = (titles: readonly string[], onlyAsNamed?: true) =>
    app.api.call<MenuReply>("Menu.perform", { path: titles, keysFollow, onlyAsNamed });
  if (!consent) return press(path);
  const isHarmless = !mayNeedYes(path) && !changesByMenu(path, app);
  const looked = isHarmless
    ? await press(path, true)
    : await app.api.call<MenuReply>("Menu.find", { path });
  if (isHarmless && !looked.otherTitle) return looked;
  const found = looked.path ?? path;
  await consent.beforeMenu(found, app);
  const reply = await press(found, true);
  if (!reply.otherTitle) return reply;
  throw new Error(`"${found.at(-1)}" is called "${reply.path?.at(-1)}" now, so nothing was run`);
}

const EDIT_ITEM = /^(?:paste|cut|delete|wklej|wytnij|usuń)(?!\p{L})/iu;
const COPY_ITEM = /^(?:copy|cut|kopiuj|wytnij)$/i;

export async function chooseMenu(step: MacStep, context: StepContext): Promise<string | undefined> {
  await letAppBeReady(context);
  const { app } = context;
  const path = menuPathOf(step.text);
  const perform = () => performMenu(path, context);
  if (EDIT_ITEM.test(path.at(-1) ?? "")) {
    await spareDateField(app, await textFocus(app));
  }
  await leaveRenaming(app);
  const item = await context.menuItem?.(path, app.name, ITEM_TITLE_WAIT_MS);
  const isPlain = item && !OPENS_DIALOG.test(item.title);
  const before = isPlain ? "" : await dialogMark(app);
  const { title, document } = await stateOf(app);
  const titleBefore = title ?? titleOf(app.seen ?? (await readNodes(app)));
  const from = canSend(app) ? await focusToMove(context) : undefined;
  const pid = context.checksQuit ? await processOf(app) : undefined;
  if (COPY_ITEM.test(path.at(-1) ?? "")) noteCopied(await textFocus(app, { whole: true }));
  const sentAt = Date.now();
  const reply = await perform();
  noteFocusMove(app, from);
  if (pid !== undefined && quitsApp(reply.path ?? path)) return noteQuit(context, pid);
  const chosen = reply.path?.at(-1) ?? "";
  const isAnswered = reply.focusAnswered === true && !reply.windowAppeared;
  context.focusKeptAt = isAnswered ? Date.now() : undefined;
  if (reply.isInShareMenu) {
    if (!(await opensService(app, before))) return NOTHING_SHARED;
  } else if (mayNeedYes(reply.path ?? path)) {
    if (OPENS_DIALOG.test(chosen)) await opensDialog(app, before);
  } else if (OPENS_DIALOG.test(chosen)) {
    // Safari ignores a command while it still finishes a page.
    for (let retry = 0; retry < DIALOG_RETRIES && !(await opensDialog(app, before)); retry++) {
      await perform();
    }
  } else if (reply.windowAppeared !== false) {
    await letCopyBeNamed(app, titleBefore);
  }
  const isNamed = path.every((name) => reply.path?.some((title) => isSameName(title, name)));
  if (isPlain && isNamed) {
    const changes = reply.windowAppeared ? windowOutcome(app, titleBefore) : itemOutcome(app, item);
    const isSave = document && SAVE_ITEM.test(item.title);
    context.outcome = isSave ? saveOutcome(document, sentAt) : changes;
  }
  if (context.wantsProof && isPlain && isNamed) {
    context.proof = (await windowProof(app, titleBefore)) ?? (await itemProof(item, item.again));
  }
  return comparable(chosen).startsWith(comparable(path.at(-1)!)) ? undefined : `chose "${chosen}"`;
}

// ── Reading and checking ────────────────────────────────────────────────────

const READ_LIMIT = 20_000;

function cut(text: string): string {
  const left = text.length - READ_LIMIT;
  return left > 0 ? `${text.slice(0, READ_LIMIT)}… (${left} more characters)` : text;
}

/** The texts in an element that only names what it holds, as the display of Calculator does. */
function textsIn(holder: LeanNode): string | undefined {
  const texts: string[] = [];
  walkLean(holder.children, ({ role, value, label }) => {
    if (role === "text") texts.push(value ?? label ?? "");
  });
  return withoutMarks(texts.filter(Boolean).join("\n")) || undefined;
}

/** What an element holds, whole: the tree carries only the start of a long text. */
async function contentOf(app: MacApp, node: LeanNode): Promise<string> {
  const holder = (node.axRole === "AXWindow" && onlyControlIn(node)) || node;
  if (holder.flags.includes("secure")) throw tellsNoContent(holder);
  const shown = holder.value ?? textsIn(holder) ?? holder.label ?? holder.flags.join(" ");
  if (!isField(holder)) return shown;
  return (await wholeValue(app, holder)) ?? shown;
}

async function clipboardText(): Promise<string | undefined> {
  const text = await readMacosClipboard();
  if (text !== undefined && holdsCopiedSecret(text)) {
    throw new Error("the clipboard holds a secret, so nothing tells its content");
  }
  return text;
}

export async function readValue(step: MacStep, context: StepContext): Promise<string> {
  if (/^clipboard$/i.test(step.text)) {
    const text = await clipboardText();
    if (text === undefined) throw new Error("the clipboard holds no text");
    return cut(text);
  }
  const use = step.role ? "press" : "see";
  const query = { ...queryOf(step.text, step, use), asProof: true };
  const found = await findElement(query, step, context);
  const nodes = step.all ? found.matches.map(({ node }) => node) : [found.node];
  const contents = await Promise.all(nodes.map((node) => contentOf(context.app, node)));
  return cut(contents.join("\n"));
}

const WAIT_MS = 10_000;
const LEAST_STILL_MS = 300;
/** The part of a pause that the screen has to stay the same for the pause to end early. */
const STILL_SHARE = 0.4;

/** A pause ends once the screen has stopped changing: the time a step names is a guess. */
async function pause(seconds: number, { app, signal }: StepContext): Promise<void> {
  const timeoutMs = seconds * 1000;
  const stillMs = Math.max(LEAST_STILL_MS, timeoutMs * STILL_SHARE);
  await waitUntilStill(app, { stillMs, timeoutMs, signal });
}

function longWaitOf(step: MacStep, context: StepContext): WaitOptions {
  if (step.timeout !== undefined) return waitOf(step, context);
  const requiredStillMs = context.afterPoint ? AFTER_POINT_STILL_MS : WAIT_STILL_MS;
  const stillMs = step.optional ? OPTIONAL_WAIT_MS : requiredStillMs;
  return { timeoutMs: WAIT_MS, stillMs, signal: context.signal };
}

const RESULTS_WAIT = { timeoutMs: 1_500, stillMs: 600 };

/** A search field shows what was typed there before any result does. */
async function letResultsShow({ node }: Match, query: Query, { app }: StepContext): Promise<void> {
  if (node.role !== "search" || !node.focused || query.role) return;
  const isResult = (nodes: LeanNode[]) =>
    findMatches(nodes, query).some((match) => match.node.role !== "search") || undefined;
  await readUntil(app, isResult, RESULTS_WAIT);
}

export async function waitFor(step: MacStep, context: StepContext): Promise<void> {
  const seconds = secondsOf(step.text);
  if (seconds !== undefined) {
    await pause(seconds, context);
    return;
  }
  const query = { ...queryOf(step.text, step, "see"), asProof: true };
  const { matches } = await waitForMatches(context.app, query, longWaitOf(step, context));
  if (matches.length === 0) throw await missing(query, context.app);
  await letResultsShow(matches[0]!, query, context);
}

export async function waitUntilGone(step: MacStep, context: StepContext): Promise<void> {
  const query = queryOf(step.text, step, "see");
  let hiding: AppState["alert"] | undefined;
  const isGone = async (nodes: LeanNode[]) => {
    const isMissing = findMatches(nodes, query).length === 0;
    hiding = isMissing
      ? await alertHiding(step.text, nodes, context.stateBefore, context.app)
      : undefined;
    return (isMissing && !hiding) || undefined;
  };
  const { found } = await readUntil(context.app, isGone, longWaitOf(step, context));
  if (hiding)
    throw new Error(`${alertText(hiding)}, so nothing tells whether "${step.text}" is gone`);
  if (!found) throw new Error(`"${step.text}" still shows`);
}

/** A window that tells of progress names what it works on, which proves no result yet. */
export const PROGRESS = { stillMs: 200, timeoutMs: 3_000 };

/** A text in the field of a dialog is what was typed there, and proves nothing of its result. */
function isDialogEntry(node: LeanNode, nodes: readonly LeanNode[]): boolean {
  let isEntry = false;
  walkLean(nodes, (sheet) => {
    if (sheet.role === "sheet" && isField(node) && holds(sheet, node.ref)) isEntry = true;
  });
  return isEntry;
}

/** `shown` is a read of the screen as it is now. */
async function findProof(
  query: Query,
  step: MacStep,
  context: StepContext,
  shown: LeanNode[]
): Promise<Match> {
  const matches = findMatches(shown, query);
  const isExact = matches[0]?.closeness === 0;
  const found = isExact
    ? { node: elementToUse(matches[0]!.node, shown, query), nodes: shown, matches }
    : await findElement(query, step, context);
  const isInput = ({ node }: Match, nodes: LeanNode[]) =>
    isUnsaved(node, nodes) && !comparable(node.label ?? "").includes(comparable(query.text ?? ""));
  const isProof = (nodes: LeanNode[]) => {
    const matches = findMatches(nodes, query).filter(({ node }) => !isDialogEntry(node, nodes));
    const saved = matches.find((match) => !isInput(match, nodes));
    context.isUnsaved = saved === undefined && matches.length > 0;
    return saved ?? matches[0];
  };
  const proof =
    isProof(found.nodes) ?? (await readUntil(context.app, isProof, waitOf(step, context))).found;
  if (proof) return { ...proof, node: elementToUse(proof.node, found.nodes, query) };
  throw new Error(`only a dialog that is still open shows it: ${leanLine(found.node)}`);
}

const IS_MENU_PATH = /\S\s*>\s*\S/;
const MENU_STATE_WAIT_MS = 1_500;

/** Waits until the menu holds the item in the state that the step expects. Undefined when nothing tells of the menu. */
async function expectMenuItem(
  { text, is }: MacStep,
  { app, menuItem, signal }: StepContext
): Promise<string | undefined> {
  const path = menuPathOf(text);
  const isAsWanted = ({ enabled, marked }: { enabled: boolean; marked: boolean }) => {
    const wanted = is?.trim().toLowerCase();
    if (wanted === undefined) return true;
    if (ON.has(wanted)) return marked;
    if (OFF.has(wanted)) return !marked;
    return wanted === (enabled ? "enabled" : "disabled");
  };
  const deadline = Date.now() + MENU_STATE_WAIT_MS;
  while (true) {
    signal?.throwIfAborted();
    const item = await menuItem?.(path, app.name);
    if (item === undefined && (!menuItem || Date.now() >= deadline)) return undefined;
    if (item && isAsWanted(item))
      return `the menu item "${[...path.slice(0, -1), item.title].join(" > ")}"`;
    if (Date.now() >= deadline) {
      throw new Error(item ? `"${text}" is not ${is}` : `no menu of ${app.name} has "${text}"`);
    }
    await sleep(FOCUS_POLL_MS);
  }
}

const withFlag = (node: LeanNode, flag: string) => ({ ...node, flags: [...node.flags, flag] });

const IS_SELECTED = /^\s*selected\s*$/i;
/** How long the buttons have to hide it, since a click can move the mark in two steps. */
const HIDES_CHOICE_MS = 300;

/** Waits until the screen shows what the step expects, and answers with the line that proves it. */
export async function expectShown(step: MacStep, context: StepContext): Promise<string> {
  if (/^clipboard$/i.test(step.text)) return expectClipboard(step.is);
  const menuProof = IS_MENU_PATH.test(step.text) && (await expectMenuItem(step, context));
  if (menuProof) return menuProof;
  const use = step.is === undefined ? "see" : "press";
  const query = { ...queryOf(step.text, step, use), asProof: true };
  if (step.is === undefined) {
    const shown = await waitUntilDone(context.app, { ...PROGRESS, signal: context.signal });
    const { node } = await findProof(query, step, context, shown);
    return leanLine({ ...node, focused: false }, NOTE_CUT, false);
  }
  let nearest: LeanNode | undefined;
  let hiddenSince: number | undefined;
  const isState = isStateWord(step.is);
  const asksForChoice = IS_SELECTED.test(step.is);
  const mayHide = asksForChoice && step.timeout === undefined && !context.app.starting;
  const { found } = await readUntil(
    context.app,
    (nodes, elapsedMs) => {
      const matches = findMatches(nodes, query);
      // The state of a control with a looser name says nothing about the one that the step names.
      const meant = isState
        ? matches.filter(({ closeness }) => closeness === matches[0]!.closeness)
        : matches;
      const candidates = meant.map(({ node }) => elementToUse(node, nodes, query));
      nearest = candidates[0];
      const isHidden = mayHide && nearest !== undefined && hidesChoice(nearest, nodes);
      hiddenSince = isHidden ? (hiddenSince ?? elapsedMs) : undefined;
      if (hiddenSince !== undefined && elapsedMs - hiddenSince >= HIDES_CHOICE_MS) {
        throw new Error(
          `${leanLine(nearest!)} does not tell whether it is selected, and neither do the buttons beside it, so only the picture can show it`
        );
      }
      const inState = candidates.find((node) => isInState(node, step.is!));
      const chosen = asksForChoice && candidates.find((node) => isChosen(node, nodes));
      return inState ?? (chosen ? withFlag(chosen, "selected") : undefined);
    },
    waitOf(step, context)
  );
  if (found) return leanLine({ ...found, focused: false }, NOTE_CUT, false);
  if (nearest?.flags.includes("secure")) throw tellsNoContent(nearest);
  throw nearest
    ? new Error(`expected "${step.is}", but the screen shows ${leanLine(nearest)}`)
    : nothingMatches(query);
}

const CLIPBOARD_WAIT_MS = 1_000;
const CLIPBOARD_POLL_MS = 30;

/** An app fills the clipboard some time after the copy, so what is missing gets a moment. */
async function clipboardHolding(wanted: string): Promise<string> {
  const deadline = Date.now() + CLIPBOARD_WAIT_MS;
  let text = (await clipboardText()) ?? "";
  while (!comparable(text).includes(comparable(wanted)) && Date.now() < deadline) {
    await sleep(CLIPBOARD_POLL_MS);
    text = (await clipboardText()) ?? "";
  }
  return text;
}

async function expectClipboard(wanted = ""): Promise<string> {
  const text = await clipboardHolding(wanted);
  if (!comparable(text).includes(comparable(wanted))) {
    throw new Error(`the clipboard holds ${JSON.stringify(text.slice(0, NOTE_CUT))}`);
  }
  return `clipboard ${JSON.stringify(text.slice(0, NOTE_CUT))}`;
}
