import { setTimeout as sleep } from "node:timers/promises";
import { textFocus, type TextFocus, type TextSelection } from "./focus";
import type { MacApp } from "./screen";

/** What a field holds after a text went into it, compared with all that it held before. */

export interface Place {
  start: number;
  /** The text of the field that the typed one took the place of. */
  replaced: string;
}

export type Arrival =
  /** All of the field reads as it should. */
  | { kind: "right"; place: Place }
  | { kind: "elsewhere"; place: Place }
  | { kind: "unchanged" }
  /** The field wrote the text in its own way, or tells too little of it. */
  | { kind: "unknown" };

/** A page can hold a space at the end of a line as one that does not break. */
const plain = (text: string) => text.replaceAll("\u00a0", " ");

/** All the text of the field, and undefined when it doesn't tell all of it. */
export function wholeOf({ empty, text, value }: TextFocus): string | undefined {
  if (empty) return "";
  if (text != null) return plain(text);
  return value == null || value.endsWith("…") ? undefined : plain(value);
}

/** Each way in which the typed text can have made the one text out of the other. */
export function placesOfTyped(typed: string, before: string, now: string): Place[] {
  const places: Place[] = [];
  for (let start = now.indexOf(typed); start !== -1; start = now.indexOf(typed, start + 1)) {
    const tail = now.slice(start + typed.length);
    const tailStart = before.length - tail.length;
    const isKept = before.startsWith(now.slice(0, start)) && before.endsWith(tail);
    if (isKept && tailStart >= start) {
      places.push({ start, replaced: before.slice(start, tailStart) });
    }
  }
  return places;
}

/** An editor in a page can end with a line break that belongs to no line of it. */
const withoutLastBreak = (text: string) => text.replace(/\n$/, "");

export interface Typing {
  typed: string;
  before: TextFocus;
  now: TextFocus;
  /** The step itself went behind the text. */
  atEnd: boolean;
}

function isAt(place: Place, before: string, wanted: TextSelection | undefined): boolean {
  if (!wanted) return place.start === before.length && place.replaced === "";
  return place.start === wanted.start && place.replaced.length === wanted.length;
}

/** A field can complete what is typed over its old text, and some apps tell a wrong insertion point. */
function mayBeRight(
  typed: string,
  { start, length }: TextSelection,
  held: string,
  now: TextFocus,
  place: Place
): boolean {
  const isCompleted = length > 0 && held.startsWith(typed, start);
  const tellsCaret = now.selection?.start === place.start + typed.length;
  return isCompleted || !tellsCaret;
}

export function arrivalOf({ typed, before, now, atEnd }: Typing): Arrival {
  const [old, held] = [wholeOf(before), wholeOf(now)];
  const isSameField = before.element != null && now.element === before.element;
  if (!isSameField || old === undefined || held === undefined) return { kind: "unknown" };
  const text = plain(typed);
  const pairs = [
    [old, held],
    [withoutLastBreak(old), withoutLastBreak(held)],
  ] as const;
  const selection = atEnd ? undefined : (before.selection ?? undefined);
  if (!atEnd && !selection && old !== "") return { kind: "unknown" };
  const found = pairs.flatMap(([from, to]) =>
    placesOfTyped(text, from, to).map((place) => ({ place, isRight: isAt(place, from, selection) }))
  );
  const best = found.find(({ isRight }) => isRight) ?? found[0];
  if (held === old && !best?.isRight) return { kind: "unchanged" };
  if (best?.isRight) return { kind: "right", place: best.place };
  if (!best || (selection && mayBeRight(text, selection, held, now, best.place))) {
    return { kind: "unknown" };
  }
  return { kind: "elsewhere", place: best.place };
}

const SETTLES_MS = 300;
const STILL_MS = 60;
const POLL_MS = 10;

const isReadable = ({ before, now }: Typing) =>
  before.element != null && now.element === before.element && wholeOf(before) !== undefined;

/** The same, once the field shows the text or has stopped to change, with what it holds then. */
export async function settledArrival(
  app: MacApp,
  typing: Typing
): Promise<{ arrival: Arrival; now: TextFocus }> {
  const deadline = Date.now() + SETTLES_MS;
  let { now } = typing;
  let arrival = arrivalOf(typing);
  if (!isReadable(typing)) return { arrival, now };
  let stillSince = Date.now();
  const isSettled = () => arrival.kind !== "unchanged" && Date.now() - stillSince >= STILL_MS;
  while (arrival.kind !== "right" && !isSettled() && Date.now() < deadline) {
    await sleep(POLL_MS);
    const next = await textFocus(app, { whole: true });
    if (wholeOf(next) !== wholeOf(now) || next.element !== now.element) stillSince = Date.now();
    now = next;
    arrival = arrivalOf({ ...typing, now });
  }
  return { arrival, now };
}

const SHOWN_CUT = 60;

/** The part of the text around the place, short enough to tell. */
export function excerpt(text: string, start = 0): string {
  if (text.length <= 2 * SHOWN_CUT) return JSON.stringify(text);
  const from = Math.max(0, start - SHOWN_CUT);
  const to = Math.min(text.length, start + SHOWN_CUT);
  const part = `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
  return JSON.stringify(part);
}

/** All that the field held on the way to the last letter, for an Undo that takes only some of them back. */
export function textsOnTheWay(typed: string, before: string, { start, replaced }: Place): string[] {
  const [head, tail] = [before.slice(0, start), before.slice(start + replaced.length)];
  const letters = Array.from(typed);
  return letters.map((_, index) => head + letters.slice(0, index + 1).join("") + tail);
}
