import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  addToAgenda,
  agendaAccess,
  askingApp,
  agendaLists,
  completeReminder,
  findEvents,
  openReminders,
  readAgenda,
  rescheduleEvent,
  revertInAgenda,
  type AgendaAccess,
  type AgendaDate,
  type AgendaEntry,
  type AgendaKind,
  type AgendaList,
} from "../../utils/macos-agenda";
import type { AgendaRequest } from "./agenda-line";
import { allowAddingTo, askAgainFor, mayAddTo } from "./agenda-yes";
import { NeedsConsent, type Risk } from "./consent";
import type { DirectResult } from "./direct";
import type { Outcome } from "./outcome";

/** Stores and ticks off entries of Calendar and Reminders without their windows. */

const APPS: Record<AgendaKind, { name: string; bundleId: string; list: string }> = {
  event: { name: "Calendar", bundleId: "com.apple.iCal", list: "calendar" },
  reminder: { name: "Reminders", bundleId: "com.apple.reminders", list: "list" },
};

export const agendaBundleId = ({ kind }: AgendaRequest) => APPS[kind].bundleId;

/** Whether macOS gives access, or would still ask for it. */
export async function mayUseAgenda(kind: AgendaKind): Promise<boolean> {
  const access = await agendaAccess(kind).catch(() => "none");
  return access === "full" || access === "unasked";
}

export const agendaAppName = ({ kind }: AgendaRequest) => APPS[kind].name;

/** Throws when the step can't run now. It asks nobody and changes nothing. */
export async function requireAgenda({ act, kind }: AgendaRequest): Promise<void> {
  if (act !== "askAgain") await requireNoRefusal(kind, await agendaAccess(kind));
}

async function requireNoRefusal(kind: AgendaKind, access: AgendaAccess): Promise<void> {
  const { name } = APPS[kind];
  if (access === "none")
    throw new Error(`macOS does not give access to ${name}: use ${name} itself`);
  if (access !== "barred") return;
  throw new Error(
    `macOS doesn't let ${await askingApp()} ask for access to ${name}: use ${name} itself`
  );
}

const ANSWER_WAIT_MS = 60_000;
const ANSWER_POLL_MS = 100;

/** Lets macOS ask the user the first time, and waits for the answer. */
async function getAccess(kind: AgendaKind, signal?: AbortSignal): Promise<void> {
  let access = await agendaAccess(kind, true);
  const deadline = Date.now() + ANSWER_WAIT_MS;
  while (access === "unasked") {
    if (Date.now() > deadline) throw new Error("macOS still waits for an answer about the access");
    await sleep(ANSWER_POLL_MS, undefined, { signal });
    access = await agendaAccess(kind);
  }
  await requireNoRefusal(kind, access);
}

const quoted = (text: string) => JSON.stringify(text);
const withAccount = ({ title, account }: AgendaList) => `${title} (${account})`;
const isSame = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();

const MOST_NAMES = 20;
const namesOf = (names: readonly string[]) => names.slice(0, MOST_NAMES).map(quoted).join(", ");

function listFor(kind: AgendaKind, lists: readonly AgendaList[], name?: string): AgendaList {
  const word = APPS[kind].list;
  if (name === undefined) {
    const standard = lists.find(({ isDefault, isWritable }) => isDefault && isWritable);
    if (standard) return standard;
    throw new Error(`there is no default ${word}, so name one with | in`);
  }
  const named = lists.filter((list) => isSame(list.title, name) || isSame(withAccount(list), name));
  const [list, another] = named;
  if (!list)
    throw new Error(
      `no ${word} is called ${quoted(name)}, only ${namesOf(lists.map(({ title }) => title))}`
    );
  if (another)
    throw new Error(
      `${quoted(name)} fits ${namesOf(named.map(withAccount))}: use one of these names`
    );
  if (!list.isWritable) throw new Error(`the ${word} ${quoted(name)} takes no entries`);
  return list;
}

function requireYes(risk: Risk, agreed?: Risk): void {
  if (!isDeepStrictEqual(risk, agreed)) throw new NeedsConsent(risk);
}

/** The first new entry where others may see it needs a yes, which then holds for that calendar. */
function requireYesTo(list: AgendaList, kind: AgendaKind, agreed?: Risk): void {
  if (mayAddTo(list)) return;
  requireYes(
    { kind: "share", what: `the ${APPS[kind].list} ${quoted(withAccount(list))}` },
    agreed
  );
  allowAddingTo(list);
}

const dateFor = ({ year, month, day, hour = 0, minute = 0 }: AgendaDate) =>
  new Date(year, month - 1, day, hour, minute);

function told(date: AgendaDate): string {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  const day = { weekday: "long", month: "long", day: "numeric", year: "numeric" } as const;
  const isTimed = date.hour !== undefined;
  return dateFor(date).toLocaleString("en-US", isTimed ? { ...day, ...time } : day);
}

function isOver(date: AgendaDate): boolean {
  const now = new Date();
  const from = date.hour === undefined ? now.setHours(0, 0, 0, 0) : now.setSeconds(0, 0);
  return dateFor(date).getTime() < from;
}

function whenOf({ kind, start, end, isAllDay }: AgendaEntry): string {
  if (!start) return "";
  if (kind === "reminder") return ` for ${told(start)}`;
  if (isAllDay) return ` for the whole of ${told({ ...start, hour: undefined })}`;
  const isSameDay = start.day === end!.day;
  const until = isSameDay
    ? dateFor(end!).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : told(end!);
  return ` for ${told(start)} to ${until}`;
}

const nameOf = ({ kind, title }: Pick<AgendaEntry, "kind" | "title">) =>
  `the ${kind} ${quoted(title)}`;
const inList = ({ kind, list }: AgendaEntry) => `in the ${APPS[kind].list} ${quoted(list)}`;

function outcomeOf(stored: AgendaEntry, text: string): Outcome {
  const look = async () => {
    const now = await readAgenda(stored);
    if (!now) return { holds: false, text: `${nameOf(stored)} is gone` };
    return isDeepStrictEqual(now, stored) ? { holds: true, text } : undefined;
  };
  return { look };
}

function undoneText(was?: "open" | AgendaEntry): string {
  if (was === "open") return "is open again";
  return was ? `is back${whenOf(was)}` : "is removed again";
}

function resultOf(stored: AgendaEntry, text: string, was?: "open" | AgendaEntry): DirectResult {
  const takeBack = async () => {
    await revertInAgenda(stored, was);
    return `${nameOf(stored)} ${undoneText(was)}`;
  };
  return {
    proof: text,
    outcome: outcomeOf(stored, text),
    change: { text: nameOf(stored), takeBack },
  };
}

async function add(request: AgendaRequest, agreed?: Risk): Promise<DirectResult> {
  const { kind, title, start, minutes, isPast } = request;
  if (start && !isPast && isOver(start)) {
    throw new Error(
      `${told(start)} is over, so nothing was stored: ask which day is meant, or add | past when the user means that time`
    );
  }
  const list = listFor(kind, await agendaLists(kind), request.list);
  requireYesTo(list, kind, agreed);
  const { existing, ...added } = await addToAgenda({ kind, title, list: list.id, start, minutes });
  if (existing) {
    const place = `${inList(existing)}${whenOf(existing)}`;
    return { note: `${nameOf(existing)} was there already ${place}, so nothing was stored` };
  }
  const { entry } = added as { entry: AgendaEntry };
  return resultOf(entry, `${nameOf(entry)} is stored ${inList(entry)}${whenOf(entry)}`);
}

const placeOf = (entry: AgendaEntry) => `${quoted(entry.title)} ${inList(entry)}${whenOf(entry)}`;

function reminderFor(title: string, open: readonly AgendaEntry[]): AgendaEntry {
  const exact = open.filter((entry) => isSame(entry.title, title));
  const holding = open.filter((entry) => entry.title.toLowerCase().includes(title.toLowerCase()));
  const fitting = exact.length > 0 ? exact : holding;
  const [entry, another] = fitting;
  if (!entry) {
    const names = open.length > 0 ? `, only ${namesOf(open.map((each) => each.title))}` : "";
    throw new Error(`no open reminder is called ${quoted(title)}${names}`);
  }
  if (!another) return entry;
  const places = fitting.slice(0, MOST_NAMES).map(placeOf).join(", ");
  throw new Error(
    `${quoted(title)} fits ${fitting.length} reminders, so none was changed: ${places}`
  );
}

/** It asks nothing, as one reminder only fits and an undo opens exactly that one again. */
async function complete(request: AgendaRequest): Promise<DirectResult> {
  const { kind, title, list: name } = request;
  const list = name === undefined ? undefined : listFor(kind, await agendaLists(kind), name);
  const entry = reminderFor(title, await openReminders(list?.id));
  if (entry.repeats) throw new Error(`${placeOf(entry)} repeats: tick it off in Reminders itself`);
  const done = await completeReminder(entry);
  return resultOf(done, `${nameOf(done)} ${inList(done)} is done`, "open");
}

const DAYS_AHEAD = 366;

function dayAfter({ year, month, day }: AgendaDate, days: number): AgendaDate {
  const date = new Date(year, month - 1, day + days);
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() };
}

function isAt(entry: AgendaEntry, from: AgendaDate): boolean {
  const { year, month, day, hour, minute } = entry.start!;
  const isDay = year === from.year && month === from.month && day === from.day;
  return isDay && (from.hour === undefined || (hour === from.hour && minute === from.minute));
}

const timeOf = (date: AgendaDate) =>
  dateFor(date)
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    .replace(/\s/g, " ");

/** "December 28, 2026 at 3:00 PM", as Calendar writes it. */
function inWords(date: AgendaDate): string {
  const day = { month: "long", day: "numeric", year: "numeric" } as const;
  const written = dateFor(date).toLocaleDateString("en-US", day);
  return date.hour === undefined ? written : `${written} at ${timeOf(date)}`;
}

/** As Calendar itself tells of an event, which the question goes by. */
function inCalendarWords({ title, start, end, isAllDay }: AgendaEntry): string {
  if (isAllDay) return `${title}. Starts on ${inWords({ ...start!, hour: undefined })}, All-Day.`;
  return `${title}. Starts on ${inWords(start!)} and ends at ${timeOf(end!)}.`;
}

/** One with the same title on any other day can be the one that the user means. */
async function eventFor(request: AgendaRequest, listId?: string) {
  const { title, from } = request;
  const now = new Date();
  const today = { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  const first = from && dateFor(from) < dateFor(today) ? dayAfter(from, 0) : today;
  const found = await findEvents(title, first, dayAfter(today, DAYS_AHEAD));
  const inIt = found.filter((entry) => listId === undefined || entry.listId === listId);
  const exact = inIt.filter((entry) => isSame(entry.title, title));
  const fitting = exact.length > 0 ? exact : inIt;
  const meant = from ? fitting.filter((entry) => isAt(entry, from)) : fitting;
  const [entry, another] = meant;
  const places = (from && !entry ? fitting : meant).slice(0, MOST_NAMES).map(placeOf).join(", ");
  if (!entry) {
    const when = from ? ` on ${told(from)}` : ` from today on`;
    throw new Error(`no event is called ${quoted(title)}${when}${places && `, only ${places}`}`);
  }
  if (another) {
    throw new Error(
      `${quoted(title)} fits ${meant.length} events, so none was moved: ${places}. Name the day with | from`
    );
  }
  return { entry, others: fitting.filter((other) => other !== entry) };
}

function newStart({ start: to, isAllDay }: AgendaEntry, wanted: AgendaDate): AgendaDate {
  if (isAllDay && wanted.hour !== undefined) {
    throw new Error("it lasts the whole day, so it can get no time here: use Calendar itself");
  }
  if (isAllDay || wanted.hour !== undefined) return wanted;
  return { ...wanted, hour: to!.hour, minute: to!.minute };
}

function whyFixed({ repeats, people = 0 }: AgendaEntry, home?: AgendaList): string | undefined {
  if (repeats) return "repeats";
  if (people > 0) return "has guests, who would hear of it";
  return home?.isWritable ? undefined : "takes no changes here";
}

async function reschedule(request: AgendaRequest, agreed?: Risk): Promise<DirectResult> {
  const { kind, list: name, start: wanted, isPast } = request;
  const lists = await agendaLists(kind);
  const list = name === undefined ? undefined : listFor(kind, lists, name);
  const { entry, others } = await eventFor(request, list?.id);
  const home = lists.find(({ id }) => id === entry.listId);
  const fixed = whyFixed(entry, home);
  if (fixed) throw new Error(`${placeOf(entry)} ${fixed}: use Calendar itself`);
  const start = newStart(entry, wanted!);
  if (isAt(entry, start)) return { note: `${placeOf(entry)} is there already` };
  if (!isPast && isOver(start)) {
    throw new Error(`${told(start)} is over, so nothing was moved: ask which day is meant`);
  }
  const calendar = quoted(home ? withAccount(home) : entry.list);
  const rivals = others.length > 0 ? { rivals: others.map(inCalendarWords) } : {};
  requireYes(
    {
      kind: "change",
      what: `${nameOf(entry)} in the calendar ${calendar}`,
      entry: inCalendarWords(entry),
      to: inWords(start),
      ...rivals,
    },
    agreed
  );
  const moved = await rescheduleEvent(entry, start);
  return resultOf(moved, `${nameOf(moved)} is stored ${inList(moved)}${whenOf(moved)}`, entry);
}

function askAgain({ title }: AgendaRequest): DirectResult {
  const names = askAgainFor(title);
  return names.length > 0
    ? { proof: `the next new entry in ${namesOf(names)} needs a yes again` }
    : { note: `new entries in ${quoted(title)} need a yes already` };
}

export async function runAgenda(
  request: AgendaRequest,
  { agreed, signal }: { agreed?: Risk; signal?: AbortSignal }
): Promise<DirectResult> {
  if (request.act === "askAgain") return askAgain(request);
  await requireAgenda(request);
  await getAccess(request.kind, signal);
  signal?.throwIfAborted();
  if (request.act === "reschedule") return reschedule(request, agreed);
  return request.act === "add" ? add(request, agreed) : complete(request);
}
