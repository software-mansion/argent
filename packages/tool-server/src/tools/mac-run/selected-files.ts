import { fileAt, selectedFiles, selectedWith, type SelectedFiles } from "../../utils/macos-files";
import type { Point } from "../../utils/pointer-drag";
import type { LeanNode } from "../describe/platforms/macos-desktop-lean";
import type { Risk } from "./consent";
import { listed } from "./file-names";
import { FINDER } from "./focus";
import { openMenu, readNodes, type MacApp } from "./screen";

/**
 * A command of Finder acts on all selected files, also on those that no longer show. It deletes only
 * when their number is known, and the question tells it with the names that Finder tells.
 */

const DELETES_FILES =
  /^(?:(?:permanently |immediately )?(?:delete|trash)(?! (?:tag|from ))|move to (?:the )?(?:trash|bin)|usuń(?! z )|skasuj|przenieś do kosza|key )/iu;
const EMPTIES_TRASH = /^(?:empty|opróżnij)(?!\p{L})/iu;
const IS_REPEATED = / \d+ times$/;
const MENU_ITEM_ROLES: ReadonlySet<string> = new Set(["menuitem", "item"]);
/** How far from the click the menu of a right click opens, as a part of the window. */
const MENU_AWAY = 0.02;

const UNTOLD =
  "Finder doesn't tell how many files this would delete, so nothing was deleted: for one file, click it first and then delete it, and for all that the user has selected, run menu View > as List, which keeps them selected, and then delete them, without selecting anything anew";
/** The step can't tell for which files it is, and another selection may not be what the user meant. */
export class SelectionRefused extends Error {}

const NONE = "no file is selected in Finder, so nothing was deleted: click the file first";
const ONCE = "one press deletes all selected files, so nothing was deleted: press the key once";

export type FilesTaken = "menu" | "drag";

const TAKES_ALL: Record<FilesTaken, string> = {
  menu: "this menu would act on all of them: for all of them use the menu bar or a key instead",
  drag: "this drag would take all of them along: for all of them use command+c here and command+option+v in the other folder",
};

/**
 * The files that a drag from the point or the menu of a right click there is for. Several only when a
 * step has selected them. Undefined when nothing tells them all, or when no file is there.
 */
export async function filesTakenAt(
  point: Point,
  by: FilesTaken,
  { api, selection }: MacApp
): Promise<SelectedFiles | undefined> {
  const file = await fileAt(api, point);
  if (file === undefined) return undefined;
  const selected = await selectedWith(api, file, selection?.only);
  if (selected?.count === 0) return { names: [file], count: 1 };
  if (selection?.isSeveral || selected?.count === 1) return selected;
  if (selected)
    throw new Error(
      `${selected.count} files are selected, so ${TAKES_ALL[by]}, and for "${file}" alone click it first`
    );
  throw new Error(
    `more files than "${file}" can be selected, and Finder doesn't tell how many: click "${file}" first`
  );
}

const isNear = (at: number, start: number, size: number) =>
  at > start - MENU_AWAY && at < start + size + MENU_AWAY;

const isInContextMenu = ({ role, menuPath }: LeanNode) => MENU_ITEM_ROLES.has(role) && !menuPath;

/** Undefined for a menu that the user has opened, as it can be for a file that is not selected. */
async function filesOfOpenMenu(
  ref: string | undefined,
  app: MacApp
): Promise<SelectedFiles | undefined> {
  const { fileMenu } = app;
  const menu = openMenu(app.seen ?? (await readNodes(app)));
  if (!fileMenu || !menu?.children.some((item) => item.ref === ref)) return undefined;
  const { x, y, width, height } = menu.frame;
  const isItsMenu = isNear(fileMenu.at.x, x, width) && isNear(fileMenu.at.y, y, height);
  return isItsMenu ? fileMenu.files : undefined;
}

function deleteOf(files: SelectedFiles | undefined, what: (names: string) => string): Risk {
  if (!files) throw new SelectionRefused(UNTOLD);
  const { names, count } = files;
  if (count === 0) throw new Error(NONE);
  if (names.length === count) return { kind: "delete", what: what(listed(names)), on: names };
  const unnamed = { count: count - names.length };
  if (names.length > 0) {
    return { kind: "delete", what: what(listed(names, count)), on: names, unnamed };
  }
  const number = count === 1 ? "one file" : `${count} files`;
  return { kind: "delete", what: `${what(number)}, and nothing tells which`, unnamed };
}

const deletesFiles = ({ kind, what }: Risk, bundleId: string) =>
  bundleId === FINDER && kind === "delete" && DELETES_FILES.test(what);

function ofTrash({ kind, what }: Risk): Risk {
  return { kind, what: `${what}: all files in the Trash, and nothing tells which`, unnamed: {} };
}

const emptiesTrash = ({ kind, what }: Risk, bundleId: string) =>
  bundleId === FINDER && kind === "delete" && EMPTIES_TRASH.test(what);

/** The same risk with the files that it deletes. `pressed` is the item or button for it. */
export async function withFiles(risk: Risk, app: MacApp, pressed?: LeanNode): Promise<Risk> {
  const { api, selection } = app;
  if (risk.on || risk.unnamed) return risk;
  if (emptiesTrash(risk, api.bundleId)) return ofTrash(risk);
  if (!deletesFiles(risk, api.bundleId)) return risk;
  if (IS_REPEATED.test(risk.what)) throw new Error(ONCE);
  const files =
    pressed && isInContextMenu(pressed)
      ? await filesOfOpenMenu(pressed.ref, app)
      : await selectedFiles(api, selection?.only);
  app.fileCount = files?.count;
  return deleteOf(files, (names) => `${risk.what} on ${names}`);
}

/** For a step of a plan whose screen does not show yet. */
export function withFilesAhead(risk: Risk, bundleId: string): Risk {
  if (emptiesTrash(risk, bundleId)) return ofTrash(risk);
  if (!deletesFiles(risk, bundleId)) return risk;
  const what = `${risk.what} on the files selected by then, and nothing tells which`;
  return { kind: risk.kind, what, unnamed: {} };
}

export const deleteByDrag = (files: SelectedFiles | undefined, trash: string) =>
  deleteOf(files, (names) => `${names} to ${trash}`);
