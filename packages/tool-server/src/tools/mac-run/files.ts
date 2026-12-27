import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import {
  copyFile,
  createFolder,
  moveFile,
  readFiles,
  tagFile,
  trashFiles,
  type MacFile,
} from "../../utils/macos-files";
import { NeedsConsent, type Risk } from "./consent";
import type { DirectResult } from "./direct";
import {
  fileNamed,
  folderInFront,
  folderNamed,
  inFinder,
  listed,
  quoted,
  renamed,
  requireFolderName,
  shown,
  type NameContext,
} from "./file-names";
import { UNSURE_PLACE } from "./file-place";
import { SELECTED, type FilesRequest } from "./files-line";

/** Changes files and folders without Finder. Each change keeps its way back. */

interface Change {
  /** Missing for what the step has made. */
  before?: MacFile;
  after: MacFile;
}

interface FilesContext extends NameContext {
  agreed?: Risk;
  signal?: AbortSignal;
  selectedPaths: () => Promise<string[]>;
}

const nameOf = (file: MacFile) => path.basename(file.path);
const pathIn = (folder: MacFile, name: string) => path.join(folder.path, name);

const namesOf = (files: readonly MacFile[]) => listed(files.map((file) => quoted(nameOf(file))));
const areOrIs = (files: readonly MacFile[]) => (files.length === 1 ? "is" : "are");

// ── The way back ─────────────────────────────────────────────────────────────

const wasMoved = ({ before, after }: Change) => before?.path !== after.path;

async function requireWayBack(changes: readonly Change[]): Promise<void> {
  const now = await readFiles(changes.map(({ after }) => after.path));
  for (const [index, { after }] of changes.entries()) {
    if (now[index]?.id !== after.id)
      throw new Error(`${quoted(nameOf(after))} is not there anymore`);
    if (!isDeepStrictEqual(now[index], after))
      throw new Error(`${quoted(nameOf(after))} has changed since`);
  }
  const old = changes.filter(({ before }) => before).filter(wasMoved);
  const taken = (await readFiles(old.map(({ before }) => before!.path))).find(
    (file, index) => file && file.id !== old[index]!.after.id
  );
  if (taken) throw new Error(`there is another ${quoted(nameOf(taken))} at the old place`);
}

async function trashAgain(file: MacFile): Promise<void> {
  const { lost } = await trash([file]);
  if (lost.length > 0) throw new Error(lostText(lost));
}

async function takeBackOne({ before, after }: Change): Promise<void> {
  if (!before) await trashAgain(after);
  else if (before.path !== after.path) await moveFile(after, before.path);
  else await tagFile(after, { tags: before.tags });
}

async function takeBack(changes: readonly Change[]): Promise<void> {
  await requireWayBack(changes);
  for (const change of changes.toReversed()) await takeBackOne(change);
}

/** All of them, or none. */
async function changeEach(
  files: readonly MacFile[],
  change: (file: MacFile) => Promise<Change>
): Promise<Change[]> {
  const done: Change[] = [];
  try {
    for (const file of files) done.push(await change(file));
    return done;
  } catch (err) {
    await requireTakenBack(done, err as Error);
    if (files.length === 1) throw err;
    throw new Error(`${(err as Error).message.replace(/\.$/, "")}, so nothing was changed`, {
      cause: err,
    });
  }
}

async function requireTakenBack(done: readonly Change[], { message }: Error): Promise<void> {
  await takeBack(done).catch((err: Error) => {
    const left = namesOf(done.map(({ after }) => after));
    throw new Error(
      `${message}. ${left} changed before that and can't be taken back: ${err.message}`
    );
  });
}

interface Trashed {
  changes: Change[];
  /** Left their folder, and macOS doesn't tell where they are. */
  lost: MacFile[];
}

async function trash(files: readonly MacFile[]): Promise<Trashed> {
  const now = await trashFiles(files);
  const changes = files.flatMap((before, index) =>
    now[index] ? [{ before, after: now[index] }] : []
  );
  const missing = files.filter((_, index) => !now[index]);
  const there = await readFiles(missing.map((file) => file.path));
  const stayed = missing.filter(({ id }, index) => there[index]?.id === id);
  const lost = missing.filter((file) => !stayed.includes(file));
  if (stayed.length === 0) return { changes, lost };
  const err = new Error(`${namesOf(stayed)} did not go to the Trash`);
  await requireTakenBack(changes, err);
  const rest = lost.length > 0 ? `. ${lostText(lost)}` : ", so nothing was changed";
  throw new Error(`${err.message}${rest}`);
}

const lostText = (files: readonly MacFile[]) =>
  `${namesOf(files)} left the folder, and ${UNSURE_PLACE}`;

// ── What a step tells ────────────────────────────────────────────────────────

/** What shows in the place of each file later says nothing when a later step has moved it on. */
async function stillHolds(changes: readonly Change[]): Promise<boolean | undefined> {
  const now = await readFiles(changes.map(({ after }) => after.path));
  const holds = changes.every(
    ({ after }, index) =>
      now[index]?.id === after.id && isDeepStrictEqual(now[index].tags, after.tags)
  );
  if (holds) return true;
  const old = await readFiles(changes.map(({ before, after }) => (before ?? after).path));
  const isBack = changes.some(
    ({ before }, index) => before && isDeepStrictEqual(old[index], before)
  );
  return isBack ? false : undefined;
}

interface Told {
  proof: string;
  /** How an undo names the change, and what it says after it. */
  what: string;
  undone: string;
}

function resultOf(changes: readonly Change[], { proof, what, undone }: Told): DirectResult {
  const look = async () => {
    const holds = await stillHolds(changes);
    if (holds === undefined) return undefined;
    return { holds, text: holds ? proof : undone };
  };
  return {
    proof,
    outcome: { look, isQuick: true },
    change: { text: what, takeBack: () => takeBack(changes).then(() => undone) },
  };
}

function withoutWayBack(what: string, note: string): DirectResult {
  const takeBack = async () => {
    throw new Error(note);
  };
  return { note, change: { text: what, takeBack } };
}

// ── The questions ────────────────────────────────────────────────────────────

function requireYes(risk: Risk, { agreed }: FilesContext): void {
  if (!isDeepStrictEqual(risk, agreed)) throw new NeedsConsent(risk);
}

/** Others see a change there, so it goes on only after a yes. */
function requireYesToShared(files: readonly MacFile[], context: FilesContext): void {
  const shared = files.filter(({ isShared }) => isShared).map((file) => shown(file.path));
  if (shared.length > 0) requireYes({ kind: "share", what: listed(shared), on: shared }, context);
}

function requireOneFolder(files: readonly MacFile[]): void {
  if (files.filter(({ isFolder, isPackage }) => isFolder && !isPackage).length > 1) {
    throw inFinder("only one folder at a time can go this way");
  }
}

// ── The steps ────────────────────────────────────────────────────────────────

async function folder(request: FilesRequest, context: FilesContext): Promise<DirectResult> {
  const [written = ""] = request.names;
  const isPath = /^(?:~|\/)/.test(written);
  const name = requireFolderName(isPath ? path.basename(written) : written);
  const place = request.in ?? (isPath ? path.dirname(written) : undefined);
  const into =
    place === undefined ? await folderInFront(context) : await folderNamed(place, context);
  requireYesToShared([into], context);
  const after = await createFolder(pathIn(into, name));
  return resultOf([{ after }], {
    proof: `the folder ${quoted(name)} is in ${shown(into.path)}`,
    what: `the new folder ${quoted(name)}`,
    undone: `the new folder ${quoted(name)} is in the Trash`,
  });
}

async function rename(file: MacFile, to: string, context: FilesContext): Promise<DirectResult> {
  const name = renamed(file, to);
  if (name === nameOf(file)) return { note: `it is called ${quoted(name)} already` };
  requireYesToShared([file, await parentOf(file)], context);
  const after = await moveFile(file, path.join(path.dirname(file.path), name));
  return resultOf([{ before: file, after }], {
    proof: `${quoted(nameOf(file))} is called ${quoted(name)} now`,
    what: `the new name of ${quoted(nameOf(file))}`,
    undone: `${quoted(name)} is called ${quoted(nameOf(file))} again`,
  });
}

async function parentOf(file: MacFile): Promise<MacFile> {
  const [parent] = await readFiles([path.dirname(file.path)]);
  if (!parent) throw new Error(`${quoted(nameOf(file))} is not there anymore`);
  return parent;
}

async function move(
  files: readonly MacFile[],
  into: MacFile,
  context: FilesContext
): Promise<DirectResult> {
  const there = files.filter((file) => path.dirname(file.path) === into.path);
  if (there.length > 0)
    return {
      note: `${namesOf(there)} ${areOrIs(there)} in ${shown(into.path)} already, so nothing was moved`,
    };
  if (files.some(({ isInCloud }) => isInCloud !== into.isInCloud)) {
    throw inFinder("it would go into iCloud or out of it");
  }
  requireYesToShared([...files, ...(await Promise.all(files.map(parentOf))), into], context);
  const changes = await changeEach(files, async (before) => ({
    before,
    after: await moveFile(before, pathIn(into, nameOf(before))),
  }));
  return resultOf(changes, {
    proof: `${namesOf(files)} ${areOrIs(files)} in ${shown(into.path)} now`,
    what: `the move of ${namesOf(files)}`,
    undone: `${namesOf(files)} ${areOrIs(files)} back in ${listed([...new Set(files.map((file) => shown(path.dirname(file.path))))])}`,
  });
}

const MOST_COPIES = 50;

/** As Finder names it in English: "a copy.txt", then "a copy 2.txt". */
async function freeCopyPlace(file: MacFile): Promise<string> {
  const { dir, name, ext } = path.parse(file.path);
  const extension =
    file.isFolder && !file.isPackage ? path.basename(file.path).slice(name.length) : ext;
  const places = Array.from({ length: MOST_COPIES }, (_, index) =>
    path.join(dir, `${name} copy${index === 0 ? "" : ` ${index + 1}`}${extension}`)
  );
  const taken = await readFiles(places);
  const free = places.find((_, index) => !taken[index]);
  if (!free) throw new Error(`there are ${MOST_COPIES} copies of ${quoted(nameOf(file))} already`);
  return free;
}

async function copy(
  files: readonly MacFile[],
  into: MacFile | undefined,
  context: FilesContext
): Promise<DirectResult> {
  const large = files.find(({ holds }) => holds === null);
  if (large)
    throw inFinder(`${quoted(nameOf(large))} holds too much, or files that are only in iCloud`);
  requireYesToShared(into ? [into] : await Promise.all(files.map(parentOf)), context);
  const changes = await changeEach(files, async (file) => {
    const place = into ? pathIn(into, nameOf(file)) : await freeCopyPlace(file);
    return { after: await copyFile(file, place) };
  });
  const copies = changes.map(({ after }) => after);
  const where = shown(path.dirname(copies[0]!.path));
  return resultOf(changes, {
    proof: into
      ? `a copy of ${namesOf(files)} is in ${where}`
      : `${namesOf(copies)} ${areOrIs(copies)} in ${where}`,
    what: `the copy of ${namesOf(files)}`,
    undone: `the copy of ${namesOf(files)} is in the Trash`,
  });
}

async function tag(
  files: readonly MacFile[],
  request: FilesRequest,
  context: FilesContext
): Promise<DirectResult> {
  requireYesToShared(files, context);
  const change =
    request.with === undefined ? { without: request.without! } : { with: request.with };
  const changes = await changeEach(files, async (before) => ({
    before,
    after: await tagFile(before, change),
  }));
  const color = quoted(request.with ?? request.without!);
  const has = files.length === 1 ? "has" : "have";
  const names = namesOf(files);
  const isAsBefore = changes.every(({ before, after }) =>
    isDeepStrictEqual(before!.tags, after.tags)
  );
  if (isAsBefore) {
    return { note: `${names} ${has} ${request.with ? "the" : "no"} tag ${color} already` };
  }
  return resultOf(changes, {
    proof: request.with
      ? `${names} ${has} the tag ${color} now`
      : `${names} ${has} no tag ${color} now`,
    what: request.with
      ? `the tag ${color} on ${names}`
      : `the removal of the tag ${color} from ${names}`,
    undone: `${names} ${has} the same tags as before`,
  });
}

async function toTrash(files: readonly MacFile[], context: FilesContext): Promise<DirectResult> {
  const names = files.map(nameOf);
  if (files.some(({ isShared }) => isShared)) throw inFinder("others see it too");
  requireYes({ kind: "delete", what: `${listed(names)} to the Trash`, on: names }, context);
  context.signal?.throwIfAborted();
  const { changes, lost } = await trash(files);
  const what = `the move of ${namesOf(files)} to the Trash`;
  if (lost.length > 0) return withoutWayBack(what, lostText(lost));
  return resultOf(changes, {
    proof: `${namesOf(files)} ${areOrIs(files)} in the Trash`,
    what,
    undone: `${namesOf(files)} ${areOrIs(files)} back from the Trash`,
  });
}

async function withSelected(names: readonly string[], context: FilesContext): Promise<string[]> {
  const named = names.map(async (name) => (name === SELECTED ? context.selectedPaths() : [name]));
  return (await Promise.all(named)).flat();
}

export async function runFiles(
  request: FilesRequest,
  context: FilesContext
): Promise<DirectResult> {
  if (request.act === "folder") return folder(request, context);
  const names = await withSelected(request.names, context);
  if (request.act === "rename" && names.length > 1) throw new Error("only one can be renamed");
  const files = await Promise.all(names.map((name) => fileNamed(name, context)));
  if (new Set(files.map(({ id }) => id)).size < files.length)
    throw new Error("a file is named twice");
  requireOneFolder(files);
  context.signal?.throwIfAborted();
  const into =
    request.to === undefined || request.act === "rename"
      ? undefined
      : await folderNamed(request.to, context);
  switch (request.act) {
    case "rename":
      return rename(files[0]!, request.to!, context);
    case "move":
      return move(files, into!, context);
    case "copy":
      return copy(files, into, context);
    case "tag":
      return tag(files, request, context);
    case "trash":
      return toTrash(files, context);
  }
}
