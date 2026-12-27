import { daysMeant, monthOf } from "./day-text";
import { isPartOf } from "./event-form";

/** Tells whether the event that Calendar offers is the one of the typed line. */

interface Clock {
  hour: number;
  minute: number;
  half?: string;
}

const CLOCK = /\b(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m\b|\b(\d{1,2}):(\d{2})\b/giu;

function clocksIn(text: string): Clock[] {
  return [...text.matchAll(CLOCK)].map(([, hour, minute, half, plainHour, plainMinute]) => ({
    hour: Number(hour ?? plainHour),
    minute: Number(minute ?? plainMinute ?? 0),
    half: half?.toLowerCase(),
  }));
}

/** The "5-" of "5-6pm" and the "9 to" of "9 to 11am" have no clock of their own. */
const SPAN_START = /(?<![\d/.:-])\d{1,2}(?:[:.]\d{2})?\s*(?:[-–]|to|till|until|do)\s*$/iu;

function firstClockEndsSpan(line: string): boolean {
  const [first] = line.matchAll(CLOCK);
  return first !== undefined && SPAN_START.test(line.slice(0, first.index));
}

function minutesOf({ hour, minute, half }: Clock): number {
  const inHalf = half === undefined ? hour : (hour % 12) + (half === "p" ? 12 : 0);
  return inHalf * 60 + minute;
}

const HALF_DAY = 12 * 60;

/** A time such as 9:30 says nothing of the half of the day. */
function isSameTime(typed: Clock, offered: Clock): boolean {
  const apart = minutesOf(typed) - minutesOf(offered);
  const isOpen = typed.half === undefined && typed.hour <= 12;
  return isOpen ? apart % HALF_DAY === 0 : apart === 0;
}

interface Day {
  day: number;
  month?: number;
  year?: number;
}

const isYear = (number: number) => number > 31;
const numbersIn = (text: string) => (text.match(/\d+/g) ?? []).map(Number);

/** "Friday, July 16, 2027", or "piątek, 16 lipca 2027". */
function offeredDay(text: string): Day | undefined {
  const day = numbersIn(text).find((number) => !isYear(number));
  if (day === undefined) return undefined;
  const month = (text.match(/\p{L}+/gu) ?? []).map(monthOf).find(Boolean) || undefined;
  return { day, month, year: numbersIn(text).find(isYear) };
}

const MONTH_FIRST = /(?<word>\p{L}{3,})\.?\s+(?<number>\d{1,2})(?:st|nd|rd|th)?(?![\d:.])/giu;
const DAY_FIRST =
  /(?<![\d:.])(?<number>\d{1,2})(?:st|nd|rd|th|\.)?\s+(?:of\s+)?(?<word>\p{L}{3,})/giu;

const daysInWords = (line: string) =>
  [...line.matchAll(MONTH_FIRST), ...line.matchAll(DAY_FIRST)].filter(({ groups }) =>
    monthOf(groups!.word)
  );

function namesAnotherDay(line: string, { day, month }: Day): boolean {
  const [first] = daysInWords(line).sort((a, b) => a.index - b.index);
  if (!first) return false;
  const { word, number } = first.groups!;
  return Number(number) !== day || (month !== undefined && monthOf(word) !== month);
}

const NUMERIC_DATE = /(?<![\d/.-])\d{1,4}([/.-])\d{1,2}(?:\1\d{1,4})?(?![\d/-])/gu;
const SHORT_YEAR = /^(\d{1,2}([/.-])\d{1,2}\2)(\d{2})$/;

interface NumericDate {
  written: string;
  hasYear: boolean;
  /** What it can stand for, as 5/6 is in May for some and in June for others. */
  days: Required<Day>[];
}

function numericDatesIn(line: string): NumericDate[] {
  return [...line.matchAll(NUMERIC_DATE)].map(([written]) => {
    const numbers = daysMeant(written.replace(SHORT_YEAR, "$120$3"));
    const days = numbers.map(({ day, month, year }) => ({
      day: Number(day),
      month: Number(month),
      year: Number(year),
    }));
    return { written, hasYear: written.split(/\D/).length > 2, days };
  });
}

const isDay =
  ({ day, month, year }: Day, { hasYear }: NumericDate) =>
  (meant: Required<Day>) =>
    meant.day === day &&
    (month === undefined || meant.month === month) &&
    (!hasYear || year === undefined || meant.year === year);

const dayTextOf = ([, ...rest]: readonly string[]) =>
  rest.find((text) => !isTime(text) && /\d/.test(text));

const dayOf = (offered: readonly string[]) => {
  const text = dayTextOf(offered);
  return text === undefined ? undefined : offeredDay(text);
};

/** A second date in the line is the end of the event. */
function hasOtherNumbers(line: string, day: Day): boolean {
  const first = numericDatesIn(line).find(({ hasYear }) => hasYear);
  return first !== undefined && !first.days.some(isDay(day, first));
}

const DAY_IN_NUMBERS =
  /(?<![\p{L}\d/.:-])(\d{1,4})([/.-])(\d{1,2})(?:\2(\d{4}|\d{2}))?(?![\d:]|[/-]\d)/gu;
const ALWAYS = "24/7";

const isDate = (month: number, day: number) => month >= 1 && month <= 12 && day >= 1 && day <= 31;

function isUnclear([written, first, separator, second, year]: RegExpMatchArray): boolean {
  const [one, other] = [Number(first), Number(second)];
  const canBeEither = one !== other && isDate(one, other) && isDate(other, one);
  if (year !== undefined) return first!.length <= 2 && canBeEither;
  return separator !== "-" && written !== ALWAYS && (isDate(one, other) || isDate(other, one));
}

/**
 * A day in numbers that can be read in two ways, as 5/6/2027, or that has no year. Beside a day
 * in words, numbers without a year belong to the title.
 */
export function unclearDay(line: string): string | undefined {
  const hasClearDay = daysInWords(line).length > 0;
  const days = [...line.matchAll(DAY_IN_NUMBERS)].filter(([, , , , year]) => year || !hasClearDay);
  return days.find(isUnclear)?.[0];
}

const isTime = (text: string) => clocksIn(text).length > 0;

/** `offered` are the texts of a row of the list: the title first, then the day and the time. */
export function isOffered(offered: readonly string[], line: string): boolean {
  const [title, ...rest] = offered;
  if (!title || !isPartOf(title.toLowerCase(), line.toLowerCase())) return false;
  const day = dayOf(offered);
  if (day && (namesAnotherDay(line, day) || hasOtherNumbers(line, day))) return false;
  const [typed] = clocksIn(line);
  const clocks = rest.flatMap(clocksIn);
  const expected = firstClockEndsSpan(line) ? clocks.at(-1) : clocks[0];
  return !typed || !expected || isSameTime(typed, expected);
}
