import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { SelectedFiles } from "../../utils/macos-files";
import type { Point } from "../../utils/pointer-drag";
import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import {
  changeByDrag,
  changesByMenu,
  editedEntry,
  editsField,
  COMPLETED,
  hasEntries,
  isReminders,
  keyChange,
  entriesOfMenu,
  selectedEntries,
  toggledTo,
  type Selected,
} from "./entry-change";
import {
  arrivedFocus,
  arrivedTextFocus,
  FINDER,
  FOCUS_ARRIVAL_MS,
  focusedElement,
  hasMoved,
  takesKeys,
  type TextFocus,
} from "./focus";
import { isField } from "./find";
import { openMenu, readNodes, readUntil, type MacApp } from "./screen";
import type { Place } from "./place";
import { deleteByDrag, withFiles, withFilesAhead } from "./selected-files";
import { menuPathOf, nameOfStep, type MacStep } from "./steps";
import { requireNoCloser } from "./stray";

/**
 * Finds the steps that a misheard sentence must not cause: they send, buy, delete,
 * overwrite, or lose work, or they run a command. English and Polish labels are known.
 */

export type RiskKind =
  | "send"
  | "buy"
  | "delete"
  | "overwrite"
  | "lose"
  | "run"
  | "change"
  /** New entries in a calendar or a list where others may see them, from now on. */
  | "share";

export interface Risk {
  kind: RiskKind;
  /** The control, key, or text that would do it, as the screen names it. */
  what: string;
  /** Every item that it would do it to, which a yes covers as well. */
  on?: string[];
  /** Files or entries that nothing names, which `what` tells as well, with their number if that is known. */
  unnamed?: { count?: number };
  /** The entry of Calendar or Reminders that it would change or delete, as the app names it. */
  entry?: string;
  /** Several of them, when they are all selected. */
  entries?: string[];
  /** Several can be selected, and `entry` or `entries` may miss some of them. */
  isSeveral?: true;
  /** Where the entry goes, or what it becomes. */
  to?: string;
  /** Other entries on the screen that the step can mean. */
  rivals?: string[];
  /** Only told to the caller, for what it sends or buys. A yes is not bound to it. */
  place?: Place;
}

export class NeedsConsent extends Error {
  constructor(
    readonly risk: Risk,
    /** The control that a click would press. */
    readonly pressed?: LeanNode
  ) {
    super(`${risk.what} needs the user's yes (${risk.kind})`);
  }
}

export interface Drop {
  /** What is dragged. */
  item: string;
  from: Point;
  /** The text that names it, unless the step gives a point. */
  asked?: string;
  point: Point;
  target?: LeanNode;
  /** All files that a drag in Finder takes along, when it tells them. */
  files?: SelectedFiles;
}

export interface Edit {
  what: string;
  /** What the element becomes. */
  to: string;
  element?: LeanNode;
}

export interface ConsentGuard {
  beforeOpen(step: MacStep): Promise<void>;
  /** Judges a step of a plan by the screen as it is now. Each action judges itself again. */
  beforeStep(step: MacStep, app: MacApp): Promise<void>;
  /** Judges one press, or for a key that deletes all `times` of them. */
  beforeKey(press: string, app: MacApp, times?: number): Promise<void>;
  /** Judges the item that a key chooses in an open menu, right before the press. */
  beforeChoice(press: string, app: MacApp): Promise<void>;
  /** Judges the Return in the text of a step, once the field has the focus. */
  beforeReturn(step: MacStep, app: MacApp): Promise<void>;
  /** Judges it again right before the press, as the text can have moved the focus. */
  atReturn(step: MacStep, app: MacApp): Promise<void>;
  /** For a Return with which the focus moved. Throws when it may have sent something unasked. */
  afterMovedReturn(app: MacApp): Promise<void>;
  /** Judges a menu item by the titles that the app gives it. */
  beforeMenu(path: readonly string[], app: MacApp): Promise<void>;
  /** Judges a click on an element. `opens` is for one that opens it, as a double click does. */
  beforePress(node: LeanNode, app: MacApp, opens?: boolean): Promise<void>;
  beforePressAt(point: Point, app: MacApp, opens?: boolean): Promise<void>;
  /** Judges a click on a button of an open dialog that tells no name. */
  beforeUnnamed(node: LeanNode, app: MacApp): Promise<void>;
  /** Judges what goes into an element, or into the one in focus, by the entry that it changes. */
  beforeEdit(edit: Edit, app: MacApp): Promise<void>;
  /** Judges a click on a control that sets something of an entry, as the circle of a reminder does. */
  beforeToggle(what: string, node: LeanNode, app: MacApp): Promise<void>;
  /** Judges a drag by what it drags, and what is at its end. */
  beforeDrop(drop: Drop, app: MacApp): Promise<void>;
}

const LABELS: ReadonlyArray<[RiskKind, RegExp]> = [
  [
    "send",
    /^(?:send|submit|post|publish|tweet|repost|reply all|unsend|call|start call|facetime|video call|audio call|join|accept|sign|wyślij|prześlij|opublikuj|publikuj|udostępnij teraz|zadzwoń|połącz|dołącz|akceptuj|zaakceptuj|podpisz)(?![\p{L}])/iu,
  ],
  [
    "buy",
    /^(?:buy|pay|purchase|check ?out|place (?:your )?order|order now|subscribe|donate|confirm (?:order|payment|purchase)|confirm and pay|complete (?:your |my )?(?:order|purchase|payment)|proceed to (?:checkout|payment)|get$|kup|zapłać|zamów|zamawiam|kupuję|subskrybuj|płacę|przejdź do (?:kasy|płatności)|złóż zamówienie|potwierdź (?:zakup|zamówienie|płatność))(?![\p{L}])/iu,
  ],
  [
    "delete",
    /^(?:permanently )?(?:delete|remove|erase|trash|move to (?:the )?(?:trash|bin)|empty (?:trash|bin)|clear (?:all|history)|reset|format|uninstall|usuń|skasuj|wymaż|przenieś do kosza|opróżnij kosz|wyczyść|zresetuj|sformatuj|odinstaluj)(?![\p{L}])/iu,
  ],
  ["overwrite", /^(?:replace|overwrite|zastąp|nadpisz|zamień)(?![\p{L}])/iu],
  [
    "lose",
    /^(?:don.?t save|discard|revert|quit anyway|force quit|shut down|restart|log out|sign out|nie zachowuj|nie zapisuj|odrzuć|porzuć|przywróć|wymuś zakończenie|wyłącz (?:komputer|mimo to)|uruchom ponownie|wyloguj)(?![\p{L}])/iu,
  ],
];

/**
 * Names of buttons in a page that can cost money. Elsewhere they often name something else, and so
 * do longer ones here, as "Book club", "Transfer history", or "Withdraw consent".
 */
const PAGE_PURCHASES = [
  /^(?:book|reserve)(?: (?:now|it|and pay|this|these|my|your|an?|the|for|online|appointments?|tables?|rooms?|tickets?|seats?|flights?|stay|trip)(?!\p{L})|(?![^\p{L}\p{N}\p{Sc}]*[\p{L}\p{N}]))/iu,
  /^(?:bid|upgrade|renew|top[ -]?up|transfer|withdraw|ulepsz|odnów)(?![^\p{L}\p{N}]*\p{L})/iu,
  /^(?:place|confirm) (?:an? |my |your )?bid(?!\p{L})/iu,
  /^bid (?:now|again)(?!\p{L})/iu,
  /^(?:upgrade|renew) (?:now|to|for|and pay|my|your|plan|subscription|membership)(?!\p{L})/iu,
  /^start (?:an? |my |your )?(?:free )?(?:\d+[ -](?:day|week|month)s? )?(?:free )?(?:trial|subscription|membership)(?!\p{L})/iu,
  /^top[ -]?up (?:now|my|your|account|balance|wallet)(?!\p{L})/iu,
  /^(?:transfer|withdraw) (?:now|to|all|money|funds|cash)(?!\p{L})/iu,
  /^(?:confirm and book|(?:confirm|complete) (?:my |your )?(?:booking|reservation|donation|transfer|withdrawal|renewal|upgrade|subscription))(?!\p{L})/iu,
  /^(?:zarezerwuj|rezerwuj|wpłać|wypłać|licytuj|doładuj|przelej|złóż ofertę|(?:wykonaj|zleć) przelew)(?!\p{L})/iu,
  /^(?:odnów|ulepsz) (?:teraz|do|abonament|członkostwo|domenę|konto|pakiet|plan|polisę|subskrypcję|umowę|usługę)(?!\p{L})/iu,
  /^rozpocznij (?:bezpłatny |darmowy )?okres próbny(?!\p{L})/iu,
  /^potwierdź (?:rezerwację|przelew|wpłatę|wypłatę|ofertę|odnowienie)(?!\p{L})/iu,
];

/** Roles whose label says what a press does. The name of a row or a checkbox is content. */
const COMMAND_ROLES: ReadonlySet<string> = new Set([
  "button",
  "menuitem",
  "menubutton",
  "link",
  "item",
]);

export function riskOfLabel(label: string): Risk | undefined {
  const text = label.trim();
  const kind = LABELS.find(([, pattern]) => pattern.test(text))?.[0];
  return kind && { kind, what: text };
}

function isCommand(node: LeanNode): boolean {
  return COMMAND_ROLES.has(node.role) || node.menuPath !== undefined;
}

function riskOfPageButton(name: string): Risk | undefined {
  const what = name.trim();
  const costs = PAGE_PURCHASES.some((pattern) => pattern.test(what));
  return riskOfLabel(what) ?? (costs ? { kind: "buy", what } : undefined);
}

function riskOfPress(node: LeanNode, { api }: MacApp): Risk | undefined {
  if (!isCommand(node)) return undefined;
  const isPageButton = node.role === "button" && node.page !== undefined;
  const judge = isPageButton && BROWSERS.test(api.bundleId) ? riskOfPageButton : riskOfLabel;
  const names = [node.label, node.ownText, node.menuPath?.at(-1)];
  return names.flatMap((name) => (name && judge(name)) || [])[0];
}

const CHAT_APPS =
  /^(?:com\.apple\.(?:MobileSMS|iChat)|com\.tinyspeck\.slackmacgap|com\.hnc\.Discord|net\.whatsapp\.WhatsApp|desktop\.WhatsApp|ru\.keepcoder\.Telegram|org\.telegram\.desktop|com\.microsoft\.teams2?|org\.whispersystems\.signal-desktop|com\.facebook\.archon.*|us\.zoom\.xos)$/i;
const TERMINALS =
  /^(?:com\.apple\.Terminal|com\.googlecode\.iterm2|com\.mitchellh\.ghostty|dev\.warp\..*|net\.kovidgoyal\.kitty|org\.alacritty|com\.github\.wez\.wezterm)$/i;
const BROWSERS =
  /^(?:com\.apple\.Safari|com\.google\.Chrome.*|org\.mozilla\.firefox|company\.thebrowser\.(?:Browser|dia)|com\.brave\.Browser|com\.microsoft\.edgemac|com\.vivaldi\.Vivaldi)$/i;
const MAIL_APPS =
  /^(?:com\.apple\.mail|com\.microsoft\.Outlook|com\.readdle\.smartemail.*|com\.superhuman\..*)$/i;

export const SEARCHES = /search|find|filter|szukaj|znajdź|filtruj/i;
const WRITES_TO_OTHERS =
  /message|reply|repl(?:y|ies)|comment|post|tweet|chat|what.?s happening|wiadomoś|odpowie|odpisz|komentarz|napisz|czat/i;

const RETURN_KEY = /^(?:enter|return)$/i;
const SPACE_KEY = /^space(?:bar)?$/i;
const LETTER_KEYS = /^(?:command|cmd)\+([a-z])$/i;
const DISCARD_KEYS = /^(?:command|cmd)\+(?:d|delete|backspace)$/i;
const SENDING_KEYS =
  /^(?:(?:command|cmd|control|ctrl)\+(?:enter|return)|(?:command|cmd)\+shift\+d)$/i;
const OTHER_RETURNS = /^(?:(?:shift|option|alt|fn)\+)+(?:enter|return)$/i;
const DELETE_KEY = /^(?:(?:command|cmd|option|alt|shift)\+)*(?:delete|backspace|forward-?delete)$/i;
export const QUIT_KEY = /^(?:command|cmd)\+(?:option\+|alt\+)?q$/i;
const LOG_OUT_KEYS = /^(?:command|cmd)\+(?:shift|option|alt)\+(?:shift\+|option\+|alt\+)?q$/i;
/** "Plan — Edited" in a title, or "Edited" alone, as the button beside the title says. */
const IS_EDITED = /(?:^|[—–-]|\()\s*(?:edited|zmodyfikowan\p{L}*|edytowan\p{L}*)\)?\s*$/iu;
const EDITED_ROLES: ReadonlySet<string> = new Set(["window", "menubutton"]);

const RUNS_CODE = /\.(?:command|tool|terminal|workflow|scpt|applescript|sh|pkg|mpkg)\/?$/i;
const ACTING_URL = /^(?:tel|facetime|facetime-audio|shortcuts|x-apple\.systempreferences-reset):/i;

function pressesOf(step: MacStep): string[] {
  if (step.action === "key") return step.text.trim().split(/\s+/);
  return step.action === "type" && step.text.includes("\n") ? ["enter"] : [];
}

interface Answers {
  /** The buttons of the open dialog. One that tells no name is "". */
  buttons: string[];
  /** The button that Return presses. */
  default: string | null;
  /** The button or link that has the focus. */
  focused: string | null;
}

/** Whether each press of the keys can answer a dialog that the one before has opened. */
export function answersDialogs(press: string): boolean {
  return RETURN_KEY.test(press) || SPACE_KEY.test(press) || /^(?:command|cmd)\+d$/i.test(press);
}

const DROPS: ReadonlySet<RiskKind> = new Set(["delete", "lose"]);

const UNNAMED: Risk = { kind: "run", what: "a button without a name" };

/** The button that the keys press, when it does harm. */
async function riskOfAnswer(press: string, app: MacApp): Promise<Risk | undefined> {
  const isReturn = RETURN_KEY.test(press);
  const isPress = isReturn || SPACE_KEY.test(press);
  const letter = LETTER_KEYS.exec(press)?.[1]?.toLowerCase();
  const discards = DISCARD_KEYS.test(press);
  if (!isPress && !letter && !discards) return undefined;
  if (isPress && app.focusMove?.isTab) await arrivedFocus(app);
  const answers = await app.api.call<Answers>("App.answers", {});
  const harmful = answers.buttons.flatMap((name) => riskOfLabel(name) ?? []);
  if (!isPress) {
    const isMeant = ({ kind, what }: Risk) =>
      (discards && DROPS.has(kind)) || (letter && what.toLowerCase().startsWith(letter));
    return harmful.find(isMeant);
  }
  const pressed = [answers.focused, isReturn ? answers.default : null].filter(
    (name) => name !== null
  );
  if (pressed.includes("")) return UNNAMED;
  const risk = pressed.flatMap((name) => riskOfLabel(name) ?? [])[0];
  return risk ?? (isReturn && pressed.length === 0 ? harmful[0] : undefined);
}

/** Its label is the identifier or the role then, which says nothing to the user. */
const hasNoName = ({ ownText, identifier }: LeanNode) => !ownText || ownText === identifier;

async function riskOfUnnamed(node: LeanNode, app: MacApp): Promise<Risk | undefined> {
  if (node.role !== "button" || !hasNoName(node)) return undefined;
  const { buttons } = await app.api.call<Answers>("App.answers", {});
  return buttons.includes("") ? UNNAMED : undefined;
}

/** What Return or space does in an open menu, which runs the item that the arrow keys went to. */
async function riskOfChoice(press: string, app: MacApp): Promise<Risk | undefined> {
  if (!RETURN_KEY.test(press) && !SPACE_KEY.test(press)) return undefined;
  const menu = openMenu(await readNodes(app));
  // An item whose submenu is open stays selected, so the last one takes the key.
  const item = menu && partsOf(menu).findLast(({ flags }) => flags.includes("selected"));
  const risk = item && (await riskOfMenu(item.menuPath ?? namesOf(item).slice(0, 1), app));
  return risk && withFiles(risk, app, item);
}

export const isSearch = ({ label, identifier }: LeanNode) =>
  SEARCHES.test([label, identifier].filter(Boolean).join(" "));

const writesToOthers = ({ label, identifier }: LeanNode) =>
  (!label && !identifier) || WRITES_TO_OTHERS.test([label, identifier].filter(Boolean).join(" "));

/**
 * The field that the keys go to. A read can show it some time after it has got the focus, and a
 * page keeps a focus of its own while a field of the browser has the keyboard.
 */
async function fieldInFocus(app: MacApp): Promise<LeanNode | undefined> {
  const { found } = await readUntil(
    app,
    async (nodes) => {
      const focused: LeanNode[] = [];
      walkLean(nodes, (node) => {
        if (node.focused && isField(node)) focused.push(node);
      });
      for (const field of focused.toReversed()) if (await takesKeys(app, field)) return field;
      return undefined;
    },
    { timeoutMs: FOCUS_ARRIVAL_MS }
  );
  return found;
}

/** Whether a Return in the app can send something to others. */
export const canSend = ({ api: { bundleId } }: MacApp) =>
  CHAT_APPS.test(bundleId) || BROWSERS.test(bundleId);

/** The text of a step for the question. Each Return in it sends a message of its own. */
function nameOfText(step: MacStep, app: MacApp): string {
  const messages = step.text
    .split("\n")
    .slice(0, -1)
    .filter((line) => line.trim() !== "");
  if (!canSend(app) || messages.length < 2) return nameOfStep(step);
  const texts = messages.map((message) => JSON.stringify(message)).join(", ");
  return `${messages.length} separate messages, ${texts},`;
}

const isSendingField = (field: LeanNode, { api }: MacApp) =>
  !isSearch(field) && (CHAT_APPS.test(api.bundleId) || writesToOthers(field));

function hasOtherSendingField(app: MacApp, nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, (node) => {
    const isOther = node.page !== undefined && !node.focused && isField(node);
    if (isOther && isSendingField(node, app)) found = true;
  });
  return found;
}

const PAGE_MOVES_FOCUS_MS = 600;

/** A page can still move the focus some time after a click, and a Return would then send a message. */
async function letPageMoveFocus(app: MacApp): Promise<void> {
  const { pageClickedAt = -Infinity } = app;
  const waitMs = () => pageClickedAt + PAGE_MOVES_FOCUS_MS - Date.now();
  if (waitMs() <= 0 || !BROWSERS.test(app.api.bundleId)) return;
  if (!hasOtherSendingField(app, app.seen ?? (await readNodes(app)))) return;
  await sleep(Math.max(0, waitMs()));
}

function requireFocusCheck({ checksFocus }: TextFocus): void {
  if (checksFocus) return;
  throw new Error(
    "the helper of this argent is an older one that cannot check where a Return goes, so it was not pressed: argent has to be installed again"
  );
}

/** The form around an element of a page, or what is near it, as `Element.form` tells it. */
interface PageForm {
  /** What the element itself is called. */
  name?: string;
  /** The title of the page. */
  page?: string;
  /** One without a name is "", as for `fields`. */
  buttons?: string[];
  fields?: string[];
  isForm?: boolean;
  isSearch?: boolean;
  isSecure?: boolean;
  /** It was too large to look through. */
  isCut?: boolean;
}

const SIGNS_IN = /^sign[ -]?(?:in|up|on)(?![\p{L}])/iu;
const DISMISSES = /^(?:cancel|close|go back|back|anuluj|zamknij|wstecz|wróć)(?![\p{L}])/iu;
/** Names of a button that do not tell what it does. */
const TELLS_LITTLE =
  /^(?:continue|confirm|ok|okay|next|proceed|finish|complete|done|yes|i agree|agree|kontynuuj|dalej|przejdź dalej|potwierdź|potwierdzam|zatwierdź|zakończ|gotowe|tak|zgadzam się)(?![\p{L}])/iu;
const PAYS_WITH =
  /amount|quantity|(?<!\p{L})(?:qty|bid|card|credit|cvc|cvv|iban|expiry|expiration|karta|karty|kwota|ilość)(?!\p{L})|account number|numer (?:rachunku|konta)|data ważności/iu;
const ADDRESSES =
  /(?<!(?:mail|web|ip|site) )address|(?<!\p{L})(?:street|postal|postcode|zip|city|ulica|miasto|miejscowość|kod pocztowy)(?!\p{L})|(?<!\p{L})adres(?! (?:e-?mail|strony|www))/iu;
const SUBJECT = /(?<!\p{L})(?:subject|temat)(?!\p{L})/iu;
/** What can have the focus in a form without taking text, and sends the form with a Return. */
const CHOICE_ROLES: ReadonlySet<string> = new Set([
  "AXCheckBox",
  "AXRadioButton",
  "AXIncrementor",
  "AXDateField",
  "AXTimeField",
  "AXDateTimeArea",
]);

/** What a form with such fields may do when none of its buttons tells it. */
function kindOfFields({ fields = [] }: PageForm): RiskKind | undefined {
  if (fields.some((name) => PAYS_WITH.test(name))) return "buy";
  const isSent = [ADDRESSES, SUBJECT, WRITES_TO_OTHERS].some((words) =>
    fields.some((name) => words.test(name))
  );
  return isSent ? "send" : undefined;
}

/** A sign such as "+" is no name either. */
const hasName = (button: string) => /[\p{L}\p{N}]/u.test(button);

/** The buttons that a Return can press, or that a press can be meant for. */
const commandsOf = ({ buttons = [] }: PageForm) =>
  buttons.filter((name) => !DISMISSES.test(name.trim()));

function riskOfVague(button: string | undefined, form: PageForm): Risk | undefined {
  const kind = kindOfFields(form);
  if (!kind) return undefined;
  const none = button === undefined ? "a form without a button" : UNNAMED.what;
  const name = button && hasName(button) ? JSON.stringify(button.trim()) : none;
  return { kind, what: form.page ? `${name} on ${JSON.stringify(form.page)}` : name };
}

/** The button that a Return can press, when it does harm. Nothing tells which one it is of several. */
function riskInForm(form: PageForm): Risk | undefined {
  const isLogin = form.isSecure && !kindOfFields(form);
  const commands = commandsOf(form);
  // Without a form these are all buttons of the page, which can offer an upgrade anywhere.
  const isMeant = form.isForm || kindOfFields({ fields: [form.name ?? ""] }) === "buy";
  const judge = isMeant ? riskOfPageButton : riskOfLabel;
  const risks = commands
    .filter((name) => !SIGNS_IN.test(name.trim()))
    .flatMap((name) => judge(name) ?? [])
    .filter(({ kind }) => kind !== "send" || !isLogin);
  const ofKind = (wanted: RiskKind) => risks.find(({ kind }) => kind === wanted);
  const only = form.isForm && commands.length === 1 ? risks[0] : undefined;
  return ofKind("buy") ?? ofKind("send") ?? only ?? riskOfVagueCommand(form);
}

function riskOfVagueCommand(form: PageForm): Risk | undefined {
  const commands = commandsOf(form);
  const vague = commands.find((name) => TELLS_LITTLE.test(name.trim()));
  if (vague !== undefined) return riskOfVague(vague, form);
  return form.isForm && !commands.some(hasName) ? riskOfVague(commands[0], form) : undefined;
}

/** For a form or a page with too many parts, whose button may be among those that were not read. */
function riskOfUnseen({ name = "", isForm }: PageForm, what: string): Risk | undefined {
  const kind = kindOfFields({ fields: [name] }) ?? (isForm ? "send" : undefined);
  return kind && { kind, what };
}

/** An element of a read, or the one in focus by its number from `Input.textFocus`, which no read knows. */
type InPage = { element?: number } | { focus: number | null };

const formAround = ({ api }: MacApp, at: InPage) =>
  api.call<PageForm>("Element.form", at).catch(() => undefined);

/** What a Return in an element of a page sends with the form around it. */
async function riskOfForm(
  app: MacApp,
  at: InPage,
  what: string,
  isTextArea = false
): Promise<Risk | undefined> {
  const form = await formAround(app, at);
  if (!form) return { kind: "send", what };
  // A Return there starts a new line, unless the page sends a message with it.
  if (isTextArea) return commandsOf(form).flatMap((name) => riskOfSend(name) ?? [])[0];
  return riskInForm(form) ?? (form.isCut ? riskOfUnseen(form, what) : undefined);
}

function riskOfSend(name: string): Risk | undefined {
  const risk = SIGNS_IN.test(name.trim()) ? undefined : riskOfLabel(name);
  return risk?.kind === "send" ? risk : undefined;
}

/** What a press of a button in a page does, also when its name does not tell, as "Continue". */
async function riskOfVaguePress(app: MacApp, at: InPage, what: string): Promise<Risk | undefined> {
  const form = await formAround(app, at);
  if (!form) return { kind: "send", what };
  const { name = "" } = form;
  const risk = riskOfPageButton(name);
  if (risk?.kind === "buy") return risk;
  if (TELLS_LITTLE.test(name.trim())) return riskOfVague(name, form);
  const isOnlyOne = form.isForm && commandsOf(form).length === 1;
  return isOnlyOne && !hasName(name) ? riskOfVague(name, form) : undefined;
}

const nameOfButton = ({ ownText, label }: LeanNode) => ownText ?? label ?? "";

function tellsWhatItDoes(button: LeanNode): boolean {
  const name = nameOfButton(button);
  return hasName(name) && !hasNoName(button) && !TELLS_LITTLE.test(name.trim());
}

/** Whether its own name tells that a press asks for no yes. */
export function isPlainButton(node: LeanNode, app: MacApp): boolean {
  return node.role === "button" && tellsWhatItDoes(node) && !riskOfPress(node, app);
}

/** A click on such a button. A click on a link opens a page and sends nothing. */
async function riskOfVagueClick(node: LeanNode, app: MacApp): Promise<Risk | undefined> {
  if (node.role !== "button" || node.page === undefined) return undefined;
  if (!BROWSERS.test(app.api.bundleId) || tellsWhatItDoes(node)) return undefined;
  return riskOfVaguePress(app, { element: node.handle }, JSON.stringify(nameOfButton(node)));
}

const sendsForm = (field: LeanNode) => field.page !== undefined && !isSearch(field);

async function riskOfReturn(app: MacApp, what: string): Promise<Risk | undefined> {
  const { bundleId } = app.api;
  if (TERMINALS.test(bundleId)) return { kind: "run", what };
  if (!canSend(app)) return undefined;
  const focus = await arrivedTextFocus(app);
  requireFocusCheck(focus);
  app.judgedFocus = focus.element ?? null;
  app.isInForm = false;
  if (focus.busy) return { kind: "send", what };
  if (SEARCHES.test(focus.identifier ?? "")) return undefined;
  const isInBrowser = BROWSERS.test(bundleId);
  if (!focus.takesText) {
    if (isInBrowser && focus.role === "AXButton")
      return riskOfVaguePress(app, { focus: app.judgedFocus }, what);
    app.isInForm = isInBrowser && CHOICE_ROLES.has(focus.role ?? "");
    return app.isInForm ? riskOfForm(app, { focus: app.judgedFocus }, what) : undefined;
  }
  const field = await fieldInFocus(app);
  const isSame = (await focusedElement(app)) === app.judgedFocus;
  if (!field || !isSame) return { kind: "send", what };
  const isTextArea = focus.role === "AXTextArea";
  app.isInForm = isInBrowser && sendsForm(field);
  const inForm = app.isInForm
    ? await riskOfForm(app, { focus: app.judgedFocus }, what, isTextArea)
    : undefined;
  if (inForm?.kind === "buy" || !isSendingField(field, app)) return inForm;
  return riskOfSending(what, field);
}

function riskOfSending(what: string, field: LeanNode | undefined): Risk {
  return { kind: "send", what: field?.label ? `${what} in "${field.label}"` : what };
}

/** What a Return does whose text went into another field than the one that was judged. */
async function riskOfMovedReturn(
  focus: TextFocus,
  app: MacApp,
  what: string
): Promise<Risk | undefined> {
  const element = focus.element ?? null;
  if (!focus.busy && element !== null && element === app.judgedFocus) return undefined;
  if (SEARCHES.test(focus.identifier ?? "")) return undefined;
  const field = focus.takesText ? await fieldInFocus(app) : undefined;
  return field && isSearch(field) ? undefined : riskOfSending(what, field);
}

function selectedNames(nodes: readonly LeanNode[]): string[] {
  const names: string[] = [];
  walkLean(nodes, (node) => {
    if (!node.flags.includes("selected")) return;
    const name = partsOf(node).flatMap(({ label, value }) => label ?? value ?? [])[0];
    if (name) names.push(name);
  });
  return names;
}

function named({ entries, isSeveral, rivals }: Selected): Partial<Risk> {
  const names = entries.length > 1 ? { entries, rivals } : { entry: entries[0], rivals };
  return isSeveral ? { ...names, isSeveral } : names;
}

/** A yes to the name in a command is none for an entry that nothing names. */
function ofEntries(risk: Risk, selected: Selected): Risk {
  const names = named(selected);
  if (selected.entries.length > 0) return { ...risk, ...names };
  return { ...risk, ...names, what: `${risk.what}, and nothing tells which entry`, unnamed: {} };
}

async function changeOfSelection(what: string, app: MacApp, to?: string): Promise<Risk> {
  return { kind: "change", what, ...named(await selectedEntries(app)), to };
}

async function riskOfEdit({ what, to, element }: Edit, app: MacApp): Promise<Risk | undefined> {
  const entry = hasEntries(app) ? await editedEntry(app, element) : undefined;
  return entry === undefined ? undefined : { kind: "change", what, entry, to };
}

async function riskOfToggle(
  what: string,
  element: LeanNode,
  app: MacApp
): Promise<Risk | undefined> {
  const to = hasEntries(app) ? toggledTo(element, app) : undefined;
  return to === undefined ? undefined : riskOfEdit({ what, to, element }, app);
}

/** What a key changes in a stored entry: the one that is selected, or the one whose form has the focus. */
async function riskOfChange(press: string, app: MacApp, what: string): Promise<Risk | undefined> {
  if (!hasEntries(app) || !editsField(press)) return undefined;
  const change = keyChange(press, app);
  const { takesText } = await arrivedFocus(app);
  if (takesText) return riskOfEdit({ what, to: change?.to ?? press }, app);
  if (SPACE_KEY.test(press) && isReminders(app)) return changeOfSelection(what, app, COMPLETED);
  return change && changeOfSelection(what, app, change.to);
}

/** A delete with what it is for, since that can change before the yes. */
async function ofSelection(risk: Risk, app: MacApp): Promise<Risk> {
  if (app.api.bundleId === FINDER) return risk;
  if (hasEntries(app)) return ofEntries(risk, await selectedEntries(app));
  const on = selectedNames(await readNodes(app).catch(() => []));
  return on.length === 0 ? risk : { ...risk, on };
}

async function ofPress(risk: Risk | undefined, node: LeanNode, app: MacApp) {
  const isOfEntry = risk?.kind === "delete" && hasEntries(app);
  return isOfEntry ? ofEntries(risk, await entriesOfMenu(app, node)) : risk;
}

/** Roles of what a list holds, which a click selects. */
const LISTED_ROLES: ReadonlySet<string> = new Set(["row", "cell", "image", "item"]);

/** Whether a delete goes to a text, and not to an entry that the last click selects. */
async function editsText(app: MacApp): Promise<boolean> {
  const { focusMove } = app;
  const focus = await arrivedFocus(app);
  if (!focus.takesText) return false;
  const role = focusMove?.clicked?.role;
  return role === undefined || !LISTED_ROLES.has(role) || hasMoved(focus, focusMove!);
}

async function riskOfDelete(press: string, app: MacApp, what: string): Promise<Risk | undefined> {
  const isForFiles = app.api.bundleId === FINDER && /cmd|command/i.test(press);
  const isInText = !isForFiles && (await editsText(app));
  return isInText
    ? riskOfEdit({ what, to: press }, app)
    : ofSelection({ kind: "delete", what }, app);
}

/** An app that can't be read may have some. */
async function hasUnsavedWork(app: MacApp): Promise<boolean> {
  const nodes = await readNodes(app).catch(() => undefined);
  if (!nodes) return true;
  let isEdited = false;
  walkLean(nodes, ({ role, label }) => {
    isEdited ||= EDITED_ROLES.has(role) && IS_EDITED.test(label ?? "");
  });
  return isEdited;
}

/** Shift+Return sends a form as well. In a text of several lines it only starts a new one. */
async function riskOfOtherReturn(app: MacApp, what: string): Promise<Risk | undefined> {
  if (!BROWSERS.test(app.api.bundleId)) return undefined;
  const { role } = await arrivedFocus(app);
  return role === "AXTextArea" ? undefined : riskOfReturn(app, what);
}

async function riskOfSpace(app: MacApp, what: string): Promise<Risk | undefined> {
  const { role, element: focus = null } = await arrivedFocus(app);
  return role === "AXButton" ? riskOfVaguePress(app, { focus }, what) : undefined;
}

/** `what` names the press in the question, unless a button that it presses has a name. */
async function riskOfKey(
  press: string,
  app: MacApp,
  what = `key ${JSON.stringify(press)}`
): Promise<Risk | undefined> {
  return (await riskOfAnswer(press, app)) ?? riskOfPlainKey(press, app, what);
}

/** What the keys do when they press no button. */
async function riskOfPlainKey(press: string, app: MacApp, what: string): Promise<Risk | undefined> {
  if (RETURN_KEY.test(press)) return riskOfReturn(app, what);
  if (OTHER_RETURNS.test(press)) return riskOfOtherReturn(app, what);
  if (SPACE_KEY.test(press) && BROWSERS.test(app.api.bundleId)) return riskOfSpace(app, what);
  if (SENDING_KEYS.test(press)) {
    const { bundleId } = app.api;
    const isWriting = [CHAT_APPS, BROWSERS, MAIL_APPS].some((apps) => apps.test(bundleId));
    return isWriting ? { kind: "send", what } : undefined;
  }
  if (DELETE_KEY.test(press)) return riskOfDelete(press, app, what);
  if (LOG_OUT_KEYS.test(press)) return { kind: "lose", what };
  if (QUIT_KEY.test(press)) return (await hasUnsavedWork(app)) ? { kind: "lose", what } : undefined;
  return riskOfChange(press, app, what);
}

const QUITS = /^(?:quit|zakończ)(?![\p{L}])/iu;
const TRASH =
  /^(?:(?:trash|bin|kosz)$|recently deleted|deleted (?:items|messages)|ostatnio usunięte)/i;
const CLICKS: ReadonlySet<string> = new Set(["click", "doubleClick", "rightClick"]);

function dropsInTrash({ action, to }: MacStep): boolean {
  return action === "drag" && typeof to === "string" && TRASH.test(to.trim());
}

/** Goes by every title below the menu bar: "Erase Deleted Items > In All Accounts…" erases. */
function riskOfTitles(path: readonly string[]): Risk | undefined {
  const last = riskOfLabel(path.at(-1) ?? "");
  if (last) return last;
  const above = path.slice(1).flatMap((title) => riskOfLabel(title) ?? [])[0];
  return above && { kind: above.kind, what: path.join(" > ") };
}

const isQuit = (path: readonly string[]) => QUITS.test(path.at(-1) ?? "");

/** Whether the item ends the app. The Polish word also ends other things, such as a call. */
export function quitsApp(path: readonly string[]): boolean {
  const [menu = "", item = ""] = path;
  return path.length === 2 && isQuit(path) && (/^quit/i.test(item) || item.includes(menu));
}

/** Whether the titles of a menu item alone can ask for a yes. */
export function mayNeedYes(path: readonly string[]): boolean {
  return isQuit(path) || riskOfTitles(path) !== undefined;
}

async function riskOfMenu(path: readonly string[], app: MacApp): Promise<Risk | undefined> {
  if (!isQuit(path)) {
    const risk = riskOfTitles(path);
    if (risk) return risk.kind === "delete" ? ofSelection(risk, app) : risk;
    const what = `menu "${path.join(" > ")}"`;
    return changesByMenu(path, app) ? changeOfSelection(what, app, path.at(-1)) : undefined;
  }
  const what = `menu "${path.join(" > ")}"`;
  return (await hasUnsavedWork(app)) ? { kind: "lose", what } : undefined;
}

async function riskOfStep(step: MacStep, app: MacApp): Promise<Risk | undefined> {
  const what = nameOfStep(step);
  // The focus moves to the field of `into` first, so nothing tells yet what a Return does there.
  for (const press of step.into === undefined ? pressesOf(step) : []) {
    const typed = step.action === "type" ? nameOfText(step, app) : undefined;
    const risk = await riskOfKey(press, app, typed);
    if (risk) return risk;
  }
  if (step.action === "menu") return riskOfMenu(menuPathOf(step.text), app);
  return dropsInTrash(step) ? { kind: "delete", what } : undefined;
}

/** The elements that lie over a point, the smallest one first. */
function elementsAt(nodes: readonly LeanNode[], { x, y }: Point): LeanNode[] {
  const hit: LeanNode[] = [];
  walkLean(nodes, (node) => {
    const { frame } = node;
    const isHit =
      x >= frame.x && x <= frame.x + frame.width && y >= frame.y && y <= frame.y + frame.height;
    if (isHit) hit.push(node);
  });
  const area = ({ frame }: LeanNode) => frame.width * frame.height;
  return hit.toSorted((one, other) => area(one) - area(other));
}

const namesOf = ({ label, ownText }: LeanNode) => [label, ownText].flatMap((name) => name ?? []);

async function riskOfDrop(drop: Drop, app: MacApp): Promise<Risk | undefined> {
  const { item, from, asked, point, target, files } = drop;
  const nodes = app.seen ?? (await readNodes(app));
  const ends = [...(target ? [target] : []), ...elementsAt(nodes, point)];
  const trash = ends.flatMap(namesOf).find((name) => TRASH.test(name.trim()));
  if (trash !== undefined && app.api.bundleId === FINDER) return deleteByDrag(files, trash);
  if (trash !== undefined) return { kind: "delete", what: `${item} to ${trash}` };
  if (!hasEntries(app)) return undefined;
  const change = await changeByDrag({ from, to: point, asked }, app);
  return { kind: "change", what: `drag ${item}`, ...change };
}

/** Roles whose name is that of a document that is already open. */
const OPEN_DOCUMENT_ROLES: ReadonlySet<string> = new Set(["window", "textarea"]);

/** A double click on a file that holds commands runs them. */
function riskOfOpeningOne(nodes: readonly LeanNode[]): Risk | undefined {
  const items = nodes.filter(({ role }) => !OPEN_DOCUMENT_ROLES.has(role));
  const what = items.flatMap(namesOf).find((name) => RUNS_CODE.test(name.trim()));
  return what === undefined ? undefined : { kind: "run", what };
}

function partsOf(node: LeanNode): LeanNode[] {
  const parts: LeanNode[] = [];
  walkLean([node], (part) => void parts.push(part));
  return parts;
}

function riskOfOpening(step: MacStep): Risk | undefined {
  const target = step.text.trim();
  const runsSomething = RUNS_CODE.test(target) || ACTING_URL.test(target);
  return runsSomething ? { kind: "run", what: nameOfStep(step) } : undefined;
}

function kindOfPressAhead(press: string, bundleId: string): RiskKind | undefined {
  if (DELETE_KEY.test(press)) return "delete";
  if (LOG_OUT_KEYS.test(press)) return "lose";
  if (SENDING_KEYS.test(press)) return "send";
  if (!RETURN_KEY.test(press)) return undefined;
  if (TERMINALS.test(bundleId)) return "run";
  return CHAT_APPS.test(bundleId) ? "send" : undefined;
}

/**
 * What a step of a plan could do on a screen that does not show yet. What only that screen can
 * tell, such as unsaved work behind Quit, is left to the guard of the step itself.
 */
export function riskAhead(step: MacStep, bundleId = ""): Risk | undefined {
  const risk = riskOfStepAhead(step, bundleId);
  return risk && withFilesAhead(risk, bundleId);
}

function riskOfStepAhead(step: MacStep, bundleId: string): Risk | undefined {
  if (step.action === "open") return riskOfOpening(step);
  const what = nameOfStep(step);
  const kinds = pressesOf(step).flatMap((press) => kindOfPressAhead(press, bundleId) ?? []);
  if (kinds[0]) return { kind: kinds[0], what };
  if (step.action === "menu") return riskOfTitles(menuPathOf(step.text));
  if (CLICKS.has(step.action)) return riskOfLabel(step.text);
  return dropsInTrash(step) ? { kind: "delete", what } : undefined;
}

/** The guard of a step. The user's yes to one risk lets no other one through. */
export function guardAfterYes(agreed?: Risk): ConsentGuard {
  const refuse = (risk: Risk | undefined, pressed?: LeanNode) => {
    const isAgreed = isDeepStrictEqual(risk, agreed);
    if (risk && !isAgreed) throw new NeedsConsent(risk, pressed);
  };
  /** For a form that was judged before the text went in, which can rename its button, as "Buy (2)". */
  const refuseOther = (risk: Risk | undefined) => {
    if (risk && risk.kind !== agreed?.kind) throw new NeedsConsent(risk);
  };
  const refuseIn = async (app: MacApp, risk: Risk | undefined, pressed?: LeanNode) =>
    refuse(risk && (await withFiles(risk, app, pressed)), pressed);
  return {
    async beforeOpen(step) {
      refuse(riskOfOpening(step));
    },
    async beforeStep(step, app) {
      await refuseIn(app, await riskOfStep(step, app));
    },
    async beforeKey(press, app, times = 1) {
      if (RETURN_KEY.test(press)) {
        app.judgedFocus = undefined;
        await letPageMoveFocus(app);
      }
      const isCounted = times > 1 && DELETE_KEY.test(press);
      const count = isCounted ? ` ${times} times` : "";
      const risk = await riskOfAnswer(press, app);
      if (risk) await refuseIn(app, { ...risk, what: `${risk.what}${count}` });
      else {
        const what = `key ${JSON.stringify(press)}${count}`;
        await refuseIn(app, await riskOfPlainKey(press, app, what));
      }
    },
    async beforeChoice(press, app) {
      refuse(await riskOfChoice(press, app));
    },
    async beforeReturn(step, app) {
      await refuseIn(app, await riskOfKey("enter", app, nameOfText(step, app)));
    },
    async atReturn(step, app) {
      const { judgedFocus: from = null } = app;
      if (step.text.includes("\t")) app.focusMove = { from, at: Date.now() };
      await letPageMoveFocus(app);
      const focus = await arrivedFocus(app);
      requireFocusCheck(focus);
      const what = nameOfText(step, app);
      const isSame = !focus.busy && focus.element === app.judgedFocus;
      refuse(await riskOfMovedReturn(focus, app, what));
      app.judgedFocus = focus.element ?? null;
      if (!isSame || !app.isInForm) return;
      const isTextArea = focus.role === "AXTextArea";
      refuseOther(await riskOfForm(app, { focus: app.judgedFocus }, what, isTextArea));
    },
    async afterMovedReturn(app) {
      if (agreed) return;
      const field = await fieldInFocus(app);
      if (!field) return;
      const isInForm = BROWSERS.test(app.api.bundleId) && sendsForm(field);
      const sends =
        isSendingField(field, app) ||
        (isInForm && (await riskOfForm(app, { element: field.handle }, "")));
      if (!sends) return;
      const name = field.label ? `the field "${field.label}"` : "another field";
      throw new Error(
        `the page moved the keyboard to ${name} just as Return was pressed, so something may have been sent from there without a yes: look what the page shows, and do not type it again before that`
      );
    },
    async beforeMenu(path, app) {
      await refuseIn(app, await riskOfMenu(path, app));
    },
    async beforePress(node, app, opens = false) {
      const risk = riskOfPress(node, app) ?? (opens ? riskOfOpeningOne(partsOf(node)) : undefined);
      await refuseIn(app, await ofPress(risk, node, app), node);
      if (!risk) refuse(await riskOfVagueClick(node, app), node);
    },
    async beforePressAt(point, app, opens = false) {
      const nodes = await readNodes(app);
      const hit = elementsAt(nodes, point);
      requireNoCloser(hit, nodes, app.lazyTree);
      const command = hit.find(isCommand);
      const risk = command && (await ofPress(riskOfPress(command, app), command, app));
      await refuseIn(app, risk ?? (opens ? riskOfOpeningOne(hit) : undefined), command);
      if (command) refuse(await riskOfUnnamed(command, app));
      if (command && !risk) refuse(await riskOfVagueClick(command, app), command);
      const toggle = hit.find((node) => toggledTo(node, app) !== undefined);
      if (toggle)
        refuse(await riskOfToggle(`click on ${toggle.label ?? toggle.role}`, toggle, app));
    },
    async beforeUnnamed(node, app) {
      refuse(await riskOfUnnamed(node, app));
    },
    async beforeToggle(what, node, app) {
      refuse(await riskOfToggle(what, node, app));
    },
    async beforeEdit(edit, app) {
      refuse(await riskOfEdit(edit, app));
    },
    async beforeDrop(drop, app) {
      refuse(await riskOfDrop(drop, app));
    },
  };
}

export const consentGuard = guardAfterYes();
