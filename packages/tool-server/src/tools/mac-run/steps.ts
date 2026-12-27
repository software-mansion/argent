import type { Risk } from "./consent";
import { isDirectLine, startsDirectLine } from "./direct-line";
import { withLineBreaks, withoutLineBreaks } from "./escapes";
import { namesSystemControl, systemRequestOf } from "./system";

/** The script of `mac-run`: one step per line, `<action> <text> | <option> <value> | …`. */

export type MacTarget = string | [number, number];

const ACTIONS = [
  "open",
  "click",
  "doubleClick",
  "rightClick",
  "menu",
  "type",
  "replace",
  "key",
  "drag",
  "scroll",
  "read",
  "wait",
  "gone",
  "expect",
  "screenshot",
  "system",
  "each",
] as const;

/** `direct` is a line for files, Calendar, or Reminders, which only `oneStep` takes. */
export type MacAction = (typeof ACTIONS)[number] | "direct";

export interface MacStep {
  action: MacAction;
  /** What follows the action: a text, a path, a key, or the entries of `each`. */
  text: string;
  /** The point that `text` names, when it is one. */
  point?: [number, number];
  with?: string;
  to?: MacTarget;
  into?: string;
  append?: boolean;
  replace?: boolean;
  role?: string;
  near?: string;
  nth?: number;
  all?: boolean;
  /** The modifier keys held during a click. */
  hold?: string[];
  times?: number;
  as?: string;
  is?: string;
  optional?: boolean;
  timeout?: number;
  /** The steps that `each` runs for every entry. */
  body?: MacStep[];
  /** The user said yes to what the step does. No script can write it. */
  agreed?: Risk;
}

type OptionName = Exclude<keyof MacStep, "action" | "text" | "point" | "body" | "agreed">;

const OPTION_KINDS: Record<OptionName, "text" | "number" | "flag" | "keys" | "target"> = {
  with: "text",
  to: "target",
  into: "text",
  append: "flag",
  replace: "flag",
  role: "text",
  near: "text",
  nth: "number",
  all: "flag",
  hold: "keys",
  times: "number",
  as: "text",
  is: "text",
  optional: "flag",
  timeout: "number",
};

const ACTION_ALIASES: Record<string, MacAction> = {
  "launch": "open",
  "app": "open",
  "tap": "click",
  "press": "key",
  "keys": "key",
  "double-click": "doubleClick",
  "right-click": "rightClick",
  "waitfor": "wait",
};

const OPTION_ALIASES: Record<string, OptionName> = {
  in: "near",
  inside: "near",
  within: "near",
  under: "near",
  field: "into",
  clear: "replace",
  modifiers: "hold",
  holding: "hold",
  repeat: "times",
  count: "times",
  index: "nth",
};

const ACTION_BY_NAME = new Map<string, MacAction>([
  ...ACTIONS.map((name) => [name.toLowerCase(), name] as const),
  ...Object.entries(ACTION_ALIASES),
]);

const LINE_MARKER = /^(?:[-*]|\d+[.)])\s+/;
const OPTION_SEPARATOR = /\s+\|\s+/;
const POINT = /^\[\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\]$/;
const QUOTED = /^"(.*)"$/s;

function unquoted(text: string): string {
  return QUOTED.exec(text)?.[1] ?? text;
}

/** `\n` and `\t` of a script are the keys Return and Tab. */
function unescaped(text: string): string {
  return text.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

function pointOf(text: string): [number, number] | undefined {
  const point = POINT.exec(text);
  return point ? [Number(point[1]), Number(point[2])] : undefined;
}

function optionValue(name: OptionName, written: string): unknown {
  const text = unquoted(written);
  switch (OPTION_KINDS[name]) {
    case "flag":
      return !/^(?:false|no|off)$/i.test(text);
    case "number": {
      const value = Number.parseFloat(text);
      if (Number.isNaN(value)) throw new Error(`"${name}" takes a number, not "${text}"`);
      return value;
    }
    case "keys":
      return text.split(/[\s,+]+/).filter(Boolean);
    case "target":
      return pointOf(text) ?? text;
    case "text":
      return name === "with" ? withLineBreaks(text) : text;
  }
}

function optionAt(written: string): { option?: OptionName; word: string; rest: string } {
  const [, word = "", rest = ""] = /^(\S+)\s*(.*)$/s.exec(written.trim()) ?? [];
  const name = word.replace(/:$/, "").toLowerCase();
  return { option: name in OPTION_KINDS ? (name as OptionName) : OPTION_ALIASES[name], word, rest };
}

function withOption(step: MacStep, written: string): MacStep {
  const { option, word, rest } = optionAt(written);
  if (!option) throw new Error(`"${word}" is no option`);
  return { ...step, [option]: optionValue(option, rest) };
}

/** Splits off the options. A text to type may hold the separator itself, as a shell command does. */
function splitOptions(action: MacAction, rest: string): { head: string; options: string[] } {
  const parts = rest.startsWith("| ")
    ? ["", ...rest.slice(2).split(OPTION_SEPARATOR)]
    : rest.split(OPTION_SEPARATOR);
  const lastText = action === "type" ? parts.findLastIndex((part) => !optionAt(part).option) : 0;
  const end = Math.max(lastText, 0) + 1;
  return { head: parts.slice(0, end).join(" | "), options: parts.slice(end) };
}

interface ActionLine {
  action: MacAction;
  rest: string;
  /** Whether more than one space is ahead of the rest. */
  isSpaced: boolean;
}

function actionAt(line: string): ActionLine | undefined {
  const [, word = "", gap = "", rest = ""] = /^([A-Za-z-]+):?(?:(\s+)(.*))?$/s.exec(line) ?? [];
  const action = ACTION_BY_NAME.get(word.toLowerCase());
  if (action === "system" && !namesSystemControl(rest)) return undefined;
  if (action === "replace" && !/ \| with /i.test(rest)) return undefined;
  return action && { action, rest, isSpaced: gap.length > 1 };
}

/** `drag a to b` for `drag a | to b`, and `read a as b` for `read a | as b`. */
function withSeparator(action: MacAction, rest: string): string {
  if (action === "drag" && !rest.includes(" | to ")) {
    return rest.replace(/\s+to\s+(?!.*\sto\s)/, " | to ");
  }
  if (action === "read") return rest.replace(/([^|\s])\s+as\s+(\w+)$/, "$1 | as $2");
  return rest;
}

/** `type  4160` types a space first, to go on after the word before it. */
function withFirstSpace(step: MacStep, head: string): MacStep {
  const isAdded = step.into === undefined || step.append === true;
  const goesOn = step.text !== "" && !QUOTED.test(head) && isAdded;
  return goesOn ? { ...step, text: ` ${step.text}` } : step;
}

function parseStep({ action, rest, isSpaced }: ActionLine): MacStep {
  const { head, options } = splitOptions(action, withSeparator(action, rest));
  const text = unescaped(unquoted(head));
  if (action === "system") {
    if (options.length > 0) throw new Error("system takes no options");
    if (!text.includes("{{")) systemRequestOf(text);
  }
  const plain = { action, text, point: pointOf(head.trim()) } as MacStep;
  const step = options.reduce(withOption, plain);
  return action === "type" && isSpaced ? withFirstSpace(step, head) : step;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The steps of a script. A line that names no action goes on with the text of
 * the `type` above it. Throws on a line that means nothing.
 */
export function parseScript(script: string): MacStep[] {
  const steps: MacStep[] = [];
  let each: { step: MacStep; indent: number } | undefined;
  for (const [index, line] of script.split(/\r?\n/).entries()) {
    if (line.trim() === "" || line.trim().startsWith("```")) continue;
    if (each && indentOf(line) <= each.indent) each = undefined;
    const siblings = each ? each.step.body! : steps;
    const found = actionAt(line.trim().replace(LINE_MARKER, ""));
    const last = siblings.at(-1);
    if (!found && last?.action === "type") {
      last.text += `\n${unescaped(line)}`;
      continue;
    }
    if (!found) throw new Error(`line ${index + 1} starts with no action: "${line.trim()}"`);
    const step = parseLine(found, index + 1);
    siblings.push(step);
    if (step.action === "each") {
      step.body = [];
      each = { step, indent: indentOf(line) };
    }
  }
  return steps;
}

const HAS_VARIABLE = /\{\{/;

/** Throws for one that is wrong. The values of variables are known only when it runs. */
function isDirect(line: string): boolean {
  return HAS_VARIABLE.test(line) ? startsDirectLine(line) : isDirectLine(line);
}

/** The step of a script that is a single line. */
export function oneStep(line: string): MacStep {
  if (isDirect(line)) return { action: "direct", text: line.trim() };
  const [step, ...others] = parseScript(line);
  if (!step || others.length > 0) throw new Error(`"${line}" is not one step`);
  if (step.action === "each") throw new Error("each is not available here");
  return step;
}

function parseLine(found: ActionLine, line: number): MacStep {
  try {
    return parseStep(found);
  } catch (err) {
    throw new Error(`line ${line}: ${(err as Error).message}`, { cause: err });
  }
}

export function entriesOf(step: MacStep): string[] {
  return step.text
    .split(/\s*,\s*|\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** What a step that takes a point or a text acts on. */
export function targetOf(step: MacStep): MacTarget {
  return step.point ?? step.text;
}

const NAMED_CUT = 60;

const MENU_SEPARATOR = /\s*(?:>|→|›)\s*/;

/** The titles of a menu step, from the menu bar down. */
export function menuPathOf(text: string): string[] {
  return text.split(MENU_SEPARATOR).filter(Boolean);
}

const UNDO_KEY = /^(?:command|cmd)\+z$/i;
const REDO_KEY = /^(?:(?:command|cmd)\+shift\+z|shift\+(?:command|cmd)\+z|(?:command|cmd)\+y)$/i;
const EDIT_MENU = /^(?:edit|edycja)$/i;

function isInEditMenu({ action, text }: MacStep, item: RegExp): boolean {
  const [menu = "", title = ""] = action === "menu" ? menuPathOf(text) : [];
  return EDIT_MENU.test(menu) && item.test(title);
}

const presses = ({ action, text }: MacStep, key: RegExp) =>
  action === "key" &&
  text
    .trim()
    .split(/\s+/)
    .some((press) => key.test(press));

export const isUndo = (step: MacStep) =>
  presses(step, UNDO_KEY) || isInEditMenu(step, /^(?:undo|cofnij)/i);
export const isRedo = (step: MacStep) =>
  presses(step, REDO_KEY) || isInEditMenu(step, /^(?:redo|ponów|przywróć)/i);

const MAX_PAUSE_S = 30;

/** The length of a pause. A larger number is a text to wait for, such as a year. */
export function secondsOf(text: string): number | undefined {
  const written = /^(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)?$/i.exec(text.trim())?.[1];
  return written && Number(written) <= MAX_PAUSE_S ? Number(written) : undefined;
}

/** A step as an error or a report names it: `click "Save"`. */
export function nameOfStep({ action, text }: MacStep): string {
  if (text === "") return action;
  if (action === "direct") return text;
  const written = JSON.stringify(text);
  return `${action} ${written.length > NAMED_CUT ? `${written.slice(0, NAMED_CUT)}…` : written}`;
}

const VARIABLE = /\{\{\s*([\w-]+)\s*\}\}/g;

function filled(value: unknown, variables: ReadonlyMap<string, string>): unknown {
  return typeof value === "string"
    ? value.replace(VARIABLE, (written, name: string) => variables.get(name) ?? written)
    : value;
}

/** The step with `{{name}}` replaced by the value a `read` stored. */
export function withVariables(step: MacStep, variables: ReadonlyMap<string, string>): MacStep {
  const entries = Object.entries(step).map(([key, value]) => [key, filled(value, variables)]);
  return Object.fromEntries(entries) as MacStep;
}

const OPTION_NAMES = Object.keys(OPTION_KINDS) as OptionName[];

const quotedIfNeeded = (written: string) =>
  written === written.trim() && !QUOTED.test(written) ? written : `"${written}"`;

const writtenText = (text: string) =>
  quotedIfNeeded(text.replace(/\n/g, "\\n").replace(/\t/g, "\\t"));

function writtenOption(name: OptionName, value: unknown): string {
  if (name === "with") return `with ${quotedIfNeeded(withoutLineBreaks(String(value)))}`;
  if (typeof value === "boolean") return value ? name : `${name} false`;
  const text = Array.isArray(value)
    ? name === "hold"
      ? value.join("+")
      : `[${value.join(", ")}]`
    : String(value);
  return `${name} ${typeof value === "string" ? writtenText(text) : text}`;
}

/** The lines that parse to the step again. */
export function writeStep(step: MacStep): string {
  const options = OPTION_NAMES.flatMap((name) =>
    step[name] === undefined ? [] : [` | ${writtenOption(name, step[name])}`]
  );
  const text = step.text === "" ? "" : ` ${step.point ? step.text : writtenText(step.text)}`;
  const body = (step.body ?? []).map((inner) => `  ${writeStep(inner)}`);
  return [`${step.action}${text}${options.join("")}`, ...body].join("\n");
}
