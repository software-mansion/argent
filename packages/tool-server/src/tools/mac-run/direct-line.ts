import { AGENDA_WORDS, agendaRequestOf } from "./agenda-line";
import { FILES_WORDS, filesRequestOf } from "./files-line";

const FIRST_WORDS: ReadonlySet<string> = new Set([...AGENDA_WORDS, ...FILES_WORDS]);

/** Whether the line changes something without the window of its app. Throws for one with a mistake. */
export function isDirectLine(line: string): boolean {
  return agendaRequestOf(line) !== undefined || filesRequestOf(line) !== undefined;
}

/** The same for a line whose values are not known yet. */
export const startsDirectLine = (line: string) => FIRST_WORDS.has(line.trim().split(/\s/)[0]!);
