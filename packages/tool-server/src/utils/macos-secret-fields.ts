import type { LeanNode } from "../tools/describe/platforms/macos-desktop-lean";

/** The fields of a screen that hold a secret, also one that a page shows as plain text. */

/** "PIN" only as a whole word, as "Shipping" and "Opinion" hold it too. */
const NAMES_SECRET =
  /passw|passcode|passphrase|has(?:[łl](?:o|a|u|em|om|ami|ach)|e[łl])(?!\p{L})|(?<!\p{L})pin(?!\p{L})/iu;
export const HIDDEN = "[hidden]";

export const hidesText = ({ label, flags }: { label?: string; flags?: readonly string[] }) =>
  flags?.includes("secure") === true || NAMES_SECRET.test(label ?? "");

const TEXT_ROLES: ReadonlySet<string> = new Set(["field", "textarea", "combo", "search"]);

/** Takes the text out of each field for a secret. */
export function hideFields(nodes: readonly LeanNode[]): void {
  for (const node of nodes) {
    if (!TEXT_ROLES.has(node.role) || !hidesText(node)) {
      hideFields(node.children);
      continue;
    }
    node.value &&= HIDDEN;
    node.children = [];
    if (!node.flags.includes("secure")) node.flags.push("secure");
  }
}

/** Whether a field for a secret shows it as plain text, after `hideFields`. */
export const showsSecret = (nodes: readonly LeanNode[]): boolean =>
  nodes.some((node) => node.value === HIDDEN || showsSecret(node.children));
