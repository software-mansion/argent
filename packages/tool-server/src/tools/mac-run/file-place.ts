import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { MacosAppApi } from "../../blueprints/macos-app";
import {
  fileIds,
  filePaths,
  finderFolder,
  isCalled,
  selectedNow,
  selectedPaths,
} from "../../utils/macos-files";
import { namesOf } from "./file-names";
import { FINDER, textFocus } from "./focus";
import { alertSince, alertText } from "./guard";
import type { AppState, MacApp } from "./screen";

/**
 * Where the files are that a step in Finder moves, copies, or deletes. The disk tells it by the
 * number of each file, which stays the same wherever the file goes.
 */

const POLL_MS = 15;
const MOVE_WAIT_MS = 1_000;

export const UNSURE_PLACE = "nothing tells where the files are now";

interface FollowedFile {
  id: string;
  from: string;
}

/** Undefined for one that can't be found on the disk. */
async function followed(paths: readonly string[]): Promise<FollowedFile[] | undefined> {
  if (paths.length === 0) return undefined;
  const ids = await fileIds(paths);
  const files = paths.map((from, at) => ({ id: ids[at] ?? "", from }));
  return files.every(({ id }) => id !== "") ? files : undefined;
}

/** Undefined when more can be selected than Finder shows, and nothing has counted them. */
async function allSelected({ api, selection, fileCount }: MacApp): Promise<string[] | undefined> {
  const { paths, isComplete } = await selectedPaths(api);
  if (isComplete) return paths;
  const count = fileCount ?? (await selectedNow(api, selection?.only))?.count;
  return paths.length === count ? paths : undefined;
}

async function followSelected(app: MacApp): Promise<FollowedFile[] | undefined> {
  return allSelected(app)
    .then((paths) => paths && followed(paths))
    .catch(() => undefined);
}

/** The files that go along when the one with the name is dragged. */
async function followDragged(app: MacApp, name: string): Promise<FollowedFile[] | undefined> {
  const { paths } = await selectedPaths(app.api).catch(() => ({ paths: [] }));
  if (paths.some((place) => isCalled(path.basename(place), name))) return followSelected(app);
  const folder = await finderFolder(app.api);
  return folder === null ? undefined : followed([path.join(folder, name)]);
}

const isInTrash = (place: string) => /\/\.Trash(?:es\/\d+)?\//.test(place);
const nameList = (places: readonly string[]) => namesOf(places.map((each) => path.basename(each)));

function placeText(places: readonly string[]): string {
  const folders = new Set(places.map((place) => path.dirname(place)));
  if (places.every(isInTrash)) return "the Trash";
  return folders.size === 1
    ? `the folder "${path.basename([...folders][0]!)}"`
    : "their new places";
}

const areOrIs = (files: readonly unknown[]) => (files.length === 1 ? "is" : "are");

interface Look {
  app: MacApp;
  /** The app ahead of the step. */
  before?: AppState;
  signal?: AbortSignal;
}

/** Looks until it answers, or the time is up. An alert that opens meanwhile is the answer of Finder. */
async function lookFor<T>(
  look: () => Promise<T | undefined>,
  { app, before, signal }: Look
): Promise<T | undefined> {
  const deadline = Date.now() + MOVE_WAIT_MS;
  let seen = await look();
  while (seen === undefined && Date.now() < deadline) {
    signal?.throwIfAborted();
    const alert = await alertSince(before, app);
    if (alert) throw new Error(alertText(alert));
    await sleep(POLL_MS);
    seen = await look();
  }
  return seen;
}

/** Where every file is after it has left its place. Undefined while one is still there or nowhere. */
async function newPlaces(files: readonly FollowedFile[]): Promise<string[] | undefined> {
  const now = await filePaths(files.map(({ id }) => id));
  const hasMoved = files.every(({ from }, at) => now[at] !== null && now[at] !== from);
  return hasMoved ? (now as string[]) : undefined;
}

const movedText = (files: readonly FollowedFile[], places: readonly string[]) =>
  `${nameList(files.map(({ from }) => from))} ${areOrIs(files)} in ${placeText(places)} now`;

/** Where the copies are in the folder that Finder shows, while the files themselves have stayed. */
async function copyPlaces(
  files: readonly FollowedFile[],
  finder: MacosAppApi
): Promise<string[] | undefined> {
  const folder = await finderFolder(finder);
  if (folder === null) return undefined;
  const places = files.map(({ from }) => path.join(folder, path.basename(from)));
  const [copies, stayed] = await Promise.all([
    fileIds(places),
    fileIds(files.map(({ from }) => from)),
  ]);
  const isCopied = ({ id }: FollowedFile, at: number) =>
    stayed[at] === id && typeof copies[at] === "string" && copies[at] !== id;
  return files.every(isCopied) ? places : undefined;
}

/** Tells where the files are after the step, undefined when nothing does. */
export type PlaceCheck = (look: Look) => Promise<string | undefined>;

const moveCheck =
  (files: readonly FollowedFile[]): PlaceCheck =>
  async (look) => {
    const places = await lookFor(() => newPlaces(files), look);
    return places && movedText(files, places);
  };

const copyCheck =
  (files: readonly FollowedFile[]): PlaceCheck =>
  async (look) => {
    const places = await lookFor(() => copyPlaces(files, look.app.api), look);
    if (!places) return undefined;
    const what = files.length === 1 ? "a copy of" : "copies of";
    return `${what} ${nameList(places)} ${areOrIs(files)} in ${placeText(places)} now`;
  };

const isUnsure: PlaceCheck = async () => undefined;

/** The files that the last command+c in Finder has copied. The clipboard outlives a script. */
let copiedFiles: FollowedFile[] | undefined;

const COPY = /^(?:command|cmd)\+c$/i;
const PASTE = /^(?:command|cmd)\+v$/i;
const MOVE_HERE = /^(?:(?:option|alt)\+(?:command|cmd)|(?:command|cmd)\+(?:option|alt))\+v$/i;
const TO_TRASH = /^(?:command|cmd)\+(?:delete|backspace)$/i;

/** How to tell where the files are after the keys, undefined for keys that move none. */
export async function checkOfKeys(keys: string, app: MacApp): Promise<PlaceCheck | undefined> {
  const isForFiles = [COPY, PASTE, MOVE_HERE, TO_TRASH].some((each) => each.test(keys));
  if (app.api.bundleId !== FINDER || !isForFiles || (await textFocus(app)).takesText) return;
  if (COPY.test(keys)) {
    copiedFiles = await followSelected(app);
    return undefined;
  }
  const files = TO_TRASH.test(keys) ? await followSelected(app) : copiedFiles;
  if (!files) return isUnsure;
  return PASTE.test(keys) ? copyCheck(files) : moveCheck(files);
}

/** The same for a drag. */
export async function checkOfDrag(name: string, app: MacApp): Promise<PlaceCheck | undefined> {
  if (app.api.bundleId !== FINDER) return undefined;
  const files = await followDragged(app, name).catch(() => undefined);
  return files ? moveCheck(files) : isUnsure;
}
