import { macosPressKeys } from "../../utils/macos-input";
import { focusedLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { showsDays, storedFormsIn, type EventForm } from "./event-form";
import { alertText } from "./guard";
import { leavePopover, pathTo, stillOpen, wayOutOf } from "./open-edit";
import { readNodes, readUntil, stateOf, type Entry, type MacApp } from "./screen";
import { showsChange } from "./stored-entry";

/** Follows the stored events of Calendar that a script edits in their open forms. */

export interface EventText {
  title: string;
  /** The day and time as the form writes them. */
  when?: string;
}

interface EventEdit {
  /** The number of the title's field. */
  field?: number;
  before: EventText;
  now: EventText;
  /** The form was open before the script. */
  isTheirs: boolean;
}

export interface EndedEdits {
  /** What is still open, and how to go on. */
  left?: string;
  needsPicture?: boolean;
  stored: string[];
  unconfirmed: string[];
}

const textOf = ({ title, when }: EventForm): EventText => ({
  title: title.value?.trim() ?? "",
  when,
});
const nameOf = ({ title, when }: EventText) => [title, when].filter(Boolean).join(", ");
const isSame = (one: EventText, other: EventText) => nameOf(one) === nameOf(other);

const CLOSES = { timeoutMs: 1_000 };
const LEAVE_IT = "it was open before these steps, so leave it open, and ask the user to close it";
const CLOSE_WINDOW = "`key command+w` closes its window";

/** The form that the last script opened and left open. */
let leftOpen: EventText | undefined;

export function forgetLeftEvent(): void {
  leftOpen = undefined;
}

export class EventEdits {
  private readonly edits: EventEdit[] = [];
  private theirs?: EventText[];

  /** Notes the forms that are open before the first step. */
  async beforeStep(app: MacApp): Promise<void> {
    app.judgedEdit = undefined;
    if (this.theirs) return;
    const forms = storedFormsIn(app, app.seen ?? (await readNodes(app))).map(textOf);
    this.theirs = forms.filter((form) => !leftOpen || !isSame(form, leftOpen));
  }

  /** The title that a Return ends, as the form can close with it. */
  noteReturn(app: MacApp, entry: Entry | undefined): void {
    const edit = this.current(app);
    if (edit && entry?.field !== undefined && entry.field === edit.field) {
      edit.now = { ...edit.now, title: entry.text.trim() };
    }
  }

  async afterStep(app: MacApp, isClick: boolean): Promise<void> {
    const edit = this.current(app);
    app.judgedEdit = undefined;
    if (edit) this.formOf(edit, app, await readNodes(app), isClick);
  }

  /** Closes the form that the script opened, and tells what became of each edited event. */
  async end(app: MacApp): Promise<EndedEdits | undefined> {
    const nodes = await readNodes(app);
    const last = this.edits.at(-1);
    const form = last && this.formOf(last, app, nodes);
    const left = form && (await this.close(app, nodes, form, last.isTheirs));
    leftOpen = this.openedHere(app);
    if (!last) return undefined;
    const ended: EndedEdits = { ...left, stored: [], unconfirmed: [] };
    for (const edit of left ? this.edits.slice(0, -1) : this.edits.splice(0)) {
      const isStored = await showsChange(app, edit.before, edit.now);
      (isStored ? ended.stored : ended.unconfirmed).push(nameOf(edit.now));
    }
    this.edits.splice(0, left ? this.edits.length - 1 : 0);
    return ended;
  }

  private openedHere(app: MacApp): EventText | undefined {
    const [form] = storedFormsIn(app, app.seen ?? []).map(textOf);
    return form && !this.theirs?.some((one) => isSame(one, form)) ? form : undefined;
  }

  /** The edit of the last step, which begins with the form that the guard judged. */
  private current(app: MacApp): EventEdit | undefined {
    const { judgedEdit } = app;
    const last = this.edits.at(-1);
    if (!judgedEdit) return last;
    const before = textOf(judgedEdit);
    if (last && isSame(last.now, before)) return last;
    const isTheirs = this.theirs?.some((one) => isSame(one, before)) ?? false;
    const edit = { field: judgedEdit.title.handle, before, now: before, isTheirs };
    app.judgedEdit = undefined;
    this.edits.push(edit);
    return edit;
  }

  /**
   * The open form of the event. A key changes the title or the time, and a click can show another
   * event in the same form.
   */
  private formOf(
    edit: EventEdit,
    app: MacApp,
    nodes: readonly LeanNode[],
    isClick = false
  ): EventForm | undefined {
    const isIt = (form: EventForm) => {
      const { title, when } = textOf(form);
      const isAlike = title === edit.now.title || when === edit.now.when;
      return isSame(textOf(form), edit.now) || (!isClick && isAlike);
    };
    const form = storedFormsIn(app, nodes).find(
      (one) => one.title.handle === edit.field && isIt(one)
    );
    if (form) edit.now = textOf(form);
    return form;
  }

  private async close(
    app: MacApp,
    nodes: readonly LeanNode[],
    form: EventForm,
    isTheirs: boolean
  ): Promise<Pick<EndedEdits, "left" | "needsPicture"> | undefined> {
    const open = (how: string) => ({
      left: stillOpen(`the form with field ${JSON.stringify(form.title.label)}`, undefined, how)
        .reason,
    });
    const { alert } = await stateOf(app);
    if (alert) return { left: alertText(alert) };
    if (isTheirs) return open(LEAVE_IT);
    const path = pathTo(nodes, form.title) ?? [];
    const popover = path.findLast(({ role }) => role === "popover");
    if (!popover && !isOwnWindow(path[0], nodes)) {
      return { ...open(await wayOutOf(app, nodes, form.title)), needsPicture: true };
    }
    if (popover) await leavePopover(app, nodes, popover);
    else await macosPressKeys(app.api, "command+w", { settle: true });
    const isGone = (now: LeanNode[]) =>
      !storedFormsIn(app, now).some(({ title }) => title.handle === form.title.handle) || undefined;
    const { found } = await readUntil(app, isGone, CLOSES);
    const asks = (await stateOf(app)).alert;
    if (asks) return { left: alertText(asks) };
    return found ? undefined : open(popover ? "close it in the app" : CLOSE_WINDOW);
  }
}

/** Whether the window has the focus and only the form, so that closing it closes no calendar. */
function isOwnWindow(window: LeanNode | undefined, nodes: readonly LeanNode[]): boolean {
  if (window?.role !== "window") return false;
  const focused = focusedLean(nodes);
  const hasFocus = focused !== undefined && pathTo([window], focused) !== undefined;
  return hasFocus && !showsDays(window);
}
