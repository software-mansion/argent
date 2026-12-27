import { setTimeout as sleep } from "node:timers/promises";
import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { eventFormIn, showsDays } from "./event-form";
import { isField } from "./find";
import { readNodes, type MacApp } from "./screen";

/** Tells whether the app stored the entry of a form that has closed. */

/** The items that a window shows for the entry of an open form, such as "Dentist. Starts on …". */
export interface EntryItems {
  title: string;
  /** Also those outside the window, where Calendar puts what a full day has no room for. */
  items: string[];
}

/** Apps measured to take the item of a lost entry out of the window soon after its form closes. */
const DROPS_LOST_ITEMS: ReadonlySet<string> = new Set(["com.apple.iCal"]);
/** In Calendar, the item of a lost entry stays for up to 70 ms. */
const STILL_SHOWN_MS = 250;
const POLL_MS = 20;

interface RawNode {
  description?: unknown;
  children?: readonly RawNode[];
}

function labelsIn({ description, children = [] }: RawNode): string[] {
  const own = typeof description === "string" ? [description] : [];
  return [...own, ...children.flatMap(labelsIn)];
}

/** The items with the title and a date or a time in the last read of the app. */
function itemsNamed(title: string, app: MacApp): string[] {
  const windows = (app.seenWindows ?? []) as readonly { root?: RawNode }[];
  const labels = windows.flatMap(({ root }) => (root ? labelsIn(root) : []));
  const isItem = (label: string) => label.startsWith(title) && /\d/.test(label.slice(title.length));
  return labels.filter(isItem).sort();
}

/** What the last read of the app shows of the entry that its form holds. */
export function itemsOf(app: MacApp, form: LeanNode): EntryItems | undefined {
  const title = form.value?.trim();
  if (!title || !DROPS_LOST_ITEMS.has(app.api.bundleId)) return undefined;
  const items = itemsNamed(title, app);
  return items.length > 0 ? { title, items } : undefined;
}

/** The fuller of two looks at the same form, as another entry with that title can show before this one. */
export function fullerItems(
  before: EntryItems | undefined,
  now: EntryItems | undefined
): EntryItems | undefined {
  if (!before || !now || before.title !== now.title) return now;
  return now.items.length >= before.items.length ? now : before;
}

function isFormOpen(app: MacApp, title: string, nodes: readonly LeanNode[]): boolean {
  let isOpen = eventFormIn(app, nodes) !== undefined;
  walkLean(nodes, (node) => {
    isOpen ||= node.role === "popover" || (isField(node) && node.value?.trim() === title);
  });
  return isOpen;
}

const MONTH_LETTERS = 3;
const numbersIn = (text: string) => (text.match(/\d+/g) ?? []).map(Number).join();
const halvesIn = (text: string) => (text.match(/[ap]m\b/gi) ?? []).join().toLowerCase();

function wordStarts(text: string): string[] {
  const words = text.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
  return words.map((word) => word.slice(0, MONTH_LETTERS));
}

/** Whether an item says the day and time of a form, as "Starts on March 9, …" does for "Mar 9, …". */
function isAt(item: string, when: string): boolean {
  const starts = new Set(wordStarts(item));
  const isSameTime = numbersIn(item) === numbersIn(when) && halvesIn(item) === halvesIn(when);
  return isSameTime && wordStarts(when).some((start) => starts.has(start));
}

function showsEvent(app: MacApp, { title, when }: { title: string; when?: string }): boolean {
  if (!title || !when) return false;
  const rests = itemsNamed(title, app).map((item) => item.slice(title.length));
  return rests.some((rest) => rest.startsWith(".") && isAt(rest, when));
}

const SHOWS_CHANGE_MS = 1_000;

/**
 * Whether the window shows an edited event as its form had it, and no longer as it was. A twin of
 * either one leaves that open, which counts as no.
 */
export async function showsChange(
  app: MacApp,
  before: { title: string; when?: string },
  now: { title: string; when?: string }
): Promise<boolean> {
  const giveUpAt = Date.now() + SHOWS_CHANGE_MS;
  let since: number | undefined;
  while (since === undefined ? Date.now() < giveUpAt : Date.now() < since + STILL_SHOWN_MS) {
    const nodes = await readNodes(app).catch(() => []);
    const isChanged = showsEvent(app, now) && !showsEvent(app, before);
    if (isFormOpen(app, now.title, nodes) || !isChanged) {
      if (since !== undefined) return false;
    } else since ??= Date.now();
    await sleep(POLL_MS);
  }
  return since !== undefined;
}

const TAKES_BACK_MS = 1_500;

/** Whether an undo has closed the form of a new entry, and taken its item out of the window. */
export async function isTakenBack(app: MacApp, { title, items }: EntryItems): Promise<boolean> {
  const giveUpAt = Date.now() + TAKES_BACK_MS;
  while (Date.now() < giveUpAt) {
    const nodes = await readNodes(app).catch(() => undefined);
    const isLess = items.length === 0 || itemsNamed(title, app).length < items.length;
    const showsCalendar = nodes?.some(showsDays) === true;
    if (showsCalendar && isLess && !isFormOpen(app, title, nodes)) return true;
    await sleep(POLL_MS);
  }
  return false;
}

/** Whether the window keeps every item of the entry once its form has closed. */
export async function isStored(app: MacApp, shown: EntryItems | undefined): Promise<boolean> {
  if (!shown) return false;
  const { title, items } = shown;
  const isKept = async () => {
    const nodes = await readNodes(app).catch(() => []);
    return !isFormOpen(app, title, nodes) && itemsNamed(title, app).join("\n") === items.join("\n");
  };
  const until = Date.now() + STILL_SHOWN_MS;
  while (await isKept()) {
    if (Date.now() >= until) return true;
    await sleep(POLL_MS);
  }
  return false;
}
