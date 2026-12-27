/**
 * `\n` and `\t` in the new text of a `replace` are a line break and a tab. Only right before an n or a
 * t, a backslash that is meant as one is written twice: `C:\\new`, but `\d+`.
 */

const CHARACTERS: Record<string, string> = { n: "\n", t: "\t" };

export function withLineBreaks(written: string): string {
  return written.replace(/(\\+)([nt])/g, (_all, slashes: string, letter: string) => {
    const isCharacter = slashes.length % 2 === 1;
    return (
      "\\".repeat(Math.floor(slashes.length / 2)) + (isCharacter ? CHARACTERS[letter] : letter)
    );
  });
}

/** The text as a script writes it. */
export function withoutLineBreaks(text: string): string {
  return text
    .replace(/\\+(?=[nt\n\t])/g, "$&$&")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}
