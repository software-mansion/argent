import { setTimeout as sleep } from "node:timers/promises";
import { focusForKeys } from "../../utils/macos-key-focus";
import { macosPressKeys, macosTypeText } from "../../utils/macos-input";
import {
  focusedLean,
  leanLine,
  walkLean,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import { isField } from "./find";
import { textFocus } from "./focus";
import { readNodes, wholeValue, type MacApp } from "./screen";
import { nameOfStep, type MacStep } from "./steps";
import type { ConsentGuard } from "./consent";

/** `replace <text> | with <text>`: selects only that part of a text and puts the other in its place. */

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

function isWholeWord(text: string, start: number, end: number): boolean {
  const cutsBefore =
    WORD_CHARACTER.test(text[start]!) && WORD_CHARACTER.test(text[start - 1] ?? "");
  const cutsAfter = WORD_CHARACTER.test(text[end - 1]!) && WORD_CHARACTER.test(text[end] ?? "");
  return !cutsBefore && !cutsAfter;
}

/** Where the words stand in the text, as whole words. */
export function placesOf(wanted: string, text: string): number[] {
  const places: number[] = [];
  let start = text.indexOf(wanted);
  while (start !== -1) {
    const end = start + wanted.length;
    const isPlace = isWholeWord(text, start, end);
    if (isPlace) places.push(start);
    start = text.indexOf(wanted, isPlace ? end : start + 1);
  }
  return places;
}

/** The field in focus, or the only document of the window. */
async function textToChange(app: MacApp): Promise<LeanNode> {
  const nodes = await readNodes(app);
  const focused = (await textFocus(app)).takesText ? focusedLean(nodes) : undefined;
  if (focused && isField(focused)) return focused;
  const documents: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (node.role === "textarea" && node.ref) documents.push(node);
  });
  if (documents.length === 1) return documents[0]!;
  throw new Error("no text has the focus, so nothing was replaced: click the text first");
}

function placesToChange({ text: wanted, all, nth }: MacStep, value: string): number[] {
  const places = placesOf(wanted, value);
  const named = JSON.stringify(wanted);
  if (places.length === 0) throw new Error(`the text does not hold ${named}`);
  if (all) return places;
  if (nth !== undefined) {
    const place = places[nth - 1];
    if (place === undefined) throw new Error(`the text holds ${named} only ${places.length} times`);
    return [place];
  }
  if (places.length === 1) return places;
  throw new Error(
    `the text holds ${named} ${places.length} times, so nothing was replaced: add | all, | nth, or more of the words around it`
  );
}

function withChanges(value: string, places: readonly number[], from: string, to: string): string {
  return places.reduceRight(
    (text, start) => text.slice(0, start) + to + text.slice(start + from.length),
    value
  );
}

const ARRIVES_MS = 500;
const POLL_MS = 15;
const CORRECTS_MS = 60;

/** A page can hold a space at the end of a line as one that does not break. */
const plain = (text: string) => text.replaceAll("\u00a0", " ");

async function textOf(app: MacApp, field: LeanNode): Promise<string | undefined> {
  const value = await wholeValue(app, field);
  return value === undefined ? undefined : plain(value);
}

async function holdsNow(app: MacApp, field: LeanNode, text: string): Promise<boolean> {
  const wanted = plain(text);
  const deadline = Date.now() + ARRIVES_MS;
  while ((await textOf(app, field)) !== wanted) {
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/** What a `replace` changed, for the Undo of the app, which can need more than one press for it. */
export interface Replaced {
  bundleId: string;
  field: LeanNode;
  before: string;
  /** Each text that the field held on the way, the last one at the end. */
  passed: string[];
}

interface Part {
  field: LeanNode;
  start: number;
  from: string;
  to: string;
  /** The whole text after it. */
  wanted: string;
}

const UNDO = "command+z";
const NOT_AS_WANTED = "the text does not read as wanted after it: look at it before the next step";

const MAY_STILL_CHANGE =
  "macOS may still correct the new words with the next key: look at the text before the next step";

/** The text of the field once it is no longer `old` and macOS had the time to correct it. */
async function textAfter(app: MacApp, field: LeanNode, old: string | undefined) {
  const deadline = Date.now() + ARRIVES_MS;
  while ((await textOf(app, field)) === old && Date.now() < deadline) await sleep(POLL_MS);
  await sleep(CORRECTS_MS);
  return textOf(app, field);
}

async function textAfterKey(app: MacApp, field: LeanNode, key: string) {
  const old = await textOf(app, field);
  await macosPressKeys(app.api, key, { element: field.handle, settle: false });
  return textAfter(app, field, old);
}

/**
 * macOS corrects a typed word when the next key ends it. So a space ends it here, command+z brings
 * back what was typed, which macOS then leaves alone, and the space goes again.
 */
async function endWord(app: MacApp, part: Part, passed: string[]): Promise<void> {
  const { field, start, to, wanted } = part;
  const before = plain(wanted.slice(0, start));
  const after = plain(` ${wanted.slice(start + to.length)}`);
  const ended = before + plain(to) + after;
  await macosTypeText(app.api, " ", { element: field.handle, settle: false });
  let text = await textAfter(app, field, plain(wanted));
  const isEnded = text?.startsWith(before) && text.endsWith(after);
  if (!isEnded) throw new Error(MAY_STILL_CHANGE);
  passed.push(ended);
  if (text !== ended) text = await textAfterKey(app, field, UNDO);
  // The undo can take the space along.
  if (text === ended) text = await textAfterKey(app, field, "backspace");
  if (text !== plain(wanted)) throw new Error(NOT_AS_WANTED);
}

const LINE_BREAK_OR_TAB = /[\n\t]/;

const NEEDS_KEYS =
  "this field takes a line break or tab only as keys, which could send the text or leave the field, so nothing was replaced: leave out the line break or tab";

/** Refuses before the old words are selected, as the next text would go in over them. */
function requirePlaceForBreaks(app: MacApp, node: LeanNode): void {
  if (node.role !== "textarea")
    throw new Error(
      `${leanLine(node)} takes one line only, so nothing was replaced: leave out the line break or tab`
    );
  if (app.lazyTree || node.page !== undefined) throw new Error(NEEDS_KEYS);
}

/** False when the words can't be selected, so that nothing was changed. */
async function replacePart(app: MacApp, part: Part, passed: string[]): Promise<boolean> {
  const { field, start, from, to, wanted } = part;
  const select = (put?: string) =>
    app.api.call<{ selected: boolean; replaced?: boolean }>("Input.selectText", {
      element: field.handle,
      start,
      text: from,
      with: put,
    });
  const isNative = !app.lazyTree && app.page === undefined;
  const { selected, replaced } = await select(isNative ? to : undefined);
  if (!selected) return false;
  if (replaced) {
    if (await holdsNow(app, field, wanted)) return true;
    if (!(await select()).selected) throw new Error(NOT_AS_WANTED);
  }
  if (LINE_BREAK_OR_TAB.test(to)) throw new Error(passed.length > 0 ? NOT_AS_WANTED : NEEDS_KEYS);
  await macosTypeText(app.api, to, { element: field.handle, settle: false });
  if (!(await holdsNow(app, field, wanted))) throw new Error(NOT_AS_WANTED);
  await endWord(app, part, passed);
  return true;
}

const NOT_AS_BEFORE =
  "the text does not read as before the change: look at it before the next step";

/** Whether the field still reads as the `replace` left it. */
export async function isAsReplaced(app: MacApp, replaced: Replaced): Promise<boolean> {
  if (app.api.bundleId !== replaced.bundleId) return false;
  const text = await textOf(app, replaced.field).catch(() => undefined);
  return text === plain(replaced.passed.at(-1)!);
}

/** After one Undo of the app: presses it again as long as only a part of the change is gone. */
export async function undoRest(app: MacApp, { field, before, passed }: Replaced): Promise<void> {
  const onTheWay = passed.map(plain);
  let text = await textAfter(app, field, onTheWay.at(-1));
  for (let left = passed.length; left > 0 && text && onTheWay.includes(text); left--) {
    text = await textAfterKey(app, field, UNDO);
  }
  if (text !== plain(before)) throw new Error(NOT_AS_BEFORE);
}

/** Answers with what the text holds now. */
export async function replaceText(
  step: MacStep,
  app: MacApp,
  consent?: ConsentGuard
): Promise<{ proof: string; replaced: Replaced }> {
  const { text: from, with: to = "" } = step;
  if (from === "" || to === "") throw new Error("replace needs a text and what to put there");
  const node = await textToChange(app);
  if (node.flags.includes("secure")) throw new Error("the text of a secret field stays as it is");
  if (LINE_BREAK_OR_TAB.test(to)) requirePlaceForBreaks(app, node);
  const value = await wholeValue(app, node);
  if (value === undefined) throw new Error(`${leanLine(node)} tells nothing of its text`);
  const places = placesToChange(step, value);
  const edit = { what: nameOfStep(step), to: withChanges(value, places, from, to), element: node };
  await consent?.beforeEdit(edit, app);
  const { handle } = await focusForKeys(app.api, { ref: node.ref });
  const field = { ...node, handle };
  const passed: string[] = [];
  for (const [index, start] of places.toReversed().entries()) {
    const wanted = withChanges(value, places.slice(-1 - index), from, to);
    if (!(await replacePart(app, { field, start, from, to, wanted }, passed))) {
      const done =
        index > 0 ? `only ${index} of ${places.length} were replaced` : "nothing was replaced";
      throw new Error(`${JSON.stringify(from)} could not be selected, so ${done}`);
    }
    passed.push(wanted);
  }
  const times = places.length > 1 ? ` in ${places.length} places` : "";
  return {
    proof: `the text holds ${JSON.stringify(to)} in place of ${JSON.stringify(from)}${times}`,
    replaced: { bundleId: app.api.bundleId, field, before: value, passed },
  };
}
