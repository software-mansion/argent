import { access, constants, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isFilled, leanFingerprint, rememberDesktopRead } from "../../utils/macos-desktop-screen";
import { finderFolder } from "../../utils/macos-files";
import {
  isRepeated,
  leanLines,
  walkLean,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import { FINDER } from "./focus";
import { readUntil, stateOf, wholeValue, type MacApp } from "./screen";

/** What a script leaves on the screen, short enough to read at once. */

const MAX_LINES = 90;
/** A screen that an `expect` proved is only a reminder. */
const MAX_PROVEN_LINES = 25;
const MAX_CHARS = 8_000;
const DOCUMENT_CHARS = 5_000;
const ROW_LIMIT = 40;
/** How much of each text shows beside others. */
const TEXT_CHARS = 200;

function onlyDocumentOf(nodes: readonly LeanNode[]): LeanNode | undefined {
  const documents: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (node.role === "textarea") documents.push(node);
  });
  return documents.length === 1 ? documents[0] : undefined;
}

/** A read carries only the start of a long text. */
export async function readWholeDocument(app: MacApp, nodes: readonly LeanNode[]): Promise<void> {
  const document = onlyDocumentOf(nodes);
  if (!document?.value || document.flags.includes("secure")) return;
  document.value = (await wholeValue(app, document)) ?? document.value;
}

function hasPage(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, ({ axRole }) => {
    if (axRole === "AXWebArea") found = true;
  });
  return found;
}

/** Some apps show an empty window for a moment, and some show only a picture for good. */
const FILL = { stillMs: 400, timeoutMs: 3_000 };
const LAZY_FILL_STILL_MS = 1_500;
/** An empty window that is the same after this long shows only a picture. */
const BARE_FOR_GOOD_MS = 1_500;

function isBareForGood(app: MacApp, nodes: readonly LeanNode[]): boolean {
  if (app.lazyTree || app.starting || hasPage(nodes)) return false;
  const shown = leanFingerprint(nodes);
  if (app.bare?.shown !== shown) app.bare = { shown, since: Date.now() };
  return Date.now() - app.bare.since >= BARE_FOR_GOOD_MS;
}

export async function finalNodes(app: MacApp): Promise<LeanNode[]> {
  const isReady = (read: LeanNode[]) =>
    isFilled(read) || (read.length === 0 && !app.starting) || isBareForGood(app, read);
  const stillMs = app.lazyTree ? LAZY_FILL_STILL_MS : FILL.stillMs;
  const fill = { ...FILL, stillMs };
  const { nodes } = await readUntil(app, (read) => isReady(read) || undefined, fill);
  rememberDesktopRead(app.api, nodes);
  await readWholeDocument(app, nodes);
  return nodes;
}

function agoText(sinceMs: number): string {
  const seconds = Math.round(sinceMs / 1000);
  return seconds < 60 ? `${seconds} s ago` : "earlier";
}

function shortPath(file: string): string {
  const home = os.homedir();
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

/** The folder that Finder shows, or the one that the document of the window lies in. */
export async function folderShown(app: MacApp | undefined): Promise<string | undefined> {
  if (!app) return undefined;
  if (app.api.bundleId === FINDER) {
    return (await finderFolder(app.api).catch(() => null)) ?? undefined;
  }
  const document = (await stateOf(app).catch(() => undefined))?.document;
  if (!document?.startsWith("file:")) return undefined;
  return path.dirname(fileURLToPath(document));
}

/** The file that the window shows and when it was written, which proves a save. */
export async function documentText(app: MacApp): Promise<string> {
  const document = (await stateOf(app).catch(() => undefined))?.document;
  if (!document?.startsWith("file:")) return "";
  const file = fileURLToPath(document).replace(/\/$/, "");
  const found = await stat(file).catch(() => undefined);
  if (!found) return "";
  if (!found.isFile()) return ` ${shortPath(file)}`;
  const canWrite = await access(file, constants.W_OK).then(
    () => true,
    () => false
  );
  const written = agoText(Date.now() - found.mtimeMs);
  return ` ${shortPath(file)}, written ${written}${canWrite ? "" : ", locked"}`;
}

/** The name field in a row that already says the name. */
function repeatsRow(node: LeanNode, row: LeanNode): boolean {
  const isName = node.role === "field" && !node.focused && Boolean(node.value);
  return isRepeated(row) && isName && Boolean(row.label?.includes(node.value!));
}

function withoutRepeatedNames(node: LeanNode): LeanNode {
  const children = node.children.filter((child) => !repeatsRow(child, node));
  return { ...node, children: children.map(withoutRepeatedNames) };
}

function linesOf(nodes: readonly LeanNode[], documentLimit = DOCUMENT_CHARS): string[] {
  return leanLines(nodes.map(withoutRepeatedNames), undefined, {
    documentLimit,
    rowLimit: ROW_LIMIT,
    howToReadRows: () => "scroll to them",
  });
}

function capped(lines: readonly string[], maxLines: number): string {
  const shown: string[] = [];
  let chars = 0;
  for (const line of lines) {
    chars += line.length + 1;
    if (shown.length >= maxLines || chars > MAX_CHARS) break;
    shown.push(line);
  }
  const left = lines.length - shown.length;
  return [
    ...shown,
    ...(left > 0 ? [`… ${left} more lines (read or scroll to reach them)`] : []),
  ].join("\n");
}

const SIDEBAR = /\bsidebar\b/i;
const MAX_LEFT_LINES = 45;

/** Controls that say what can be done, and nothing of what was done. */
const COMMAND_ROLES: ReadonlySet<string> = new Set(["button", "radio", "menubutton", "search"]);

function saysNothing(node: LeanNode): boolean {
  if (node.role === "menubar") return true;
  if (node.role === "outline") return SIDEBAR.test(node.label ?? "");
  return COMMAND_ROLES.has(node.role) && !node.focused && node.children.length === 0;
}

function contentOnly(nodes: readonly LeanNode[]): LeanNode[] {
  return nodes
    .filter((node) => !saysNothing(node))
    .map((node) => ({ ...node, children: contentOnly(node.children) }));
}

/** What a window showed when the script went on to another one. */
export function leftScreenText(app: MacApp, nodes: readonly LeanNode[], document: string): string {
  return `${app.name} showed${document}:\n${capped(linesOf(contentOnly(nodes)), MAX_LEFT_LINES)}`;
}

/** The lines around the element that proved the end state. */
function linesAround(lines: readonly string[], proof: string | undefined): string[] {
  const at = lines.findIndex((line) => proof !== undefined && line.split(" ").includes(proof));
  const start = Math.max(0, Math.min(at - MAX_PROVEN_LINES / 2, lines.length - MAX_PROVEN_LINES));
  return lines.slice(Math.floor(start), Math.floor(start) + MAX_PROVEN_LINES);
}

/** The screen at the end: all of it, or the part around what an `expect` proved. */
export function screenText(
  app: MacApp,
  nodes: readonly LeanNode[],
  document: string,
  proven?: { proof?: string }
): string {
  if (nodes.length === 0) return `${app.name} shows no window.`;
  if (proven) {
    const all = linesOf(nodes);
    const isShort = all.length <= MAX_PROVEN_LINES;
    const lines = isShort ? all : linesAround(linesOf(contentOnly(nodes)), proven.proof);
    return `${app.name} shows${document}:\n${lines.join("\n")}`;
  }
  const showsDocument = onlyDocumentOf(nodes) !== undefined;
  const lines = linesOf(nodes, showsDocument ? DOCUMENT_CHARS : TEXT_CHARS);
  return `${app.name} shows${document}:\n${capped(lines, MAX_LINES)}`;
}

const FEW_TEXTS = 4;
const LARGE_IMAGE = 0.2;
const MANY_UNNAMED = 3;
const PICTURE_ROLES: ReadonlySet<string> = new Set(["image", "canvas", "map"]);

function isUnnamedControl(node: LeanNode): boolean {
  return node.actionable && !node.label && !node.value && node.children.length === 0;
}

const VIEW_ROLES: ReadonlySet<string> = new Set(["scroll", "group"]);

/** A text that macOS recognized in a picture. */
function isTextInPicture(node: LeanNode): boolean {
  return node.role === "textarea" && node.flags.includes("disabled");
}

/** A view that holds nothing says nothing of what it shows, as the one of Quick Look does. */
function isPicture(node: LeanNode): boolean {
  if (PICTURE_ROLES.has(node.role)) return true;
  return VIEW_ROLES.has(node.role) && node.children.every(isTextInPicture);
}

/** Whether a picture takes up a good part of the window. */
export function showsPicture(nodes: readonly LeanNode[]): boolean {
  const [window] = nodes;
  const windowArea = window ? window.frame.width * window.frame.height : 1;
  let found = false;
  walkLean(nodes, (node) => {
    const share = (node.frame.width * node.frame.height) / windowArea;
    if (!node.menuPath && isPicture(node) && share > LARGE_IMAGE) found = true;
  });
  return found;
}

/** Whether the elements leave out what a person sees: unnamed controls, a picture, or hardly a text. */
export function needsPicture(nodes: readonly LeanNode[]): boolean {
  let texts = 0;
  let unnamed = 0;
  let showsText = false;
  walkLean(nodes, (node) => {
    if (node.menuPath || node.role === "menubar" || node.axRole === "AXWindow") return;
    if (isUnnamedControl(node)) unnamed++;
    if (node.label || node.value) texts++;
    if (node.role === "textarea" && node.value) showsText = true;
  });
  return (
    nodes.length > 0 &&
    ((texts < FEW_TEXTS && !showsText) || unnamed >= MANY_UNNAMED || showsPicture(nodes))
  );
}
