import { comparable, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";

/** Buttons that choose one of several, such as a color, can look chosen without telling it. */

const tellsState = ({ flags, value }: LeanNode) =>
  value !== undefined || flags.includes("selected") || flags.includes("checked");

const isButton = ({ role }: LeanNode) => role === "button";

function besides(node: LeanNode, nodes: readonly LeanNode[]): readonly LeanNode[] {
  let group: readonly LeanNode[] = nodes;
  walkLean(nodes, ({ children }) => {
    if (children.some(({ ref }) => ref === node.ref)) group = children;
  });
  return group;
}

/** Whether neither the button nor any beside it tells whether it is selected. */
export function hidesChoice(node: LeanNode, nodes: readonly LeanNode[]): boolean {
  if (!isButton(node)) return false;
  return !besides(node, nodes).filter(isButton).some(tellsState);
}

/**
 * Which button of a row is the chosen one. Either only that one is marked, or a text at an end of
 * the row names it, as "Color: Green" does behind the colors.
 */
export function chosenBeside(node: LeanNode, nodes: readonly LeanNode[]): string | undefined {
  if (!isButton(node)) return undefined;
  const group = besides(node, nodes);
  const at = group.findIndex(({ ref }) => ref === node.ref);
  let [first, last] = [at, at];
  while (first > 0 && isButton(group[first - 1]!)) first--;
  while (last < group.length - 1 && isButton(group[last + 1]!)) last++;
  const row = group.slice(first, last + 1);
  if (at < 0 || row.length < 2) return undefined;
  const marked = row.filter(({ flags }) => flags.includes("selected"));
  if (marked.length > 0) return marked.length === 1 ? marked[0]!.label : undefined;
  const texts = [group[first - 1], group[last + 1]].filter((text) => text?.role === "text");
  const named = row.filter(({ label }) =>
    texts.some((text) => label && text?.value && comparable(text.value) === comparable(label))
  );
  return named.length === 1 ? named[0]!.label : undefined;
}

export const isChosen = (node: LeanNode, nodes: readonly LeanNode[]) =>
  node.label !== undefined && chosenBeside(node, nodes) === node.label;
