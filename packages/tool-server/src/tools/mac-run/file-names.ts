import { readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFiles, type MacFile } from "../../utils/macos-files";

/** Finds the files and folders that a line names. In doubt it finds none, and tells what fits. */

export const inFinder = (why: string) => new Error(`${why}: use Finder itself`);

export const quoted = (text: string) => JSON.stringify(text);

const NAMED = 3;

/** The first names, and how many more there are of `count`. */
export function listed(names: readonly string[], count = names.length): string {
  const first = names.slice(0, NAMED);
  if (count > first.length) return `${first.join(", ")} and ${count - first.length} more`;
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The folders that every home has, with their names in English and Polish. */
const HOME_FOLDERS: Record<string, readonly string[]> = {
  Desktop: ["desktop", "biurko"],
  Documents: ["documents", "dokumenty"],
  Downloads: ["downloads", "pobrane"],
  Movies: ["movies", "filmy"],
  Music: ["music", "muzyka"],
  Pictures: ["pictures", "obrazy"],
  Public: ["public", "publiczny"],
  Applications: [],
  Library: [],
};

const CLOUD_DRIVE = path.join("Library", "Mobile Documents", "com~apple~CloudDocs");

const homeFolder = () => realpath(os.homedir());

const isInside = (folder: string, place: string) => place.startsWith(folder + path.sep);

/** Whether a place belongs to the user, and not to macOS or an app. */
function isOwnPlace(place: string, home: string): boolean {
  if (place === home) return true;
  if (!isInside(home, place)) return false;
  const inHome = path.relative(home, place);
  const inCloud = inHome === CLOUD_DRIVE || isInside(CLOUD_DRIVE, inHome);
  const own = inCloud ? path.relative(CLOUD_DRIVE, inHome) : inHome;
  const parts = own.split(path.sep);
  if (parts.some((part) => part.startsWith("."))) return false;
  return inCloud || !["Library", "Applications"].includes(parts[0]!);
}

const isHomeFolder = (place: string, home: string) =>
  place === home ||
  (path.dirname(place) === home && Object.hasOwn(HOME_FOLDERS, path.basename(place)));

/** As the user would write it: `~/Desktop/a.txt`. */
export function shown(place: string, home = os.homedir()): string {
  return place === home || isInside(home, place) ? `~${place.slice(home.length)}` : place;
}

const same = (one: string, other: string) =>
  one.normalize("NFC").toLowerCase() === other.normalize("NFC").toLowerCase();

const MOST_NAMES = 20;
export const namesOf = (names: readonly string[]) =>
  names.slice(0, MOST_NAMES).map(quoted).join(", ");

async function entriesOf(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).filter((name) => !name.startsWith("."));
  } catch (err) {
    throw withoutFolder(folder, err);
  }
}

/** Any other error, such as a refusal of macOS, does not mean that there is none. */
export const isMissing = (err: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

const withoutFolder = (folder: string, err: unknown) =>
  isMissing(err)
    ? new Error(`there is no folder ${shown(folder)}`, { cause: err })
    : inFinder(`macOS gives no access to ${shown(folder)}`);

/** Its full name first. Without the extension only when no full name fits. */
function fitting(name: string, places: readonly string[]): string[] {
  const exact = places.filter((place) => same(path.basename(place), name));
  if (exact.length > 0) return exact;
  return places.filter((place) => same(path.parse(place).name, name));
}

export interface NameContext {
  /** The folder that Finder shows in front, null when Finder doesn't tell. */
  frontFolder?: string | null;
}

const isPath = (name: string) => /^(?:~|\/)/.test(name);

const UNKNOWN_FOLDER =
  "Finder doesn't tell which folder it shows, so nothing was changed: write the path, such as ~/Documents/Taxes";

/** The folders that a name without a path is looked up in. */
async function nearFolders({ frontFolder }: NameContext): Promise<string[]> {
  if (frontFolder === null) throw new Error(UNKNOWN_FOLDER);
  const folders = [frontFolder, path.join(os.homedir(), "Desktop")].filter(
    (each) => each !== undefined
  );
  return [...new Set(await Promise.all(folders.map((folder) => realpath(folder))))];
}

async function placesIn(folder: string): Promise<string[]> {
  return (await entriesOf(folder)).map((name) => path.join(folder, name));
}

function onlyOne(name: string, found: readonly string[], among: readonly string[]): string {
  const [place, another] = found;
  if (place === undefined) {
    const names =
      among.length > 0 ? `, only ${namesOf(among.map((each) => path.basename(each)))}` : "";
    throw new Error(`nothing there is called ${quoted(name)}${names}`);
  }
  if (another === undefined) return place;
  const places = found.map((each) => shown(each)).join(", ");
  throw new Error(`${quoted(name)} fits ${places}, so nothing was changed: use one of these paths`);
}

/** A path that the line writes in full, with the names as they are on the disk. */
async function placeAt(written: string): Promise<string> {
  const full = path.resolve(written.replace(/^~(?=\/|$)/, os.homedir()));
  const home = os.homedir();
  if (full === home || path.dirname(full) === full) return realpath(full);
  const folder = await realpath(path.dirname(full)).catch((err: unknown) => {
    throw withoutFolder(path.dirname(full), err);
  });
  const places = await placesIn(folder);
  return onlyOne(path.basename(full), fitting(path.basename(full), places), places);
}

async function placeOf(name: string, context: NameContext, isForFolder: boolean): Promise<string> {
  if (isPath(name)) return placeAt(name);
  const near = (await Promise.all((await nearFolders(context)).map(placesIn))).flat();
  const ofHome = Object.entries(HOME_FOLDERS).flatMap(([folder, names]) =>
    names.some((each) => same(each, name)) ? [path.join(os.homedir(), folder)] : []
  );
  const homes = isForFolder ? await Promise.all(ofHome.map((folder) => realpath(folder))) : [];
  return onlyOne(name, [...new Set([...fitting(name, near), ...homes])], near);
}

async function readOne(place: string): Promise<MacFile> {
  const [file] = await readFiles([place]);
  if (!file) throw new Error(`${shown(place)} is not there anymore`);
  return file;
}

/** The file or folder that a line may change. */
export async function fileNamed(name: string, context: NameContext): Promise<MacFile> {
  const place = await placeOf(name, context, false);
  const home = await homeFolder();
  if (!isOwnPlace(place, home) || isHomeFolder(place, home)) {
    throw inFinder(`${shown(place)} belongs to macOS or to an app`);
  }
  const file = await readOne(place);
  if (file.blocks)
    throw inFinder(`${quoted(path.basename(place))} can't be changed here, as ${file.blocks}`);
  if (path.extname(place).toLowerCase() === ".app")
    throw inFinder(`${quoted(path.basename(place))} is an app`);
  return file;
}

/** The folder that something goes into. */
export async function folderNamed(name: string, context: NameContext): Promise<MacFile> {
  const place = await placeOf(name, context, true);
  if (!isOwnPlace(place, await homeFolder()))
    throw inFinder(`${shown(place)} belongs to macOS or to an app`);
  const folder = await readOne(place);
  if (!folder.isFolder || folder.isPackage) throw new Error(`${shown(place)} is no folder`);
  if (folder.blocks) throw inFinder(`${shown(place)} can't be used here, as ${folder.blocks}`);
  return folder;
}

/** Where a new folder goes when the line doesn't say. */
export async function folderInFront(context: NameContext): Promise<MacFile> {
  if (context.frontFolder === null) throw new Error(UNKNOWN_FOLDER);
  return folderNamed(context.frontFolder ?? path.join(os.homedir(), "Desktop"), context);
}

const MOST_NAME_BYTES = 255;
const EXTENSION = /^\.[a-z][a-z0-9]*$/i;

export function requireName(name: string): string {
  if (/[/:\n]/.test(name) || name.startsWith("."))
    throw new Error(`${quoted(name)} can't be a name`);
  if (Buffer.byteLength(name) > MOST_NAME_BYTES) throw new Error("the name is too long");
  return name;
}

function extensionOf(name: string): string {
  const extension = path.extname(name);
  return EXTENSION.test(extension) ? extension : "";
}

export function requireFolderName(name: string): string {
  if (extensionOf(requireName(name)) === "") return name;
  throw inFinder(`${quoted(name)} looks like the name of a file`);
}

/** Finder asks before it changes an extension, as that can keep a file from opening. */
export function renamed(file: MacFile, to: string): string {
  const name = path.basename(file.path);
  const extension = file.isFolder && !file.isPackage ? "" : extensionOf(name);
  const given = extensionOf(requireName(to));
  if (same(given, extension)) return to;
  if (given === "") return requireName(`${to}${extension}`);
  throw inFinder(`${quoted(to)} has another extension than ${quoted(name)}`);
}
