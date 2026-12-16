/** The tool-server joins the notes of one result with a blank line. */
const NOTE_SEPARATOR = "\n\n";

/** Per-call notes repeat with another count or time ("started 12s ago"). */
function sameNote(a: string, b: string): boolean {
  const shape = (note: string) => note.replace(/\d+/g, "#");
  return shape(a) === shape(b);
}

/**
 * The action's note followed by the notes its post-action captures raised
 * that it does not already have. A capture can be the first call to see a
 * change the agent must hear about, such as a WebDriver session the hub replaced.
 */
export function mergeCaptureNotes(
  note: string | undefined,
  captureNotes: readonly string[]
): string | undefined {
  const merged = note ? note.split(NOTE_SEPARATOR) : [];
  for (const part of captureNotes.flatMap((n) => n.split(NOTE_SEPARATOR))) {
    if (!merged.some((seen) => sameNote(seen, part))) merged.push(part);
  }
  return merged.length > 0 ? merged.join(NOTE_SEPARATOR) : undefined;
}
