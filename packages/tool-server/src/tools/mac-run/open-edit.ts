import { actOnMacosElement } from "../../utils/macos-element-target";
import { macosClick, macosPressKeys } from "../../utils/macos-input";
import type { Point } from "../../utils/pointer-drag";
import { focusedLean, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { eventFormIn, isPartOf } from "./event-form";
import { isField } from "./find";
import { FINDER, textFocus, type TextFocus } from "./focus";
import { alertText } from "./guard";
import {
  readNodes,
  readUntil,
  sheetIn,
  stateOf,
  showWholeWindow,
  takeShot,
  type Entry,
  type MacApp,
} from "./screen";
import { isStored, itemsOf } from "./stored-entry";

/** Finds an edit that a script leaves open: the window shows its text, and the app has not saved it. */

/** The text that a script typed last. */
export interface TypedText {
  bundleId: string;
  /** The helper's number for the element that took it. */
  element?: number | null;
  /** Return went out after it. */
  returned: boolean;
  /** A click went elsewhere after it, so a form that is open now is another one. */
  left?: boolean;
  entry?: Entry;
  /** The number of the form's field that had the entry when a click left it. */
  form?: number;
  /** A command went out after it, which can have opened a sheet of its own. */
  commanded: boolean;
}

export type OpenEdit =
  /** `kept` is what a form held when it closed, and `stored` tells that the app still shows it. */
  | { finished: true; field: string; kept?: string; stored?: boolean }
  /** What is still open, and how to finish it. */
  | {
      finished: false;
      reason: string;
      needsPicture?: boolean;
      /** The field in focus still has the entry that Return was to end. */
      holdsEntry?: boolean;
      /** What shows for as long as the form is open: its field, or the sheet. */
      form?: LeanNode;
    };

const LISTS: ReadonlySet<string> = new Set(["outline", "table", "list", "browser"]);
const PANES: ReadonlySet<string> = new Set(["popover", "sheet", "dialog"]);
const ENDS_PANE = /^(?:done|save|ok|add|create|apply|rename|finish)$/i;
/** In the toolbar of a window, Add and Create start something new. */
const ENDS_FORM = /^(?:done|save|ok)$/i;
const MOST_BUTTONS = 3;
const SHEET_CLOSES = { timeoutMs: 700 };

/** The elements around the wanted one, from the window down. */
export function pathTo(nodes: readonly LeanNode[], wanted: LeanNode): LeanNode[] | undefined {
  for (const node of nodes) {
    if (node === wanted) return [];
    const inner = pathTo(node.children, wanted);
    if (inner) return [node, ...inner];
  }
  return undefined;
}

function buttonIn(root: LeanNode | undefined, names: RegExp): string | undefined {
  let label: string | undefined;
  walkLean(root ? [root] : [], (node) => {
    const isUsable = node.role === "button" && !node.flags.includes("disabled");
    if (isUsable && names.test(node.label ?? "")) label ??= node.label;
  });
  return label;
}

function nameOf(field: LeanNode): string {
  const text = field.label ?? field.value;
  return text ? `${field.role} ${JSON.stringify(text)}` : `a ${field.role}`;
}

/** Return ends an entry, and closes a popover whose entry it has ended. */
export function stillOpen(
  what: string,
  button: string | undefined,
  otherwise = "`key enter`"
): OpenEdit & { finished: false } {
  const how = button ? `click ${JSON.stringify(button)}` : otherwise;
  const reason = `${what} is still open, so the app may not have saved it: ${how}, then check`;
  return { finished: false, reason };
}

/** A text view saves its text as it is typed, unless a pane around it has to be finished. */
function isEntry(field: LeanNode, pane: LeanNode | undefined): boolean {
  return field.role === "field" || field.role === "combo" || (field.role === "textarea" && !!pane);
}

/** Moves the focus from a field in a list to the list, which ends the edit and sends no key. */
async function leaveField(app: MacApp, path: readonly LeanNode[]): Promise<boolean> {
  const isWeb = app.lazyTree || path.some(({ role }) => role === "web");
  const list = path.findLast(({ role }) => LISTS.has(role));
  if (isWeb || !list?.ref) return false;
  const { performed } = await actOnMacosElement(app.api, { ref: list.ref }, "focus");
  return performed !== null && !(await textFocus(app)).takesText;
}

async function finishRenaming(app: MacApp): Promise<OpenEdit> {
  await macosPressKeys(app.api, "enter", { settle: true });
  return { finished: true, field: "the file name" };
}

function isOneLine({ role }: LeanNode): boolean {
  return role === "field" || role === "combo";
}

/** The entry that a Return would end now. */
export function entryIn(nodes: readonly LeanNode[]): Entry | undefined {
  const field = focusedLean(nodes);
  if (!field?.value || !isOneLine(field)) return undefined;
  const path = pathTo(nodes, field) ?? [];
  if (path.some(({ role }) => role === "web")) return undefined;
  const inPopover = path.some(({ role }) => role === "popover");
  return { text: field.value, field: field.handle, inPopover, endedAt: Date.now() };
}

const FORM_OPENS_MS = 800;

/** Whether the field of a form has taken over the entry of a popover. */
function holdsEntry(field: LeanNode, entry: Entry): boolean {
  if (!field.value || !isOneLine(field)) return false;
  return field.value === entry.text || (entry.inPopover && isPartOf(field.value, entry.text));
}

/**
 * The field of a form that opened with the entry in it, which Return has not saved then. The form
 * of an event can open without the focus in that field.
 */
function formField(app: MacApp, nodes: readonly LeanNode[], entry: Entry): LeanNode | undefined {
  const isForm = (field: LeanNode) => field.handle !== entry.field && holdsEntry(field, entry);
  const focused = focusedLean(nodes);
  if (focused && isForm(focused)) {
    const isWeb = pathTo(nodes, focused)?.some(({ role }) => role === "web");
    return isWeb ? undefined : focused;
  }
  const title = eventFormIn(app, nodes)?.title;
  return title && entry.inPopover && isForm(title) ? title : undefined;
}

/** A small popover can close before the form that takes over its entry opens. */
async function letFormOpen(app: MacApp, entry: Entry): Promise<LeanNode | undefined> {
  const timeoutMs = entry.endedAt + FORM_OPENS_MS - Date.now();
  if (!entry.inPopover || timeoutMs <= 0) return undefined;
  const reached = (nodes: LeanNode[]) =>
    formField(app, nodes, entry) ?? (isTitle(nodes, entry) || undefined);
  const { found } = await readUntil(app, reached, { timeoutMs });
  return found === true ? undefined : found;
}

function isTitle(nodes: readonly LeanNode[], { text }: Entry): boolean {
  return nodes.some(({ role, label }) => role === "window" && label?.includes(text));
}

export async function formAfter(app: MacApp, entry: Entry): Promise<LeanNode | undefined> {
  return (await letFormOpen(app, entry)) ?? formField(app, await readNodes(app), entry);
}

const FORM_LEAVES = { timeoutMs: 1_000 };

/** Whether the form with the entry goes away, as it does a moment after a command for a new item. */
export async function formLeaves(app: MacApp, entry: Entry): Promise<boolean> {
  const isGone = (nodes: LeanNode[]) => !formField(app, nodes, entry) || undefined;
  return (await readUntil(app, isGone, FORM_LEAVES)).found === true;
}

/**
 * Whether the popover of the entry has closed and nothing tells that the app
 * saved it. A window can show a new item that the app never stores, so the item
 * is no proof.
 */
export async function isUnconfirmed(app: MacApp, entry: Entry): Promise<boolean> {
  const nodes = await readNodes(app);
  return !hasPopover(nodes) && !isTitle(nodes, entry);
}

function hasPopover(nodes: readonly LeanNode[]): boolean {
  let isOpen = false;
  walkLean(nodes, ({ role }) => (isOpen ||= role === "popover"));
  return isOpen;
}

/** Elements that only hold others, so a click between those does nothing. */
const HOLDERS: ReadonlySet<string> = new Set([
  "window",
  "group",
  "scroll",
  "list",
  "grid",
  "split",
  "table",
]);
const GRID = 16;
const CLEARANCE = 0.02;
const POPOVER_CLOSES = { timeoutMs: 1_000 };

function covers({ frame }: LeanNode, { x, y }: Point, margin = 0): boolean {
  const isWithin = x >= frame.x - margin && x <= frame.x + frame.width + margin;
  return isWithin && y >= frame.y - margin && y <= frame.y + frame.height + margin;
}

/** A point of the area that is outside the form and on nothing that a click could change. */
function emptyPlace(
  nodes: readonly LeanNode[],
  form: LeanNode,
  area: LeanNode | undefined = nodes[0]
): Point | undefined {
  if (!area) return undefined;
  const things: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (!HOLDERS.has(node.role)) things.push(node);
  });
  const steps = Array.from({ length: GRID - 1 }, (_unused, index) => (index + 1) / GRID);
  const points = steps.flatMap((down) =>
    steps.map((across) => ({
      x: area.frame.x + across * area.frame.width,
      y: area.frame.y + (1 - down) * area.frame.height,
    }))
  );
  return points.find(
    (point) =>
      !covers(form, point, CLEARANCE) &&
      !things.some((thing) => covers(thing, point, CLEARANCE / 2))
  );
}

/** What the form says of the entry: its name, and its other values that hold a number, such as a date. */
function entryOf(form: LeanNode): string {
  const texts: string[] = [];
  walkLean([form], ({ role, label, value }) => {
    if (role === "field" && value) texts.push(value);
    else if (label && /\d/.test(label)) texts.push(label);
  });
  return texts.join(", ").replace(/\s+/g, " ");
}

/** Clicks beside a popover, which closes it and keeps what it holds. */
export async function leavePopover(
  app: MacApp,
  nodes: readonly LeanNode[],
  popover: LeanNode
): Promise<string | undefined> {
  const place = emptyPlace(nodes, popover);
  if (!place) return undefined;
  await macosClick(app.api, place.x, place.y);
  const isClosed = (now: LeanNode[]) => !hasPopover(now) || undefined;
  const { found } = await readUntil(app, isClosed, POPOVER_CLOSES);
  return found && entryOf(popover);
}

const CLOSE_FORM = "close it in the app";
/** The part of a window that no toolbar, header, or status bar covers. */
const MIDDLE = { from: 0.3, to: 0.85 };

/** The parts of the lists beside the form that are in the middle of the window. */
function listsBeside(nodes: readonly LeanNode[], form: LeanNode): LeanNode[] {
  const around = new Set(pathTo(nodes, form));
  const beside: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (!LISTS.has(node.role) || around.has(node)) return;
    const y = Math.max(node.frame.y, MIDDLE.from);
    const height = Math.min(node.frame.y + node.frame.height, MIDDLE.to) - y;
    if (height > 0) beside.push({ ...node, frame: { ...node.frame, y, height } });
  });
  return beside;
}

/**
 * How to close a form that is a part of the window. A click on an empty place of the list beside
 * it does, and one on the header of the window does not.
 */
export async function wayOutOf(
  app: MacApp,
  nodes: readonly LeanNode[],
  form: LeanNode
): Promise<string> {
  const places = listsBeside(nodes, form).map((list) => emptyPlace(nodes, form, list));
  const place = places.find((point) => point !== undefined);
  if (place) showWholeWindow(app);
  const shot = place && (await takeShot(app).catch(() => undefined));
  if (!shot) return CLOSE_FORM;
  const { width, height } = shot;
  const pixel = [place.x * width, place.y * height].map(Math.round);
  return `click [${pixel.join(", ")}] in the picture as your next step`;
}

export function formStillOpen(field: LeanNode): string {
  return stillOpen(`the form with ${nameOf(field)}`, undefined, CLOSE_FORM).reason;
}

/** Whether what is typed in the pane waits for a button, or for the pane to close. */
function keepsInput(pane: LeanNode): boolean {
  if (pane.role !== "dialog") return PANES.has(pane.role);
  return buttonIn(pane, ENDS_PANE) !== undefined;
}

/** Whether the element is a field in a form that is open, with input that the app may not have saved. */
export function isUnsaved(node: LeanNode, nodes: readonly LeanNode[]): boolean {
  if (!isField(node)) return false;
  return (pathTo(nodes, node) ?? []).some(keepsInput);
}

/** Whether any field that shows is in such a form. */
export function showsUnsaved(nodes: readonly LeanNode[]): boolean {
  let isShown = false;
  walkLean(nodes, (pane) => {
    if (!keepsInput(pane)) return;
    walkLean([pane], (node) => (isShown ||= isField(node)));
  });
  return isShown;
}

/** The pane around a field, and the button that ends what is typed there. */
function aroundField(path: readonly LeanNode[]): { pane?: LeanNode; button?: string } {
  const pane = path.findLast(({ role }) => PANES.has(role));
  return { pane, button: pane ? buttonIn(pane, ENDS_PANE) : buttonIn(path[0], ENDS_FORM) };
}

/** Closes the popover of a form that took over an entry, or tells how to close the form. */
async function endForm(app: MacApp, nodes: readonly LeanNode[], form: LeanNode): Promise<OpenEdit> {
  const { pane, button } = aroundField(pathTo(nodes, form) ?? []);
  const isTransient = !button && pane?.role === "popover";
  const shown = itemsOf(app, form);
  const kept = isTransient ? await leavePopover(app, nodes, pane) : undefined;
  if (kept !== undefined) {
    return { finished: true, field: nameOf(form), kept, stored: await isStored(app, shown) };
  }
  const otherwise = button ? undefined : await wayOutOf(app, nodes, form);
  const edit = stillOpen(`the form with ${nameOf(form)}`, button, otherwise);
  return { ...edit, needsPicture: button === undefined, holdsEntry: true, form };
}

async function endOfEntry(
  app: MacApp,
  focus: TextFocus,
  typed: TypedText,
  nodes: readonly LeanNode[]
): Promise<OpenEdit | undefined> {
  const holdsTyped = focus.element === typed.element && !typed.returned && !focus.empty;
  const field = focusedLean(nodes);
  const path = field && isField(field) ? pathTo(nodes, field) : undefined;
  if (!field || !path) {
    // The field that renames a file is in no window that accessibility tells of.
    return holdsTyped && app.api.bundleId === FINDER ? finishRenaming(app) : undefined;
  }
  const { pane, button } = aroundField(path);
  if (!isEntry(field, pane)) return undefined;
  if (holdsTyped) {
    const isFinished = !pane && !button && (await leaveField(app, path).catch(() => false));
    if (isFinished) return { finished: true, field: nameOf(field) };
    return { ...stillOpen(`the edit in ${nameOf(field)}`, button), form: pane && field };
  }
  const { entry } = typed;
  if (typed.left) return undefined;
  const isWeb = path.some(({ role }) => role === "web");
  const staysOpen = pane?.role === "popover" || (pane !== undefined && !typed.returned);
  if (isWeb || (!button && !staysOpen)) return undefined;
  const holdsEntry = field.handle === entry?.field && field.value === entry?.text;
  const edit = stillOpen(`the form with ${nameOf(field)}`, button);
  return { ...edit, holdsEntry, form: pane && field };
}

/** The buttons of a pane as steps, or the key that leaves one without any. */
function waysOut(pane: LeanNode | undefined): string {
  const buttons: string[] = [];
  walkLean(pane ? [pane] : [], ({ role, label, flags }) => {
    if (role === "button" && label && !flags.includes("disabled")) buttons.push(label);
  });
  const names = buttons.slice(0, MOST_BUTTONS).map((label) => `click ${JSON.stringify(label)}`);
  return names.join(" or ") || "`key escape` to leave it";
}

/** Whether a click on the element leaves the form or the pane that a text went into. */
export function leavesEdit(node: LeanNode, nodes: readonly LeanNode[]): boolean {
  const path = pathTo(nodes, node) ?? [];
  const isInPane = path.some(({ role }) => PANES.has(role));
  return path.length > 0 && !isInPane && buttonIn(path[0], ENDS_FORM) === undefined;
}

/** What a sheet that stays over the window keeps the typed text from. */
async function openSheet(app: MacApp, { commanded }: TypedText): Promise<OpenEdit | undefined> {
  const { found, nodes } = await readUntil(app, (now) => !sheetIn(now) || undefined, SHEET_CLOSES);
  if (found) return undefined;
  const { alert } = await stateOf(app);
  if (alert) return { finished: false, reason: alertText(alert) };
  if (commanded) return undefined;
  const sheet = sheetIn(nodes);
  return { ...stillOpen("a sheet", buttonIn(sheet, ENDS_PANE), waysOut(sheet)), form: sheet };
}

/**
 * Finishes the edit that the typed text left open when that takes no command of
 * the app. Else it tells what is open.
 */
export async function endOpenEdit(app: MacApp, typed: TypedText): Promise<OpenEdit | undefined> {
  if (typed.entry) await letFormOpen(app, typed.entry);
  const [focus, nodes] = [await textFocus(app), await readNodes(app)];
  const form = typed.returned && typed.entry && formField(app, nodes, typed.entry);
  if (form && (!typed.left || form.handle === typed.form)) return endForm(app, nodes, form);
  const entry = focus.takesText ? await endOfEntry(app, focus, typed, nodes) : undefined;
  return entry || !sheetIn(nodes) ? entry : openSheet(app, typed);
}
