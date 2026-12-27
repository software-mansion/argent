import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { readNodes, type MacApp } from "./screen";
import type { MacStep } from "./steps";

/** Finds the form of an event that is open in Calendar, whoever opened it. */

export interface EventForm {
  /** The field with the title of the event. */
  title: LeanNode;
  /** What the form holds: the title, and the day and time as Calendar writes them. */
  text: string;
  /** The day and time alone. */
  when?: string;
  /** The elements beside the title, with the title. */
  parts: readonly LeanNode[];
}

const EVENT_APPS: ReadonlySet<string> = new Set(["com.apple.iCal"]);
/** Parts of a window whose fields belong to no event. */
const OTHER_PARTS: ReadonlySet<string> = new Set([
  "outline",
  "table",
  "list",
  "browser",
  "web",
  "sheet",
  "dialog",
]);

export function hasEventForms(app: MacApp | undefined): app is MacApp {
  return app !== undefined && EVENT_APPS.has(app.api.bundleId);
}

function firstWithNumber(nodes: readonly LeanNode[]): string | undefined {
  let found: string | undefined;
  walkLean(nodes, ({ role, label }) => {
    if (role !== "field" && label && /\d/.test(label)) found ??= label;
  });
  return found;
}

/** How Calendar names the title of an event that is stored, in English and Polish. */
const STORED_TITLE = /^(?:event title|tytuł wydarzenia)$/iu;

const isStoredTitle = ({ label }: LeanNode) => STORED_TITLE.test(label ?? "");

function formsAmong(nodes: readonly LeanNode[], inPopover = false): EventForm[] {
  const parts = nodes.filter(({ role }) => !OTHER_PARTS.has(role));
  const title = parts.find(({ role }) => role === "field");
  const when = title && firstWithNumber(parts)?.replace(/\s+/g, " ");
  const inner = parts.flatMap(({ role, children }) =>
    formsAmong(children, inPopover || role === "popover")
  );
  if (!title || !(inPopover || when || isStoredTitle(title))) return inner;
  const text = [title.value?.trim(), when].filter(Boolean).join(", ");
  return [{ title, text: text.replace(/\s+/g, " "), when, parts }, ...inner];
}

const isStoredEvent = ({ title }: EventForm) => isStoredTitle(title);

/** The open forms of events that Calendar has stored. */
export function storedFormsIn(app: MacApp, nodes: readonly LeanNode[]): EventForm[] {
  return hasEventForms(app) ? formsAmong(nodes).filter(isStoredEvent) : [];
}

/** The forms of new events. The day view shows a stored event that is selected in such a form too. */
function newEventsIn(app: MacApp, nodes: readonly LeanNode[]): EventForm[] {
  return hasEventForms(app) ? formsAmong(nodes).filter((form) => !isStoredEvent(form)) : [];
}

const SHOWS_DAYS: ReadonlySet<string> = new Set(["list", "grid", "outline", "table"]);

export const showsDays = ({ role, children }: LeanNode): boolean =>
  SHOWS_DAYS.has(role) || children.some(showsDays);

export const isSameForm = ({ title }: EventForm, other?: EventForm): boolean =>
  title.handle !== undefined &&
  title.handle === other?.title.handle &&
  title.value === other.title.value;

/**
 * Notes the stored event that is open. Its date picker is a window of its own, without the form.
 * The form tells the day and time in one text only until their fields unfold.
 */
export function noteOpenEvent(app: MacApp, nodes: readonly LeanNode[]): void {
  if (!hasEventForms(app)) return;
  const [form] = storedFormsIn(app, nodes);
  if (form && !form.when && app.openEvent?.when && isSameForm(form, app.openEvent)) return;
  if (form || newEventsIn(app, nodes).length > 0 || nodes.some(showsDays)) app.openEvent = form;
}

/** The form of a stored event that has the element, or that a popover shows. */
export function storedFormWith(
  element: LeanNode,
  app: MacApp,
  nodes: readonly LeanNode[]
): EventForm | undefined {
  const holds = (outer: readonly LeanNode[], { handle }: LeanNode) => {
    let isIn = false;
    walkLean(outer, (inner) => (isIn ||= handle !== undefined && inner.handle === handle));
    return isIn;
  };
  const isPopover = element.role === "popover";
  return storedFormsIn(app, nodes).find(
    ({ parts, title }) => holds(parts, element) || (isPopover && holds([element], title))
  );
}

export function eventFormIn(app: MacApp, nodes: readonly LeanNode[]): EventForm | undefined {
  return newEventsIn(app, nodes)[0];
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/).map((word) => word.replace(/[,.;:!?]+$/, ""));
}

/** A form can keep only a part of the entry: "Lunch" of "Lunch tomorrow at 1pm". */
export function isPartOf(value: string, text: string): boolean {
  const words = new Set(wordsOf(text));
  return wordsOf(value).every((word) => words.has(word));
}

/** The form that the hands opened and that was open when they last looked. */
let own: EventForm | undefined;

export function forgetOwnEventForm(): void {
  own = undefined;
}

/**
 * A form with another title is the user's, also when Calendar reuses the field. The number of a
 * field can change between two scripts, and what the form holds tells then.
 */
function isLastOwn({ title, text }: EventForm): boolean {
  if (own?.title.value !== title.value) return false;
  return own?.title.handle === title.handle || (Boolean(title.value) && own?.text === text);
}

export function userFormReason({ text }: EventForm): string {
  const holds = text ? ` with ${JSON.stringify(text)}` : "";
  return `an unfinished event${holds} is open in Calendar, and it is the user's, as these steps did not open it: leave it alone, and ask the user to finish or close it`;
}

function endsWithReturn({ action, text }: MacStep): boolean {
  return action === "type" ? text.endsWith("\n") : /\b(?:enter|return)\b/i.test(text);
}

/** Tells the forms that the steps of a script open from one that the user began. */
export class EventForms {
  private readonly typed: string[] = [];
  private hasActed = false;
  private hasReturned = false;
  private hasMetUserForm = false;

  /** Stops a step before it could change, store, or drop what the user began. */
  async spareUserForm(app: MacApp, step: MacStep, entry?: string): Promise<void> {
    if (!hasEventForms(app)) return;
    if (!this.hasActed || this.hasReturned) {
      const forms = newEventsIn(app, await readNodes(app));
      const form = forms.find((one) => !this.isOwn(one, entry));
      this.hasMetUserForm = form !== undefined;
      if (form) throw new Error(`nothing was done, because ${userFormReason(form)}`);
    }
    this.hasActed = true;
    this.hasReturned = ["type", "key"].includes(step.action) && endsWithReturn(step);
    if (step.action === "type") this.typed.push(step.text);
  }

  /** The form that is open after the steps, whatever has the focus. Nothing in it is stored yet. */
  async openAtEnd(
    app: MacApp | undefined,
    entry?: string
  ): Promise<{ form: EventForm; isOwn: boolean; isTyped: boolean } | undefined> {
    if (!hasEventForms(app) || !(this.hasActed || this.hasMetUserForm)) return undefined;
    const forms = newEventsIn(app, await readNodes(app));
    const theirs = forms.find((form) => !this.isOwn(form, entry));
    own = theirs ? undefined : forms[0];
    const form = theirs ?? own;
    return form && { form, isOwn: !theirs, isTyped: this.typed.length > 0 };
  }

  /** After a Return the form of its entry can be open, and any other one is the user's. */
  private isOwn(form: EventForm, entry: string | undefined): boolean {
    const title = form.title.value?.trim();
    const texts = entry === undefined ? this.typed : [...this.typed, entry];
    if (isLastOwn(form) || (title && texts.some((text) => isPartOf(title, text)))) return true;
    return this.hasActed && !this.hasReturned;
  }
}
