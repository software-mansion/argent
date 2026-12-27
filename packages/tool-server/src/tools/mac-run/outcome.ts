import { setTimeout as sleep } from "node:timers/promises";
import type { LeanNode } from "../describe/platforms/macos-desktop-lean";
import type { LiveMenuItem } from "./commands/find";
import { textFocus } from "./focus";
import { chosenBeside } from "./choice";
import {
  choiceText,
  chosenIn,
  chosenText,
  documentName,
  savedByPanel,
  savedFile,
  type PanelSave,
  toggleText,
  wantedToggle,
  type Typed,
} from "./proof";
import { readNodes, stateOf, wholeValue, type MacApp } from "./screen";
import { wholeOf } from "./whole-text";

/** What the steps of a script set, read once more at its end. */

interface Reading {
  holds: boolean;
  text: string;
}

export interface Outcome {
  /** What shows now of the result of the step. Undefined when nothing tells. */
  look: () => Promise<Reading | undefined>;
  /** The app that has to be without an alert. A file needs none. */
  app?: MacApp;
  /** It is a text, which says nothing of what is saved while a form with input is open. */
  isText?: boolean;
  /** A step after it in the same app could have led to the same. */
  onlyAsLast?: boolean;
  /** How long to wait for a result that may never tell anything. */
  patienceMs?: number;
  /** The look costs next to nothing, so it can run right after the step as well. */
  isQuick?: boolean;
  /** The same as `look`, in a read of the window that another step has made. */
  lookIn?: (nodes: LeanNode[]) => Reading | undefined;
}

/** A step that acted, whether or not it can be read again. */
export interface Acted {
  step: number;
  /** Missing for a step that changes the Mac and not one app. */
  bundleId?: string;
  isDone: boolean;
  outcome?: Outcome;
}

export interface Verdict {
  step: number;
  verdict: "proven" | "contradicted" | "unknown";
  text?: string;
}

const POLL_MS = 20;
const HOLD_MS = 100;
/** For all steps together. */
export const PROVE_LIMIT_MS = 600;
const ALERT_READ_MS = 100;
const FOLLOW_MS = 2_000;
const FOLLOW_POLL_MS = 50;

export function toggleOutcome(app: MacApp, before: LeanNode): Outcome | undefined {
  const wanted = wantedToggle(before);
  if (wanted === undefined) return undefined;
  const look = async () => {
    const value = await wholeValue(app, before);
    if (value !== "0" && value !== "1") return undefined;
    return { holds: value === wanted, text: toggleText(before, value) };
  };
  return { app, look, isQuick: true };
}

export function choiceOutcome(app: MacApp, popup: LeanNode, choice: string): Outcome {
  const look = async () => {
    const value = await wholeValue(app, popup);
    return value ? { holds: value === choice, text: choiceText(popup, value) } : undefined;
  };
  return { app, look, isQuick: true };
}

/** The row told before the click that another of its buttons was the chosen one. */
export function chosenOutcome(
  app: MacApp,
  { node, nodes }: { node: LeanNode; nodes: LeanNode[] }
): Outcome | undefined {
  const { label } = node;
  const before = chosenBeside(node, nodes);
  if (!label || before === undefined || before === label) return undefined;
  const lookIn = (shown: LeanNode[]) => {
    const chosen = chosenIn(shown, node);
    return chosen ? { holds: chosen === label, text: chosenText(chosen) } : undefined;
  };
  return { app, look: async () => lookIn(await readNodes(app)), lookIn };
}

/** Most items without a mark, such as Compress, never get one. */
const FIRST_MARK_MS = 100;

/** By the new mark of the item. One without a mark says nothing. */
export function itemOutcome(app: MacApp, before: LiveMenuItem): Outcome {
  const look = async () => {
    const now = await before.again();
    if (!now || now.title !== before.title || now.marked === before.marked) return undefined;
    return { holds: true, text: `"${now.title}" is ${now.marked ? "on" : "off"} now` };
  };
  return { app, look, isQuick: true, patienceMs: before.marked ? undefined : FIRST_MARK_MS };
}

/** By the mark of an item that nobody could read before the step. Without a mark it says nothing. */
export function markOutcome(
  app: MacApp,
  read: () => Promise<LiveMenuItem | null | undefined>
): Outcome {
  const look = async () => {
    const item = await read();
    return item?.marked ? { holds: true, text: `"${item.title}" is on now` } : undefined;
  };
  return { app, look, isQuick: true };
}

export function windowOutcome(app: MacApp, before: string): Outcome {
  const look = async () => {
    const { title, otherInFront } = await stateOf(app);
    if (!title || otherInFront || documentName(title) === documentName(before)) return undefined;
    return { holds: true, text: `the window "${title}" is in front now` };
  };
  return { app, look, onlyAsLast: true };
}

/** An app writes nothing when nothing changed, so an old file says nothing against the save. */
export function saveOutcome(document: string, sentAt: number): Outcome {
  const look = async () => {
    const name = await savedFile(document, sentAt);
    return name === undefined ? undefined : { holds: true, text: `the file "${name}" is saved` };
  };
  return { look, isQuick: true };
}

export function panelOutcome(app: MacApp, save: PanelSave): Outcome {
  const look = async () => {
    const text = await savedByPanel(app, save);
    return text === undefined ? undefined : { holds: true, text };
  };
  return { look, isQuick: true };
}

const countOf = (part: string, text: string) => text.split(part).length - 1;

export function textOutcome(
  app: MacApp,
  { text, before, field, isMessage, isHidden }: Typed,
  handle: number | undefined
): Outcome | undefined {
  const typed = text.trim();
  const isDocument = before?.role === "AXTextArea" && !isMessage;
  const known = before && wholeOf(before);
  if (typed.length === 0 || known === undefined || before?.element == null) return undefined;
  if (!isDocument && (!field || text.includes("\n"))) return undefined;
  const place = isDocument ? "the document" : field!;
  const valueNow = async () => {
    if (handle !== undefined) return wholeValue(app, { handle } as LeanNode);
    const focus = await textFocus(app);
    return focus.element === before.element ? focus.value : undefined;
  };
  const isNative = !app.lazyTree && app.page === undefined;
  const look = async () => {
    const value = await valueNow();
    if (value == null) return undefined;
    if (countOf(typed, value) > countOf(typed, known)) {
      return {
        holds: true,
        text: `${place} holds ${isHidden ? "the text" : JSON.stringify(typed)}`,
      };
    }
    // A field can write the text in its own way, and a page can say that an editor with text is empty.
    return isNative && value === "" ? { holds: false, text: `${place} is empty now` } : undefined;
  };
  return { app, look, isText: true, isQuick: true };
}

const LATE = Symbol("late");

/** What the work gives before the deadline, and nothing for one that fails or is late. */
async function inTime<T>(work: Promise<T>, deadline: number): Promise<T | undefined> {
  const timer = new AbortController();
  const late = sleep(Math.max(0, deadline - Date.now()), LATE, { signal: timer.signal });
  const first = await Promise.race([work.catch(() => undefined), late.catch(() => LATE)]);
  timer.abort();
  return first === LATE ? undefined : (first as T | undefined);
}

interface EarlyReading {
  reading: Reading;
  at: number;
}

/**
 * What the results of the steps showed before the end of the script. It counts only as long as
 * nothing acts, so each step that does needs a new one.
 */
export class EarlyLook {
  private readonly readings = new Map<Outcome, EarlyReading>();
  private isOver = false;

  constructor(private readonly outcomes: readonly Outcome[]) {
    for (const outcome of outcomes) if (outcome.isQuick) void this.follow(outcome);
  }

  stop(): void {
    this.isOver = true;
  }

  /** An app can write a file only some time after the step that saves it. */
  private async follow(outcome: Outcome): Promise<void> {
    const until = Date.now() + FOLLOW_MS;
    while (!this.isOver && Date.now() < until) {
      const reading = await outcome.look().catch(() => undefined);
      this.note(outcome, reading, Date.now());
      const isFile = outcome.app === undefined;
      if (reading || !isFile) return;
      await sleep(FOLLOW_POLL_MS);
    }
  }

  /** Takes what a read of the window tells that a later step made anyway. */
  noteShown({ api, seen, seenAt }: MacApp): void {
    if (!seen || seenAt === undefined) return;
    for (const outcome of this.outcomes) {
      if (outcome.app?.api === api) this.note(outcome, outcome.lookIn?.(seen), seenAt);
    }
  }

  of(outcome: Outcome): EarlyReading | undefined {
    return this.readings.get(outcome);
  }

  private note(outcome: Outcome, reading: Reading | undefined, at: number): void {
    if (reading && !this.readings.has(outcome)) this.readings.set(outcome, { reading, at });
  }
}

const isSame = (one: Reading | undefined, other: Reading | undefined) =>
  one?.holds === other?.holds && one?.text === other?.text;

/** The reading that shows twice, with a while between. Only the last step of an app gets time to come true. */
async function settled(
  { look, patienceMs = PROVE_LIMIT_MS }: Outcome,
  early: EarlyReading | undefined,
  isLast: boolean,
  deadline: number
): Promise<Reading | undefined> {
  const read = () => inTime(look(), deadline);
  const askedAt = Date.now();
  let reading = await read();
  const isKnown = reading?.holds && early && isSame(early.reading, reading);
  if (isKnown && askedAt - early.at >= HOLD_MS) return reading;
  let since = Date.now();
  const until = Math.min(deadline - HOLD_MS - POLL_MS, since + patienceMs);
  while (isLast && !reading?.holds && Date.now() < until) {
    await sleep(POLL_MS);
    const now = await read();
    if (now?.text !== reading?.text) since = Date.now();
    reading = now;
  }
  if (reading && !reading.holds && Date.now() - since >= HOLD_MS) return reading;
  const holdMs = isKnown ? early.at + HOLD_MS - Date.now() : HOLD_MS;
  if (!reading || Date.now() + holdMs >= deadline) return undefined;
  if (holdMs > 0) await sleep(holdMs);
  const again = await read();
  return isSame(again, reading) ? again : undefined;
}

/** Whether no step after it acted in its app, which could have replaced what it set. */
function isLastOf(acted: readonly Acted[], entry: Acted): boolean {
  const later = acted.slice(acted.indexOf(entry) + 1);
  return !later.some(({ bundleId }) => bundleId === undefined || bundleId === entry.bundleId);
}

/** The texts that no open form can still lose. Not knowing in time counts as one that can. */
async function savedTexts(
  acted: readonly Acted[],
  hasUnsavedInput: (app: MacApp) => Promise<boolean>,
  deadline: number
): Promise<ReadonlySet<Outcome>> {
  const texts = acted.flatMap(({ outcome }) => (outcome?.isText && outcome.app ? outcome : []));
  const apps = [...new Set(texts.map(({ app }) => app!.api))];
  const saved = await Promise.all(
    apps.map(async (api) => {
      const { app } = texts.find((outcome) => outcome.app!.api === api)!;
      return (await inTime(hasUnsavedInput(app!), deadline)) === false ? api : undefined;
    })
  );
  return new Set(texts.filter(({ app }) => saved.includes(app!.api)));
}

/** Whether what each of the steps set holds now. */
export async function judgeSteps(
  acted: readonly Acted[],
  hasUnsavedInput: (app: MacApp) => Promise<boolean>,
  early?: EarlyLook
): Promise<Verdict[]> {
  const deadline = Date.now() + PROVE_LIMIT_MS;
  const saved = savedTexts(acted, hasUnsavedInput, deadline);
  const alerts = new Map<MacApp["api"], Promise<boolean>>();
  const isUndisturbed = ({ app }: Outcome): Promise<boolean> => {
    if (!app) return Promise.resolve(true);
    const known = alerts.get(app.api);
    if (known) return known;
    const read = inTime(stateOf(app), deadline).then((state) => state?.alert === null);
    alerts.set(app.api, read);
    return read;
  };
  const readings = await Promise.all(
    acted.map(async (entry) => {
      const { step, isDone, outcome } = entry;
      if (!isDone) return undefined;
      const isLast = isLastOf(acted, entry);
      const canTell = outcome && (isLast || !outcome.onlyAsLast);
      const reading =
        canTell && (await settled(outcome, early?.of(outcome), isLast, deadline - ALERT_READ_MS));
      return { step, isLast, outcome, reading };
    })
  );
  const verdicts = readings.map(async (entry): Promise<Verdict | undefined> => {
    if (!entry) return undefined;
    const { step, isLast, outcome, reading } = entry;
    const isSaved = !outcome?.isText || (await saved).has(outcome);
    const isKnown =
      reading && (reading.holds || isLast) && isSaved && (await isUndisturbed(outcome!));
    if (!isKnown) return { step, verdict: "unknown" };
    return { step, verdict: reading.holds ? "proven" : "contradicted", text: reading.text };
  });
  return (await Promise.all(verdicts)).filter((verdict) => verdict !== undefined);
}
