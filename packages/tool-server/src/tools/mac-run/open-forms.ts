import { setTimeout as sleep } from "node:timers/promises";
import { listMacosDesktopApps } from "../../utils/macos-desktop";
import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { eventFormIn, hasEventForms, isPartOf, showsDays } from "./event-form";
import { readNodes, type MacApp } from "./screen";
import { fullerItems, itemsOf, type EntryItems } from "./stored-entry";

/** Keeps the forms that scripts left open, across scripts, until each one is seen closed. */

export interface OpenForm {
  app: MacApp;
  /** The field or the sheet that shows for as long as the form is open. */
  node: LeanNode;
  /** What is open, and how to finish it. */
  reason: string;
  /** The entry that it took over. */
  entry?: string;
  /** What the window shows of the entry beside the form. */
  shown?: EntryItems;
  /** What the form held when it was last seen open. */
  text?: string;
  /** The script that left it open. */
  script: object;
}

let forms: OpenForm[] = [];

export const isIn = (app: MacApp | undefined, form: OpenForm) =>
  app?.api.bundleId === form.app.api.bundleId;

export function noteOpenForm(form: OpenForm): void {
  const isSame = (known: OpenForm) =>
    isIn(form.app, known) &&
    (form.entry === undefined
      ? known.node.handle === form.node.handle
      : known.entry === form.entry);
  forms = [...forms.filter((known) => !isSame(known)), form];
}

export function forgetOpenForms(isDone: (form: OpenForm) => boolean = () => true): void {
  forms = forms.filter((form) => !isDone(form));
}

/** The forms that the script left open, and those of earlier ones in the app that it is in. */
export function openFormsOf(script: object, app: MacApp | undefined): OpenForm[] {
  return forms.filter((form) => form.script === script || isIn(app, form));
}

/** The forms of the app that took over an entry. */
export function openEntriesIn(app: MacApp): OpenForm[] {
  return forms.filter((form) => form.entry !== undefined && isIn(app, form));
}

function isRunning({ api }: MacApp): boolean {
  return listMacosDesktopApps().some(({ bundleId }) => bundleId === api.bundleId);
}

/** Calendar shows the next event in the same field. */
function holdsOther({ app, entry }: OpenForm, { value = "" }: LeanNode): boolean {
  return hasEventForms(app) && entry !== undefined && !isPartOf(value.trim(), entry);
}

/** The date picker of a form is a window of its own, which shows nothing of the calendar. */
export const isBehindDatePicker = ({ app, entry }: OpenForm, nodes: readonly LeanNode[]) =>
  hasEventForms(app) && entry !== undefined && nodes.some(holdsDate) && !nodes.some(showsDays);

const holdsDate = ({ role, children }: LeanNode): boolean =>
  role === "date" || children.some(holdsDate);

/** Whether the window still has the form, wherever the focus is. */
async function isStillOpen(form: OpenForm): Promise<boolean> {
  const { app, node } = form;
  let field: LeanNode | undefined;
  const nodes = await readNodes(app).catch(() => undefined);
  if (!nodes) return isRunning(app);
  walkLean(nodes, (shown) => {
    const isSame = shown.handle !== undefined && shown.handle === node.handle;
    const looksSame = shown.label === node.label && shown.value === node.value;
    if (shown.role === node.role && (isSame || looksSame)) field ??= shown;
  });
  if (!field && isBehindDatePicker(form, nodes)) return true;
  if (!field || holdsOther(form, field)) return false;
  if (form.entry !== undefined) {
    form.shown = fullerItems(form.shown, itemsOf(app, field));
    form.text = eventFormIn(app, nodes)?.text ?? form.text;
  }
  return true;
}

const POLL_MS = 20;

async function closesWithin(form: OpenForm, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (await isStillOpen(form)) {
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/** Looks at the forms again, forgets the ones that have closed, and returns those. */
export async function takeClosed(
  followed: readonly OpenForm[],
  waitMs: number
): Promise<OpenForm[]> {
  const closed: OpenForm[] = [];
  for (const form of followed) if (await closesWithin(form, waitMs)) closed.push(form);
  forgetOpenForms((form) => closed.includes(form));
  return closed;
}
