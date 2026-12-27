import { focusedLean, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { entriesIn, inWords, isReminders, rowHolds, titleOfRow } from "./entry-change";
import { listed, quoted } from "./file-names";
import type { Outcome } from "./outcome";
import { rowsOutOfView } from "./rows-out-of-view";
import { readNodes, sheetIn, type MacApp } from "./screen";

/** Whether the lists and reminders that a text has made show in Reminders. */

const ALL_ROWS = { limit: 500, budgetMs: 200 };
/** What shows is there at once, and what never shows costs the end of a script this long. */
const PATIENCE_MS = 200;

const linesOf = (text: string) => text.split("\n").flatMap((line) => line.trim() || []);

/** A list without a field for its name yet, such as "Trip, 0 reminders, Blue". */
const NEW_LIST_ROW = /^(.+), \d+ [^,]+, [^,]+$/;

const titleIn = (row: LeanNode) => titleOfRow(row) ?? row.label?.match(NEW_LIST_ROW)?.[1];

interface TitledRow {
  title: string;
  row: LeanNode;
}

function rowsIn(nodes: readonly LeanNode[]): TitledRow[] {
  const found: TitledRow[] = [];
  walkLean(nodes, (row) => {
    const title = row.role === "row" ? titleIn(row) : undefined;
    if (title) found.push({ title, row });
  });
  return found;
}

/** `titlesToMake` of a text before the step that opens the sheet for it, as the sheet covers the lists. */
export interface TitlesAhead {
  text: string;
  titles: readonly string[] | undefined;
}

/** The titles that no row has before the text goes out. Undefined when one could have it, or none can tell. */
export async function titlesToMake(
  app: MacApp,
  text: string
): Promise<readonly string[] | undefined> {
  if (!isReminders(app) || !text.includes("\n")) return undefined;
  const titles = linesOf(text);
  if (titles.length === 0 || new Set(titles.map(inWords)).size < titles.length) return undefined;
  const nodes = app.seen ?? (await readNodes(app));
  if (sheetIn(nodes)) return undefined;
  const lists = await rowsOutOfView(app, nodes, ALL_ROWS);
  if (lists.some(({ names, count }) => names.length < count)) return undefined;
  const inView = rowsIn(nodes).map(({ title }) => inWords(title));
  const outOfView = lists.flatMap(({ names }) => names.map(inWords));
  const isTaken = (title: string) =>
    inView.includes(title) || outOfView.some((name) => name.includes(title));
  return titles.map(inWords).some(isTaken) ? undefined : titles;
}

/** Each title is on one row, exactly as typed, and nobody edits that row any more. */
export function newRemindersOutcome(app: MacApp, titles: readonly string[]): Outcome {
  const lookIn = (nodes: LeanNode[]) => {
    const rows = rowsIn(nodes);
    const focused = focusedLean(nodes);
    const made = titles.flatMap((title) => {
      const alike = rows.filter((row) => inWords(row.title) === inWords(title));
      const isMade = alike.length === 1 && alike[0]!.title === title;
      const isEdited = isMade && focused !== undefined && rowHolds(alike[0]!.row, focused);
      return isMade && !isEdited ? alike : [];
    });
    if (made.length < titles.length) return undefined;
    const entries = entriesIn(app, nodes).map(({ node }) => node);
    const isList = made.every(({ row }) => !entries.includes(row));
    const what = `${isList ? "list" : "reminder"}${titles.length > 1 ? "s" : ""}`;
    return { holds: true, text: `Reminders shows the ${what} ${listed(titles.map(quoted))}` };
  };
  const look = async () => lookIn(await readNodes(app));
  return { app, look, lookIn, patienceMs: PATIENCE_MS };
}
