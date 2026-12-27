/** The texts of a lean element: icon glyphs out, repeated pieces out, identifiers readable. */

export const PIECE_SEPARATOR = " | ";

/** Icon fonts draw their glyphs from the private use areas; U+F8FF is the Apple logo, a character. */
const ICON_GLYPHS = /[\uE000-\uF8FE\u{F0000}-\u{10FFFD}]/gu;

/** A text without icon glyphs and outer spaces, or undefined when nothing is left. */
export function readableText(text: string | undefined): string | undefined {
  return text?.replace(ICON_GLYPHS, "").trim() || undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `text` without one whole-word `piece`, or undefined when it holds none. */
function withoutPiece(text: string, piece: string): string | undefined {
  const whole = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(piece)}(?![\\p{L}\\p{N}])`, "u");
  return whole.test(text) ? text.replace(whole, " ") : undefined;
}

/**
 * One label from an element's own label and the texts inside it. A piece that
 * the own label already says is left out, each place in it counted once: "Top
 * 10" with the texts "Top 10" and "10" keeps the count.
 */
export function joinedLabel(
  own: string | undefined,
  pieces: readonly (string | undefined)[]
): string | undefined {
  const kept: string[] = own ? [own] : [];
  let unsaid = own ?? "";
  for (const piece of pieces) {
    if (!piece || kept.includes(piece)) {
      unsaid = (piece && withoutPiece(unsaid, piece)) ?? unsaid;
      continue;
    }
    const rest = withoutPiece(unsaid, piece);
    if (rest === undefined) kept.push(piece);
    else unsaid = rest;
  }
  return kept.join(PIECE_SEPARATOR) || undefined;
}

const GENERATED_IDENTIFIER = /^_?NS:|[0-9a-f]{8}|^\W*\d+\W*$/i;

/**
 * An app's identifier as words: "PinnedItemSection" is "Pinned Item Section",
 * and "share-button" on a button is "share". Undefined for a generated one.
 */
export function wordsOfIdentifier(
  identifier: string | undefined,
  role: string
): string | undefined {
  if (!identifier || GENERATED_IDENTIFIER.test(identifier)) return undefined;
  const words = identifier
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .flatMap((word) => word.split(" "))
    .filter(Boolean);
  if (words.length > 1 && words.at(-1)!.toLowerCase() === role) words.pop();
  return words.join(" ") || undefined;
}

const SHORTCUT_NAME = /^((control|command|shift|option|ctrl|cmd|alt|meta)\+)+\S+$/i;

/** Whether a label spells a key chord, whose key caps then repeat it. */
export function isShortcutName(label: string | undefined): boolean {
  return label !== undefined && SHORTCUT_NAME.test(label);
}

/** What Monaco editors show in place of their text until the app sees a screen reader. */
const HIDDEN_EDITOR_TEXT = /^The editor is not accessible at this time\b/;

export function editorLabel(label: string | undefined): string | undefined {
  return label && HIDDEN_EDITOR_TEXT.test(label) ? "editor, text not readable" : label;
}
