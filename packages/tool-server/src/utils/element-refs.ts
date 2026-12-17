import { FAILURE_CODES } from "@argent/registry";
import type { DescribeFrame, DescribeNode, DescribeSource } from "../tools/describe/contract";
import { InvalidToolInputError } from "./capability";

/**
 * Short handles (`e1`, `e2`, ...) for the elements a `describe` printed that
 * take an action, so a caller can name an element instead of its coordinates.
 * Each device keeps the table of its last describe. An element that a new
 * describe finds again keeps its ref, so a ref stays valid across reads while
 * its element stays on screen; a new element gets the next unused number.
 * Elements that look alike (same role, label and identifier) are told apart
 * by the text on their row, such as the name of a list row with a "Delete"
 * button, then by the texts of their item, such as the author and text of a
 * post around its Reply and Like buttons. Look-alikes that even that leaves
 * alike are told apart by place, and only while the screen shows everything
 * where it was: any change could have moved another one into an element's
 * place.
 */
interface ElementRefEntry {
  identity: string;
  /** Its own identity with its row's text and, for an item whose rows repeat, its item's texts. */
  row: string;
  /** The text of the row's other elements outside text fields, in reading order. */
  rowLabels: string[];
  frame: DescribeFrame;
  /** How many actionable elements of the describe had this identity. */
  lookAlikes: number;
  field?: FieldKind;
}

/**
 * A text field's role and identifier, how many fields share them, its hint,
 * whether the field draws that hint, and the own identities of the screen's
 * text fields in reading order, with its own index and the focused one's (-1
 * if none).
 */
interface FieldKind {
  kind: string;
  count: number;
  hint: string;
  hintDrawn: boolean;
  fields: string[];
  at: number;
  focusAt: number;
}

interface DeviceRefs {
  entries: Map<string, ElementRefEntry>;
  next: number;
  layout: string;
}

const devices = new Map<string, DeviceRefs>();

const ACTIONABLE_ROLE =
  /^(ax)?(button|switch|toggle|link|textfield|securetextfield|textarea|textbox|searchfield|searchbox|combobox|checkbox|radio|radiobutton|slider|seekbar|adjustable|incrementor|menuitem|popupbutton|tab|option|spinbutton)$/i;

const TEXT_INPUT_ROLE =
  /^(ax)?(textfield|securetextfield|textarea|textbox|searchfield|searchbox)$/i;

export function isActionable(n: DescribeNode): boolean {
  return Boolean(
    n.clickable ||
    n.longClickable ||
    n.checkable ||
    n.adjustable ||
    n.focused ||
    n.password ||
    n.tapPoint ||
    ACTIONABLE_ROLE.test(n.role)
  );
}

export function isTextInput(n: Pick<DescribeNode, "role" | "password">): boolean {
  return Boolean(n.password) || TEXT_INPUT_ROLE.test(n.role);
}

// Android and HarmonyOS label a text field with the text it holds, so there a
// field is known by its hint (Android) or by role and identifier only:
// filling it would make it another element.
const TEXT_LABEL_SOURCES: ReadonlySet<DescribeSource> = new Set([
  "uiautomator",
  "android-devtools",
  "uiautomator+cdp",
  "android-devtools+cdp",
  "harmony-uitest",
]);

export function labelIsText(n: DescribeNode, source: DescribeSource): boolean {
  return isTextInput(n) && TEXT_LABEL_SOURCES.has(source);
}

// A web page gives a button or a link with no name of its own the text it
// shows as its value.
const WEB_SOURCES: ReadonlySet<DescribeSource> = new Set([
  "cdp-dom",
  "uiautomator+cdp",
  "android-devtools+cdp",
]);

const VALUE_HOLDING_ROLE = /^(ax)?(combobox|popupbutton|slider|spinbutton)$/i;

function shownLabel(n: DescribeNode, source: DescribeSource): string {
  if (n.label || !WEB_SOURCES.has(source)) return n.label ?? "";
  const holdsValue = isTextInput(n) || n.adjustable || VALUE_HOLDING_ROLE.test(n.role);
  return holdsValue ? "" : (n.value ?? "");
}

export function ownIdentity(n: DescribeNode, source: DescribeSource): string {
  const label = labelIsText(n, source) ? (n.hint ?? "") : shownLabel(n, source);
  return JSON.stringify([n.role, n.identifier ?? "", label]);
}

function rowNodes(
  n: DescribeNode,
  nodes: readonly DescribeNode[],
  ownOf: ReadonlyMap<DescribeNode, string>
): DescribeNode[] {
  const top = n.frame.y;
  const bottom = bottomOf(n.frame);
  const onRow = (o: DescribeNode) => {
    const middle = o.frame.y + o.frame.height / 2;
    const rowSized = o.frame.height <= 3 * n.frame.height;
    return middle >= top && middle <= bottom && rowSized && hasArea(o.frame);
  };
  return nodes.filter(onRow).filter((o) => ownOf.get(o) !== ownOf.get(n));
}

// Whether `n` is part of `field`: its text, or a control it draws, such as a
// Clear button that shows once it holds text.
function isWithin(n: DescribeNode, field: DescribeNode): boolean {
  const x = n.frame.x + n.frame.width / 2;
  const y = n.frame.y + n.frame.height / 2;
  const f = field.frame;
  return x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height;
}

function textsOf(nodes: readonly DescribeNode[]): string[] {
  return nodes.map(shownText).filter((text): text is string => Boolean(text));
}

// A Mac app's static text can hold its text as its value.
function shownText(n: DescribeNode): string | undefined {
  return n.label || (isActionable(n) ? undefined : n.value);
}

/** Where everything is on the screen, by identity; a text field's new text keeps it. */
function layoutOf(nodes: readonly DescribeNode[], source: DescribeSource): string {
  return JSON.stringify(nodes.map((n) => [ownIdentity(n, source), n.frame]));
}

function sameFrame(a: DescribeFrame, b: DescribeFrame): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// A web page gives an element outside the window a frame of no area.
function hasArea(frame: DescribeFrame): boolean {
  return frame.width > 0 && frame.height > 0;
}

interface Identity {
  identity: string;
  row: string;
  rowLabels: string[];
  /** How many actionable nodes have `identity`. */
  count: number;
  field?: FieldKind;
}

interface RowIdentity extends Pick<Identity, "identity" | "row" | "rowLabels"> {
  n: DescribeNode;
}

/** Each actionable node's identity, with its row's text when it has look-alikes. */
function identities(
  nodes: readonly DescribeNode[],
  source: DescribeSource
): Map<DescribeNode, Identity> {
  const ownOf = new Map(nodes.map((n) => [n, ownIdentity(n, source)]));
  const actionable = nodes.filter((n) => isActionable(n) && hasArea(n.frame));
  const ownCounts = countBy(actionable, (n) => ownOf.get(n)!);
  const byRow = actionable.map((n): RowIdentity => {
    const own = ownOf.get(n)!;
    const onRow = rowNodes(n, nodes, ownOf);
    const row = JSON.stringify([own, textsOf(onRow)]);
    const rowFields = onRow.filter(isTextInput);
    const rowLabels = textsOf(onRow.filter((o) => !rowFields.some((f) => isWithin(o, f))));
    return { n, row, rowLabels, identity: ownCounts.get(own)! > 1 ? row : own };
  });
  const items = itemTexts(byRow, nodes);
  const withRows = byRow.map((r) => withItemText(r, items.get(r.n)));
  const counts = countBy(withRows, ({ identity }) => identity);
  const kindOf = (n: DescribeNode) => JSON.stringify([n.role, n.identifier ?? ""]);
  const fields = actionable.filter((n) => labelIsText(n, source));
  const kindCounts = countBy(fields, kindOf);
  const fieldOwns = fields.map((f) => ownOf.get(f)!);
  const focusAt = fields.findIndex((f) => f.focused);
  const fieldOf = (n: DescribeNode): FieldKind | undefined =>
    labelIsText(n, source)
      ? {
          kind: kindOf(n),
          count: kindCounts.get(kindOf(n))!,
          hint: n.hint ?? "",
          hintDrawn: Boolean(n.hintDrawn),
          fields: fieldOwns,
          at: fields.indexOf(n),
          focusAt,
        }
      : undefined;
  return new Map(
    withRows.map(({ n, row, rowLabels, identity }) => [
      n,
      { identity, row, rowLabels, count: counts.get(identity)!, field: fieldOf(n) },
    ])
  );
}

function bottomOf(frame: DescribeFrame): number {
  return frame.y + frame.height;
}

/**
 * The texts of each item whose rows repeat, such as a post's author and text
 * around the post's Reply and Like buttons: the texts between the rows of the
 * look-alikes above and below it, which hold its own texts whichever side of
 * its row they are on. The first and the last item, whose texts can lie past
 * the edge of the screen, get none. A group gets none when its rows do not
 * stack in one column, when a text reaches into a row past its edge, or when a
 * gap between rows shows no text or the same texts as another gap, since the
 * same content could then show up elsewhere.
 */
function itemTexts(
  rows: readonly RowIdentity[],
  nodes: readonly DescribeNode[]
): Map<DescribeNode, string[][]> {
  const groups = new Map<string, DescribeNode[]>();
  for (const { n, identity, row } of rows) {
    if (identity === row) groups.set(row, [...(groups.get(row) ?? []), n]);
  }
  const texts = new Map<DescribeNode, string[][]>();
  for (const group of groups.values()) {
    for (const [n, item] of middleItems(group, nodes)) texts.set(n, item);
  }
  return texts;
}

function middleItems(
  group: readonly DescribeNode[],
  nodes: readonly DescribeNode[]
): [DescribeNode, string[][]][] {
  const sorted = [...group].sort((a, b) => a.frame.y - b.frame.y);
  const gaps = gapTexts(sorted, nodes);
  if (!gaps || gaps.length < 2) return [];
  const keys = gaps.map((gap) => JSON.stringify(gap));
  if (gaps.some((gap) => gap.length === 0) || new Set(keys).size < keys.length) return [];
  return sorted.slice(1, -1).map((n, i) => [n, [gaps[i]!, gaps[i + 1]!]]);
}

/**
 * The texts between each two rows of `sorted`, or undefined when the rows do
 * not stack in one column, a text reaches into a row past its edge, or a text
 * between them lies beside the rows, such as a sidebar's, which stays put
 * while the list moves.
 */
function gapTexts(
  sorted: readonly DescribeNode[],
  nodes: readonly DescribeNode[]
): string[][] | undefined {
  const offRows = nodes.filter((o) => !sorted.some((n) => isOnRowOf(o.frame, n.frame)));
  if (offRows.some((o) => sorted.some((n) => straddles(o, n.frame)))) return undefined;
  const column = sorted.map((n) => spanOf(n.frame, nodes)).reduce(narrowest);
  const gaps: string[][] = [];
  for (const [i, n] of sorted.slice(1).entries()) {
    const above = sorted[i]!.frame;
    const top = bottomOf(above);
    if (n.frame.y < top || !stacks(above, n.frame)) return undefined;
    const between = offRows.filter((o) => liesBetween(o.frame, top, n.frame.y) && showsText(o));
    if (between.some((o) => !overlaps(o.frame, column))) return undefined;
    gaps.push(textsOf(between));
  }
  return gaps;
}

interface Span {
  left: number;
  right: number;
}

/** How far across the screen `row` and the texts on it reach. */
function spanOf(row: DescribeFrame, nodes: readonly DescribeNode[]): Span {
  return nodes
    .filter((o) => showsText(o) && isOnRowOf(o.frame, row) && o.frame.height <= 3 * row.height)
    .map((o) => o.frame)
    .reduce((span, f) => widest(span, { left: f.x, right: f.x + f.width }), {
      left: row.x,
      right: row.x + row.width,
    });
}

function showsText(n: DescribeNode): boolean {
  return hasArea(n.frame) && textsOf([n]).length > 0;
}

function widest(a: Span, b: Span): Span {
  return { left: Math.min(a.left, b.left), right: Math.max(a.right, b.right) };
}

function narrowest(a: Span, b: Span): Span {
  return { left: Math.max(a.left, b.left), right: Math.min(a.right, b.right) };
}

function overlaps(frame: DescribeFrame, span: Span): boolean {
  return frame.x < span.right && frame.x + frame.width > span.left;
}

function stacks(a: DescribeFrame, b: DescribeFrame): boolean {
  return holdsCenterOf(a, b) && holdsCenterOf(b, a);
}

function holdsCenterOf(frame: DescribeFrame, other: DescribeFrame): boolean {
  const center = other.x + other.width / 2;
  return center >= frame.x && center <= frame.x + frame.width;
}

/** Whether `n` shows text that reaches into `row` past an edge, so it lies in no gap. */
function straddles(n: DescribeNode, row: DescribeFrame): boolean {
  const overlap = Math.min(bottomOf(n.frame), bottomOf(row)) - Math.max(n.frame.y, row.y);
  const rowSized = n.frame.height <= 3 * row.height;
  return overlap > EDGE_SLACK && rowSized && showsText(n);
}

function isOnRowOf(frame: DescribeFrame, row: DescribeFrame): boolean {
  const middle = frame.y + frame.height / 2;
  return middle >= row.y && middle <= bottomOf(row);
}

// Frames are rounded, so a text that touches an edge can overrun it a little.
const EDGE_SLACK = 0.002;

function liesBetween(frame: DescribeFrame, top: number, bottom: number): boolean {
  return hasArea(frame) && frame.y >= top - EDGE_SLACK && bottomOf(frame) <= bottom + EDGE_SLACK;
}

function withItemText(r: RowIdentity, item: string[][] | undefined): RowIdentity {
  if (item === undefined) return r;
  const row = JSON.stringify([r.row, item]);
  return { ...r, row, identity: row };
}

// A placeholder a field draws can go once it holds text, which leaves it no hint.
function isOnlyField(a: FieldKind | undefined, b: FieldKind | undefined): boolean {
  if (!a || !b || a.kind !== b.kind || a.count !== 1 || b.count !== 1) return false;
  return a.hint === "" || b.hint === "";
}

interface FieldSlot {
  own: string;
  self: boolean;
  focused: boolean;
  belowFocus: boolean;
}

// A placeholder goes once its field holds text, which leaves the field no hint.
function hasNoHint(own: string): boolean {
  return (JSON.parse(own) as string[])[2] === "";
}

function isSameFocusedField(a: FieldKind, b: FieldKind): boolean {
  const ownA = a.fields[a.focusAt]!;
  const ownB = b.fields[b.focusAt]!;
  return ownA === ownB || hasNoHint(ownA) || hasNoHint(ownB);
}

function movesWithFocus(a: FieldKind): boolean {
  return a.focusAt >= 0 && (a.at === a.focusAt || a.at === a.focusAt + 1);
}

/**
 * The text fields of `a` in reading order. With `skipMenus`, a field right
 * below the focused one, which can be a menu that focused field opens below
 * itself, is left out when `b` lacks it, unless `b`'s focused field draws a
 * label `a` lacks.
 */
function slotsOf(a: FieldKind, b: FieldKind, skipMenus: boolean): FieldSlot[] {
  const bRelabeled = b.focusAt >= 0 && !a.fields.includes(b.fields[b.focusAt]!);
  return a.fields.flatMap((own, i) => {
    const slot = {
      own,
      self: i === a.at,
      focused: i === a.focusAt,
      belowFocus: a.focusAt >= 0 && i === a.focusAt + 1,
    };
    const opened = skipMenus && slot.belowFocus && !b.fields.includes(own) && !bRelabeled;
    return opened && !slot.self ? [] : [slot];
  });
}

/**
 * Whether `b` keeps the place of `a` among the same text fields, as far as both
 * reads show them.
 *
 * - A focused field can draw another label, so it neither matches nor differs.
 * - Fields right below focus in both reads move with focus, so their match
 *   proves nothing.
 * - Menus below focus are left out only for a field that does not move with
 *   focus itself.
 * - A neighbor has to match once a field was left out, or once the field moves
 *   with focus while fields came or went.
 */
function isSamePlace(a: FieldKind, b: FieldKind): boolean {
  const skipMenus = !movesWithFocus(a) && !movesWithFocus(b);
  const slotsA = slotsOf(a, b, skipMenus);
  const slotsB = slotsOf(b, a, skipMenus);
  const selfA = slotsA.find((s) => s.self)!;
  const selfB = slotsB.find((s) => s.self)!;
  if (slotsA.indexOf(selfA) !== slotsB.indexOf(selfB)) return false;
  const leftOut = slotsA.length < a.fields.length || slotsB.length < b.fields.length;
  const selfMoves = (selfA.focused && selfB.focused) || (selfA.belowFocus && selfB.belowFocus);
  const sameFields = a.fields.length === b.fields.length;
  if (selfA.belowFocus && selfB.belowFocus && !isSameFocusedField(a, b)) return false;
  let confirmed = !leftOut && (sameFields || !selfMoves);
  for (const [i, slotB] of slotsB.entries()) {
    const slotA = slotsA[i];
    if (!slotA || slotB.self || slotA.focused || slotB.focused) continue;
    if (hasNoHint(slotA.own) || hasNoHint(slotB.own)) continue;
    if (slotA.own !== slotB.own) return false;
    if (!(slotA.belowFocus && slotB.belowFocus)) confirmed = true;
  }
  return confirmed;
}

// A label a field draws can pass from one field to another as focus moves, so
// a match on it, while a text field has focus in either read, holds only for
// the field in the same place among the same fields.
function isSameDrawnField(a: FieldKind | undefined, b: FieldKind | undefined): boolean {
  if (!a || !b) return !a && !b;
  const focusInPlay = a.focusAt >= 0 || b.focusAt >= 0;
  if (!(a.hintDrawn || b.hintDrawn) || !focusInPlay) return true;
  return isSamePlace(a, b);
}

// A row keeps being the same row while its first text stays, such as the
// "Coffee" of a quantity stepper whose count changes; a row that now starts
// with other text, such as another person's name, is another row. An Android
// row that takes taps holds its text as its own label, so controls count.
function isSameRow(a: readonly string[], b: readonly string[]): boolean {
  return a[0] === b[0];
}

// An element that alone has its identity also stays itself while look-alikes
// of it come or go, as long as it stays on the same row. Look-alikes resolve
// only by place on an unchanged screen, which a label passing between them
// changes.
function isEntryOf(entry: ElementRefEntry, id: Identity): boolean {
  if (entry.identity === id.identity) {
    if (entry.lookAlikes !== id.count) return false;
    if (id.count > 1) return true;
    const sameRow = Boolean(id.field) || isSameRow(entry.rowLabels, id.rowLabels);
    return sameRow && isSameDrawnField(entry.field, id.field);
  }
  if (isOnlyField(entry.field, id.field)) return true;
  return (
    entry.lookAlikes === 1 &&
    id.count === 1 &&
    entry.row === id.row &&
    isSameDrawnField(entry.field, id.field)
  );
}

function countBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return counts;
}

/**
 * The previous ref of `n`: the only element with its identity, or of several
 * the one in the same place on an unchanged screen.
 */
function previousRef(
  previous: DeviceRefs,
  sameLayout: boolean,
  claimed: Set<string>,
  n: DescribeNode,
  id: Identity
): string | undefined {
  if (id.count > 1 && !sameLayout) return undefined;
  for (const [ref, entry] of previous.entries) {
    if (claimed.has(ref) || !isEntryOf(entry, id)) continue;
    if (id.count === 1 || sameFrame(entry.frame, n.frame)) return ref;
  }
  return undefined;
}

/**
 * Give a ref to each actionable node of a describe of `deviceId`, in the
 * order given (the reading order of the tree text), and make them the
 * device's table.
 */
export function assignElementRefs(
  deviceId: string,
  nodes: readonly DescribeNode[],
  source: DescribeSource
): Map<DescribeNode, string> {
  const device = devices.get(deviceId) ?? { entries: new Map(), next: 1, layout: "" };
  const layout = layoutOf(nodes, source);
  const entries = new Map<string, ElementRefEntry>();
  const refs = new Map<DescribeNode, string>();
  const claimed = new Set<string>();
  for (const [n, id] of identities(nodes, source)) {
    const ref =
      previousRef(device, device.layout === layout, claimed, n, id) ?? `e${device.next++}`;
    claimed.add(ref);
    entries.set(ref, {
      identity: id.identity,
      row: id.row,
      rowLabels: id.rowLabels,
      frame: n.frame,
      lookAlikes: id.count,
      field: id.field,
    });
    refs.set(n, ref);
  }
  devices.set(deviceId, { entries, next: device.next, layout });
  return refs;
}

function refError(code: "ELEMENT_REF_STALE" | "ELEMENT_REF_AMBIGUOUS", message: string) {
  return new InvalidToolInputError(`${message} Call describe again and use a ref from it.`, {
    error_code: FAILURE_CODES[code],
    failure_stage: "element_ref_resolve",
  });
}

/**
 * The node of `nodes` (a fresh read's tree text, in order) that `ref` names:
 * the only actionable one with the identity the ref was given for, or, of
 * several, the one in its place on a screen that has not changed.
 */
export function locateElementRef(
  deviceId: string,
  ref: string,
  nodes: readonly DescribeNode[],
  source: DescribeSource
): DescribeNode {
  const device = devices.get(deviceId);
  const entry = device?.entries.get(ref);
  if (!device || !entry) {
    throw refError("ELEMENT_REF_STALE", `Ref ${ref} is not in the last describe of this device.`);
  }
  const found = [...identities(nodes, source)];
  const candidates = found.filter(([, id]) => isEntryOf(entry, id)).map(([n]) => n);
  const sameIdentity = found.some(([, id]) => id.identity === entry.identity);
  if (candidates.length === 0 && !sameIdentity) {
    throw refError(
      "ELEMENT_REF_STALE",
      `The element of ref ${ref}, or the text on its row, is no longer on screen.`
    );
  }
  if (candidates.length === 0 && entry.lookAlikes === 1 && !entry.field) {
    throw refError(
      "ELEMENT_REF_STALE",
      `The row of ref ${ref} shows other text since the last describe, so it may be another element.`
    );
  }
  if (candidates.length !== entry.lookAlikes) {
    throw refError(
      "ELEMENT_REF_STALE",
      `Elements like the one of ref ${ref} came or went since the last describe.`
    );
  }
  if (candidates.length === 1) return candidates[0]!;
  const inPlace = candidates.find((n) => sameFrame(n.frame, entry.frame));
  if (inPlace && layoutOf(nodes, source) === device.layout) return inPlace;
  throw refError(
    "ELEMENT_REF_AMBIGUOUS",
    `The screen shows ${candidates.length} elements like the one of ref ${ref} and changed since the last describe, so it cannot tell which one the ref names.`
  );
}

/** Test helper: forgets every device's table. */
export function resetElementRefs(): void {
  devices.clear();
}
