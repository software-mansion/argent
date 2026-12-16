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
 * button. Look-alikes that even that leaves alike are told apart by place,
 * and only while the screen shows everything where it was: any change could
 * have moved another one into an element's place.
 */
interface ElementRefEntry {
  identity: string;
  /** Its own identity with its row's text, which outlasts look-alikes coming or going. */
  row: string;
  frame: DescribeFrame;
  /** How many actionable elements of the describe had this identity. */
  lookAlikes: number;
  field?: FieldKind;
}

/**
 * A text field's role and identifier, how many fields share them, its hint,
 * whether it has focus, and the own identities of the fields of its kind above
 * and below it.
 */
interface FieldKind {
  kind: string;
  count: number;
  hint: string;
  hintDrawn: boolean;
  focused: boolean;
  above: string[];
  below: string[];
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

export function ownIdentity(n: DescribeNode, source: DescribeSource): string {
  const label = labelIsText(n, source) ? (n.hint ?? "") : (n.label ?? "");
  return JSON.stringify([n.role, n.identifier ?? "", label]);
}

function rowText(
  n: DescribeNode,
  nodes: readonly DescribeNode[],
  ownOf: ReadonlyMap<DescribeNode, string>
): string[] {
  const top = n.frame.y;
  const bottom = n.frame.y + n.frame.height;
  const onRow = (o: DescribeNode) => {
    const middle = o.frame.y + o.frame.height / 2;
    const rowSized = o.frame.height <= 3 * n.frame.height;
    return middle >= top && middle <= bottom && rowSized && hasArea(o.frame);
  };
  return nodes
    .filter(onRow)
    .filter((o) => ownOf.get(o) !== ownOf.get(n))
    .map(shownText)
    .filter((text): text is string => Boolean(text));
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
  /** How many actionable nodes have `identity`. */
  count: number;
  field?: FieldKind;
}

/** Each actionable node's identity, with its row's text when it has look-alikes. */
function identities(
  nodes: readonly DescribeNode[],
  source: DescribeSource
): Map<DescribeNode, Identity> {
  const ownOf = new Map(nodes.map((n) => [n, ownIdentity(n, source)]));
  const actionable = nodes.filter((n) => isActionable(n) && hasArea(n.frame));
  const ownCounts = countBy(actionable, (n) => ownOf.get(n)!);
  const withRows = actionable.map((n) => {
    const own = ownOf.get(n)!;
    const row = JSON.stringify([own, rowText(n, nodes, ownOf)]);
    return { n, row, identity: ownCounts.get(own)! > 1 ? row : own };
  });
  const counts = countBy(withRows, ({ identity }) => identity);
  const kindOf = (n: DescribeNode) => JSON.stringify([n.role, n.identifier ?? ""]);
  const fields = actionable.filter((n) => labelIsText(n, source));
  const kindCounts = countBy(fields, kindOf);
  const fieldsAround = (n: DescribeNode) => {
    const ofKind = fields.filter((f) => kindOf(f) === kindOf(n));
    const i = ofKind.indexOf(n);
    const owns = ofKind.map((f) => ownOf.get(f)!);
    return { above: owns.slice(0, i), below: owns.slice(i + 1) };
  };
  const fieldOf = (n: DescribeNode): FieldKind | undefined =>
    labelIsText(n, source)
      ? {
          kind: kindOf(n),
          count: kindCounts.get(kindOf(n))!,
          hint: n.hint ?? "",
          hintDrawn: Boolean(n.hintDrawn),
          focused: Boolean(n.focused),
          ...fieldsAround(n),
        }
      : undefined;
  return new Map(
    withRows.map(({ n, row, identity }) => [
      n,
      { identity, row, count: counts.get(identity)!, field: fieldOf(n) },
    ])
  );
}

// A placeholder a field draws can go once it holds text, which leaves it no hint.
function isOnlyField(a: FieldKind | undefined, b: FieldKind | undefined): boolean {
  if (!a || !b || a.kind !== b.kind || a.count !== 1 || b.count !== 1) return false;
  return a.hint === "" || b.hint === "";
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function sameAsFarAsBoth(a: readonly string[], b: readonly string[]): boolean {
  const shown = Math.min(a.length, b.length);
  return sameList(a.slice(0, shown), b.slice(0, shown));
}

// A label a field draws can pass from one field to another as focus moves, so
// a match on it that a focused field takes part in holds only for the field
// with the same fields above it and below it, as far as the keyboard leaves
// those below on screen.
function isSameDrawnField(a: FieldKind | undefined, b: FieldKind | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (!(a.hintDrawn || b.hintDrawn) || !(a.focused || b.focused)) return true;
  return sameList(a.above, b.above) && sameAsFarAsBoth(a.below, b.below);
}

// An element that alone has its identity also stays itself while look-alikes
// of it come or go, as long as its row's text stays.
// Look-alikes resolve only by place on an unchanged screen, which a label
// passing between them changes.
function isSameIdentityEntry(entry: ElementRefEntry, id: Identity): boolean {
  if (entry.identity !== id.identity) return false;
  return entry.lookAlikes > 1 || isSameDrawnField(entry.field, id.field);
}

function isEntryOf(entry: ElementRefEntry, id: Identity): boolean {
  if (entry.identity === id.identity) {
    return entry.lookAlikes === id.count && isSameIdentityEntry(entry, id);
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
  const matches = found.filter(([, id]) => isEntryOf(entry, id));
  const sameIdentity = found.filter(([, id]) => isSameIdentityEntry(entry, id));
  const candidates = (matches.length > 0 ? matches : sameIdentity).map(([n]) => n);
  if (candidates.length === 0) {
    throw refError(
      "ELEMENT_REF_STALE",
      `The element of ref ${ref}, or the text on its row, is no longer on screen.`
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
