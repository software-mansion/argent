import type { Registry } from "@argent/registry";
import {
  redactSecrets,
  redactSecretsFromError,
  resolveSecretPlaceholders,
} from "../../utils/secrets";
import { noteTypedSecrets, typedSecrets } from "../../utils/typed-secrets";
import { assertMacCanBeDriven, logDesktopTiming } from "../../utils/macos-desktop";
import { finderFolder, selectedFiles, selectedPaths } from "../../utils/macos-files";
import { comparable, focusedLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import {
  chooseMenu,
  click,
  currentFocus,
  drag,
  expectShown,
  leavingByReturn,
  letMenuFade,
  mayBeMisplaced,
  namesApp,
  openTarget,
  pressKeys,
  readValue,
  scroll,
  typeText,
  waitFor,
  waitUntilGone,
  NO_REACTION,
  NOTHING_SHARED,
  NOT_MOVED,
  PROGRESS,
  type ClickKind,
  type MenuLookup,
  type StepContext,
} from "./actions";
import { startAhead, type StartedAhead } from "./ahead";
import { canSend, guardAfterYes, NeedsConsent, type ConsentGuard } from "./consent";
import { isDateFocus, shownDate } from "./date-field";
import { FINDER, textFocus, type TextFocus } from "./focus";
import { findMatches } from "./find";
import { ALERT_OPEN, alertSince, alertText, requireExpectedScreen } from "./guard";
import {
  endOpenEdit,
  entryIn,
  formAfter,
  formStillOpen,
  isUnconfirmed,
  isUnsaved,
  showsUnsaved,
  type OpenEdit,
  type TypedText,
} from "./open-edit";
import {
  forgetOpenForms,
  isBehindDatePicker,
  isIn,
  noteOpenForm,
  openEntriesIn,
  openFormsOf,
  takeClosed,
  type OpenForm,
} from "./open-forms";
import {
  eventFormIn,
  EventForms,
  forgetOwnEventForm,
  hasEventForms,
  isPartOf,
  userFormReason,
} from "./event-form";
import { macosPressKeys } from "../../utils/macos-input";
import { selectionAfter } from "./entry-change";
import { EventEdits, forgetLeftEvent, type EndedEdits } from "./event-edit";
import {
  EarlyLook,
  judgeSteps,
  textOutcome,
  type Acted,
  type Outcome,
  type Verdict,
} from "./outcome";
import { newRemindersOutcome, titlesToMake, type TitlesAhead } from "./new-reminders";
import { openProof, textProof, undisturbed, type Typed } from "./proof";
import { isAsReplaced, replaceText, undoRest, type Replaced } from "./replace";
import { holdsRef, rememberScript, repeatable, type RanStep } from "./repeat";
import {
  documentText,
  finalNodes,
  leftScreenText,
  needsPicture,
  readWholeDocument,
  showsPicture,
  screenText,
} from "./report";
import { rowsOutOfViewText } from "./rows-out-of-view";
import {
  letPageOpen,
  letSheetClose,
  readNodes,
  readUntil,
  keepPictureOf,
  lookCloser,
  SecretShown,
  takeShot,
  waitUntilDone,
  waitUntilStill,
  type Entry,
  type MacApp,
  type WindowShot,
  type AppState,
} from "./screen";
import { UNSURE_PLACE } from "./file-place";
import { directBundleId, requireAllowed, runDirect } from "./direct";
import { SelectionRefused } from "./selected-files";
import type { DirectChange } from "./undo";
import { secretStepName } from "./hidden-text";
import { excerpt, settledArrival, textsOnTheWay, wholeOf, type Place } from "./whole-text";
import { isStored, isTakenBack, itemsOf } from "./stored-entry";
import { leavePage, letPageLoad, showsPageLeft } from "./page-load";
import { letButtonTurnSettings, type SettingsPanes } from "./settings-page";
import { setSystem } from "./system";
import {
  nameOfStep,
  entriesOf,
  isUndo,
  targetOf,
  parseScript,
  withVariables,
  type MacStep,
} from "./steps";

/** Runs the steps of one `mac-run` call in order and stops at the first one that fails. */

type ClientSecrets = Parameters<typeof resolveSecretPlaceholders>[1];

export interface MacRunOptions {
  registry: Registry;
  signal?: AbortSignal;
  secrets?: ClientSecrets;
  /** Throws `NeedsConsent` before a step that the user has to agree to. */
  consent?: ConsentGuard;
  /** Tells of the menus of an app, for a step that expects something of them. */
  menuItem?: MenuLookup;
  /** The pages of System Settings, as far as they are known by now. */
  settingsPanes?: () => SettingsPanes;
  /** Whether steps look for their own result, for `takeProof`. */
  wantsProof?: boolean;
  /** Whether steps may change files, Calendar, and Reminders without their windows. */
  allowsDirect?: boolean;
  /** Tells what each window showed before the script opens the next one. */
  reportsEachWindow?: boolean;
  /** Shared by the scripts of one session, which can start an app before its script begins. */
  startedAhead?: StartedAhead;
}

export interface MacRunOutcome {
  text: string;
  /** Whether every step ran. */
  passed: boolean;
  shots: WindowShot[];
}

const MAX_SHOTS = 6;
const REF_AT_END = /\be\d+$/;
const KEYS_THAT_STAY =
  /^(?:(?:arrow-)?(?:up|down|left|right)|tab|space|backspace|(?:command|cmd)\+[abcivuxz])$/i;
/** Steps that leave the screen as it is. */
export const LOOKING: ReadonlySet<string> = new Set([
  "read",
  "wait",
  "gone",
  "expect",
  "screenshot",
]);
const CLICKS: ReadonlySet<string> = new Set(["click", "doubleClick", "rightClick"]);
/** Steps that note what they do to the focus, or leave it alone. */
const KEEPS_FOCUS_MOVE: ReadonlySet<string> = new Set([...CLICKS, ...LOOKING, "key", "menu"]);
/** Steps after which an alert may be what their author expected. */
const MAY_OPEN_ALERT: ReadonlySet<string> = new Set([
  "open",
  "click",
  "doubleClick",
  "rightClick",
  "menu",
  "key",
  "drag",
]);
const COMMAND_KEY = /\b(?:command|cmd|control|ctrl)\+/i;
const SCREEN_STILL = { stillMs: 100, timeoutMs: 1_000 };
/** A form fades out after the click or the key that closes it. */
const FORM_CLOSES_MS = 600;
/** A dialog comes up some time after the command for it, with nothing on the screen until then. */
const DIALOG_STILL = { stillMs: 400, timeoutMs: 1_500 };
const DIALOG_KEYS = /\b(?:command|cmd)\+(?:shift\+)?[sop]$/i;

const NEW_KEY = /^(?:command|cmd)\+n$/i;
const NEW_MENU_ITEM = /(?:>|→|›)\s*new\b[^>→›]*$/i;

/** Whether the step is a command to make something new. */
function makesNew({ action, text }: MacStep): boolean {
  if (action === "key") return NEW_KEY.test(text.trim());
  return action === "menu" && NEW_MENU_ITEM.test(text);
}

const NEW_LIST_KEY = /^(?:command|cmd)\+shift\+n$|^shift\+(?:command|cmd)\+n$/i;

/** Whether the step can open a sheet that asks for the name of a new list. */
const asksForName = ({ action, text }: MacStep) =>
  action === "menu" || (action === "key" && NEW_LIST_KEY.test(text.trim()));

const COPIES = /^(?:command|cmd)\+c$/i;

/** Whether the step leaves text selected that the script means to type over. */
function leavesSelected(step: MacStep, wasSelected = false): boolean {
  const { action, text, times = 1 } = step;
  if (action === "key" && COPIES.test(text.trim())) return wasSelected;
  if (action === "doubleClick" || action === "drag") return true;
  if (action === "click") return times > 1;
  return selectionAfter(step) !== undefined;
}

const pressesMore = ({ action, text }: MacStep) => action === "key" && /\s/.test(text.trim());

/** Whether the step only sends keys to what already has the focus, and none that runs a command. */
function onlySendsKeys(step: MacStep | undefined): boolean {
  if (!step) return false;
  if (step.action === "key") return !COMMAND_KEY.test(step.text);
  return step.action === "type" && !step.into && !step.role && !step.replace && !step.append;
}

/** A command after a text waits for the text on its own. */
function isCommand(step: MacStep | undefined): boolean {
  if (step?.action === "key") return COMMAND_KEY.test(step.text);
  return step?.action === "menu";
}

/** Whether the next step makes it needless to wait for what this one does to the screen. */
function needsNoSettle(step: MacStep, next: MacStep | undefined): boolean {
  // Text after a command waits for the focus to move, which tells more than a settled screen.
  if (isCommand(step) && next?.action === "type" && onlySendsKeys(next)) return true;
  if (canOpen(step)) return false;
  return onlySendsKeys(next) || (step.action === "type" && isCommand(next));
}

/** Whether the keys of the step can open a window or move the focus. */
function canOpen(step: MacStep): boolean {
  if (step.action === "key") return !KEYS_THAT_STAY.test(step.text.trim());
  return step.action === "type" && step.text.endsWith("\n");
}

/** Whether what shows now is still there after the step. */
export function keepsWindow(step: MacStep): boolean {
  if (LOOKING.has(step.action) || ["system", "direct"].includes(step.action)) return true;
  return ["type", "key"].includes(step.action) && !canOpen(step);
}

function asksForPicture({ action, body = [] }: MacStep): boolean {
  return action === "screenshot" || body.some(asksForPicture);
}

/** Whether the step acts on a place in a picture, whose effect its elements hardly tell. */
function pointsAtPixel(step: MacStep): boolean {
  return !LOOKING.has(step.action) && [targetOf(step), step.to].some(Array.isArray);
}

function isClickElsewhere({ point }: MacStep, next: MacStep): boolean {
  return CLICKS.has(next.action) && next.point !== undefined && `${next.point}` !== `${point}`;
}

function finishedNote({ field, kept, stored }: OpenEdit & { finished: true }): string {
  if (kept === undefined) {
    return `The edit in ${field} was still open and is finished now, so the field lost the focus.`;
  }
  const isClosed = `The form with ${field} was still open and is closed now.`;
  return stored
    ? `${isClosed} The app stored ${JSON.stringify(kept)}.`
    : `${isClosed} ${unconfirmedNote(kept)}`;
}

/** A window can show an item that the app never stores. */
function unconfirmedNote(kept: string): string {
  return `It held ${JSON.stringify(kept)}, and nothing confirms that the app stored it.`;
}

const UNDOES = /^(?:(?:command|cmd)\+z|(?:edit|edycja)\s*>\s*(?:undo|cofnij).*)$/i;

/** The title of a stored event, as in "Lunch, May 6, 2027 1:00 – 2:00 PM". */
const titleIn = (stored: string) => stored.split(",")[0]!.trim();

function closedFormNote(entry: string): string {
  return `A form has closed. ${unconfirmedNote(entry)}`;
}

const REASON_CUT = 120;

function inShort(reason: string): string {
  const [line] = reason.split("\n");
  return line!.length > REASON_CUT ? `${line!.slice(0, REASON_CUT)}…` : line!;
}

const LOST_TEXT = "but the field still reads as empty, so check that the text arrived";
const SAME_TEXT = "but the field reads as before, so check that the text arrived";
const OTHER_TEXT = "so check the text";
const NO_FIELD = "but no text field was active, so check that the text arrived";
const UNREAD_DATE = "but the field does not tell whether it took that, so check the date and time";
/** Nothing speaks against the text, so it is no warning. */
const UNCONFIRMED = "nothing confirms the text, as the field does not tell all it holds";
/** What has the keyboard when no part of a window or a page does. */
const HOLDS_NO_TEXT: ReadonlySet<string> = new Set(["AXWindow", "AXWebArea", "AXGroup"]);

const isNowhere = ({ role, takesText }: TextFocus) =>
  !takesText && role != null && HOLDS_NO_TEXT.has(role);

/** A key such as Return alone needs no field. */
function wentNowhere(text: string, before: TextFocus | undefined, now: TextFocus): boolean {
  return text.trim() !== "" && before !== undefined && isNowhere(before) && isNowhere(now);
}

/** Reminders says that the field of a reminder is empty, and shows its text on the screen. */
async function showsText(app: MacApp, text: string): Promise<boolean> {
  const lastLine = text.trimEnd().split("\n").at(-1)!.trim();
  const nodes = await readNodes(app).catch(() => []);
  const matches = findMatches(nodes, { text: lastLine, use: "see" });
  return matches.some(({ closeness }) => closeness <= 2);
}

/** What a form holds that is still open can be lost, and the window can show it all the same. */
async function hasUnsavedInput(app: MacApp): Promise<boolean> {
  return openEntriesIn(app).length > 0 || showsUnsaved(await readNodes(app));
}

const SKIPPED = "skipped, ";
/** Starts the note of an `expect` that proves nothing. */
const UNSAVED = "nothing shows yet that it is saved";
const LEFT_OPEN = "In";

/** Whether the note says that a step may not have done its work. */
export function isWarning(note: string): boolean {
  return [
    ALERT_OPEN,
    LOST_TEXT,
    SAME_TEXT,
    OTHER_TEXT,
    NO_FIELD,
    UNREAD_DATE,
    UNSAVED,
    NO_REACTION,
    NOTHING_SHARED,
    NOT_MOVED,
    UNSURE_PLACE,
    `: ${SKIPPED}`,
    `: ${LEFT_OPEN} `,
  ].some((text) => note.includes(text));
}

/** A page and an Electron app can say that an editor with text in it is empty. */
function lostText(app: MacApp, text: string, { takesText, empty }: TextFocus): boolean {
  const isNative = !app.lazyTree && app.page === undefined;
  return isNative && takesText === true && empty === true && /\S$/.test(text);
}

function typedIn({ text }: MacStep, context: StepContext, now: TextFocus): Typed {
  const { app, typedInto, typedField, typedText = text, typedAtEnd = false } = context;
  const isHidden = context.typedHidden;
  const isMessage = canSend(app);
  return {
    text: typedText,
    atEnd: typedAtEnd,
    isHidden,
    before: typedInto,
    now,
    field: typedField,
    isMessage,
  };
}

const UNDO_HINT = "`key command+z` takes it back";

/** What a text did that did not go where the field had its insertion point. */
function misplacedText({ replaced, start }: Place, held: string, isHidden = false): string {
  if (isHidden) {
    return replaced
      ? "the text took the place of what the field held"
      : "the text went to another place in the field than meant";
  }
  const now = `the field holds ${excerpt(held, start)} now`;
  return replaced
    ? `the text took the place of ${excerpt(replaced)}: ${now}`
    : `the text went to another place than meant: ${now}`;
}

const PASTES = /\b(?:command|cmd)\+v\b/i;
const ESCAPES = /\b(?:escape|esc)\b/i;
const RETURNS = /\b(?:enter|return)\b/i;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The app that the last script of this Mac left off in, so the next one can go on without `open`. */
let lastApp: MacApp | undefined;
/** The text that the last scripts typed last, which can still be in an open edit. */
let lastTyped: TypedText | undefined;

export class MacRun {
  private app = lastApp;
  private typed = lastTyped;
  private readonly variables = new Map<string, string>();
  private readonly notes: string[] = [];
  private readonly shots: WindowShot[] = [];
  private readonly ran: RanStep[] = [];
  private stepsRun = 0;
  /** What the last step saw of its own result. */
  private ownProof?: string;
  private outcome?: Outcome;
  private change?: DirectChange;
  /** What the last step that acted put in place of other words. */
  private replaced?: Replaced;
  /** The step before moved the insertion point or the selection, which an app can tell of late. */
  private movedCaret = false;
  private ownText?: { bundleId: string; text: string; element?: number | null };
  private readonly acted: Acted[] = [];
  private titlesAhead?: TitlesAhead;
  /** Since the last step that acted. */
  private earlyLook?: EarlyLook;
  /** The proof of the last step was read only once, right after its text went out. */
  isSeenOnce = false;
  private checks = 0;
  private opened = false;
  /** An `open` step of this script ran, so the screen before the next one is its work. */
  private hasOpened = false;
  /** The last step that acted was to make something new. */
  private madeNew = false;
  /** The app is still at work on the last step, and could miss a command. */
  private mayMissCommand = false;
  /** What had the focus before the last step, when that was a command and a text follows. */
  private focusBefore?: string;
  /** When the menu command of the last step was done, if it left the focus where it was. */
  private focusKeptAt?: number;
  /** The last step acted, so the screen may still be changing. */
  private changing = false;
  /** When the last text went out. */
  private typedAt = 0;
  /** The last step that acted did so at a point of a picture. */
  private pointedLast = false;
  /** The last step proved something. */
  private proven = false;
  /** The ref of the element that proved it. */
  private proof?: string;
  private typedSecret = false;
  private filledSecret = false;
  /** A picture was due, and is missing as a password shows. */
  private leftOutPicture = false;
  /** The text of the last look is of a page that a step has left, and the next one still loads. */
  private pageOnItsWay = false;
  /** A step that did not run asked for a picture, or the last one shows nothing of the points clicked since. */
  private wantsPicture = false;
  /** What is left to do needs a point of the picture. */
  private needsPicture = false;
  private needsAllRows = false;
  /** What tells of an entry that the app may not have saved. */
  private unconfirmed?: string;
  /** Entries whose form closed, and that nothing shows to be stored. */
  private readonly kept: string[] = [];
  /** Entries whose form closed, as the app shows them now. */
  private readonly stored: string[] = [];
  /** New events that an undo took back. */
  private readonly takenBack: OpenForm[] = [];
  private readonly eventForms = new EventForms();
  private readonly eventEdits = new EventEdits();
  /** Tells of the event form that the script left open for another app. */
  private leftEventForm?: string;
  /** A click or a key went out since the script last looked at its open forms. */
  private mayCloseForm = false;
  /** The last step that acted could open an alert. The step before the script is unknown. */
  mayOpenAlert = true;
  private refusedSelection = false;
  /** The app ahead of the last step that acted in it. */
  private stateBefore?: AppState;
  /** The last step that acted is a command that often shows a dialog. */
  private mayShowDialog = false;
  /** The step before pressed the keys that open or save a document, or print it. */
  private pressedDialogKeys = false;
  /** The script only opens things and looks at them, so what a picture shows is its result. */
  private onlyLooks = false;
  /** The app of the script has come to the front in it. */
  inFront = false;
  /** The script ends on an app it has just opened, and no window of it shows. */
  private showsNothing = false;
  private readonly startedAhead: StartedAhead;
  /** The step before, when it was optional and failed. */
  private skipped?: { step: MacStep; number: string };

  constructor(private readonly options: MacRunOptions) {
    this.startedAhead = options.startedAhead ?? new Map();
  }

  async run(steps: readonly MacStep[]): Promise<MacRunOutcome> {
    await assertMacCanBeDriven();
    const started = Date.now();
    this.onlyLooks = steps.every(({ action }) => action === "open" || LOOKING.has(action));
    void this.startLaterApps(steps);
    const failure = await this.runAll(steps);
    const edit = failure === undefined ? await this.endEdit(() => this.letFinish()) : undefined;
    const form = failure === undefined ? await this.followForms() : undefined;
    const eventForm = failure === undefined ? await this.openEventForm() : undefined;
    lastApp = this.app;
    lastTyped = edit?.finished === false || failure !== undefined ? this.typed : undefined;
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const checked = this.checks > 0 ? `, ${this.checks} checked` : "";
    const ran = `every step ran (${this.stepsRun} in ${seconds} s${checked})`;
    if (edit?.finished) this.notes.push(finishedNote(edit));
    else if (edit?.needsPicture) this.needsPicture = true;
    for (const entry of form?.closed ?? []) this.notes.push(closedFormNote(entry));
    const screen = await this.screen(failure !== undefined);
    const open = this.showsNothing
      ? `${this.app?.name} has opened no window`
      : edit?.finished === false && edit.reason;
    const left = open || form?.open || eventForm || this.unconfirmed;
    if (this.unconfirmed && (open || failure)) this.notes.push(`Also check: ${this.unconfirmed}.`);
    const end = left ? `Not done yet: ${left}. Otherwise ${ran}.` : `Done: ${ran}.`;
    const headline = failure ?? end;
    const report = [headline, ...this.notes, screen].join("\n");
    const passed = failure === undefined && !this.showsNothing;
    rememberScript({ steps: this.ran, passed: passed && !left });
    return { text: redactSecrets(report, typedSecrets()), passed, shots: this.shots };
  }

  /** Starts the apps of later steps behind the one in use, which takes the wait out of their `open`. */
  private async startLaterApps(steps: readonly MacStep[]): Promise<void> {
    const [, ...later] = steps.filter(({ action }) => action === "open");
    for (const { text } of later.filter(namesApp)) await startAhead(text, this.startedAhead);
  }

  private async runAll(steps: readonly MacStep[]): Promise<string | undefined> {
    for (const [index, step] of steps.entries()) {
      const failure = await this.runNext(step, `${index + 1}`, steps[index + 1]);
      if (failure === undefined) continue;
      const later = steps.slice(index + 1);
      if (later.some(asksForPicture)) this.wantsPicture = true;
      const left = later.length;
      const before = index > 0 ? ` Steps before it ran: do not repeat them.` : "";
      const after = left > 0 ? ` ${left} after it did not run.` : "";
      return `Step ${index + 1} of ${steps.length} (${nameOfStep(step)}) failed: ${failure}.${before}${after}`;
    }
    return undefined;
  }

  /** Runs a step after the ones before it, and returns why it failed, if it did. */
  async runNext(step: MacStep, number: string, next?: MacStep): Promise<string | undefined> {
    const written = await this.asRepeatable(step);
    const failure = await this.runStep(step, number, next);
    if (failure !== undefined && !(await this.caughtUp(step, number, next))) return failure;
    this.ran.push(written);
    return undefined;
  }

  /** The app that the next step acts on. */
  get currentApp(): MacApp | undefined {
    return this.app;
  }

  /** Goes on in an app that is in front, as after an `open`. */
  startIn(app: MacApp): void {
    this.app = app;
    this.inFront = true;
    // The user can have selected something else since the last script.
    app.selection = undefined;
    app.isToTypeOver = undefined;
  }

  valueOf(variable: string): string | undefined {
    return this.variables.get(variable);
  }

  /** What the steps told since the last call. */
  takeNotes(): string[] {
    return this.notes.splice(0);
  }

  /** What the last step changed without an app, if it did. */
  takeChange(): DirectChange | undefined {
    const { change } = this;
    this.change = undefined;
    return change;
  }

  /** Whether a step since the last call put a text into a field for a secret. */
  takeSecret(): boolean {
    const { filledSecret } = this;
    this.filledSecret = false;
    return filledSecret;
  }

  get isSelectionRefused(): boolean {
    return this.refusedSelection;
  }

  /** What the last step saw of its own result, if it did. */
  takeProof(): string | undefined {
    const { ownProof } = this;
    this.ownProof = undefined;
    return ownProof;
  }

  /** Finishes the edit that the steps left open, and returns what is left to do, if anything. */
  async finishEdit(): Promise<string | undefined> {
    const edited = await this.endEventEdits();
    if (edited) this.forgetEarlyLook();
    if (edited?.left) return edited.left;
    const edit = await this.endEdit(() => this.letFinish());
    if (edit) this.forgetEarlyLook();
    const { open } = await this.followForms();
    const eventForm = await this.openEventForm();
    if (edit?.finished === false) {
      if (!edit.holdsEntry) this.typed = undefined;
      if (edit.needsPicture) this.needsPicture = true;
      return edit.reason;
    }
    this.typed = undefined;
    return open ?? eventForm;
  }

  /** What became of the stored events that the steps edited. */
  private async endEventEdits(): Promise<EndedEdits | undefined> {
    if (!hasEventForms(this.app)) return undefined;
    await this.letFinish();
    const ended = await this.eventEdits.end(this.app);
    if (!ended) return undefined;
    const names = [...ended.stored, ...ended.unconfirmed];
    const isNamed = (entry: string) => names.some((name) => name.startsWith(`${entry},`));
    this.kept.splice(0, Infinity, ...this.kept.filter((entry) => !isNamed(entry)));
    ended.stored.forEach((entry) => this.noteStored(entry));
    ended.unconfirmed.forEach((entry) => this.noteKept(entry));
    if (ended.needsPicture) this.needsPicture = true;
    this.typed = undefined;
    return ended;
  }

  private noteForm(app: MacApp, entry: Entry, field: LeanNode): void {
    if (!entry.inPopover) return;
    noteOpenForm({
      app,
      node: field,
      reason: formStillOpen(field),
      entry: entry.text,
      shown: itemsOf(app, field),
      text: eventFormIn(app, app.seen ?? [])?.text,
      script: this,
    });
  }

  /** An event form that is open at the end, so that nothing in it is stored yet. */
  private async openEventForm(): Promise<string | undefined> {
    if (!hasEventForms(this.app)) return this.leftEventForm;
    const open = await this.eventForms.openAtEnd(this.app, this.typed?.entry?.text);
    if (!open) return undefined;
    if (!open.isOwn) return userFormReason(open.form);
    return open.isTyped ? formStillOpen(open.form.title) : undefined;
  }

  private noteKept(entry: string): void {
    if (!this.kept.includes(entry)) this.kept.push(entry);
  }

  /** An event that was taken back can be made again on another day. */
  private noteStored(stored: string): void {
    this.stored.push(stored);
    const isMadeAgain = ({ entry = "" }: OpenForm) => isPartOf(titleIn(stored), entry);
    const again = this.takenBack.filter(isMadeAgain).map(({ entry }) => entry);
    this.kept.splice(0, Infinity, ...this.kept.filter((entry) => !again.includes(entry)));
  }

  /** The open form of an event that this script has made, which holds nothing stored yet. */
  private newEvent(app: MacApp): OpenForm | undefined {
    if (!hasEventForms(app) || app.openEvent) return undefined;
    return openFormsOf(this, app).find(
      (form) => form.script === this && form.entry !== undefined && isIn(app, form)
    );
  }

  /** An undo goes to the date picker while that is open, and not to the form. */
  private async closeDatePicker(form: OpenForm): Promise<void> {
    const { app } = form;
    if (!isBehindDatePicker(form, await readNodes(app))) return;
    await macosPressKeys(app.api, "escape", { settle: true });
  }

  /** Requires that an undo removed the new event, and not only a change of it. */
  private async requireTakenBack(app: MacApp, form: OpenForm): Promise<void> {
    const { entry = "", shown, node } = form;
    if (!(await isTakenBack(app, shown ?? { title: node.value?.trim() ?? "", items: [] }))) {
      throw new Error(
        `the new event ${JSON.stringify(entry)} is still there, as only a change of it was taken back: look at the screen before anything else`
      );
    }
    const others = this.stored.filter((stored) => !isPartOf(titleIn(stored), entry));
    this.stored.splice(0, Infinity, ...others);
    forgetOpenForms((open) => open.script === this && open.entry === entry);
    this.typed = undefined;
    this.takenBack.push(form);
    this.noteKept(entry);
  }

  /** Looks again at the forms that were left open, and tells the entries of closed ones that the app may have lost. */
  private async followForms(): Promise<{ open?: string; closed: string[] }> {
    const followed = openFormsOf(this, this.app);
    if (followed.length === 0) return { closed: [] };
    await this.letFinish();
    const gone = await takeClosed(followed, this.mayCloseForm ? FORM_CLOSES_MS : 0);
    this.mayCloseForm = false;
    const closed: string[] = [];
    for (const { app, entry, shown, text } of gone) {
      if (entry === undefined) continue;
      if (shown && (await isStored(app, shown))) this.noteStored(text ?? shown.title);
      else closed.push(entry);
    }
    closed.forEach((entry) => this.noteKept(entry));
    const left = openFormsOf(this, this.app);
    const open = left.find((form) => isIn(this.app, form)) ?? left[0];
    if (!open) return { closed };
    if (!isIn(this.app, open)) return { open: `in ${open.app.name}, ${open.reason}`, closed };
    if (open.entry !== undefined) this.needsPicture = true;
    return { open: open.reason, closed };
  }

  /** Tells once of an entry that the app may not have saved, whatever the screen shows. */
  takeUnconfirmed(): string | undefined {
    const { unconfirmed } = this;
    this.unconfirmed = undefined;
    return unconfirmed;
  }

  /** Entries whose form closed in this script, which nothing shows to be stored. */
  get unconfirmedEntries(): readonly string[] {
    return this.kept;
  }

  /** Entries whose form was still open at the last look at it. */
  get openEntries(): readonly string[] {
    return openFormsOf(this, this.app).flatMap(({ entry }) => entry ?? []);
  }

  /** Entries whose form closed in this script, with the day and time that the app holds. */
  get storedEntries(): readonly string[] {
    return this.stored;
  }

  /** What the window shows now, with a picture when asked for, or when its elements leave something out. */
  async look(
    withPicture = false,
    closer?: { part?: number[] }
  ): Promise<{ text: string; shots: WindowShot[]; showsSecret: boolean; pageOnItsWay: boolean }> {
    this.proven = false;
    this.pageOnItsWay = false;
    this.leftOutPicture = false;
    const { open: form } = await this.followForms();
    const open = form ?? (await this.openEventForm());
    if (closer && this.app) lookCloser(this.app, closer.part);
    if (withPicture || closer) this.needsPicture = true;
    this.needsAllRows = true;
    const text = await this.screen(false);
    this.needsPicture = this.needsAllRows = false;
    const closed = this.kept.map(closedFormNote);
    const all = [...closed, ...(open ? [`Not done yet: ${open}.`] : []), text].join("\n");
    return {
      text: redactSecrets(all, typedSecrets()),
      shots: this.shots.splice(0),
      showsSecret: this.leftOutPicture,
      pageOnItsWay: this.pageOnItsWay,
    };
  }

  private async asRepeatable(step: MacStep): Promise<RanStep> {
    const nodes = this.app && holdsRef(step) ? await readNodes(this.app).catch(() => []) : [];
    return repeatable(step, nodes);
  }

  /**
   * Whether the step runs after all: the optional step before it was skipped, and
   * what that one waits for shows by now, such as a dialog that came late.
   */
  private async caughtUp(step: MacStep, number: string, next?: MacStep): Promise<boolean> {
    const late = this.skipped;
    this.skipped = undefined;
    if (!late) return false;
    const optional = { ...late.step, optional: false, timeout: 0 };
    if ((await this.runStep(optional, late.number, step)) !== undefined) return false;
    return (await this.runStep(step, number, next)) === undefined;
  }

  private nameOf(step: MacStep): string {
    return this.filledSecret ? secretStepName(step) : nameOfStep(step);
  }

  /** Runs one step and returns why it failed, if it did and may not be skipped. */
  private async runStep(
    written: MacStep,
    number: string,
    next?: MacStep
  ): Promise<string | undefined> {
    this.options.signal?.throwIfAborted();
    let step = written;
    const started = performance.now();
    const isLooking = LOOKING.has(step.action);
    if (!isLooking) this.forgetEarlyLook();
    try {
      step = withVariables(written, this.variables);
      this.ownProof = undefined;
      this.refusedSelection = false;
      this.isSeenOnce = false;
      this.outcome = undefined;
      const note = await this.perform(step, number, next);
      if (this.app && !LOOKING.has(step.action)) this.app.seen = undefined;
      this.stepsRun++;
      this.skipped = undefined;
      this.noteActed(step, number, true);
      if (isLooking && this.app) this.earlyLook?.noteShown(this.app);
      else if (!isLooking && (!next || LOOKING.has(next.action))) this.lookEarly();
      if (note) this.notes.push(`${number} ${this.nameOf(step)}: ${note}`);
      return undefined;
    } catch (err) {
      this.options.signal?.throwIfAborted();
      if (err instanceof NeedsConsent) throw err;
      this.refusedSelection = err instanceof SelectionRefused;
      this.noteActed(step, number, false);
      const blocked = await assertMacCanBeDriven().catch((refusal: unknown) => refusal);
      const reason = messageOf(blocked ?? err).replace(/\.$/, "");
      if (blocked || !step.optional) return reason;
      this.notes.push(`${number} ${this.nameOf(step)}: ${SKIPPED}${inShort(reason)}`);
      this.skipped = { step: written, number };
      return undefined;
    } finally {
      logDesktopTiming({ step: this.nameOf(step), ms: Math.round(performance.now() - started) });
    }
  }

  private async perform(
    step: MacStep,
    number: string,
    next: MacStep | undefined
  ): Promise<string | undefined> {
    const { action } = step;
    const consent = step.agreed ? guardAfterYes(step.agreed) : this.options.consent;
    if (action === "system") {
      this.ownProof = await setSystem(step.text);
      return this.ownProof;
    }
    if (action === "direct") return this.runDirect(step);
    if (action === "open") {
      await consent?.beforeOpen(step);
      await this.leaveApp(number);
    }
    this.proven = false;
    if (action === "screenshot") await this.letSettle();
    this.changing = !LOOKING.has(action);
    if (this.changing) this.pointedLast = pointsAtPixel(step);
    if (pointsAtPixel(step)) this.wantsPicture = true;
    if (action === "open") {
      this.app = await this.openTarget(step);
      this.stateBefore = undefined;
      this.opened = true;
      this.inFront = true;
      this.mayOpenAlert = true;
      this.mayShowDialog = false;
      this.hasOpened = true;
      this.mayMissCommand = this.app.starting || this.app.lazyTree;
      if (this.options.wantsProof && namesApp(step)) {
        this.ownProof = await undisturbed(this.app, await openProof(this.app));
      }
      return undefined;
    }
    if (action === "each") return this.repeat(step, number);
    if (!this.app) throw new Error("no app is open yet: start with an `open` step");
    await letMenuFade(this.app);
    await letButtonTurnSettings(this.app, this.options.signal);
    await letPageLoad(this.app, step, this.options.signal);
    if (LOOKING.has(action)) await letPageOpen(this.app, this.options.signal);
    else if (!CLICKS.has(action)) await letSheetClose(this.app, this.options.signal);
    this.app.leaving = undefined;
    this.app.fileCount = undefined;
    const state = await requireExpectedScreen(this.app, step, this);
    if (!LOOKING.has(action) && action !== "scroll") {
      this.stateBefore = state;
      await this.eventForms.spareUserForm(this.app, step, this.typed?.entry?.text);
      if (hasEventForms(this.app)) await this.eventEdits.beforeStep(this.app);
    }
    const undoes = UNDOES.test(step.text.trim()) && (action === "key" || action === "menu");
    const newEvent = this.newEvent(this.app);
    if (undoes && newEvent) await this.closeDatePicker(newEvent);
    else await this.saveForm(step, number);
    const dialogMayOpen = this.pressedDialogKeys;
    this.pressedDialogKeys = action === "key" && DIALOG_KEYS.test(step.text.trim());
    if (!LOOKING.has(action)) {
      this.inFront = true;
      this.mayOpenAlert = MAY_OPEN_ALERT.has(action);
      this.mayShowDialog = action === "menu" || this.pressedDialogKeys;
    }
    const typedHere = this.typed?.bundleId === this.app.api.bundleId ? this.typed : undefined;
    this.isSeenOnce = action === "type" && next !== undefined;
    const context: StepContext = {
      app: this.app,
      signal: this.options.signal,
      afterOpening: this.opened,
      focusBefore: this.focusBefore,
      focusKeptAt: this.focusKeptAt,
      dialogMayOpen,
      afterNew: this.madeNew && this.focusKeptAt === undefined,
      mayMissCommand: this.mayMissCommand,
      keysFollow: needsNoSettle(step, next),
      afterPoint: this.pointedLast,
      clickFollows: next && isClickElsewhere(step, next),
      typedAt: this.typedAt,
      consent,
      menuItem: this.options.menuItem,
      wantsProof: this.options.wantsProof && next === undefined,
      keepsOutcome: this.options.wantsProof,
      checksQuit: this.options.wantsProof,
      goneNext: this.options.wantsProof && next?.action === "gone" ? next.text : undefined,
      entry: typedHere?.entry,
      ownText: this.ownText?.bundleId === this.app.api.bundleId ? this.ownText.text : undefined,
      ownTextElement: this.ownText?.element,
      stateBefore: this.stateBefore,
      titlesAhead: this.titlesAhead,
    };
    this.titlesAhead = await this.titlesOfNext(step, next);
    this.opened = ["click", "doubleClick", "rightClick", "menu"].includes(action);
    this.madeNew = makesNew(step);
    this.mayMissCommand = action === "menu" || canOpen(step);
    this.focusBefore = await this.focusToLeave(step, next);
    this.focusKeptAt = undefined;
    if (CLICKS.has(action) || action === "key") this.mayCloseForm = true;
    if (this.typed && isCommand(step) && !PASTES.test(step.text)) this.typed.commanded = true;
    const undone = await this.replacedBefore(step, context.app);
    const acting = this.act(step, context).finally(() => {
      this.filledSecret ||= context.typedHidden === true;
    });
    const note = await this.followed(acting, step, context.app);
    if (undone) await undoRest(context.app, undone);
    if (undoes && newEvent) await this.requireTakenBack(context.app, newEvent);
    if (action === "type")
      this.ownText = {
        bundleId: context.app.api.bundleId,
        text: step.text.trim(),
        element: context.typedInto?.element,
      };
    if (action === "key") this.ownText = undefined;
    if (!LOOKING.has(action)) {
      this.movedCaret = action === "key" || CLICKS.has(action);
      const { app } = context;
      app.isToTypeOver = context.clicksOffer === true || leavesSelected(step, app.isToTypeOver);
    }
    this.outcome = context.outcome;
    if (context.hasQuit) {
      this.leaveQuitApp(context.app);
      this.ownProof = context.proof;
      return note;
    }
    await this.noteNewAlert(step, number, context);
    if (!KEEPS_FOCUS_MOVE.has(action)) {
      this.app.focusMove = undefined;
      this.app.clickedField = undefined;
      this.app.clickedInput = undefined;
    }
    if (!LOOKING.has(action) && !CLICKS.has(action)) {
      context.app.selection = selectionAfter(step, context.app.selection);
    }
    this.ownProof = await undisturbed(context.app, context.proof);
    return note;
  }

  private async titlesOfNext(step: MacStep, next?: MacStep): Promise<TitlesAhead | undefined> {
    const isAsked = this.options.wantsProof && next?.action === "type" && asksForName(step);
    if (!this.app || !isAsked) return undefined;
    return { text: next.text, titles: await titlesToMake(this.app, next.text) };
  }

  private async runDirect({ text, agreed }: MacStep): Promise<string | undefined> {
    const { signal, allowsDirect = false } = this.options;
    requireAllowed(text, allowsDirect);
    const result = await runDirect(text, {
      agreed,
      signal,
      frontFolder: () => this.frontFolder(),
      selectedPaths: () => this.selectedPaths(),
    });
    const { proof, note, change, outcome } = result;
    this.ownProof = proof;
    this.change = change;
    this.outcome = outcome;
    return note;
  }

  private async selectedPaths(): Promise<string[]> {
    if (this.app?.api.bundleId !== FINDER) throw new Error("Finder is not in front");
    const { api, selection } = this.app;
    const { paths, isComplete } = await selectedPaths(api);
    if (isComplete) return paths;
    if (paths.length === (await selectedFiles(api, selection?.only))?.count) return paths;
    throw new SelectionRefused(
      "more files can be selected than Finder shows, so nothing was changed: name the file, or run menu View > as List, which keeps them selected, and try again without selecting anything anew"
    );
  }

  private async frontFolder(): Promise<string | null | undefined> {
    return this.app?.api.bundleId === FINDER ? finderFolder(this.app.api) : undefined;
  }

  private async noteNewAlert(
    step: MacStep,
    number: string,
    { app, keysFollow }: StepContext
  ): Promise<void> {
    const mayShowIt = MAY_OPEN_ALERT.has(step.action) || ["gone", "expect"].includes(step.action);
    if (!mayShowIt || keysFollow) return;
    const alert = await alertSince(this.stateBefore, app).catch(() => undefined);
    if (!alert) return;
    this.proven = false;
    this.notes.push(`${number} ${this.nameOf(step)}: ${alertText(alert)}`);
  }

  /** Looks after the step, also one that failed, what it made of a stored event. */
  private async followed<T>(act: Promise<T>, { action }: MacStep, app: MacApp): Promise<T> {
    let isRefused = false;
    try {
      return await act;
    } catch (err) {
      isRefused = err instanceof NeedsConsent;
      throw err;
    } finally {
      if (isRefused) app.judgedEdit = undefined;
      else if (hasEventForms(app) && !LOOKING.has(action)) {
        await this.eventEdits.afterStep(app, !["type", "key"].includes(action)).catch(() => {});
      }
    }
  }

  /** A step that failed can have acted too, and so have replaced what one before it set. */
  private noteActed({ action, text }: MacStep, number: string, isDone: boolean): void {
    if (LOOKING.has(action) || action === "scroll") return;
    const changesMac = action === "system";
    const bundleId =
      action === "direct" ? directBundleId(text) : changesMac ? undefined : this.app?.api.bundleId;
    this.acted.push({ step: Number(number), bundleId, isDone, outcome: this.outcome });
  }

  private lookEarly(): void {
    if (!this.options.wantsProof || this.typedSecret) return;
    this.earlyLook = new EarlyLook(this.acted.flatMap(({ outcome }) => outcome ?? []));
  }

  /** For whatever acts and is no step of the script. */
  forgetEarlyLook(): void {
    this.earlyLook?.stop();
    this.earlyLook = undefined;
  }

  /** Whether what each step set holds now. */
  prove(): Promise<Verdict[]> {
    this.earlyLook?.stop();
    return judgeSteps(this.acted, hasUnsavedInput, this.earlyLook);
  }

  /** Nothing is left to finish or to wait for in an app that has quit. */
  private leaveQuitApp(app: MacApp): void {
    this.typed = undefined;
    this.changing = false;
    for (const { entry } of openEntriesIn(app)) this.noteKept(entry!);
    forgetOpenForms((form) => isIn(app, form));
  }

  private async act(step: MacStep, context: StepContext): Promise<string | undefined> {
    switch (step.action) {
      case "click":
        return this.click(step, context);
      case "doubleClick":
        return this.click(step, context, { clickCount: 2 });
      case "rightClick":
        return this.click(step, context, { button: "right" });
      case "menu": {
        const note = await chooseMenu(step, context);
        this.focusKeptAt = context.focusKeptAt;
        return note;
      }
      case "type":
        return this.type(step, context);
      case "replace":
        return this.replaceWord(step, context);
      case "key": {
        this.opened = canOpen(step);
        if (RETURNS.test(step.text)) await this.noteEntry(context.app);
        const input = ESCAPES.test(step.text) ? await this.unsavedInput(context.app) : undefined;
        const note = await pressKeys(step, context);
        if (input) await this.noteDropped(context.app, input);
        if (PASTES.test(step.text)) await this.noteTyped(context.app);
        if (RETURNS.test(step.text)) await this.followReturn(context.app);
        if (RETURNS.test(step.text)) context.app.leaving = leavingByReturn(context.app);
        leavePage(context.app, context.pageAtReturn, "key");
        return note;
      }
      case "drag":
        return drag(step, context);
      case "scroll":
        await scroll(step, context);
        return undefined;
      case "read":
        return this.read(step, context);
      case "wait":
        await waitFor(step, context);
        return undefined;
      case "gone":
        await waitUntilGone(step, context);
        return undefined;
      case "expect":
        return this.expect(step, context);
      case "screenshot":
        if (this.typedSecret)
          throw new Error("a secret was typed, so no picture is taken after it");
        this.keepShot(await takeShot(context.app));
        this.wantsPicture = false;
        return undefined;
    }
  }

  /** The next step can be unknown yet, and a text then still has to wait for the focus to move. */
  private async focusToLeave(step: MacStep, next?: MacStep): Promise<string | undefined> {
    const opensFirst = isCommand(step) && (step.action === "menu" || canOpen(step));
    const mayTypeNext = next === undefined || next.action === "type";
    if (!this.app || !opensFirst || !mayTypeNext) return undefined;
    return currentFocus(this.app);
  }

  private async leaveApp(number: string): Promise<void> {
    // The report of an earlier script told of what that one left open.
    const isNew = this.typed !== lastTyped;
    const edit = isNew ? await this.endEdit(() => this.letSettle()) : undefined;
    if (edit) {
      const told = edit.finished
        ? finishedNote(edit)
        : `${LEFT_OPEN} ${this.app?.name}, ${edit.reason}.`;
      this.notes.push(`Before ${number}: ${told}`);
    }
    this.leftEventForm = await this.openEventForm();
    await this.noteScreenLeft(number);
  }

  private async noteTyped(app: MacApp, text = ""): Promise<TextFocus> {
    const focus = await textFocus(app);
    const returned = text.endsWith("\n");
    const { element } = focus;
    const { entry } = app;
    this.typed = { bundleId: app.api.bundleId, element, returned, commanded: false, entry };
    return focus;
  }

  /** An app that is only brought to the front keeps the picture whose points the script may name. */
  private async openTarget(step: MacStep): Promise<MacApp> {
    const before = this.app;
    const { startedAhead, options } = this;
    const app = await openTarget(step, { ...options, startedAhead });
    const isSame = namesApp(step) && !app.starting && before?.api === app.api;
    if (isSame) keepPictureOf(before, app);
    return app;
  }

  /** Notes the entry that a Return is about to end, or that another one goes out after it. */
  private async noteEntry(app: MacApp): Promise<void> {
    const { typed } = this;
    if (typed?.bundleId !== app.api.bundleId) return;
    if (!typed.returned) typed.entry = entryIn(await readNodes(app));
    else if (typed.entry && typed.form === undefined) typed.entry.endedAt = Date.now();
  }

  /** What the script typed into the open form that has the focus. */
  private async unsavedInput(app: MacApp): Promise<string | undefined> {
    if (this.typed?.bundleId !== app.api.bundleId) return undefined;
    const nodes = await readNodes(app);
    const field = focusedLean(nodes);
    if (!field || !isUnsaved(field, nodes)) return undefined;
    return this.typed.entry?.text ?? field.value;
  }

  /** Escape closes a form without its input, as the tags of Finder do. */
  private async noteDropped(app: MacApp, input: string): Promise<void> {
    const isGone = (nodes: LeanNode[]) => !showsUnsaved(nodes) || undefined;
    const { found } = await readUntil(app, isGone, { timeoutMs: FORM_CLOSES_MS });
    if (!found) return;
    if (openEntriesIn(app).length > 0) await this.followForms();
    else this.noteKept(input);
    this.typed = undefined;
  }

  /** Waits for what a Return makes of the entry it ended, so no later step comes in between. */
  private async followReturn(app: MacApp): Promise<void> {
    const { typed } = this;
    if (typed?.bundleId !== app.api.bundleId) return;
    typed.returned = true;
    this.eventEdits.noteReturn(app, typed.entry);
    if (!typed.entry?.inPopover || typed.form !== undefined) return;
    const form = await formAfter(app, typed.entry);
    typed.form = form?.handle;
    if (form) {
      this.noteForm(app, typed.entry, form);
      this.mayCloseForm = false;
    }
    if (typed.form !== undefined) return;
    const other = eventFormIn(app, app.seen ?? []);
    if (other && other.title.handle !== typed.entry.field) this.noteKept(typed.entry.text);
    if (!(await isUnconfirmed(app, typed.entry))) return;
    const text = JSON.stringify(typed.entry.text);
    this.noteKept(typed.entry.text);
    typed.entry = undefined;
    this.unconfirmed ??= `the popover in ${app.name} closed after ${text}, and nothing shows that the app saved it, because a window can show an item that is not saved: check that it is kept`;
  }

  /** Finishes what the script typed and left open, or tells how to. */
  private async endEdit(settle: () => Promise<void>): Promise<OpenEdit | undefined> {
    const { app, typed } = this;
    if (!app || typed?.bundleId !== app.api.bundleId) return undefined;
    await settle();
    const open = await this.eventForms.openAtEnd(app, typed.entry?.text);
    if (open && !open.isOwn) {
      if (typed.entry && typed.form === undefined) this.noteKept(typed.entry.text);
      return { finished: false, reason: userFormReason(open.form) };
    }
    const edit = await endOpenEdit(app, typed).catch(() => undefined);
    if (edit?.finished) this.changing = true;
    if (edit?.finished && edit.kept !== undefined) {
      if (edit.stored) this.noteStored(edit.kept);
      else this.noteKept(edit.kept);
      forgetOpenForms((form) => form.script === this && form.entry === typed.entry?.text);
      this.typed = undefined;
    }
    if (edit?.finished === false && edit.form) {
      const entry = edit.holdsEntry && typed.entry?.inPopover ? typed.entry.text : undefined;
      noteOpenForm({ app, node: edit.form, reason: edit.reason, entry, script: this });
    }
    return edit;
  }

  /** A command that goes out while a form is open would act on the form. */
  private async saveForm(step: MacStep, number: string): Promise<void> {
    if (!isCommand(step)) return;
    const { typed } = this;
    const isEntered = typed?.returned === true && typed.entry?.inPopover === true;
    if (typed?.form !== undefined || isEntered) {
      const edit = await this.endEdit(() => this.letSettle());
      if (edit?.finished) this.notes.push(`Before ${number}: ${finishedNote(edit)}`);
    }
    await this.followForms();
    const [open] = openEntriesIn(this.app!);
    if (open) throw new Error(`the command was not sent, because ${open.reason}`);
  }

  /** Tells what the window showed that the script leaves for another one, so nobody has to go back to look. */
  private async noteScreenLeft(number: string): Promise<void> {
    if (!this.app || !this.hasOpened || this.typedSecret || !this.options.reportsEachWindow) return;
    await this.letSettle();
    const nodes = await readNodes(this.app);
    if (nodes.length === 0) return;
    await readWholeDocument(this.app, nodes);
    this.notes.push(
      `Before ${number}, ${leftScreenText(this.app, nodes, await documentText(this.app))}`
    );
    if (showsPicture(nodes)) await this.addPicture(`before step ${number}`);
  }

  private async click(
    step: MacStep,
    context: StepContext,
    kind?: ClickKind
  ): Promise<string | undefined> {
    if (this.typed && context.entry && this.typed.form === undefined) {
      const form = await formAfter(context.app, context.entry);
      this.typed.form = form?.handle;
      if (form) this.noteForm(context.app, context.entry, form);
    }
    const note = await click(targetOf(step), step, context, kind);
    const isOutside = context.leavesEdit || (step.point && this.typed?.form !== undefined);
    if (this.typed && isOutside) this.typed.left = true;
    return note;
  }

  private async type(step: MacStep, context: StepContext): Promise<string | undefined> {
    context.app.entry = undefined;
    try {
      const isReturned = step.text.endsWith("\n");
      const note = await this.typeResolved(step, context);
      let remark: string | undefined;
      const focus = await this.noteTyped(context.app, step.text);
      if (this.typed?.returned) await this.followReturn(context.app);
      if (isReturned) context.app.leaving = leavingByReturn(context.app);
      leavePage(context.app, context.pageAtReturn, "key");
      if (context.typedDate) return this.noteDate(context, note, focus);
      if (wentNowhere(step.text, context.typedInto, focus))
        return [note, NO_FIELD].filter(Boolean).join("; ");
      if (context.keepsOutcome && !this.typedSecret && !mayBeMisplaced(context)) {
        const checked = await this.requireInPlace(typedIn(step, context, focus), context);
        const { typed, doubt } = checked;
        if (doubt) return [note, doubt].filter(Boolean).join("; ");
        remark = checked.remark;
        const { titlesToMake: titles } = context;
        context.outcome ??= titles
          ? newRemindersOutcome(context.app, titles)
          : textOutcome(context.app, typed, context.typedHandle);
        context.proof = await textProof(context.app, typed, !this.isSeenOnce);
      }
      const date = this.typedSecret ? undefined : await shownDate(context.app, focus);
      if (date) return [note, `it shows ${JSON.stringify(date)} now`].filter(Boolean).join("; ");
      const mayBeLost = !context.keysFollow && lostText(context.app, step.text, focus);
      const isLost = mayBeLost && !(await showsText(context.app, step.text));
      return [note, isLost ? LOST_TEXT : remark].filter(Boolean).join("; ") || undefined;
    } catch (err) {
      if (context.app.entry) await this.noteTyped(context.app, "\n");
      throw err;
    } finally {
      this.typedAt = Date.now();
    }
  }

  /** A time without its half of the day can be right in both, so the proof tells what the field shows. */
  private async noteDate(
    context: StepContext,
    note: string | undefined,
    focus: TextFocus
  ): Promise<string> {
    const { arrival, shown } = context.typedDate!;
    const now = shown && `it shows ${JSON.stringify(shown)} now`;
    if (arrival === "right" && isDateFocus(focus)) {
      const label = focusedLean(await readNodes(context.app))?.label;
      context.proof = `the field${label ? ` ${JSON.stringify(label)}` : ""} shows ${JSON.stringify(shown)}`;
    }
    return [note, now, arrival === "unknown" && UNREAD_DATE].filter(Boolean).join("; ");
  }

  /** Throws when the text took the place of another one, or stands elsewhere than the step put it. */
  private async requireInPlace(
    typed: Typed,
    { app }: StepContext
  ): Promise<{ typed: Typed; doubt?: string; remark?: string }> {
    const { text, before, atEnd } = typed;
    if (!before?.takesText || text === "") return { typed };
    const { arrival, now } = await settledArrival(app, { ...typed, typed: text, before });
    const settled = { ...typed, now };
    const hasReturn = text.includes("\n");
    if (hasReturn && ["unchanged", "unknown"].includes(arrival.kind)) return { typed: settled };
    if (arrival.kind === "unchanged" && wholeOf(before))
      return { typed: settled, doubt: SAME_TEXT };
    const isInField = now.element === before.element;
    if (arrival.kind === "unknown" && isInField) return { typed: settled, remark: UNCONFIRMED };
    if (arrival.kind !== "elsewhere") return { typed: settled };
    const told = misplacedText(arrival.place, wholeOf(now)!, typed.isHidden);
    // A failure would have a text sent again that the Return has sent already.
    const mayBeSent = hasReturn && typed.isMessage;
    if (mayBeSent || (!atEnd && this.movedCaret))
      return { typed: settled, doubt: `${told}, ${OTHER_TEXT}` };
    await this.noteMisplaced(settled, arrival.place, app);
    throw new Error(`${told}. ${UNDO_HINT}`);
  }

  private async noteMisplaced({ text, before, now }: Typed, place: Place, app: MacApp) {
    const field = focusedLean(await readNodes(app));
    if (!field) return;
    const old = wholeOf(before!)!;
    const passed = [...textsOnTheWay(text, old, place), wholeOf(now)!];
    this.replaced = { bundleId: app.api.bundleId, field, before: old, passed };
  }

  /** The replacement that the step is about to take back with the Undo of the app. */
  private async replacedBefore(step: MacStep, app: MacApp): Promise<Replaced | undefined> {
    if (LOOKING.has(step.action)) return undefined;
    const { replaced } = this;
    this.replaced = undefined;
    if (!replaced || !isUndo(step) || pressesMore(step)) return undefined;
    return (await isAsReplaced(app, replaced)) ? replaced : undefined;
  }

  private async replaceWord(step: MacStep, context: StepContext): Promise<undefined> {
    if (this.typedSecret) throw new Error("a secret was typed, so no text is read to replace it");
    try {
      const { proof, replaced } = await replaceText(step, context.app, context.consent);
      this.replaced = replaced;
      if (context.keepsOutcome) context.proof = proof;
    } finally {
      await this.noteTyped(context.app);
      this.typedAt = Date.now();
    }
  }

  private async typeResolved(step: MacStep, context: StepContext): Promise<string | undefined> {
    const { text, secrets } = resolveSecretPlaceholders(step.text, this.options.secrets);
    this.opened = canOpen(step);
    if (secrets.length === 0) return typeText(step, text, false, context);
    this.typedSecret = true;
    noteTypedSecrets(context.app.udid, secrets);
    try {
      return await typeText(step, text, true, context);
    } catch (err) {
      throw redactSecretsFromError(err, secrets);
    }
  }

  private async read(step: MacStep, context: StepContext): Promise<string> {
    if (this.typedSecret) throw new Error("a secret was typed, so nothing is read after it");
    const value = await readValue(step, context);
    if (step.as) this.variables.set(step.as, value);
    return JSON.stringify(value);
  }

  private async expect(step: MacStep, context: StepContext): Promise<string> {
    await this.followForms();
    const isWanted = (text = "") => comparable(text).includes(comparable(step.text));
    const isForEntry = step.is === undefined && step.text !== "";
    const forms = openEntriesIn(context.app);
    const holding = forms.find(({ entry }) => isWanted(entry));
    if (holding && isForEntry) return `${UNSAVED}, as ${holding.reason}`;
    const kept = this.kept.find(isWanted);
    if (kept !== undefined && isForEntry) {
      return `not looked for on the screen, as a form with it has closed. ${unconfirmedNote(kept)}`;
    }
    const proof = await expectShown(step, context);
    if (forms[0]) return `shows ${proof}, but ${UNSAVED}, as ${forms[0].reason}`;
    if (context.isUnsaved) return `${UNSAVED}: ${proof} is in a form that is still open`;
    this.checks++;
    this.proven = true;
    this.proof = REF_AT_END.exec(proof)?.[0];
    return `shows ${proof}`;
  }

  private async repeat(step: MacStep, number: string): Promise<undefined> {
    const inner = step.body ?? [];
    if (inner.length === 0) throw new Error("each needs steps, indented under it");
    const outer = this.variables.get("item");
    for (const item of entriesOf(step)) {
      this.variables.set("item", item);
      for (const [index, innerStep] of inner.entries()) {
        const name = `${number}.${index + 1}[${item}]`;
        const failure = await this.runStep(innerStep, name, inner[index + 1]);
        if (failure) throw new Error(`${this.nameOf(innerStep)} for "${item}": ${failure}`);
      }
    }
    if (outer !== undefined) this.variables.set("item", outer);
    return undefined;
  }

  private async letSettle(): Promise<void> {
    if (!this.app || !this.changing) return;
    await letMenuFade(this.app);
    await letPageOpen(this.app, this.options.signal);
    await waitUntilStill(this.app, { ...SCREEN_STILL, signal: this.options.signal });
    this.changing = false;
  }

  /** Waits for the last step to show its result: a copy that still runs shows only its progress. */
  private async letFinish(): Promise<void> {
    if (!this.app || !this.changing) return;
    await letMenuFade(this.app);
    await letPageOpen(this.app, this.options.signal);
    const still = this.mayShowDialog ? DIALOG_STILL : SCREEN_STILL;
    await waitUntilStill(this.app, { ...still, signal: this.options.signal });
    await waitUntilDone(this.app, { ...PROGRESS, signal: this.options.signal });
    this.changing = false;
  }

  private async addPicture(taken: string): Promise<void> {
    const shot = await takeShot(this.app!).catch((err: unknown) => {
      this.leftOutPicture ||= err instanceof SecretShown;
      return undefined;
    });
    if (shot) this.keepShot({ ...shot, taken });
  }

  private keepShot(shot: WindowShot): void {
    this.shots.push(shot);
    if (this.shots.length > MAX_SHOTS) this.shots.shift();
  }

  /** The screen at the end, with a picture when its elements leave out what shows. */
  private async screen(failed: boolean): Promise<string> {
    if (!this.app) return "";
    if (this.typedSecret) return "A secret was typed, so the screen is left out.";
    if (!failed) await this.letFinish();
    const nodes: LeanNode[] = await finalNodes(this.app).catch(() => []);
    this.showsNothing = nodes.length === 0 && this.opened;
    this.pageOnItsWay = nodes.length > 0 && showsPageLeft(this.app, nodes);
    const isProven = !failed && this.proven;
    const wasAskedFor = this.shots.some(({ taken }) => taken === undefined);
    const isEnough = isProven && !(this.onlyLooks && showsPicture(nodes));
    const isMissing = this.wantsPicture || (needsPicture(nodes) && !wasAskedFor);
    if (this.needsPicture || (isMissing && !isEnough)) await this.addPicture("at the end");
    const document = await documentText(this.app);
    const text = screenText(
      this.app,
      nodes,
      document,
      isProven ? { proof: this.proof } : undefined
    );
    const rows = this.needsAllRows ? await rowsOutOfViewText(this.app, nodes) : "";
    return [text, rows].filter(Boolean).join("\n");
  }
}

export function runMacScript(script: string, options: MacRunOptions): Promise<MacRunOutcome> {
  return new MacRun({ reportsEachWindow: true, ...options }).run(parseScript(script));
}

/** Test seam. */
export function forgetLastMacApp(): void {
  lastApp = undefined;
  lastTyped = undefined;
  forgetOpenForms();
  forgetOwnEventForm();
  forgetLeftEvent();
}
