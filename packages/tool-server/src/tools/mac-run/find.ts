import {
  comparable,
  hasRole,
  isMenuBar,
  isRepeated,
  textsOf,
  walkLean,
  wordsOf,
  type LeanNode,
} from "../describe/platforms/macos-desktop-lean";
import { PIECE_SEPARATOR } from "../describe/platforms/macos-desktop-labels";

import { showsSameDay } from "./day-text";
import { browserFields, isAddress } from "./page";

/** Which element of a read a step means, from the text a model wrote without seeing the screen. */

export interface Query {
  text?: string;
  role?: string;
  near?: string;
  nth?: number;
  /** What the step does with the element decides between a control and the text beside it. */
  use: "press" | "field" | "see";
  /** Outside the content of the window, only what is called exactly so counts. */
  inContent?: boolean;
  /** Words that several controls in a row say between them name none of them. */
  oneControl?: boolean;
  /** The match proves something: the same goes for it, and no number may be a part of another one. */
  asProof?: boolean;
}

/** How sure a match is: 0 the exact text, 1 its start, 2 a part of it, 3 only its words. */
export type Closeness = 0 | 1 | 2 | 3;

export interface Match {
  node: LeanNode;
  closeness: Closeness;
}

const REF = /^e\d+$/;
const FIELD_ROLES: ReadonlySet<string> = new Set(["field", "textarea", "search", "combo", "date"]);
const STATE_ROLES: ReadonlySet<string> = new Set([
  "switch",
  "checkbox",
  "radio",
  "popup",
  "slider",
  "stepper",
  "combo",
]);
const ROLE_ALIASES: Record<string, string> = {
  "textfield": "field",
  "text field": "field",
  "input": "field",
  "toggle": "switch",
  "text area": "textarea",
  "text view": "textarea",
  "document": "textarea",
  "editor": "textarea",
  "body": "textarea",
  "dropdown": "popup",
  "popupbutton": "popup",
  "icon": "image",
  "folder": "row",
  "search field": "search",
  "file": "row",
};

/** Roles that a step may name in place of a text, when nothing on the screen carries that text. */
const NAMED_ROLES: ReadonlySet<string> = new Set([...FIELD_ROLES, "table", "list", "outline"]);

export function isRef(text: string): boolean {
  return REF.test(text);
}

function wantedRole(role: string | undefined): string | undefined {
  return role && (ROLE_ALIASES[role.toLowerCase()] ?? role);
}

/** Controls that open a menu to choose from. */
const CHOICE_ROLES: ReadonlySet<string> = new Set(["popup", "menubutton"]);
/** What a form puts beside the text that names it, for a text to go into. */
const ENTRY_ROLES: ReadonlySet<string> = new Set([...FIELD_ROLES, ...CHOICE_ROLES]);
/** Controls that a typed space or Return would press. */
const PRESSED_ROLES: ReadonlySet<string> = new Set([
  "switch",
  "checkbox",
  "radio",
  "button",
  "slider",
  "tab",
  "link",
  "disclosure",
]);

/** Controls that say themselves what they are for, so that no text beside them names them. */
const SELF_NAMED_ROLES: ReadonlySet<string> = new Set([
  "link",
  "button",
  "tab",
  "radio",
  "checkbox",
]);

/** The controls that a model may call by either name. */
const LIKE_ROLES: readonly ReadonlySet<string>[] = [
  new Set(["switch", "checkbox"]),
  FIELD_ROLES,
  new Set(["popup", "menubutton", "combo"]),
  new Set(["row", "cell", "image", "item"]),
  new Set(["tab", "radio", "button"]),
];

function playsRole(node: LeanNode, role: string | undefined): boolean {
  if (!role || hasRole(node, role)) return true;
  return LIKE_ROLES.some((like) => like.has(role.toLowerCase()) && like.has(node.role));
}

function withoutColon(text: string): string {
  return comparable(text).replace(/[:.\s]+$/, "");
}

/** Whether both texts are the same name, whatever their case, spaces, and last dots. */
export function isSameName(one: string, other: string): boolean {
  return withoutColon(one) === withoutColon(other);
}

type IsPlace = (text: string, at: number, wanted: string) => boolean;

const SIGN = String.raw`(?<![^\s(])[-\u2212]\p{Sc}?`;
const DIGITS = String.raw`\d+(?:[.,]\d+)*`;
const NUMBER = new RegExp(`(?:${SIGN})?${DIGITS}`, "gu");
const NUMBER_SEPARATOR = /[.,]/;
const DOTTED_THOUSANDS = /^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/;
/** "1.120" is a thousand and more in one country, and about one in another. */
const THOUSAND_OR_DECIMAL = /^[1-9]\d{0,2}\.\d{3}$/;

/** How much a number is, with a dot for the decimals. A date such as 3.12.2026 is no amount. */
function amountOf(number: string): string | undefined {
  const sign = /^[-\u2212]/.test(number) ? "-" : "";
  const digits = number.replace(/^[-\u2212]?\p{Sc}?/u, "");
  if (THOUSAND_OR_DECIMAL.test(digits)) return sign + digits;
  const plain = DOTTED_THOUSANDS.test(digits) ? digits.replaceAll(".", "") : digits;
  if (plain.split(NUMBER_SEPARATOR).length > 2) return undefined;
  return sign + Number(plain.replace(",", "."));
}

/** Whether a part of a number is the same amount: "12" of "12.00", or a part of a date such as 3.12.2026. */
function isSameNumber(part: string, whole: string): boolean {
  const amount = amountOf(whole);
  if (amount !== undefined) return amountOf(part) === amount;
  const pieces = whole.split(NUMBER_SEPARATOR);
  return part.split(NUMBER_SEPARATOR).every((piece) => pieces.includes(piece));
}

/** Whether a text at this place neither begins nor ends in the middle of another number. */
const keepsNumbersWhole: IsPlace = (text, at, wanted) =>
  [...text.matchAll(NUMBER)].every(({ 0: number, index }) => {
    const part = text.slice(
      Math.max(at, index),
      Math.min(at + wanted.length, index + number.length)
    );
    const isApart = at >= index + number.length || at + wanted.length <= index;
    return isApart || part === number || isSameNumber(part, number);
  });

const isAnyPlace: IsPlace = () => true;

function holdsAt(text: string, wanted: string, isPlace: IsPlace): boolean {
  let at = text.indexOf(wanted);
  while (at >= 0 && !isPlace(text, at, wanted)) at = text.indexOf(wanted, at + 1);
  return at >= 0;
}

/** Whether a text shows another one, and does not only have its number in a longer one. */
export function showsText(text: string, wanted: string): boolean {
  return holdsAt(text, wanted, keepsNumbersWhole);
}

function closenessOfText(carried: string, wanted: string, isPlace: IsPlace): Closeness | undefined {
  const pieces = carried.split(comparable(PIECE_SEPARATOR)).map(withoutColon);
  if (withoutColon(carried) === wanted || pieces.includes(wanted)) return 0;
  if (pieces.some((piece) => piece.startsWith(wanted) && isPlace(piece, 0, wanted))) return 1;
  const isMeant: IsPlace = (...place) => startsWord(...place) && isPlace(...place);
  return holdsAt(carried, wanted, isMeant) ? 2 : undefined;
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** "To" is in "Go to page", and only by chance in "Photos". */
const startsWord: IsPlace = (text, at, wanted) =>
  at === 0 || !LETTER_OR_DIGIT.test(wanted[0]!) || !LETTER_OR_DIGIT.test(text[at - 1]!);

/** Whether the name is the text, or goes on after its last word: "Add Event" for "Add", and not "Address". */
export function startsWithWords(name: string, text: string): boolean {
  const [carried, wanted] = [comparable(name), withoutColon(text)];
  if (wanted.length === 0 || !carried.startsWith(wanted)) return false;
  return !LETTER_OR_DIGIT.test(carried[wanted.length] ?? "");
}

const WORD_OR_NUMBER = new RegExp(String.raw`${SIGN}${DIGITS}|\d+(?:[.,]\d+)+|[\p{L}\p{N}]+`, "gu");
const IS_AMOUNT = new RegExp(String.raw`^(?:${SIGN}\d|\d+[.,]\d)`, "u");

/** The words of a text, with 12.50 as one of them and not as 12 and 50. */
function wordsAndAmounts(text: string): string[] {
  const words = comparable(text).match(WORD_OR_NUMBER) ?? [];
  return words.flatMap((word) => {
    if (!IS_AMOUNT.test(word)) return word;
    return amountOf(word) ?? word.split(NUMBER_SEPARATOR);
  });
}

const COUNT = String.raw`(${DIGITS}(?::\d\d)?)\s*`;
const COUNTED = new RegExp(String.raw`(?<![\p{L}\p{N}.,:])${COUNT}(?:-\s*${COUNT})?(\p{L}+)`, "gu");

/** The numbers right before each word: 0 for "completed" in "0 completed of 1", 9 and 10 for "am" in "9-10 am". */
function countsIn(text: string): Map<string, Set<string>> {
  const counts = new Map<string, Set<string>>();
  for (const [, from = "", to, word = ""] of comparable(text).matchAll(COUNTED)) {
    const known = counts.get(word) ?? new Set<string>();
    for (const number of [from, to ?? from]) known.add(countOf(number));
    counts.set(word, known);
  }
  return counts;
}

const countOf = (number: string) => {
  const count = number.replace(/:00$/, "");
  return amountOf(count) ?? count;
};

/** Whether a text has another number before a word than the wanted one has. */
function countsOtherwise(text: string, wanted: string): boolean {
  const counts = countsIn(text);
  return [...countsIn(wanted)].some(([word, numbers]) => {
    const said = counts.get(word);
    return said !== undefined && [...numbers].some((number) => !said.has(number));
  });
}

type SplitWords = (text: string) => string[];

function sharesEveryWord(texts: readonly string[], text: string, wordsIn: SplitWords): boolean {
  const [said, wanted] = [new Set(texts.flatMap(wordsIn)), wordsIn(text)];
  return wanted.length > 0 && wanted.every((word) => said.has(word));
}

const FILE_EXTENSION = /\.[a-z][a-z0-9]{1,4}$/;

/** macOS may hide the extension of a file in window titles and lists. */
export function isNamedWithoutExtension(node: LeanNode, wanted: string): boolean {
  const name = wanted.replace(FILE_EXTENSION, "");
  return name !== wanted && textsOf(node).some((text) => withoutColon(text) === name);
}

const LINE_BREAK = /\n|\\n/;

/** The texts of each line of a document, since what stands on two lines is not one text. */
function linesOf(node: LeanNode, wanted: string): string[][] | undefined {
  const { role, value = "" } = node;
  if (role !== "textarea" || !LINE_BREAK.test(value) || LINE_BREAK.test(wanted.trim())) {
    return undefined;
  }
  return value.split(LINE_BREAK).map((line) => textsOf({ ...node, value: line }));
}

/** A document is no field called by a word in it. */
function namesOf(node: LeanNode, use: Query["use"]): string[] {
  return use === "field" && node.role === "textarea"
    ? textsOf({ ...node, value: undefined })
    : textsOf(node);
}

/** The texts of a row, each time with those of only one control in it. */
function textsByControl(node: LeanNode): string[][] {
  if (!isRepeated(node) || node.label) return [textsOf(node)];
  const inside: LeanNode[] = [];
  walkLean(node.children, (inner) => inside.push(inner));
  const textsIn = (nodes: readonly LeanNode[]) =>
    nodes.flatMap(({ label, value }) => [label ?? [], value ?? []].flat()).map(comparable);
  const plain = textsIn([node, ...inside.filter(({ actionable }) => !actionable)]);
  const controls = inside.filter(({ actionable }) => actionable);
  return [plain, ...controls.map((control) => [...plain, ...textsIn([control])])];
}

function closenessOf(
  node: LeanNode,
  { text, use, asProof, oneControl }: Pick<Query, "text" | "use" | "asProof" | "oneControl">
): Closeness | undefined {
  if (!text) return 0;
  if (isRef(text)) return node.ref === text ? 0 : undefined;
  const isSameDay = showsSameDay(node, text);
  if (isSameDay !== undefined) return isSameDay ? 0 : undefined;
  const wanted = withoutColon(text);
  const lines = use === "see" ? linesOf(node, text) : undefined;
  const names = lines?.flat() ?? namesOf(node, use);
  const isPlace = asProof ? keepsNumbersWhole : isAnyPlace;
  const found = [...names, comparable(node.identifier ?? "")].flatMap(
    (carried) => closenessOfText(carried, wanted, isPlace) ?? []
  );
  if (found.length > 0) return Math.min(...found) as Closeness;
  if (isNamedWithoutExtension(node, wanted)) return 2;
  const isStrict = asProof || oneControl;
  const together = lines ?? (isStrict ? textsByControl(node) : [textsOf(node)]);
  const wordsIn = asProof ? wordsAndAmounts : wordsOf;
  const sharing = together.some(
    (texts) =>
      sharesEveryWord(texts, text, wordsIn) &&
      !(asProof && texts.some((said) => countsOtherwise(said, text)))
  );
  return sharing ? 3 : undefined;
}

interface Placed {
  node: LeanNode;
  above: readonly LeanNode[];
}

function placedNodes(nodes: readonly LeanNode[], above: readonly LeanNode[] = []): Placed[] {
  return nodes.flatMap((node) => [
    { node, above },
    ...placedNodes(node.children, [...above, node]),
  ]);
}

function centerY(node: LeanNode): number {
  return node.frame.y + node.frame.height / 2;
}

function centerX(node: LeanNode): number {
  return node.frame.x + node.frame.width / 2;
}

function isOnLineOf(node: LeanNode, label: LeanNode): boolean {
  return (
    Math.abs(centerY(node) - centerY(label)) < Math.max(node.frame.height, label.frame.height) / 2
  );
}

function isRightUnder(node: LeanNode, label: LeanNode): boolean {
  const gap = node.frame.y - (label.frame.y + label.frame.height);
  const overlaps =
    node.frame.x < label.frame.x + label.frame.width &&
    label.frame.x < node.frame.x + node.frame.width;
  return overlaps && gap > -0.005 && gap < 2 * label.frame.height + 0.02;
}

function closestTo(label: LeanNode, nodes: readonly LeanNode[]): LeanNode | undefined {
  const distance = (node: LeanNode) =>
    Math.hypot(centerX(node) - centerX(label), 3 * (centerY(node) - centerY(label)));
  return [...nodes].sort((a, b) => distance(a) - distance(b))[0];
}

function hasNameOfItsOwn(node: LeanNode): boolean {
  return SELF_NAMED_ROLES.has(node.role) && Boolean(node.label) && !node.describedOnly;
}

/** The control that a plain text stands beside, as a form or a settings pane lays them out. */
function controlLabeledBy(
  label: LeanNode,
  nodes: readonly LeanNode[],
  roles: ReadonlySet<string>
): LeanNode | undefined {
  const controls: LeanNode[] = [];
  walkLean(nodes, (node) => {
    const mayBeLabeled = node.actionable && node !== label && !hasNameOfItsOwn(node);
    const isInSamePage = node.page === label.page;
    if (mayBeLabeled && isInSamePage && roles.has(node.role)) controls.push(node);
  });
  const beside = controls.filter(
    (node) => isOnLineOf(node, label) && centerX(node) > label.frame.x
  );
  const mayBeUnder = roles === FIELD_ROLES || roles === ENTRY_ROLES;
  const under = mayBeUnder ? controls.filter((node) => isRightUnder(node, label)) : [];
  return closestTo(label, beside) ?? closestTo(label, under);
}

function commonDepth(a: Placed, b: Placed): number {
  const pathA = [...a.above, a.node];
  const pathB = [...b.above, b.node];
  let depth = 0;
  while (depth < pathA.length && pathA[depth] === pathB[depth]) depth++;
  return depth;
}

/** Orders `matches` by how near they are to the text of `near`: in its element first, then on its line. */
function nearestTo(anchor: Placed, matches: readonly (Placed & Match)[]): (Placed & Match)[] {
  const distance = (match: Placed) =>
    (isOnLineOf(match.node, anchor.node) ? 0 : 1) +
    Math.abs(centerY(match.node) - centerY(anchor.node));
  return [...matches].sort(
    (a, b) => commonDepth(b, anchor) - commonDepth(a, anchor) || distance(a) - distance(b)
  );
}

/** What holds others: a click on it lands on whatever is in its middle. */
const CONTAINER_ROLES: ReadonlySet<string> = new Set([
  "web",
  "scroll",
  "outline",
  "table",
  "list",
  "browser",
]);

/** Lowest first: the preference between equally close matches. */
function usePreference(node: LeanNode, use: Query["use"]): number {
  if (use === "field") return FIELD_ROLES.has(node.role) ? 0 : CHOICE_ROLES.has(node.role) ? 1 : 2;
  if (use === "press") return CONTAINER_ROLES.has(node.role) ? 2 : node.actionable ? 0 : 1;
  return 0;
}

function canCarryText(node: LeanNode, use: Query["use"]): boolean {
  return !isMenuBar(node) && (node.axRole !== "AXMenuBarItem" || use === "press");
}

const NAMED_LIKE_ITS_CONTENT: ReadonlySet<string> = new Set(["AXWindow", "AXWebArea"]);
const isWindowOrPage = (node: LeanNode) => NAMED_LIKE_ITS_CONTENT.has(node.axRole);
const PARTS_OF_A_ROW: ReadonlySet<string> = new Set(["field", "text", "image"]);

/** The row or cell that also matched and that `match` only spells out. */
function rowAround(match: Placed & Match, matches: readonly (Placed & Match)[]) {
  if (!PARTS_OF_A_ROW.has(match.node.role)) return undefined;
  const around = match.above.findLast(isRepeated);
  return around && matches.find(({ node }) => node === around);
}

/**
 * Leaves out the name field in a row or a cell that matched as well: a click on
 * the field would rename the entry. The row is as sure a match as its name.
 */
function withoutNamesOfRows(matches: readonly (Placed & Match)[]): (Placed & Match)[] {
  const closest = new Map<LeanNode, Closeness>();
  const rest = matches.filter((match) => {
    const row = rowAround(match, matches);
    if (!row) return true;
    const known = closest.get(row.node) ?? row.closeness;
    closest.set(row.node, Math.min(known, match.closeness) as Closeness);
    return false;
  });
  return rest.map((match) => ({
    ...match,
    closeness: closest.get(match.node) ?? match.closeness,
  }));
}

/** The row that a name field in it stands for: a click on the field would rename the entry. */
function rowNamedBy({ node, above }: Placed): LeanNode | undefined {
  const row = above.findLast(isRepeated);
  const name = comparable(node.value ?? node.label ?? "");
  const isName =
    node.role === "field" && name !== "" && comparable(row?.label ?? "").includes(name);
  return isName ? row : undefined;
}

/** The elements a query names on a read, best first. */
export function findMatches(nodes: readonly LeanNode[], query: Query): Match[] {
  const found = findByText(nodes, query);
  const role = wantedRole(query.text?.toLowerCase());
  if (found.length > 0 || query.role || !role || !NAMED_ROLES.has(role)) return found;
  return findByText(nodes, { ...query, text: undefined, role });
}

function findByText(nodes: readonly LeanNode[], query: Query): Match[] {
  const role = wantedRole(query.role);
  const placed = placedNodes(nodes);
  const isLookingAtPage = query.use === "see" && !role && !isAddress(query.text ?? "");
  const entries = isLookingAtPage ? browserFields(nodes) : undefined;
  const carrying = placed.flatMap(({ node, above }) => {
    if (!canCarryText(node, query.use)) return [];
    // The address field shows what was typed or where a click leads, before any page does.
    if (
      entries?.has(node) &&
      closenessOf({ ...node, value: undefined }, { ...query, use: "see" }) === undefined
    )
      return [];
    if (query.use === "press" && query.text && isRef(query.text) && node.ref === query.text) {
      return [{ node: rowNamedBy({ node, above }) ?? node, above, closeness: 0 as const }];
    }
    const closeness = closenessOf(node, query);
    return closeness === undefined ? [] : [{ node, above, closeness }];
  });
  const matches = query.use === "field" ? carrying : withoutNamesOfRows(carrying);
  const ofRole = matches.filter(
    ({ node }) => playsRole(node, role) && (query.use === "see" || !isWindowOrPage(node))
  );
  const labeled = ofRole.length > 0 ? [] : labeledControls(matches, nodes, role);
  const ranked = [...ofRole, ...labeled].sort(
    (a, b) =>
      a.closeness - b.closeness ||
      Number(b.node.role === role) - Number(a.node.role === role) ||
      usePreference(a.node, query.use) - usePreference(b.node, query.use)
  );
  const anchor = query.near ? anchorOf(placed, query.near, query.asProof) : undefined;
  if (query.near && !anchor) return [];
  const ordered = anchor ? nearestTo(anchor, ranked) : ranked;
  return query.nth ? ordered.slice(query.nth - 1, query.nth) : ordered;
}

/** The controls in a row that only together have the words of a query for one control. */
export function controlsBetween(nodes: readonly LeanNode[], query: Query): LeanNode[] {
  const [row] = findMatches(nodes, { ...query, oneControl: false });
  const wanted = new Set(wordsOf(query.text ?? ""));
  const controls: LeanNode[] = [];
  walkLean(row?.node.children ?? [], (node) => {
    const isNamed = textsOf(node)
      .flatMap(wordsOf)
      .some((word) => wanted.has(word));
    if (node.actionable && isNamed) controls.push(node);
  });
  return controls;
}

/** Whether the screen shows the text that the element has to be near. */
export function showsAnchor(
  nodes: readonly LeanNode[],
  near: string,
  { asProof }: Pick<Query, "asProof">
): boolean {
  return anchorOf(placedNodes(nodes), near, asProof) !== undefined;
}

/** The one control of `roles` in a window or a group, such as the text of the document in it. */
export function onlyControlIn(
  container: LeanNode,
  roles: ReadonlySet<string> = FIELD_ROLES
): LeanNode | undefined {
  const inside: LeanNode[] = [];
  walkLean(container.children, (node) => {
    if (roles.has(node.role)) inside.push(node);
  });
  const documents = inside.filter((node) => node.role === "textarea");
  const candidates = documents.length > 0 ? documents : inside;
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** The controls of the wanted role in or beside what matched without having that role. */
function labeledControls(
  matches: readonly (Placed & Match)[],
  nodes: readonly LeanNode[],
  role: string | undefined
): (Placed & Match)[] {
  if (!role) return [];
  const roles = LIKE_ROLES.find((like) => like.has(role.toLowerCase())) ?? new Set([role]);
  return matches.flatMap(({ node, closeness }) => {
    const inside = onlyControlIn(node, roles);
    const isPartOfRow = isRepeated(node) && inside?.role !== "link";
    const isMeant = inside && (isPartOfRow || !hasNameOfItsOwn(inside));
    const control = isMeant ? inside : controlLabeledBy(node, nodes, roles);
    return control ? [{ node: control, above: [], closeness }] : [];
  });
}

function anchorOf(placed: readonly Placed[], near: string, asProof?: boolean): Placed | undefined {
  const anchors = placed.flatMap((entry) => {
    const closeness = closenessOf(entry.node, { text: near, use: "see", asProof });
    return closeness === undefined ? [] : [{ ...entry, closeness }];
  });
  return anchors.sort((a, b) => a.closeness - b.closeness)[0];
}

/**
 * The element a step acts on for the best match: the control beside it when the
 * match is only the text that names one.
 */
export function elementToUse(match: LeanNode, nodes: readonly LeanNode[], query: Query): LeanNode {
  if (query.use === "field" && !FIELD_ROLES.has(match.role)) {
    const roles = match.actionable ? FIELD_ROLES : ENTRY_ROLES;
    return controlLabeledBy(match, nodes, roles) ?? match;
  }
  const isPlainText = !match.actionable && query.use === "press";
  return (isPlainText && controlLabeledBy(match, nodes, STATE_ROLES)) || match;
}

export function isField(node: LeanNode): boolean {
  return FIELD_ROLES.has(node.role);
}

export function isChoice(node: LeanNode): boolean {
  return CHOICE_ROLES.has(node.role);
}

export function takesText(node: LeanNode): boolean {
  return Boolean(node.ref) && !PRESSED_ROLES.has(node.role);
}
