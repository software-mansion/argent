import { quoted, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { isReminders } from "./entry-change";
import type { MacApp } from "./screen";

/** Rows that are scrolled out of view, which a read of the window leaves out. */
export interface RowsOutOfView {
  list: LeanNode;
  names: string[];
  /** All rows out of view, also those without a name here. */
  count: number;
}

export interface Limits {
  limit: number;
  budgetMs: number;
}

const HIDDEN_ROWS = /^\+\d+ hidden$/;
const LISTS: ReadonlySet<string> = new Set(["outline", "table"]);
const SIDEBAR = /\bsidebar\b/i;

function cutLists(nodes: readonly LeanNode[]): LeanNode[] {
  const found: LeanNode[] = [];
  walkLean(nodes, (node) => {
    const isCut = node.flags.some((flag) => HIDDEN_ROWS.test(flag));
    if (isCut && LISTS.has(node.role) && !SIDEBAR.test(node.label ?? "")) found.push(node);
  });
  return found;
}

/** The elements inside a list that a read has told of, by the number of the helper for each. */
function toldIn({ children }: LeanNode): number[] {
  const told: number[] = [];
  walkLean(children, ({ handle }) => {
    if (handle !== undefined) told.push(handle);
  });
  return told;
}

export async function rowsOutOfView(
  app: MacApp,
  nodes: readonly LeanNode[],
  limits: Limits
): Promise<RowsOutOfView[]> {
  const found: RowsOutOfView[] = [];
  const loadsLate = isReminders(app);
  for (const list of cutLists(nodes)) {
    const request = { element: list.handle, told: toldIn(list), loadsLate, ...limits };
    const { names = [], count = Infinity } = await app.api
      .call<Partial<RowsOutOfView>>("Element.namesOutOfView", request)
      .catch((): Partial<RowsOutOfView> => ({}));
    found.push({ list, names, count });
  }
  return found;
}

const FOR_SCREEN: Limits = { limit: 60, budgetMs: 200 };
const NAME_CHARS = 200;

/** A line for each list, with the names of its rows out of view in the order of the list. */
export async function rowsOutOfViewText(app: MacApp, nodes: readonly LeanNode[]): Promise<string> {
  const lists = await rowsOutOfView(app, nodes, FOR_SCREEN);
  const lines = lists
    .filter(({ names }) => names.length > 0)
    .map(({ list, names, count }) => {
      const label = list.label ? ` ${JSON.stringify(list.label)}` : "";
      const more = count > names.length ? `, and ${count - names.length} more` : "";
      const named = names.map((name) => quoted(name, NAME_CHARS)).join(", ");
      return `Out of view in the ${list.role}${label}: ${named}${more}`;
    });
  return lines.join("\n");
}
