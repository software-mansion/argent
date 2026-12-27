import { setTimeout as sleep } from "node:timers/promises";
import type { MacosAppApi } from "../blueprints/macos-app";
import { hostRequest } from "./macos-desktop";
import type { Point } from "./pointer-drag";

/** Files and folders of this Mac, which the helper changes without Finder. It never replaces one. */

/** All that is told of a file or a folder: two equal ones mean that nobody has changed it. */
export interface MacFile {
  path: string;
  /** The same as long as it is the same file, whatever its name and place. */
  id: string;
  isFolder: boolean;
  /** A folder that Finder shows as one file. */
  isPackage: boolean;
  size: number;
  modified: string;
  tags: string[];
  /** What a folder holds, or null when that is too much to look at or only in iCloud. */
  holds?: { count: number; size: number; newest: string } | null;
  /** Why it has to be changed in Finder. */
  blocks?: string;
  isInCloud: boolean;
  isShared: boolean;
}

/** The folder that the window of Finder shows, or null when nothing tells which one it is. */
export async function finderFolder(finder: MacosAppApi): Promise<string | null> {
  return (await finder.call<{ path: string | null }>("Files.folder", {})).path;
}

/** The name of the file that Finder shows at the point. */
export async function fileAt(finder: MacosAppApi, { x, y }: Point): Promise<string | undefined> {
  return (await finder.call<{ name: string | null }>("Files.at", { x, y })).name ?? undefined;
}

interface SelectionReply {
  /** Null when no list of files shows. */
  names: string[] | null;
  /** Null when more files can be selected out of view. */
  count: number | null;
  /** How long nobody has used the keyboard or the mouse. */
  idleMs: number;
}

/** The files that a command of Finder is for. Some of many can have no name here. */
export interface SelectedFiles {
  names: string[];
  count: number;
}

/** The file that a click of a step has left as the only selected one, and when. */
export interface OnlyFile {
  name: string;
  since: number;
}

/** Whether a file goes by the name, also by one without its extension. */
export const isCalled = (file: string, name: string) =>
  file === name || file.replace(/\.[^.]+$/, "") === name;

const readSelection = (finder: MacosAppApi) => finder.call<SelectionReply>("Files.selection", {});

/** Finder brings the titles of its File menu up to date at most once a second. */
const TITLES_AGE_MS = 1_050;
const QUOTED = /[“„«"](.*)[”“»"]/u;
const NUMBER = /\d[\d.,\s]*/gu;

/** How many files the titles speak of: “Compress “a.txt””, or “Compress 12 Items”. */
export function countInTitles(titles: readonly string[], names: readonly string[]) {
  const [name] = names;
  if (names.length === 1 && titles.some((title) => QUOTED.exec(title)?.[1] === name)) return 1;
  const numbers = titles
    .filter((title) => !QUOTED.test(title))
    .flatMap((title) => title.match(NUMBER) ?? []);
  const counts = new Set(numbers.map((number) => Number(number.replace(/\D/g, ""))));
  return counts.size === 1 ? [...counts][0] : undefined;
}

/** Undefined when more files can be selected out of view, unless nobody but a step can have done it. */
export async function selectedNow(
  finder: MacosAppApi,
  only?: OnlyFile
): Promise<SelectedFiles | undefined> {
  const askedAt = Date.now();
  const { names, count, idleMs } = await readSelection(finder);
  if (!names) return undefined;
  if (count !== null) return { names, count };
  const isAlone = only && names.length === 1 && isCalled(names[0]!, only.name);
  return isAlone && idleMs >= askedAt - only.since ? { names, count: 1 } : undefined;
}

/** The selected files with their true number, or undefined when Finder doesn't tell it. */
export async function selectedFiles(
  finder: MacosAppApi,
  only?: OnlyFile
): Promise<SelectedFiles | undefined> {
  const now = await selectedNow(finder, only);
  if (now) return now;
  await sleep(TITLES_AGE_MS);
  const { titles } = await finder.call<{ titles: string[] }>("Files.menuTitles", {});
  const { names } = await readSelection(finder);
  const count = names ? countInTitles(titles, names) : undefined;
  return names && count !== undefined && count >= names.length ? { names, count } : undefined;
}

/** The same when the file is one of them, and else none. */
export async function selectedWith(
  finder: MacosAppApi,
  file: string,
  only?: OnlyFile
): Promise<SelectedFiles | undefined> {
  const { names } = await readSelection(finder);
  return names && !names.includes(file) ? { names: [], count: 0 } : selectedFiles(finder, only);
}

/** The paths of the selected files. Not complete when more can be selected out of view. */
export async function selectedPaths(
  finder: MacosAppApi
): Promise<{ paths: string[]; isComplete: boolean }> {
  return finder.call("Files.selected", {});
}

/** Leaves of several selected files only the one with the name. */
export async function selectOnly(finder: MacosAppApi, name: string): Promise<void> {
  const { isUnclear } = await finder.call<{ isUnclear: boolean }>("Files.selectOnly", { name });
  if (isUnclear)
    throw new Error(`several files stay selected, so "${name}" can't be clicked alone`);
}

/** The number of each file, by which it is found again wherever it goes, or null when there is none. */
export async function fileIds(paths: readonly string[]): Promise<Array<string | null>> {
  return (await hostRequest<{ ids: Array<string | null> }>("Files.ids", { paths })).ids;
}

/** Where the file with each number is now, or null when it is nowhere. */
export async function filePaths(ids: readonly string[]): Promise<Array<string | null>> {
  return (await hostRequest<{ paths: Array<string | null> }>("Files.paths", { ids })).paths;
}

export type TagChange = { with: string } | { without: string } | { tags: readonly string[] };

export async function readFiles(paths: readonly string[]): Promise<Array<MacFile | null>> {
  return (await hostRequest<{ files: Array<MacFile | null> }>("Files.read", { paths })).files;
}

export async function createFolder(path: string): Promise<MacFile> {
  return (await hostRequest<{ file: MacFile }>("Files.create", { path })).file;
}

export async function moveFile(file: MacFile, to: string): Promise<MacFile> {
  return (await hostRequest<{ file: MacFile }>("Files.move", { file, to })).file;
}

export async function copyFile(file: MacFile, to: string): Promise<MacFile> {
  return (await hostRequest<{ file: MacFile }>("Files.copy", { file, to })).file;
}

export async function tagFile(file: MacFile, change: TagChange): Promise<MacFile> {
  return (await hostRequest<{ file: MacFile }>("Files.tag", { file, ...change })).file;
}

/** Where each one is in the Trash, or null when it did not go there. */
export async function trashFiles(files: readonly MacFile[]): Promise<Array<MacFile | null>> {
  return (await hostRequest<{ files: Array<MacFile | null> }>("Files.trash", { files })).files;
}
