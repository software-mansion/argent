import type { AgendaDate, AgendaKind } from "../../utils/macos-agenda";

/**
 * The lines for Calendar and Reminders: `event Dentist | at Tue 2027-02-09 09:00 | for 45 | in Work`,
 * `event Holiday | on Tue 2027-02-09`, `reminder Buy milk | in Groceries`, `complete Buy milk`,
 * `reschedule Dentist | from Tue 2027-02-09 | to Wed 2027-02-10 15:00`, where a `to` without a time
 * keeps the time, and `ask-again Work`, which takes back the yes to new entries there.
 */

export interface AgendaRequest {
  act: "add" | "complete" | "reschedule" | "askAgain";
  kind: AgendaKind;
  title: string;
  /** The name of a calendar or a list. */
  list?: string;
  /** Of a new entry, or where an event goes. */
  start?: AgendaDate;
  /** When the event is now, for one of several with its title. */
  from?: AgendaDate;
  minutes?: number;
  /** The user means a time that is over. */
  isPast?: boolean;
}

const ACTS: Record<string, Pick<AgendaRequest, "act" | "kind">> = {
  "event": { act: "add", kind: "event" },
  "reminder": { act: "add", kind: "reminder" },
  "complete": { act: "complete", kind: "reminder" },
  "reschedule": { act: "reschedule", kind: "event" },
  "ask-again": { act: "askAgain", kind: "event" },
};

export const AGENDA_WORDS = Object.keys(ACTS);

const OPTIONS: Record<AgendaRequest["act"], RegExp> = {
  add: /^(?:at|on|for|in|past)$/,
  complete: /^in$/,
  reschedule: /^(?:from|to|in|past)$/,
  askAgain: /^$/,
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DATE = /^([a-z]{3}) (\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?$/i;
const DATE_FORM = "Tue 2027-02-09 09:00";
const MOST_MINUTES = 24 * 60;

/** `needsTime` is missing where a day and a time both do. */
function dateOf(written: string, needsTime?: boolean): AgendaDate {
  const [, weekday = "", ...parts] = DATE.exec(written) ?? [];
  const [year, month, day, hour, minute] = parts.map((part) => (part ? Number(part) : undefined));
  if (!year || !month || !day) throw new Error(`"${written}" is no date such as "${DATE_FORM}"`);
  const isTimed = hour !== undefined && minute !== undefined;
  if (needsTime === true && !isTimed) throw new Error("at needs a time: use on for a whole day");
  if (needsTime === false && isTimed) throw new Error("on takes a day without a time: use at");
  if (isTimed && (hour > 23 || minute > 59)) throw new Error(`"${written}" has no such time`);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) throw new Error(`"${written}" has no such day`);
  const real = DAYS[date.getUTCDay()]!;
  if (real.toLowerCase() !== weekday.toLowerCase()) {
    const iso = written.slice(4, 14);
    throw new Error(`${iso} is a ${real}, not a ${weekday}, so nothing was stored: check the date`);
  }
  return isTimed ? { year, month, day, hour, minute } : { year, month, day };
}

function minutesOf(written: string): number {
  const minutes = Number(written);
  if (Number.isInteger(minutes) && minutes > 0 && minutes <= MOST_MINUTES) return minutes;
  throw new Error(`for takes the minutes, up to ${MOST_MINUTES}, not "${written}"`);
}

function withOption(request: AgendaRequest, written: string): AgendaRequest {
  const [, name = "", value = ""] = /^(\S+)\s*(.*)$/s.exec(written.trim()) ?? [];
  if (!OPTIONS[request.act].test(name)) throw new Error(`"${name}" is no option here`);
  if (name === "past") return { ...request, isPast: true };
  if (value === "") throw new Error(`"${name}" needs a value`);
  if (name === "in") return { ...request, list: value };
  if (name === "from") return { ...request, from: dateOf(value) };
  if (name === "for") return { ...request, minutes: minutesOf(value) };
  if (request.start) throw new Error("an entry has one day only");
  return { ...request, start: dateOf(value, name === "to" ? undefined : name === "at") };
}

/** What the line asks for, or undefined when it is another step. */
export function agendaRequestOf(line: string): AgendaRequest | undefined {
  const [, word = "", rest = ""] = /^(\S+)(?:\s+(.*))?$/s.exec(line.trim()) ?? [];
  const known = Object.hasOwn(ACTS, word) ? ACTS[word] : undefined;
  if (!known) return undefined;
  const [title = "", ...options] = rest.split(/\s+\|\s+/);
  if (title === "" || title.includes("\n")) throw new Error(`${word} needs a name on one line`);
  const name = /^"(.*)"$/.exec(title.trim())?.[1] ?? title.trim();
  const request = options.reduce(withOption, { ...known, title: name } as AgendaRequest);
  if (request.act === "add" && request.kind === "event" && !request.start) {
    throw new Error(`event needs a day: | at ${DATE_FORM}, or | on ${DATE_FORM.slice(0, 14)}`);
  }
  if (request.act === "reschedule" && !request.start) {
    throw new Error(`reschedule needs | to ${DATE_FORM}, or a day without a time`);
  }
  const isTimedEvent = request.kind === "event" && request.start?.hour !== undefined;
  if (request.minutes !== undefined && !isTimedEvent) {
    throw new Error("for goes only with an event that has a time");
  }
  return request;
}
