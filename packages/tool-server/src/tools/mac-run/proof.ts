import { stat } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { chosenBeside } from "./choice";
import type { ItemNow } from "./commands/find";
import { shown } from "./file-names";
import { textFocus, type TextFocus } from "./focus";
import { readNodes, stateOf, wholeValue, type MacApp } from "./screen";
import { arrivalOf, excerpt, wholeOf, type Place } from "./whole-text";

/**
 * What a step saw of its own result, so that a caller needs no `expect` after it. Each one
 * answers with undefined when the result does not show at once, which says nothing against it.
 */

const POLL_MS = 10;
const TOGGLE_WAIT_MS = 100;
const ITEM_WAIT_MS = 60;
const CHOSEN_WAIT_MS = 400;
const SAVE_WAIT_MS = 300;
/** The panel closes first, and an app can take a while to write another format. */
const PANEL_SAVE_WAIT_MS = 1_000;
/** An app can take an action and put the old state back, as when it may not change a setting. */
const HOLD_MS = 100;

async function soon<T>(look: () => Promise<T | undefined>, waitMs: number): Promise<T | undefined> {
  const deadline = Date.now() + waitMs;
  let seen = await look();
  while (seen === undefined && Date.now() < deadline) {
    await sleep(POLL_MS);
    seen = await look();
  }
  return seen;
}

/** The same, and only when it still shows some time later. */
async function lasting(
  look: () => Promise<string | undefined>,
  waitMs: number
): Promise<string | undefined> {
  const seen = await soon(look, waitMs);
  if (seen === undefined) return undefined;
  await sleep(HOLD_MS);
  return (await look()) === seen ? seen : undefined;
}

const nameOf = (node: LeanNode) => JSON.stringify(node.label ?? node.role);

/** The value of a checkbox, a switch, or a radio button after a click, undefined when that changes none. */
export function wantedToggle(before: LeanNode): "0" | "1" | undefined {
  const isRadio = before.axRole === "AXRadioButton";
  if (!isRadio && before.axRole !== "AXCheckBox" && before.role !== "switch") return undefined;
  const wasOn = before.flags.includes("checked") || before.value === "1";
  if (isRadio && wasOn) return undefined;
  return wasOn ? "0" : "1";
}

export const toggleText = (node: LeanNode, value: string) =>
  `${nameOf(node)} is ${value === "1" ? "on" : "off"} now`;

export const choiceText = (popup: LeanNode, choice: string) =>
  `${nameOf(popup)} shows ${JSON.stringify(choice)} now`;

/** A checkbox, a switch, or a radio button that shows another state than before the click. */
export async function toggleProof(app: MacApp, before: LeanNode): Promise<string | undefined> {
  const wanted = wantedToggle(before);
  if (wanted === undefined) return undefined;
  const look = async () => ((await wholeValue(app, before)) === wanted ? wanted : undefined);
  const now = await lasting(look, TOGGLE_WAIT_MS);
  return now && toggleText(before, now);
}

/** Which button of its row is chosen in this read of the window. */
export function chosenIn(nodes: LeanNode[], before: LeanNode): string | undefined {
  const isKept = before.handle !== undefined;
  let button: LeanNode | undefined;
  walkLean(nodes, (node) => {
    if (isKept && node.handle === before.handle && node.label === before.label) button = node;
  });
  return button && chosenBeside(button, nodes);
}

export const chosenText = (label: string) => `${JSON.stringify(label)} is selected now`;

/** A button of a row that is the chosen one now, and another one was before the click. */
export async function chosenProof(
  app: MacApp,
  { node, nodes }: { node: LeanNode; nodes: LeanNode[] }
): Promise<string | undefined> {
  const { label } = node;
  const before = chosenBeside(node, nodes);
  if (!label || before === undefined || before === label) return undefined;
  const look = async () => (chosenIn(await readNodes(app), node) === label ? label : undefined);
  return (await lasting(look, CHOSEN_WAIT_MS)) && chosenText(label);
}

/** A popup that keeps the value that was chosen in it. */
export async function choiceProof(
  app: MacApp,
  popup: LeanNode,
  choice: string
): Promise<string | undefined> {
  const look = async () => ((await wholeValue(app, popup)) === choice ? choice : undefined);
  return (await lasting(look, 0)) && choiceText(popup, choice);
}

/** A menu item that has another mark than before it was chosen. One with another title can be another item. */
export async function itemProof(
  before: ItemNow,
  read: () => Promise<ItemNow | null | undefined>
): Promise<string | undefined> {
  const look = async () => {
    const now = await read();
    if (!now || now.title !== before.title || now.marked === before.marked) return undefined;
    return `"${now.title}" is ${now.marked ? "on" : "off"} now`;
  };
  return lasting(look, ITEM_WAIT_MS);
}

export interface Typed {
  text: string;
  /** The step itself went behind the text of the field. */
  atEnd: boolean;
  /** The other text of the field is a secret. */
  isHidden?: boolean;
  before: TextFocus | undefined;
  now: TextFocus;
  /** The field that took the text, as the proof calls it. Without one, only a document proves the text. */
  field?: string;
  /** What is typed here can still be sent, so even a text area is a field. */
  isMessage: boolean;
}

/** What stood where the text is now, or ahead of it in a field. */
function besideText(
  { before, isHidden }: Typed,
  { start, replaced }: Place,
  isDocument: boolean
): string {
  if (isHidden || !before) return "";
  if (replaced) return ` in place of ${excerpt(replaced)}`;
  const ahead = isDocument ? "" : (wholeOf(before) ?? "").slice(0, start);
  return ahead.trim() ? ` after ${excerpt(ahead, ahead.length)}` : "";
}

/**
 * The document or field that holds the text at the place it was typed at, and all else as before. In
 * a field that is all it says: the text is still to be sent or saved. `holds` is whether it has to
 * hold the text some time later too.
 */
export async function textProof(
  app: MacApp,
  typing: Typed,
  holds: boolean
): Promise<string | undefined> {
  const { text, atEnd, before, now, field, isMessage } = typing;
  const typed = text.trim();
  const isDocument = now.role === "AXTextArea" && !isMessage;
  if (typed.length === 0 || (!isDocument && (!field || text.includes("\n")))) return undefined;
  if (!before) return undefined;
  const arrival = arrivalOf({ typed: text, before, now, atEnd });
  if (arrival.kind !== "right") return undefined;
  if (holds) {
    await sleep(HOLD_MS);
    const later = await textFocus(app, { whole: true });
    if (arrivalOf({ typed: text, before, now: later, atEnd }).kind !== "right") return undefined;
  }
  if (typing.isHidden) return isDocument ? undefined : `${field} holds the text`;
  const held = `holds ${JSON.stringify(typed)}${besideText(typing, arrival.place, isDocument)}`;
  if (!isDocument) return `${field} ${held}`;
  const { title } = await stateOf(app);
  return `the document in the window "${title ?? app.name}" ${held}`;
}

/** The name of the file, when it was written since then. */
export async function savedFile(document: string, sentAt: number): Promise<string | undefined> {
  if (!document.startsWith("file:")) return undefined;
  const file = fileURLToPath(document);
  const written = await stat(file).catch(() => undefined);
  return written?.isFile() && written.mtimeMs >= sentAt ? basename(file) : undefined;
}

/** The file of the document, written since the save was asked for. */
export async function saveProof(document: string, sentAt: number): Promise<string | undefined> {
  const name = await soon(() => savedFile(document, sentAt), SAVE_WAIT_MS);
  return name && `the file "${name}" is saved`;
}

/** The step that ends a save panel, which held this name for the file. */
export interface PanelSave {
  name: string;
  sentAt: number;
}

const isNamed = (file: string, name: string) =>
  file === name || file.slice(0, -extname(file).length) === name;

/** The file that the panel wrote, by the document that the app has in front afterwards. */
export async function savedByPanel(
  app: MacApp,
  { name, sentAt }: PanelSave
): Promise<string | undefined> {
  const { document } = await stateOf(app);
  const file = document && (await savedFile(document, sentAt));
  if (!document || !file || !isNamed(file, name)) return undefined;
  return `the file "${file}" is saved in ${shown(dirname(fileURLToPath(document)))}`;
}

/** An alert asks first, as before a file is replaced, so there is nothing to wait for. */
export async function panelProof(app: MacApp, save: PanelSave): Promise<string | undefined> {
  const look = async () => ((await stateOf(app)).alert ? "" : savedByPanel(app, save));
  return (await soon(look, PANEL_SAVE_WAIT_MS)) || undefined;
}

/** The app that is in front with a window. */
export async function openProof(app: MacApp): Promise<string | undefined> {
  const { otherInFront, title } = await stateOf(app);
  return title && !otherInFront ? `${app.name} is in front with the window "${title}"` : undefined;
}

/** A title without the "Edited" that an app adds once its document changed. */
export const documentName = (title: string) => title.split(" \u2014 ")[0];

/** Another window in front than before the command. */
export async function windowProof(app: MacApp, before: string): Promise<string | undefined> {
  const { title } = await stateOf(app);
  return title && documentName(title) !== documentName(before)
    ? `the window "${title}" is in front now`
    : undefined;
}

/** The proof, unless an alert is open: it can still take the result back, or ask before there is one. */
export async function undisturbed(
  app: MacApp,
  proof: string | undefined
): Promise<string | undefined> {
  if (proof === undefined) return undefined;
  const { alert, otherInFront } = await stateOf(app);
  return alert === null && !otherInFront ? proof : undefined;
}
