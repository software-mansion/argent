import path from "node:path";
import { hostRequest } from "./macos-desktop";

/** Calendar and Reminders of this Mac, which the helper reads and changes without their windows. */

export type AgendaKind = "event" | "reminder";
/** "barred" is a no of macOS itself, which has not asked the user. */
export type AgendaAccess = "full" | "none" | "unasked" | "barred";

export interface AgendaDate {
  year: number;
  month: number;
  day: number;
  /** Missing for a whole day. */
  hour?: number;
  minute?: number;
}

/** A calendar or a list of reminders. */
export interface AgendaList {
  id: string;
  title: string;
  account: string;
  /** Stored on this Mac only, so nobody else sees it. */
  isLocal: boolean;
  isWritable: boolean;
  isDefault: boolean;
}

/** All that the store tells of an entry: two equal ones mean that nobody has changed it. */
export interface AgendaEntry {
  id: string;
  kind: AgendaKind;
  title: string;
  list: string;
  listId: string;
  start: AgendaDate | null;
  end?: AgendaDate;
  isAllDay?: boolean;
  repeats: boolean;
  /** How many guests it has. */
  people?: number;
}

export interface NewEntry {
  kind: AgendaKind;
  title: string;
  list: string;
  start?: AgendaDate;
  minutes?: number;
}

export async function agendaAccess(kind: AgendaKind, ask = false): Promise<AgendaAccess> {
  return (await hostRequest<{ access: AgendaAccess }>("Agenda.access", { kind, ask })).access;
}

/** The app that macOS asks the user about, as argent runs in it. Over ssh there is none. */
export async function responsibleApp(): Promise<string | undefined> {
  const { responsible = "" } = await hostRequest<{ responsible?: string }>("Host.permissions", {});
  return responsible.endsWith(".app") ? path.basename(responsible, ".app") : undefined;
}

export async function askingApp(): Promise<string> {
  return (await responsibleApp()) ?? "the app that runs argent";
}

export async function agendaLists(kind: AgendaKind): Promise<AgendaList[]> {
  return (await hostRequest<{ lists: AgendaList[] }>("Agenda.lists", { kind })).lists;
}

/** `existing` is the same entry when it was there already, and then nothing is stored. */
export function addToAgenda(
  entry: NewEntry
): Promise<{ entry: AgendaEntry; existing?: undefined } | { existing: AgendaEntry }> {
  return hostRequest("Agenda.add", { ...entry });
}

/** The events of these days whose title holds the text. */
export async function findEvents(
  title: string,
  from: AgendaDate,
  until: AgendaDate
): Promise<AgendaEntry[]> {
  const params = { kind: "event", title, from, until };
  return (await hostRequest<{ entries: AgendaEntry[] }>("Agenda.find", params)).entries;
}

/** The event keeps its length. For a whole day, `start` has no hour. */
export async function rescheduleEvent(entry: AgendaEntry, start: AgendaDate): Promise<AgendaEntry> {
  return (await hostRequest<{ entry: AgendaEntry }>("Agenda.reschedule", { entry, start })).entry;
}

export async function openReminders(list?: string): Promise<AgendaEntry[]> {
  return (await hostRequest<{ entries: AgendaEntry[] }>("Agenda.open", { list })).entries;
}

export async function completeReminder(entry: AgendaEntry): Promise<AgendaEntry> {
  return (await hostRequest<{ entry: AgendaEntry }>("Agenda.complete", { entry })).entry;
}

export async function readAgenda(entry: AgendaEntry): Promise<AgendaEntry | null> {
  return (await hostRequest<{ entry: AgendaEntry | null }>("Agenda.read", { entry })).entry;
}

/**
 * Takes back an entry that is still as given: removes a new one, opens one that was `open` before, or
 * puts one that was moved back to where it was.
 */
export async function revertInAgenda(
  entry: AgendaEntry,
  was?: "open" | AgendaEntry
): Promise<void> {
  await hostRequest("Agenda.revert", { entry, was });
}
