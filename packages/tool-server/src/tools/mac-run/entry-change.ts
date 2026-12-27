import { liesAt } from "../../utils/macos-element-target";
import type { Point } from "../../utils/pointer-drag";
import { focusedLean, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { isSameForm, storedFormWith } from "./event-form";
import { openMenu, readNodes, type MacApp, type Selection } from "./screen";
import { menuPathOf, type MacStep } from "./steps";

/** Tells which entry of Calendar or Reminders a step is about to change, for the question before it. */

export interface EntryChange {
  /** The entry as the app names it now. Missing when nothing tells which one it is. */
  entry?: string;
  /** Where it goes, or what it becomes. */
  to?: string;
  /** Other entries on the screen with the same title, or that the target of the step fits as well. */
  rivals?: string[];
}

const CALENDAR = "com.apple.iCal";
const REMINDERS = "com.apple.reminders";
export const inWords = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
const SHOWN_ENTRY: ReadonlySet<string> = new Set(["text", "field", "textarea"]);

export const isCalendar = ({ api }: MacApp): boolean => api.bundleId === CALENDAR;
export const isReminders = ({ api }: MacApp): boolean => api.bundleId === REMINDERS;

export function hasEntries({ api }: MacApp): boolean {
  return api.bundleId === CALENDAR || api.bundleId === REMINDERS;
}

export interface ShownEntry {
  node: LeanNode;
  text: string;
  title: string;
}

/** What an event is called, without the day and the time that Calendar says after it. */
const titleOfEvent = (label: string) => label.split(/\.\s(?=[^.]*\d{4})/)[0]!;

function textsOfRow(row: LeanNode): string[] {
  const texts: string[] = [];
  walkLean([row], ({ role, value, label }) => {
    const text = (role === "text" ? (label ?? value) : value)?.trim();
    if (SHOWN_ENTRY.has(role) && text && !texts.includes(text)) texts.push(text);
  });
  return texts;
}

const textOfRow = (row: LeanNode) => textsOfRow(row).join(", ");
export const titleOfRow = (row: LeanNode): string | undefined => textsOfRow(row)[0];

/** The events in the days of Calendar, or the rows of the open list of Reminders. */
export function entriesIn(app: MacApp, nodes: readonly LeanNode[]): ShownEntry[] {
  const inCalendar = isCalendar(app);
  const found: ShownEntry[] = [];
  const visit = (node: LeanNode, parent?: LeanNode) => {
    if (/^sidebar$/i.test(node.label ?? "")) return;
    const isEntry = inCalendar
      ? node.role === "text" && parent?.role === "list"
      : node.role === "row" || (node.role === "group" && parent?.role === "row");
    const text = isEntry ? (inCalendar ? node.label : textOfRow(node)) : undefined;
    if (text) {
      const title = inCalendar ? titleOfEvent(text) : textsOfRow(node)[0]!;
      found.push({ node, text, title: inWords(title) });
    } else for (const child of node.children) visit(child, node);
  };
  for (const node of nodes) visit(node);
  return found;
}

const isOver = ({ frame }: LeanNode, { x, y }: Point) =>
  x >= frame.x && x <= frame.x + frame.width && y >= frame.y && y <= frame.y + frame.height;

/** The day, the list, or the entry under a point, by the smallest one that has a name. */
function placeName(app: MacApp, nodes: readonly LeanNode[], point: Point): string | undefined {
  const isPlace = ({ role }: LeanNode) =>
    app.api.bundleId === CALENDAR ? role === "list" : role === "row" || role === "list";
  const places: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (isPlace(node) && isOver(node, point)) places.push(node);
  });
  const area = ({ frame }: LeanNode) => frame.width * frame.height;
  const names = places
    .toSorted((one, other) => area(one) - area(other))
    .map((node) => (node.role === "row" && textOfRow(node)) || node.label);
  return names.find(Boolean);
}

export interface Drag {
  from: Point;
  to: Point;
  /** The text that names what to drag, unless the step gives a point. */
  asked?: string;
}

export async function changeByDrag(drag: Drag, app: MacApp): Promise<EntryChange> {
  const nodes = await readNodes(app);
  const entries = entriesIn(app, nodes);
  const under = entries.filter(({ node }) => isOver(node, drag.from));
  const [dragged] = under.length === 1 ? under : [];
  const asked = drag.asked && inWords(drag.asked);
  const others = entries.filter((entry) => entry !== dragged);
  const isRival = (entry: ShownEntry) =>
    isTwin(entry, dragged) || (asked ? inWords(entry.text).includes(asked) : under.includes(entry));
  return {
    entry: dragged?.text,
    to: placeName(app, nodes, drag.to),
    rivals: textsOf(others.filter(isRival)),
  };
}

/** Whether both have the same title, on whatever day and at whatever time. */
export const isTwin = (one: ShownEntry, other?: ShownEntry) =>
  one !== other && one.title === other?.title;

function textsOf(entries: readonly ShownEntry[]): string[] | undefined {
  return entries.length > 0 ? entries.map(({ text }) => text) : undefined;
}

export function rowHolds(node: LeanNode, { handle }: LeanNode): boolean {
  let isIn = false;
  walkLean([node], (inner) => (isIn ||= handle !== undefined && inner.handle === handle));
  return isIn;
}

function isSelected(node: LeanNode): boolean {
  let isIt = false;
  walkLean([node], ({ flags, focused }) => (isIt ||= focused || flags.includes("selected")));
  return isIt;
}

export interface Selected {
  entries: string[];
  /** Several can be selected, and `entries` may miss some of them. */
  isSeveral?: true;
  /** Others with the same title. */
  rivals?: string[];
}

const rivalsOf = (chosen: readonly ShownEntry[], entries: readonly ShownEntry[]) =>
  textsOf(
    entries.filter((entry) => !chosen.includes(entry) && chosen.some((one) => isTwin(entry, one)))
  );

const markedIn = (entries: readonly ShownEntry[]) => entries.filter(({ node }) => isSelected(node));

/** Calendar lists an event that a full day hides at the place of the one that it shows. */
async function answeringAt(
  app: MacApp,
  entries: readonly ShownEntry[],
  at: Point
): Promise<ShownEntry[]> {
  const answers = await Promise.all(entries.map(({ node }) => liesAt(app.api, node, at)));
  return entries.filter((_entry, index) => answers[index]);
}

/**
 * The entries that a key or a menu command goes to. Reminders marks each row that is selected.
 * Calendar only has a focus, which can stay on another event, so it has to agree with the last click.
 */
export async function selectedEntries(app: MacApp): Promise<Selected> {
  const nodes = await readNodes(app).catch(() => []);
  const entries = entriesIn(app, nodes);
  const marked = markedIn(entries);
  const { at, isSeveral } = app.selection ?? {};
  if (app.api.bundleId === CALENDAR) {
    if (isSeveral || !at) return { entries: [], isSeveral };
    const listed = entries.filter(({ node }) => isOver(node, at));
    const clicked = listed.length > 1 ? await answeringAt(app, listed, at) : listed;
    const isAgreed = clicked.length === 1 && marked.length === 1 && clicked[0] === marked[0];
    if (!isAgreed) return { entries: [] };
  }
  return { entries: marked.map(({ text }) => text), isSeveral, rivals: rivalsOf(marked, entries) };
}

/**
 * What an item of the open menu goes to: the entry that the menu was opened on. Calendar does not
 * mark an event for a right click alone, so without any mark the hit test before that click counts.
 * A menu over the edge of its window changes the scale of the places, so only the element tells.
 */
export async function entriesOfMenu(app: MacApp, item: LeanNode): Promise<Selected> {
  const nodes = await readNodes(app).catch(() => []);
  const isInMenu = openMenu(nodes)?.children.some(({ ref }) => ref === item.ref);
  const { clicked, isConfirmed } = app.selection ?? {};
  if (!isInMenu || !clicked) return { entries: [] };
  const entries = entriesIn(app, nodes);
  const marked = markedIn(entries);
  const opened = entries.filter(({ node }) => rowHolds(node, clicked));
  const isMarked = marked.length === 1 && marked[0] === opened[0];
  const isSure = opened.length === 1 && (isMarked || (marked.length === 0 && isConfirmed));
  return isSure
    ? { entries: textsOf(opened)!, rivals: rivalsOf(opened, entries) }
    : { entries: [] };
}

const SELECTS_MORE = /^(?:(?:command|cmd)\+a|(?:.*\+)?shift\+.*(?:up|down|left|right))$/i;
const SELECTS_ALL_ITEM = /^(?:select all|zaznacz wszystko)$/iu;
const KEEPS_SELECTION = /^(?:command|cmd)\+c$/i;

/** What a step that is no click leaves selected. */
export function selectionAfter(
  { action, text }: MacStep,
  before?: Selection
): Selection | undefined {
  const last = action === "key" ? text.trim().split(/\s+/).at(-1)! : "";
  const item = action === "menu" ? menuPathOf(text).at(-1)! : "";
  if (KEEPS_SELECTION.test(last)) return before;
  return SELECTS_MORE.test(last) || SELECTS_ALL_ITEM.test(item) ? { isSeveral: true } : undefined;
}

const CUTS = /^(?:command|cmd)\+x$/i;
const MOVES_EVENT = /^(?=.*\b(?:control|ctrl)\+)(?=.*\b(?:option|alt)\+).*(?:up|down|left|right)$/i;
const TICKS_REMINDER = /^(?=.*\bshift\+)(?=.*\b(?:command|cmd)\+).*\+c$/i;
const CHANGES_REMINDER =
  /^(?:(?=.*\bshift\+)(?=.*\b(?:command|cmd)\+).*\+f|(?:command|cmd)\+[[\]])$/i;
const CHANGING_ITEM =
  /^(?:cut|move|mark|complete|flag|unflag|indent|outdent|wytnij|przenieś|oznacz|ukończ|oflaguj|zwiększ wcięcie|zmniejsz wcięcie)(?![\p{L}])/iu;

export const COMPLETED = "completed";

/** What a key does to the selected entry, or undefined when it changes none. */
export function keyChange(press: string, app: MacApp): { to?: string } | undefined {
  if (!hasEntries(app)) return undefined;
  if (CUTS.test(press)) return {};
  if (app.api.bundleId === CALENDAR) {
    const direction = MOVES_EVENT.test(press) && /(up|down|left|right)$/i.exec(press)?.[0];
    return direction ? { to: direction.toLowerCase() } : undefined;
  }
  if (TICKS_REMINDER.test(press)) return { to: COMPLETED };
  return CHANGES_REMINDER.test(press) ? {} : undefined;
}

/** Whether the titles of a menu item name a change of the selected entry. */
export function changesByMenu(path: readonly string[], app: MacApp): boolean {
  return hasEntries(app) && path.slice(1).some((title) => CHANGING_ITEM.test(title));
}

const TOGGLES: ReadonlySet<string> = new Set(["checkbox", "radio", "switch", "stepper"]);

/** What a click on a control makes of the entry around it, or undefined for one that sets nothing. */
export function toggledTo({ role, label, flags }: LeanNode, app: MacApp): string | undefined {
  if (!TOGGLES.has(role)) return undefined;
  if (app.api.bundleId === CALENDAR) return label ?? role;
  return flags.includes("checked") ? "not completed" : COMPLETED;
}

const HARMLESS_KEYS =
  /^(?:(?:shift\+)?tab|escape|esc|enter|return|(?:command|cmd)\+(?![xv]$)[a-z0-9]|(?:arrow-)?(?:left|right))$/i;

/** Whether a key can change the text or the date that has the focus. */
export const editsField = (press: string) => !HARMLESS_KEYS.test(press);

/** The stored entry that an element belongs to, or the focus when none is given. */
export async function editedEntry(app: MacApp, element?: LeanNode): Promise<string | undefined> {
  const nodes = await readNodes(app).catch(() => []);
  const target = element ?? focusedLean(nodes);
  if (!target) return undefined;
  if (app.api.bundleId === CALENDAR) {
    const form =
      storedFormWith(target, app, nodes) ?? (target.role === "date" ? app.openEvent : undefined);
    if (form) app.judgedEdit = form;
    return form && isSameForm(form, app.openEvent) ? app.openEvent!.text : form?.text;
  }
  const row = entriesIn(app, nodes).find(({ node }) => rowHolds(node, target));
  return row?.text;
}
