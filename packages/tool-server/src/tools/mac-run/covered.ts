import { InvalidToolInputError } from "../../utils/capability";
import { liesAt } from "../../utils/macos-element-target";
import type { Point } from "../../utils/pointer-drag";
import { quoted, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { hasEventForms, storedFormsIn } from "./event-form";
import { isSameName, type Match } from "./find";
import { readNodes, readUntil, type MacApp } from "./screen";

/** Makes sure that a click by place reaches the element that the step names. */

const NAME_CUT = 80;
const MOST_OTHERS = 8;

const nameOf = ({ label, value, role }: LeanNode) => quoted(label ?? value ?? role, NAME_CUT);

const areaOf = ({ frame }: LeanNode) => frame.width * frame.height;

const holdsPoint = ({ frame }: LeanNode, { x, y }: Point) =>
  x >= frame.x && x <= frame.x + frame.width && y >= frame.y && y <= frame.y + frame.height;

function isSameElement(one: LeanNode, other: LeanNode): boolean {
  if (one.handle !== undefined && one.handle === other.handle) return true;
  return one.axRole === other.axRole && one.ownText === other.ownText && one.label === other.label;
}

/** The elements at the point that neither hold `node` nor are in it. Undefined when it is gone. */
function othersAt(
  point: Point,
  node: LeanNode,
  nodes: readonly LeanNode[]
): LeanNode[] | undefined {
  const others: LeanNode[] = [];
  const holdsNode = (inner: readonly LeanNode[]): boolean =>
    inner
      .map((one) => {
        if (isSameElement(one, node) || holdsNode(one.children)) return true;
        if (one.ownText && holdsPoint(one, point)) others.push(one);
        return false;
      })
      .includes(true);
  if (!holdsNode(nodes)) return undefined;
  return others
    .filter((other) => !isSameName(other.ownText!, node.ownText ?? ""))
    .sort((one, other) => areaOf(one) - areaOf(other))
    .slice(0, MOST_OTHERS);
}

const isEvent = ({ role, label }: LeanNode) => role === "text" && /\d/.test(label ?? "");

/** The day view opens on the day that is selected, so the click on the day comes first. */
function showsHidden(node: LeanNode, nodes: readonly LeanNode[]): string {
  let day = "its day";
  walkLean(nodes, ({ role, label, children }) => {
    if (role === "list" && label && children.some((one) => isSameElement(one, node))) day = label;
  });
  return `the day has more events than it shows, so click ${day} and then press key command+1 for the day view first`;
}

/** Calendar lists a hidden event at the place of another one, or somewhere over another day. */
function reasonOf(node: LeanNode, other: LeanNode, app: MacApp, nodes: LeanNode[]): string {
  const isInMonth = isCalendarEvent(app, node);
  if (isInMonth && other.role === "list") {
    return `${nameOf(node)} is not shown on its day, so nothing was done: ${showsHidden(node, nodes)}`;
  }
  const hint = isInMonth && isEvent(other) ? `: ${showsHidden(node, nodes)}` : "";
  return `${nameOf(node)} lies behind ${nameOf(other)}, so nothing was done${hint}`;
}

/**
 * Throws when another element answers at the point. An element that nothing answers for, as in a
 * panel that another process draws, is taken where the read shows it. True when a hit test has
 * found the element itself.
 */
export async function requireUncovered(
  app: MacApp,
  node: LeanNode,
  point: Point
): Promise<boolean> {
  if (await liesAt(app.api, node, point)) return true;
  const nodes = await readNodes(app);
  const others = othersAt(point, node, nodes);
  if (!others) {
    throw new InvalidToolInputError(`${nameOf(node)} is not there any more, so nothing was done`);
  }
  for (const other of others) {
    if (!(await liesAt(app.api, other, point))) continue;
    throw new InvalidToolInputError(reasonOf(node, other, app, nodes));
  }
  return false;
}

// ── Events of Calendar ──────────────────────────────────────────────────────

export const isCalendarEvent = (app: MacApp, node: LeanNode) => hasEventForms(app) && isEvent(node);

/** Two events with one title are different entries, and the first one is only a guess. */
export function requireOneEvent(app: MacApp, matches: readonly Match[]): void {
  if (!matches[0] || !isCalendarEvent(app, matches[0].node)) return;
  const best = matches[0].closeness;
  const events = matches.filter(({ node, closeness }) => closeness === best && isEvent(node));
  const labels = [...new Set(events.map(({ node }) => node.label!))];
  if (labels.length < 2) return;
  throw new Error(
    `${labels.length} events have that title, so nothing was clicked: name one by its whole text, ${labels.map((label) => quoted(label, NAME_CUT)).join(" or ")}`
  );
}

const OPENED_FORM_WAIT = { timeoutMs: 800 };

/** Throws when the double click on an event has opened another one. */
export async function requireNamedEvent(app: MacApp, node: LeanNode): Promise<void> {
  if (!isCalendarEvent(app, node)) return;
  const isNamed = (title = "") => node.label === title || node.label!.startsWith(`${title}.`);
  const titlesIn = (nodes: LeanNode[]) =>
    storedFormsIn(app, nodes).flatMap(({ title, text }) =>
      title.value ? [{ title: title.value, text }] : []
    );
  let opened = titlesIn([]);
  const { found } = await readUntil(
    app,
    (nodes) => {
      opened = titlesIn(nodes);
      return opened.some(({ title }) => isNamed(title)) || undefined;
    },
    OPENED_FORM_WAIT
  );
  if (found || !opened[0]) return;
  throw new Error(
    `the double click opened ${quoted(opened[0].text, NAME_CUT)} and not ${nameOf(node)}, so close it with key escape, click the day of the named one, and press key command+1 for the day view first`
  );
}
