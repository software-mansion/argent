import { quoted, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import {
  dayPartOf,
  daysMeant,
  dayShownIn,
  isSameDay,
  orderOfFormat,
  requireNoLooseDay,
  takeDay,
  type Day,
} from "./day-text";
import type { TextFocus } from "./focus";
import { readNodes, type MacApp } from "./screen";

/** A date or time field in segments: a segment ends with its separator, or what comes next is lost. */

export const DATE_ROLE = "AXDateTimeArea";
const SHOWN_CUT = 60;
const DIGITS_FIRST = /^\d{3,8}(?=\D|$)/;
const SEPARATORS = /[^\d\s\u200e\u202f]/;

/** A web page has an element for each segment, with "0" for an empty one. */
export const SEGMENT_ROLE = "AXIncrementor";
/** Safari has the first of them for its fields, Chrome the others. */
const SEGMENTED_ROLES: ReadonlySet<string> = new Set([DATE_ROLE, "AXDateField", "AXTimeField"]);
const NUMBER = /^\d+$/;
const NUMBERS_OF_DAY = 3;

export const segmentsOf = ({ children }: LeanNode) =>
  children.filter(({ axRole }) => axRole === SEGMENT_ROLE);

/** Whether the element is a date or time field of a web page. */
export const isSegmentedDate = (field: LeanNode) =>
  SEGMENTED_ROLES.has(field.axRole) && segmentsOf(field).length > 0;

/** "1:0" as "1:00". */
const clockText = ([hour, ...others]: readonly string[]) =>
  [hour, ...others.map((other) => other.padStart(2, "0"))].join(":");

export const hasDay = (field: LeanNode) =>
  field.axRole === "AXDateField" || segmentsOf(field).some(dayPartOf);

export function shownBySegments(field: LeanNode): string {
  const segments = segmentsOf(field);
  const named = segments.filter(dayPartOf);
  const others = segments.filter((segment) => !named.includes(segment));
  const texts = others.map(({ value = "" }) => value);
  const numbers = texts.filter((text) => NUMBER.test(text));
  const words = texts.filter((text) => !NUMBER.test(text));
  const hasUnnamedDay = named.length === 0 && hasDay(field);
  const unnamed = hasUnnamedDay ? numbers.splice(0, NUMBERS_OF_DAY).join("/") : "";
  const day = named.length > 0 ? dayShownIn(named) : unnamed;
  const time = numbers.length > 0 ? clockText(numbers) : "";
  return [day, time, ...words].filter(Boolean).join(" ");
}

/** What the date or time field with the focus shows. Undefined when another element has the focus. */
export async function shownDate(app: MacApp, focus: TextFocus): Promise<string | undefined> {
  if (focus.role === DATE_ROLE) return focus.value ?? undefined;
  if (focus.role !== SEGMENT_ROLE) return undefined;
  let field: LeanNode | undefined;
  walkLean(await readNodes(app), (node) => {
    if (isSegmentedDate(node) && segmentsOf(node).some(({ focused }) => focused)) field = node;
  });
  return field && shownBySegments(field);
}

/** How many digits each segment takes, from the value that the field shows. */
function widthsOf(value: string): number[] {
  return value
    .split(/\D+/)
    .filter(Boolean)
    .map((segment) => (segment.length > 2 ? segment.length : 2));
}

/** "05062027" as "05/06/2027" for a field that shows "11/14/2023". Any other text stays as it is. */
export function withSeparators(text: string, value: string | null | undefined): string {
  const digits = DIGITS_FIRST.exec(text)?.[0];
  const separator = SEPARATORS.exec(value ?? "")?.[0];
  if (!digits || !separator) return text;
  const widths = widthsOf(value!);
  const missing = widths.reduce((sum, width) => sum + width, 0) - digits.length;
  if (missing !== 0 && missing !== 1) return text;
  let at = -missing;
  const segments = widths.map((width) => {
    const segment = digits.slice(Math.max(at, 0), at + width);
    at += width;
    return segment;
  });
  return segments.join(separator) + text.slice(digits.length);
}

const [NOON, MIDNIGHT, MINUTES] = [12, 24, 60];
const padded = (number: number) => String(number).padStart(2, "0");

const BEFORE_HALF_OF_DAY = /(\d)\s*(?=[ap]m?$)/i;

/**
 * "4:15 PM" as "16:15" for a field that shows no half of the day, where the letters end the entry,
 * and "16:15" as "4:15 PM" for one that shows it.
 */
function forClock(text: string, shown: string, takesHalf?: boolean): string {
  const [time, shownTime] = [timeIn(text), timeIn(shown)];
  if (!time || !shownTime) return text;
  const hasHalf = takesHalf ?? shownTime.half !== undefined;
  const minute = padded(time.minute);
  if (time.half && !hasHalf) return text.replace(TIME, `${padded(hourOfDay(time))}:${minute}`);
  if (time.half || !hasHalf || !time.isOnLongClock || time.hour >= MIDNIGHT) return text;
  const half = time.hour < NOON ? "AM" : "PM";
  return text.replace(TIME, `${time.hour % NOON || NOON}:${minute} ${half}`);
}

/** The text as the field with the focus takes it. A page takes AM or PM only after one more separator. */
export function typedDate(
  text: string,
  shown: string,
  { role }: TextFocus,
  takesHalf?: boolean
): string {
  const separated = forClock(withSeparators(text, shown), shown, takesHalf);
  return role === SEGMENT_ROLE ? separated.replace(BEFORE_HALF_OF_DAY, "$1:") : separated;
}

/**
 * Chrome tells a page's field for numbers by the role that it also gives each segment of a date. As
 * a field of text, it is one whose text the next one can go before.
 */
export function withNumberInput<T extends { node: LeanNode; nodes: LeanNode[] }>(found: T): T {
  const { node, nodes } = found;
  if (node.page === undefined || node.axRole !== SEGMENT_ROLE) return found;
  let isSegment = false;
  walkLean(nodes, (field) => {
    isSegment ||= isSegmentedDate(field) && field.children.some(({ ref }) => ref === node.ref);
  });
  return isSegment ? found : { ...found, node: { ...node, role: "field" } };
}

export const isSegmentFocus = ({ role }: TextFocus) => role === SEGMENT_ROLE;

/** Whether the keys go to a field for a date or a time. */
export const isDateFocus = ({ role }: TextFocus) => role === DATE_ROLE || role === SEGMENT_ROLE;

const DATE_OR_TIME = /\d\s*(?:[:/]\s*\d|[ap]\.?m\b)/i;

/** Text that no field for numbers takes, so the segment with the focus is one of a date or a time. */
export const isForSegment = ({ role }: TextFocus, text: string) =>
  role === SEGMENT_ROLE && DATE_OR_TIME.test(text);

interface Time {
  hour: number;
  minute: number;
  half?: string;
  /** Nobody writes the evening as 07:05. */
  isOnLongClock: boolean;
}

const TIME = /(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*([ap])\.?m?\b\.?)?/i;

function timeIn(text: string): Time | undefined {
  const [, hour, minute, half] = TIME.exec(text) ?? [];
  if (hour === undefined) return undefined;
  return {
    hour: Number(hour),
    minute: Number(minute),
    half: half?.toLowerCase(),
    isOnLongClock: !half && (hour.startsWith("0") || Number(hour) > NOON),
  };
}

const hourOfDay = ({ hour, half }: Time) => (half ? (hour % 12) + (half === "p" ? 12 : 0) : hour);

/** "10:30" can be in either half of the day, unless the hour or the clock of the field tells. */
function isSameTime(typed: Time, shown: Time): boolean {
  if (typed.minute !== shown.minute) return false;
  const isEitherHalf = !typed.half && !typed.isOnLongClock && shown.half;
  return isEitherHalf ? typed.hour % 12 === shown.hour % 12 : hourOfDay(typed) === hourOfDay(shown);
}

const numbersIn = (text: string) => (text.match(/\d+/g) ?? []).map(Number);

const isSameNumber = (typed: number, shown: number) =>
  typed === shown || (typed < 100 && shown >= 1000 && shown % 100 === typed);

function holdsInOrder(shown: readonly number[], typed: readonly number[]): boolean {
  return shown.some((_, start) =>
    typed.every((number, at) => {
      const other = shown[start + at];
      return other !== undefined && isSameNumber(number, other);
    })
  );
}

const HALF_AT_END = /^(.*\d)\s*([ap]\.?m?\.?)$/is;

/**
 * The digits of a time and its half of the day, for a field with a part for each. A space or dot
 * ends the entry when the cursor is on the half already.
 */
export function halfApart(
  typed: string,
  shown: string,
  { role }: TextFocus
): { digits: string; half: string } | undefined {
  if (role !== DATE_ROLE || !timeIn(typed)?.half || !timeIn(shown)?.half) return undefined;
  const [, digits, half] = HALF_AT_END.exec(typed) ?? [];
  if (!digits || !half) return undefined;
  // Without its half, a time with a zero in front would be one on the 24-hour clock.
  return { digits: digits.replace(/^\s*0(?=\d)/, ""), half: half.replaceAll(".", "") };
}

/** Safari shows 25:99 as typed and keeps another time. */
export function isRealTime(text: string): boolean {
  const time = timeIn(text);
  if (!time) return true;
  const isRealHour = time.half ? time.hour >= 1 && time.hour <= NOON : time.hour < MIDNIGHT;
  return isRealHour && time.minute < MINUTES;
}

const WITH_HALF = /^\s*(\d{1,2})(:\d{2}(?::\d{2})?)?\s*([ap])\.?\s?m\.?\s*$/i;
const LONE_HOUR = /^[^\d\p{L}]*(\d{1,2})[^\d\p{L}]*$/u;

const DOTTED = /^\s*(\d{1,2})\.(\d{1,2})(?:\s*([ap])\.?\s?m\.?)?\s*$/i;

/** How to write a time so that nothing in it is left open. */
function clearTime(hour: number, minutes: string, half?: string): string {
  const time = `${hour}:${minutes}`;
  if (half) return `${time} ${half.toUpperCase()}M`;
  return hour >= 1 && hour <= NOON ? `${time} AM or ${time} PM` : time;
}

function requireMinutes(text: string): void {
  const [, digits] = LONE_HOUR.exec(text) ?? [];
  const hour = Number(digits ?? MIDNIGHT);
  if (hour >= MIDNIGHT) return;
  throw new Error(
    `the minutes are missing in ${JSON.stringify(text.trim())}, so nothing was typed: write it as ${clearTime(hour, "00")}`
  );
}

/** Refuses "8.30" for a field with a day and a time, as it is written for both, and "8.30 PM" for any. */
export function requireNoDots(text: string, holdsDay: boolean): void {
  const [, hour, minutes, half] = DOTTED.exec(text) ?? [];
  if (!hour || !minutes || !(holdsDay || half)) return;
  const asTime = clearTime(Number(hour), minutes, half);
  const isTime = minutes.length === 2 && isRealTime(asTime);
  const day = holdsDay && "the day as YYYY-MM-DD";
  const ways = [isTime && `the time as ${asTime}`, day].filter(Boolean).join(", or ");
  const written = JSON.stringify(text.trim());
  if (!ways) throw noSuchTime(text);
  throw new Error(
    `nothing tells what is meant with ${written}, so nothing was typed: write ${ways}`
  );
}

/**
 * "8 p.m." as "8:00 PM", since a field takes what follows the hour for its minutes. An hour alone
 * can be in either half of the day, so a field for a time gets none.
 */
export function wholeTime(text: string, takesTime: boolean): string {
  if (takesTime) requireMinutes(text);
  return text.replace(
    WITH_HALF,
    (_, hour: string, minutes: string | undefined, half: string) =>
      `${hour}${minutes ?? ":00"} ${half.toUpperCase()}M`
  );
}

const SEPARATOR_AT_END = /[^\p{L}\d]$/u;

/** Fields read such a time as another one, each in its own way. */
export const noSuchTime = (text: string) =>
  new Error(`no clock has the time in ${JSON.stringify(text)}, so nothing was typed`);

export const partsIn = (text: string) => numbersIn(text).length + (timeIn(text)?.half ? 1 : 0);

/**
 * How many parts the first one can be behind the one with the focus, after `typed` went in. A key
 * that the field has missed leaves the focus further on than the typed parts tell. A field that
 * took nothing at all has it on the last one.
 */
export function stepsToFirstPart(typed: string, shown: string, before: string): number[] {
  const [byTyped, byShown] = [partsIn(typed) - 1, partsIn(shown) - 1];
  const isOnLast = shown === before || SEPARATOR_AT_END.test(typed);
  const order = isOnLast ? [byShown, byTyped] : [byTyped, byShown];
  return [...new Set(order)].filter((steps) => steps > 0);
}

/** "part" is for one number, which can be in the field without being where it was meant. */
export type DateArrival = "right" | "part" | "wrong" | "unknown";

const SEPARATED_HALF = /:(?=[ap]m?\b)/i;

/** "10:30:AM", as a page takes it, the way a person writes it. */
export const asWritten = (typed: string) => typed.replace(SEPARATED_HALF, " ");

export function dateArrival(text: string, shown: string): DateArrival {
  const typed = asWritten(text);
  const [time, shownTime] = [timeIn(typed), timeIn(shown)];
  const [day, shownDay] = [typed.replace(TIME, " "), shown.replace(TIME, " ")];
  if (time && shownTime && !isSameTime(time, shownTime)) return "wrong";
  if (/\p{L}/u.test(day) || (time && !shownTime)) return "unknown";
  const numbers = numbersIn(day);
  if (numbers.length === 0) return time ? "right" : "unknown";
  if (!holdsInOrder(numbersIn(time ? shownDay : shown), numbers)) return "wrong";
  return time || numbers.length > 1 ? "right" : "part";
}

/** A date or time for a field of an app. */
export interface DateEntry {
  /** The day that the field has to show, and its digits in the order in which the field takes them. */
  day?: Day;
  typedDay?: string;
  /** The text without the day. */
  time: string;
}

const UNFINISHED_NUMBER = /(\D)(?:0\d|\d)$/;

/** A field shows "05" about a second after its last digit, unless a separator ends the number. */
export const textOfEntry = ({ typedDay, time }: DateEntry) =>
  [typedDay, time].filter(Boolean).join(" ").replace(UNFINISHED_NUMBER, "$&$1");

/** "05/06" is no time, though a clock would take its numbers. */
export const HAS_SLASH = /\d\s*\/\s*\d/;
const HAS_WORDS = /\p{L}{3,}/u;
const cannotTake = (text: string, why: string) =>
  new Error(`${why} ${JSON.stringify(text)}, so nothing was typed`);

const HOUR_WITH_HALF = /\d+\s*[ap]\.?m\b/i;

/** Refuses numbers that can be a day and are not written as one. */
export function requireDayWritten(text: string): void {
  if (takeDay(text).written) return;
  requireNoLooseDay(text, text.replace(TIME, " ").replace(HOUR_WITH_HALF, " "));
}

/** The day of a field that gets a time alone: its first part is one of the day. */
function dayKept(text: string, shown: string) {
  return timeIn(text) || HALF_AT_END.test(text) ? takeDay(shown).read : undefined;
}

/** The time of a field that gets a day alone. Typed as well, since the day can go into its parts. */
function timeKept(shown: string): string {
  const { rest } = takeDay(shown);
  return timeIn(rest) ? rest : "";
}

/** Refuses a time that the field has no part for, or that nothing could compare with what it shows. */
function requireTimeRead(text: string, time: string, shown: string, holdsDay: boolean): void {
  const isTime = timeIn(time) !== undefined;
  if (!isTime && !/\p{L}/u.test(time)) return;
  const showsTime = timeIn(shown) !== undefined;
  if (holdsDay && !showsTime) throw cannotTake(text, "the field is for a day and can't take");
  if (!isTime) throw cannotTake(text, "nothing tells the time in");
  if (!showsTime && timeIn(time)!.half)
    throw cannotTake(text, "nothing tells the clock of the field for");
}

/** The text for a field that shows its day as 2027-05-06. The region decides in which order it goes in. */
export function dateEntry(text: string, shown: string, focus: TextFocus): DateEntry {
  const holdsDay = takeDay(shown).written !== undefined;
  const asked = holdsDay ? takeDay(text) : { rest: text };
  const takesTime = timeIn(shown) !== undefined;
  if (takesTime) requireNoDots(text, holdsDay);
  const clock = wholeTime(asked.rest, takesTime);
  if (!isRealTime(clock)) throw noSuchTime(text);
  if (!holdsDay && HAS_SLASH.test(text))
    throw cannotTake(text, "the field is for a time and can't take");
  if (holdsDay) requireDayWritten(text);
  const { read = dayKept(clock, shown) } = asked;
  const time = typedDate(clock.trim() || (holdsDay ? timeKept(shown) : ""), shown, focus);
  if (HAS_WORDS.test(time)) throw cannotTake(text, "nothing tells the date in");
  requireTimeRead(text, time, shown, holdsDay);
  if (!read) return { time };
  const field = orderOfFormat(focus.dateFormat ?? "");
  if (!field) throw cannotTake(text, "the field does not tell its order of day and month for");
  const day = read();
  const typedDay = field.order.flatMap((part) => day[part] ?? []).join(field.separator);
  return { day, typedDay, time };
}

/** Compares year, month, and day each with what the field shows, and then the time. */
export function entryArrival({ day, time }: DateEntry, shown: string): DateArrival {
  if (!day) return dateArrival(time, shown);
  const shownDay = takeDay(shown).only;
  if (!shownDay || !isSameDay({ ...shownDay, ...day }, shownDay)) return "wrong";
  return time ? dateArrival(time, shown) : "right";
}

const isFilled = (number: string) => Number(number) > 0;

/** Whether the field shows a day or a time that there is not. */
function isImpossible(shown: string): boolean {
  const { written } = takeDay(shown);
  const isWholeDay = written !== undefined && written.split(/\D/).every(isFilled);
  return !isRealTime(shown) || (isWholeDay && daysMeant(written).length === 0);
}

/** What a failed step has left in a field, which the next one must not build on. */
export interface BrokenDate {
  field?: number | null;
  shown?: string;
}

const brokenField = (shown: string, why: string) =>
  new Error(
    `the field shows ${quoted(shown, SHOWN_CUT)}, ${why}, so nothing was typed: correct it by hand`
  );

export function requireUnbroken({ field, shown = "" }: BrokenDate, broken?: BrokenDate): void {
  const isBroken = broken !== undefined && broken.field === field && broken.shown === shown;
  if (isBroken) throw brokenField(shown, "since a step failed there");
}

export function requireRealDate(shown: string): void {
  if (isImpossible(shown)) throw brokenField(shown, "which is no real date or time");
}

/** Tells of a step that failed between its keys what its field shows since then. */
export function withLeft(err: Error, left: string): Error {
  err.message = `${err.message.replace(", so nothing was typed", "")}. ${left}`;
  return err;
}

const HALVES = /[ap](?=\.?\s?m\b)/gi;
const digitsIn = (text: string) =>
  (text.match(/\d+/g) ?? []).map((digits) => String(Number(digits)));
const halvesIn = (text: string) => (text.match(HALVES) ?? []).map((half) => half.toLowerCase());

/**
 * Whether a field can show this once `typed` went into it. A part can keep its number, take the
 * start of another one, or get two numbers in a row. Anything else is from the user or the app.
 */
export function canBeFrom(shown: string, typed: string, before: string): boolean {
  const sources = digitsIn(`${typed} ${before}`);
  const halves = halvesIn(`${typed} ${before}`);
  const isStart = (digits: string) => sources.some((source) => source.startsWith(digits));
  const isPair = (digits: string) =>
    sources.some((one) => sources.some((other) => one + other === digits));
  return (
    digitsIn(shown).every((digits) => digits === "0" || isStart(digits) || isPair(digits)) &&
    halvesIn(shown).every((half) => halves.includes(half))
  );
}

/** What a field shows that did not get its old value back. */
export function leftAsShown(before: string, shown = "nothing that can be read", isTheirs = false) {
  return isTheirs
    ? `It shows ${shown} now, which this step may not have typed, so it was left as it is. It showed ${before} before`
    : `It showed ${before} before and shows ${shown} now: correct it by hand`;
}
