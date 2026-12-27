import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { isDateFocus } from "./date-field";
import type { TextFocus } from "./focus";
import { readNodes, type MacApp } from "./screen";

/** Keeps keys and pastes out of a field for a day, and out of a time field of a page. */

const NATIVE_ROLE = "AXDateTimeArea";
const DATE_ROLES: ReadonlySet<string> = new Set([NATIVE_ROLE, "AXDateField", "AXTimeField"]);
const TIME_PART = /hour|minute|second|am\/pm|godzin|minut|sekund/i;
const ONLY_TIME = /^\D*\d{1,2}(?:[:.]\d{2}|(?::\d{2}){2})\D*$/;

type Holds = "day" | "time" | "time of a page" | "unknown";

function heldBy({ axRole, value, children }: LeanNode): Holds {
  if (axRole === "AXTimeField") return "time of a page";
  if (axRole !== NATIVE_ROLE) return "day";
  const parts = children.flatMap(({ role, label }) => (role === "stepper" && label ? label : []));
  if (parts.length > 0)
    return parts.every((part) => TIME_PART.test(part)) ? "time of a page" : "day";
  return ONLY_TIME.test(value ?? "") ? "time" : "day";
}

function fieldWith(
  nodes: readonly LeanNode[],
  isWanted: (node: LeanNode) => boolean
): LeanNode | undefined {
  let field: LeanNode | undefined;
  walkLean(nodes, (node) => {
    const isAround = DATE_ROLES.has(node.axRole) && [node, ...node.children].some(isWanted);
    if (isAround) field = node;
  });
  return field;
}

function isShown(nodes: readonly LeanNode[], isWanted: (node: LeanNode) => boolean): boolean {
  return nodes.some((node) => isWanted(node) || isShown(node.children, isWanted));
}

/** Undefined for any other field, such as one for a number in a page. */
async function heldByFocus(app: MacApp, focus: TextFocus): Promise<Holds | undefined> {
  const { role, value, element } = focus;
  if (!isDateFocus(focus) && !DATE_ROLES.has(role ?? "")) return undefined;
  if (role === NATIVE_ROLE && value) return ONLY_TIME.test(value) ? "time" : "day";
  const isFocused = (node: LeanNode) =>
    node.focused || (node.handle !== undefined && node.handle === element);
  const nodes = await readNodes(app);
  const field = fieldWith(nodes, isFocused);
  if (field) return heldBy(field);
  return isShown(nodes, isFocused) ? undefined : "unknown";
}

/** For a key or a paste. Nothing tells what it makes of a day, or of a time in a page. */
export async function spareDateField(app: MacApp, focus: TextFocus): Promise<void> {
  const holds = await heldByFocus(app, focus);
  if (holds === undefined || holds === "time") return;
  const kept = holds === "time of a page" ? "time" : "day";
  throw new Error(
    `nothing tells what this key or paste makes of the ${kept} in this field, so it was not sent: type the whole ${kept}`
  );
}
