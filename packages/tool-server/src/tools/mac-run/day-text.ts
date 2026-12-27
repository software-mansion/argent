import type { LeanNode } from "../describe/platforms/macos-desktop-lean";

/**
 * Reads a date such as "05/06/2027", and tells which part of a web page's date field is for the
 * day and which for the month. The language and the region decide the order of the parts, so only
 * their names count.
 */

export type DayPart = "year" | "month" | "day";

/** The digits for each part, as they were typed. */
export type Day = Partial<Record<DayPart, string>>;

const DAY_PARTS: readonly DayPart[] = ["year", "month", "day"];
const TIME_PARTS = ["hour", "minute", "second", "dayPeriod"] as const;
/** Without a locale, the names are in the language of the Mac. */
const LANGUAGES = ["en", "pl", undefined] as const;

function namesOf(part: DayPart | (typeof TIME_PARTS)[number]): string[] {
  const names = LANGUAGES.map((language) =>
    new Intl.DisplayNames(language, { type: "dateTimeField" }).of(part)
  );
  return names.flatMap((name) => (name ? [name.toLowerCase()] : []));
}

const dayNames = DAY_PARTS.map((part) => ({ part, names: namesOf(part) }));
/** "hours" and "godziny" stand for "hour" and "godzina". */
const timeStarts = TIME_PARTS.flatMap(namesOf).map((name) => name.slice(0, -1));

/** Chrome puts the name of the field behind the one of the part: "Day Arrival". */
const startsWithWord = (label: string, name: string) =>
  label.startsWith(name) && !/^\p{L}/u.test(label.slice(name.length));

export function dayPartOf({ label = "" }: LeanNode): DayPart | undefined {
  const written = label.toLowerCase().normalize("NFC");
  return dayNames.find(({ names }) => names.some((name) => startsWithWord(written, name)))?.part;
}

export function isTimePart({ label = "", value = "" }: LeanNode): boolean {
  const written = label.toLowerCase().normalize("NFC");
  return !/^\d*$/.test(value) || timeStarts.some((start) => written.startsWith(start));
}

export type Order = readonly DayPart[];

const MONTH_FIRST: Order = ["month", "day", "year"];
const DAY_FIRST: Order = ["day", "month", "year"];
const YEAR_FIRST: Order = ["year", "month", "day"];
const YEAR_DIGITS = 4;
const FIRST_YEAR = 1000;
/** For a date without a year, so that February has 29 days. */
const LEAP_YEAR = 2028;
const MONTHS = 12;

const monthStyles = [
  { month: "long" },
  { month: "short" },
  { month: "long", day: "numeric" },
  { month: "short", day: "numeric" },
] as const;

function readMonthNames(): Map<string, number> {
  const names = new Map<string, number>();
  for (const locale of ["en", undefined]) {
    for (const style of monthStyles) {
      const format = new Intl.DateTimeFormat(locale, style);
      for (let month = 1; month <= MONTHS; month += 1) {
        const parts = format.formatToParts(new Date(2027, month - 1, 1));
        const name = parts.find(({ type }) => type === "month")?.value;
        if (name) names.set(name.replace(/\.$/, "").toLowerCase(), month);
      }
    }
  }
  return names;
}

const monthNames = readMonthNames();
export const monthOf = (word?: string) => word && monthNames.get(word.toLowerCase());

const daysIn = (month: number, year: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

export function isRealDay({ year = `${LEAP_YEAR}`, month = "1", day = "1" }: Day): boolean {
  const [y, m, d] = [year, month, day].map(Number) as [number, number, number];
  return y >= FIRST_YEAR && m >= 1 && m <= MONTHS && d >= 1 && d <= daysIn(m, y);
}

function inOrder(numbers: readonly string[], order: Order): Day {
  return Object.fromEntries(order.map((part, at) => [part, numbers[at]!]));
}

function readingsOfDigits(digits: string): Day[] {
  const full = digits.padStart(8, "0");
  const yearLast = [full.slice(0, 2), full.slice(2, 4), full.slice(4)];
  const yearFirst = [full.slice(0, 4), full.slice(4, 6), full.slice(6)];
  return [
    inOrder(yearLast, MONTH_FIRST),
    inOrder(yearLast, DAY_FIRST),
    inOrder(yearFirst, YEAR_FIRST),
  ];
}

/** The real days that the text can stand for. */
function readingsOf(text: string): Day[] {
  const numbers = text.split(/\D/);
  if (numbers.length === 1) return readingsOfDigits(text).filter(isRealDay);
  const isYear = (number?: string) => number?.length === YEAR_DIGITS;
  const hasAll = numbers.length === DAY_PARTS.length;
  const orders = isYear(numbers[0])
    ? [YEAR_FIRST]
    : isYear(numbers[1])
      ? [["month", "year"] as const]
      : [MONTH_FIRST, DAY_FIRST];
  return orders
    .map((order) => inOrder(numbers, hasAll ? order : order.slice(0, 2)))
    .filter(isRealDay);
}

export const isSameDay = (one: Day, other: Day) =>
  DAY_PARTS.every((part) => Number(one[part] ?? 0) === Number(other[part] ?? 0));

const HOW_TO_WRITE = "write it as YYYY-MM-DD";

const readable = (text: string) => JSON.stringify(text);

function noSuchDay(text: string): Error {
  return new Error(
    `${readable(text)} is no day of the calendar, so nothing was typed: ${HOW_TO_WRITE}`
  );
}

/** Every day that a date in numbers can stand for. */
export function daysMeant(text: string): Day[] {
  return readingsOf(text).filter(
    (reading, at, all) => all.findIndex((other) => isSameDay(other, reading)) === at
  );
}

const SHORT_YEAR = /^(\d{1,2}\D\d{1,2}\D)(\d{2})$/;
const canBeTwoDays = (numbers: readonly string[]) =>
  daysMeant(numbers.join("/").replace(SHORT_YEAR, "$120$2")).length > 1;

const eitherDay = (text: string) =>
  new Error(
    `${readable(text)} can have the day or the month first, so nothing was typed: ${HOW_TO_WRITE}`
  );

/** The day of a date in numbers. Nothing tells whether "05/06/2027" is in May or in June, not even the field. */
function dayOfNumbers(text: string): Day {
  const [day, other] = daysMeant(text);
  if (other || canBeTwoDays(text.split(/\D/))) throw eitherDay(text);
  if (!day) throw noSuchDay(text);
  return day;
}

/** Digits without a separator that are no year, such as "0506". */
const UNDIVIDED = /^(?:\d{3}|(?:0\d|1[0-2])\d{2}|\d{5,6})$/;

/** Refuses numbers that are not written as a date, for a field that takes a day. */
export function requireNoLooseDay(text: string, withoutTime: string): void {
  const numbers = withoutTime.match(/\d+/g) ?? [];
  const [lone = ""] = numbers;
  const isUndivided = numbers.length === 1 && UNDIVIDED.test(lone);
  const pairs = lone.padStart(lone.length + (lone.length % 2), "0").match(/\d{2}/g) ?? [];
  const parts = isUndivided ? pairs : numbers;
  if (parts.length < 2) return;
  if (canBeTwoDays(parts)) throw eitherDay(text);
  throw new Error(
    `nothing tells the date in ${readable(text)}, so nothing was typed: ${HOW_TO_WRITE}`
  );
}

const END_OF_DAY = String.raw`(?:$|,?\s+(?:at\s+|o\s+)?|T(?=\d))`;
const IN_NUMBERS = new RegExp(
  String.raw`^\s*(\d{1,4}([-./])\d{1,4}(?:\2\d{1,4})?|\d{7,8})\.?${END_OF_DAY}`
);
const WORD = String.raw`(\p{L}{3,})\.?`;
const MONTH_THEN_DAY = new RegExp(
  String.raw`^\s*${WORD}\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})${END_OF_DAY}`,
  "iu"
);
const DAY_THEN_MONTH = new RegExp(
  String.raw`^\s*(\d{1,2})(?:st|nd|rd|th|\.)?\s+(?:of\s+)?${WORD},?\s+(\d{4})${END_OF_DAY}`,
  "iu"
);

interface Taken {
  /** The date as written, for a text that starts with one. */
  written?: string;
  /** The day that is meant. Throws when it can be another one as well. */
  read?: () => Day;
  /** The day that is meant in any order. Undefined when there are two. */
  only?: Day;
  rest: string;
}

/** The date that a text starts with, such as "2027-05-06" or "May 6, 2027", and what is behind it. */
export function takeDay(text: string): Taken {
  const [whole = "", numbers] = IN_NUMBERS.exec(text) ?? [];
  if (numbers) {
    const read = () => dayOfNumbers(numbers);
    const [only, other] = daysMeant(numbers);
    return {
      written: numbers,
      read,
      only: other ? undefined : only,
      rest: text.slice(whole.length),
    };
  }
  const [monthFirst, dayFirst] = [MONTH_THEN_DAY.exec(text), DAY_THEN_MONTH.exec(text)];
  const [all, one, other, year] = monthFirst ?? dayFirst ?? [];
  const month = monthOf(monthFirst ? one : other);
  if (!all || !month) return { rest: text };
  const day: Day = { year, month: `${month}`, day: monthFirst ? other : one };
  const written = all.trim();
  const read = () => {
    if (!isRealDay(day)) throw noSuchDay(written);
    return day;
  };
  return { written, read, only: day, rest: text.slice(all.length) };
}

/**
 * Whether a date field shows the day of the text. Undefined for a text that is no day alone, or a
 * node that is no date field. The same three numbers can be another day, so words tell nothing here.
 */
export function showsSameDay({ role, value = "" }: LeanNode, text: string): boolean | undefined {
  const asked = role === "date" ? takeDay(text) : undefined;
  const shown = takeDay(value).only;
  if (!asked?.written || asked.rest !== "" || !shown) return undefined;
  return asked.only !== undefined && isSameDay(asked.only, shown);
}

/** The order of a format such as "d/M/y", and the separator that ends a part. */
export function orderOfFormat(format: string): { order: Order; separator: string } | undefined {
  const parts: Record<string, DayPart> = { y: "year", M: "month", L: "month", d: "day" };
  const order = [...new Set([...format].flatMap((letter) => parts[letter] ?? []))];
  const separator = /[-./]/.exec(format)?.[0];
  return separator && order.length === DAY_PARTS.length ? { order, separator } : undefined;
}

/** Whether the parts show each number of the day in the part that is for it. */
export function showsDay(day: Day, parts: readonly LeanNode[]): boolean {
  return Object.entries(day).every(([name, digits]) => {
    const part = parts.find((one) => dayPartOf(one) === name);
    return part !== undefined && Number(part.value) === Number(digits);
  });
}

const isMonthFirst = (names: Order) => names.join() === MONTH_FIRST.join();

/** The day that the parts show: "5/6/2027" with the month first, and "2027-05-06" for any other order. */
export function dayShownIn(parts: readonly LeanNode[]): string {
  const shown = new Map(parts.map((part) => [dayPartOf(part)!, part.value ?? ""]));
  const year = (shown.get("year") ?? "").padStart(YEAR_DIGITS, "0");
  if (isMonthFirst([...shown.keys()])) return `${shown.get("month")}/${shown.get("day")}/${year}`;
  const others = (["month", "day"] as const).flatMap((name) => shown.get(name) ?? []);
  return [year, ...others.map((number) => number.padStart(2, "0"))].join("-");
}
