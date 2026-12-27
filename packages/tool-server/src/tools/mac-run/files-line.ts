/**
 * The lines for files and folders: `folder Trips | in Documents`, `rename notes.txt | to ideas`,
 * `move a.txt | and b.txt | to Trips`, `copy a.txt | to Trips`, which without `to` puts the copy
 * beside it, `tag a.txt | with Red`, `tag a.txt | without Red`, and `trash a.txt | and b.txt`.
 * Each name can be a path such as `~/Desktop/notes.txt`, or `selected` for what is selected in Finder.
 */

export const SELECTED = "selected";

export type FilesAct = "folder" | "rename" | "move" | "copy" | "tag" | "trash";

export interface FilesRequest {
  act: FilesAct;
  names: string[];
  in?: string;
  to?: string;
  with?: string;
  without?: string;
}

type Option = "and" | "in" | "to" | "with" | "without";

const OPTIONS: Record<FilesAct, readonly Option[]> = {
  folder: ["in"],
  rename: ["to"],
  move: ["and", "to"],
  copy: ["and", "to"],
  tag: ["and", "with", "without"],
  trash: ["and"],
};

export const FILES_WORDS = Object.keys(OPTIONS);

const isAct = (word: string): word is FilesAct => Object.hasOwn(OPTIONS, word);

const unquoted = (text: string) => /^"(.*)"$/.exec(text.trim())?.[1] ?? text.trim();

function withOption(request: FilesRequest, written: string): FilesRequest {
  const [, name = "", rest = ""] = /^(\S+)\s*(.*)$/.exec(written.trim()) ?? [];
  const option = OPTIONS[request.act].find((each) => each === name);
  if (!option) throw new Error(`"${name}" is no option here`);
  const value = unquoted(rest);
  if (value === "") throw new Error(`"${name}" needs a value`);
  if (option === "and") return { ...request, names: [...request.names, value] };
  if (request[option] !== undefined) throw new Error(`"${name}" is there twice`);
  return { ...request, [option]: value };
}

/** What the line asks for, or undefined when it is another step. */
export function filesRequestOf(line: string): FilesRequest | undefined {
  const [, word = "", rest = ""] = /^(\S+)(?:\s+(.*))?$/s.exec(line.trim()) ?? [];
  if (!isAct(word)) return undefined;
  const [first = "", ...options] = rest.split(/\s+\|\s+/);
  const name = unquoted(first);
  if (name === "" || rest.includes("\n")) throw new Error(`${word} needs a name on one line`);
  const request = options.reduce(withOption, { act: word, names: [name] } as FilesRequest);
  if (["rename", "move"].includes(word) && !request.to) throw new Error(`${word} needs | to`);
  if (word === "tag" && (request.with === undefined) === (request.without === undefined)) {
    throw new Error("tag needs one color: | with Red, or | without Red");
  }
  return request;
}
