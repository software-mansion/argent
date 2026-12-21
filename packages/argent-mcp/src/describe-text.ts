import { compactDescribedTree } from "@argent/tools-client";

/**
 * How a `describe` result reaches an agent: the compact tree, led by the notes
 * on the read. Undefined for a result without one (`raw: true`, a TV, an older
 * tool-server), which is shown as it is.
 */
export function describeText(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("compact" in result)) return undefined;
  const {
    compact: _compact,
    description: _tree,
    source: _source,
    hint: _hint,
    ...notes
  } = result as Record<string, unknown>;
  const tree = compactDescribedTree(result);
  if (tree === undefined) return undefined;
  return Object.keys(notes).length === 0 ? tree : `${JSON.stringify(notes)}\n${tree}`;
}
