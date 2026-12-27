import { setTimeout as sleep } from "node:timers/promises";
import { macosPressCharacter, macosPressKeys } from "../../utils/macos-input";
import {
  comparable,
  quoted,
  walkLean,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import {
  DATE_ROLE,
  HAS_SLASH,
  SEGMENT_ROLE,
  asWritten,
  dateArrival,
  canBeFrom,
  isRealTime,
  leftAsShown,
  noSuchTime,
  isSegmentedDate,
  partsIn,
  requireDayWritten,
  requireNoDots,
  requireUnbroken,
  segmentsOf,
  shownBySegments,
  typedDate,
  wholeTime,
  withLeft,
  type DateArrival,
} from "./date-field";
import { dayPartOf, isTimePart, showsDay, takeDay, type Day } from "./day-text";
import { lostFocus, textFocus } from "./focus";
import { readNodes, type MacApp } from "./screen";

/**
 * Types into a date or time field of a web page. Each part of it is an element of its own, and
 * drops without a word what it can't take, so the field is read before and after.
 */

const ARRIVAL_MS = 500;
const MOVE_MS = 300;
const POLL_MS = 20;
const FOCUS_LOOKS = 5;
const FILL_ATTEMPTS = 2;
const TEXT_CUT = 60;
const isNumber = (text = "") => /^\d+$/.test(text);

export interface PageDate {
  handle?: number;
  label?: string;
  parts: LeanNode[];
  /** Which part has the keyboard. */
  at: number;
  /** The helper's number of what has the keyboard, which is another one than its handle. */
  element?: number | null;
  /** Chrome shows two digits for a number, so a lone zero is an empty part. */
  isPadded: boolean;
  /** Whether a part is for AM or PM. */
  takesHalf: boolean;
  /** Whether the field is for a time only, whatever language its parts have their names in. */
  isClock: boolean;
  shown: string;
}

const CLOCK_ROLE = "AXTimeField";
const PARTS_WITH_HALF = 3;

/** Chrome shows a zero for AM or PM too while the field is empty. */
function hasHalf(field: LeanNode): boolean {
  const parts = segmentsOf(field).filter((part) => !dayPartOf(part));
  const isEmptyHalf = field.axRole !== DATE_ROLE && parts.at(-1)?.value === "0";
  const isHalf = ({ value }: LeanNode) => !isNumber(value);
  return parts.some(isHalf) || (parts.length === PARTS_WITH_HALF && isEmptyHalf);
}

const dateOf = (field: LeanNode, at: number, element?: number | null): PageDate => ({
  handle: field.handle,
  label: field.label,
  parts: segmentsOf(field),
  at,
  element,
  isPadded: field.axRole !== DATE_ROLE,
  takesHalf: hasHalf(field),
  isClock: field.axRole === CLOCK_ROLE,
  shown: shownBySegments(field),
});

/**
 * The date or time field that has the keyboard, with what each of its parts shows. A part that is
 * full passes the keyboard on by itself, which must not happen between the two looks.
 */
export async function focusedPageDate(app: MacApp): Promise<PageDate | undefined> {
  let { element } = await textFocus(app);
  for (let looks = 0; looks < FOCUS_LOOKS; looks++) {
    const found = await fieldWithFocus(app, element);
    const { element: after } = await textFocus(app);
    if (after === element) return found;
    element = after;
  }
  return undefined;
}

async function fieldWithFocus(app: MacApp, element?: number | null): Promise<PageDate | undefined> {
  let found: PageDate | undefined;
  walkLean(await readNodes(app), (field) => {
    if (!isSegmentedDate(field)) return;
    const at = segmentsOf(field).findIndex(({ focused }) => focused);
    if (at >= 0) found = dateOf(field, at, element);
  });
  return found;
}

/** The only date or time field with this very name. */
export function pageDateNamed(nodes: LeanNode[], name: string): LeanNode | undefined {
  const fields: LeanNode[] = [];
  walkLean(nodes, (node) => {
    const isNamed = comparable(node.label ?? "") === comparable(name);
    if (node.page !== undefined && isNamed && isSegmentedDate(node)) fields.push(node);
  });
  return fields.length === 1 ? fields[0] : undefined;
}

/** Waits for the field to get the keyboard after the click on one of its parts. */
export async function requirePageDate(app: MacApp, { handle }: LeanNode): Promise<void> {
  const deadline = Date.now() + ARRIVAL_MS;
  let focused = await focusedPageDate(app);
  while ((!focused || focused.handle !== handle) && Date.now() < deadline) {
    await sleep(POLL_MS);
    focused = await focusedPageDate(app);
  }
  if (!focused || focused.handle !== handle)
    throw new Error("the date or time field did not get the keyboard, so nothing was typed");
}

/** The same field, also when something else has the keyboard by now. */
async function readAgain(app: MacApp, { handle }: PageDate): Promise<PageDate | undefined> {
  const focused = await focusedPageDate(app);
  if (focused && focused.handle === handle) return focused;
  let found: PageDate | undefined;
  walkLean(await readNodes(app), (field) => {
    if (handle !== undefined && field.handle === handle) found = dateOf(field, -1);
  });
  return found;
}

async function readWhen(
  app: MacApp,
  date: PageDate,
  isReached: (now: PageDate) => boolean,
  timeoutMs: number
): Promise<PageDate | undefined> {
  const deadline = Date.now() + timeoutMs;
  let now = await readAgain(app, date);
  while ((!now || !isReached(now)) && Date.now() < deadline) {
    await sleep(POLL_MS);
    now = await readAgain(app, date);
  }
  return now;
}

/** Tells whether the key went in. A part that is full can pass the keyboard on right before it. */
async function unlessFocusMoved(press: Promise<unknown>): Promise<boolean> {
  try {
    await press;
    return true;
  } catch (err) {
    if (lostFocus(err)) return false;
    throw err;
  }
}

/** Moves the keyboard to a part of the field. Undefined when it does not get there. */
async function goToPart(app: MacApp, date: PageDate, part: number): Promise<PageDate | undefined> {
  let now: PageDate | undefined = date;
  for (let moves = 0; moves < date.parts.length && now && now.at >= 0; moves++) {
    const { at, element } = now;
    if (at === part) return now;
    const key = at > part ? "arrow-left" : "arrow-right";
    await unlessFocusMoved(macosPressKeys(app.api, key, { focus: element, settle: true }));
    now = await readWhen(app, now, (next) => next.at !== at, MOVE_MS);
  }
  return now?.at === part ? now : undefined;
}

const isSamePart = (typed: string, { value = "" }: LeanNode) =>
  isNumber(typed)
    ? Number(typed) === Number(value)
    : value.toLowerCase().startsWith(typed.toLowerCase());

const hasArrived = (arrival: DateArrival) => arrival === "right" || arrival === "part";

interface Piece {
  part: number;
  text: string;
}

/** What to type into which part, and how to tell that it is there. */
interface Entry {
  pieces: Piece[];
  arrivalIn: (now: PageDate) => DateArrival;
}

const HALF_IN_DOTS = /(\d\W*)([ap])\.\s?m\b\.?/i;
const HAS_KEYS = /^(?:\d+|[a-z]+)$/i;
const BETWEEN_PIECES = /[^\p{L}\p{N}]+/u;

/** Which part each piece of a time is for. Undefined when a piece has no part that could take it. */
function piecesFor(typed: string, { parts }: PageDate, first: number): Piece[] | undefined {
  const texts = typed.replace(HALF_IN_DOTS, "$1$2m").split(BETWEEN_PIECES).filter(Boolean);
  const pieces: Piece[] = [];
  let next = first;
  for (const text of texts) {
    const ofWords = parts.findIndex(({ value }, part) => part >= next && !isNumber(value));
    const part = isNumber(text) || ofWords < 0 ? next : ofWords;
    const { value } = parts[part] ?? {};
    const isEmpty = Number(value) === 0;
    if (value === undefined || !HAS_KEYS.test(text)) return undefined;
    if (isNumber(text) !== isNumber(value) && !isEmpty) return undefined;
    pieces.push({ part, text });
    next = part + 1;
  }
  return pieces.length > 0 ? pieces : undefined;
}

/** The day, each of its numbers into the part with that name. */
function piecesOfDay(day: Day, { parts }: PageDate): Piece[] {
  return parts.flatMap((node, part) => {
    const text = day[dayPartOf(node)!];
    return text === undefined ? [] : [{ part, text }];
  });
}

/** A lone number goes where the keyboard is, and nothing tells which one was meant. */
function entryOfNumber(typed: string, date: PageDate): Entry | undefined {
  const { at } = date;
  const pieces = piecesFor(typed, date, at);
  const arrivalIn = ({ parts }: PageDate) =>
    isSamePart(typed.trim(), parts[at]!) ? "part" : "wrong";
  return pieces && { pieces, arrivalIn };
}

const NO_NAMES =
  "the field does not tell which part is for the day, the month, or the time, so nothing was typed";

/** Without a day in the text, the day that the field shows stays. */
function entryOf(typed: string, date: PageDate): Entry | undefined {
  const { parts, shown, takesHalf, isClock } = date;
  const isOfTime = (part: LeanNode) => dayPartOf(part) === undefined && isTimePart(part);
  const isKnown = (part: LeanNode) => dayPartOf(part) !== undefined || isTimePart(part);
  const isForTime = isClock || parts.every((part) => isKnown(part) && !dayPartOf(part));
  if (isForTime && HAS_SLASH.test(typed)) return undefined;
  const { read, rest } = isForTime ? { rest: typed } : takeDay(typed);
  const takesTime = isForTime || parts.some(isOfTime);
  if (takesTime) requireNoDots(typed, !isForTime);
  const clock = wholeTime(rest, takesTime);
  if (!isRealTime(clock)) throw noSuchTime(typed);
  const time = typedDate(clock, shown, { role: SEGMENT_ROLE }, takesHalf);
  if (!read && !isForTime) requireDayWritten(time);
  if (!read && partsIn(time) < 2) return entryOfNumber(time, date);
  if (!isForTime && !parts.every(isKnown)) throw new Error(NO_NAMES);
  const day = read?.() ?? {};
  const ofDay = piecesOfDay(day, date);
  if (ofDay.length < Object.keys(day).length) return undefined;
  const ofTime = time
    ? piecesFor(
        time,
        date,
        parts.findIndex((part) => !dayPartOf(part))
      )
    : [];
  if (!ofTime) return undefined;
  const isRight = (now: PageDate) =>
    showsDay(day, now.parts) &&
    (!time || (isRealTime(now.shown) && dateArrival(time, now.shown) === "right"));
  return {
    pieces: [...ofDay, ...ofTime],
    arrivalIn: (now) => (isRight(now) ? "right" : "wrong"),
  };
}

/**
 * Types into one part, and tells how many characters went in. When the part is full, the next one
 * gets the keyboard, and none of the rest.
 */
async function typeInPart(app: MacApp, text: string, { element }: PageDate): Promise<number> {
  let typed = 0;
  for (const char of text.toLowerCase()) {
    const press = macosPressCharacter(app.api, char, { focus: element, settle: false });
    if (!(await unlessFocusMoved(press))) return typed;
    typed++;
  }
  return typed;
}

/** Goes to the part and types there. A keyboard that has just moved on is brought back once. */
async function fillPart(app: MacApp, now: PageDate, { part, text }: Piece): Promise<void> {
  let at: PageDate | undefined = now;
  for (let attempt = 1; attempt <= FILL_ATTEMPTS && at; attempt++) {
    const there: PageDate | undefined = await goToPart(app, at, part);
    if (!there || (await typeInPart(app, text, there)) > 0) return;
    at = await readAgain(app, now);
  }
}

/** Types each piece into its part, and stops at a part that doesn't show its piece. */
async function typePieces(app: MacApp, before: PageDate, pieces: readonly Piece[]): Promise<void> {
  let now: PageDate | undefined = before;
  for (const piece of pieces) {
    const { part, text } = piece;
    await fillPart(app, now, piece);
    const isThere = ({ parts }: PageDate) => isSamePart(text, parts[part]!);
    now = await readWhen(app, before, isThere, ARRIVAL_MS);
    if (!now || !isThere(now)) return;
  }
}

const textOf = (pieces: readonly Piece[]) => pieces.map(({ text }) => text).join(" ");

/** Whether nobody has filled the part in. Safari shows a zero for that and for no minutes. */
function isEmptyPart({ value }: LeanNode, { parts, isPadded }: PageDate): boolean {
  if (value !== "0") return false;
  return isPadded || parts.every((part) => !isNumber(part.value) || Number(part.value) === 0);
}

interface PutBack {
  now?: PageDate;
  /** Something else than this step has changed the field since, as the user can. */
  isTheirs: boolean;
}

/** What a step has typed into a field, and the field as it is because of that. */
interface LeftInField {
  left?: PageDate;
  typed: string;
}

/** Puts back every part that shows something else than before. */
async function putBack(
  app: MacApp,
  before: PageDate,
  { left, typed }: LeftInField
): Promise<PutBack> {
  let now = await readAgain(app, before);
  const isFromStep = now?.shown === left?.shown && canBeFrom(now?.shown ?? "", typed, before.shown);
  if (!isFromStep) return { now, isTheirs: true };
  for (const [index, part] of before.parts.entries()) {
    const { value = "" } = part;
    if (!now || now.at < 0) break;
    if (now.parts[index]?.value === value) continue;
    if (now.parts[index]?.value !== left?.parts[index]?.value) return { now, isTheirs: true };
    const there = await goToPart(app, now, index);
    if (!there) return { now: await readAgain(app, before), isTheirs: false };
    await unlessFocusMoved(
      macosPressKeys(app.api, "backspace", { focus: there.element, settle: true })
    );
    if (!isEmptyPart(part, before)) await typeInPart(app, value, there);
    const isBack = ({ parts }: PageDate) => parts[index]?.value === value;
    now = await readWhen(app, before, isBack, MOVE_MS);
  }
  return { now, isTheirs: false };
}

function tellLeft(app: MacApp, before: PageDate, now: PageDate | undefined, isTheirs: boolean) {
  app.brokenDate = { field: before.handle, shown: now?.shown };
  const left = now && quoted(now.shown, TEXT_CUT);
  return leftAsShown(quoted(before.shown, TEXT_CUT), left, isTheirs);
}

/** What stopped the typing, and what the field shows if it did not get its old value back. */
async function stopped(app: MacApp, before: PageDate, pieces: readonly Piece[], err: unknown) {
  const left = await readAgain(app, before);
  const { now, isTheirs } = await putBack(app, before, { left, typed: textOf(pieces) });
  if (now?.shown === before.shown || !(err instanceof Error)) return err;
  return withLeft(err, tellLeft(app, before, now, isTheirs));
}

async function refuse(
  app: MacApp,
  typed: string,
  before: PageDate,
  now: PageDate | undefined,
  pieces: readonly Piece[] = []
) {
  const asked = quoted(asWritten(typed), TEXT_CUT);
  const was = quoted(before.shown, TEXT_CUT);
  const showed = now ? quoted(now.shown, TEXT_CUT) : "nothing that can be read";
  if (now?.shown === before.shown) {
    return new Error(`the field did not take the typed ${asked} and still shows ${was}`);
  }
  const wrong =
    now && !isRealTime(now.shown)
      ? `the field shows ${showed}, which is no real date or time`
      : `the field shows ${showed} and not the typed ${asked}`;
  const { now: after, isTheirs } = await putBack(app, before, { left: now, typed: textOf(pieces) });
  if (!isTheirs && after?.shown === before.shown) {
    return new Error(`${wrong}, so it was put back to ${was}`);
  }
  return new Error(`${wrong}. ${tellLeft(app, before, after, isTheirs)}`);
}

/** Types the text, or puts the field back as it was and throws. */
export async function typePageDate(
  app: MacApp,
  typed: string,
  before: PageDate
): Promise<{ shown: string; arrival: DateArrival }> {
  requireUnbroken({ field: before.handle, shown: before.shown }, app.brokenDate);
  const entry = entryOf(typed, before);
  if (!entry) throw await refuse(app, typed, before, before);
  await typePieces(app, before, entry.pieces).catch(async (err) => {
    throw await stopped(app, before, entry.pieces, err);
  });
  const isThere = (now: PageDate) => hasArrived(entry.arrivalIn(now));
  const now = await readWhen(app, before, isThere, MOVE_MS);
  if (!now || !isThere(now)) throw await refuse(app, typed, before, now, entry.pieces);
  return { shown: now.shown, arrival: entry.arrivalIn(now) };
}
