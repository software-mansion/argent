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
  frame: DescribeFrame;
  /** How many actionable elements of the describe had this identity. */
  lookAlikes: number;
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

function isActionable(n: DescribeNode): boolean {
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

function isTextInput(n: Pick<DescribeNode, "role" | "password">): boolean {
  return Boolean(n.password) || TEXT_INPUT_ROLE.test(n.role);
}

// Android and HarmonyOS label a text field with the text it holds, so there a
// field's label is left out: filling it would make it another element.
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

function ownIdentity(n: DescribeNode, source: DescribeSource): string {
  const label = labelIsText(n, source) ? "" : (n.label ?? "");
  return JSON.stringify([n.role, n.identifier ?? "", label]);
}

function rowText(
  n: DescribeNode,
  nodes: readonly DescribeNode[],
  own: string,
  source: DescribeSource
): string[] {
  const top = n.frame.y;
  const bottom = n.frame.y + n.frame.height;
  return nodes
    .filter((o) => o.label && ownIdentity(o, source) !== own)
    .filter((o) => {
      const middle = o.frame.y + o.frame.height / 2;
      return middle >= top && middle <= bottom;
    })
    .map((o) => o.label!);
}

/** Where everything is on the screen, by identity; a text field's new text keeps it. */
function layoutOf(nodes: readonly DescribeNode[], source: DescribeSource): string {
  return JSON.stringify(nodes.map((n) => [ownIdentity(n, source), n.frame]));
}

function sameFrame(a: DescribeFrame, b: DescribeFrame): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Each actionable node's identity, with its row's text when it has look-alikes. */
function identities(
  nodes: readonly DescribeNode[],
  source: DescribeSource
): Map<DescribeNode, string> {
  const actionable = nodes.filter(isActionable);
  const counts = countBy(actionable, (n) => ownIdentity(n, source));
  return new Map(
    actionable.map((n) => {
      const own = ownIdentity(n, source);
      const lookAlike = counts.get(own)! > 1;
      return [n, lookAlike ? JSON.stringify([own, rowText(n, nodes, own, source)]) : own];
    })
  );
}

function countBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return counts;
}

/**
 * The previous ref of `n`, one of `lookAlikes` elements with its identity: the
 * only one with that identity, or of several the one in the same place on an
 * unchanged screen.
 */
function previousRef(
  previous: DeviceRefs,
  sameLayout: boolean,
  claimed: Set<string>,
  n: DescribeNode,
  identity: string,
  lookAlikes: number
): string | undefined {
  if (lookAlikes > 1 && !sameLayout) return undefined;
  for (const [ref, entry] of previous.entries) {
    if (claimed.has(ref) || entry.identity !== identity || entry.lookAlikes !== lookAlikes) {
      continue;
    }
    if (lookAlikes === 1 || sameFrame(entry.frame, n.frame)) return ref;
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
  const identityOf = identities(nodes, source);
  const counts = countBy(identityOf.values(), (identity) => identity);
  const entries = new Map<string, ElementRefEntry>();
  const refs = new Map<DescribeNode, string>();
  const claimed = new Set<string>();
  for (const [n, identity] of identityOf) {
    const lookAlikes = counts.get(identity)!;
    const ref =
      previousRef(device, device.layout === layout, claimed, n, identity, lookAlikes) ??
      `e${device.next++}`;
    claimed.add(ref);
    entries.set(ref, { identity, frame: n.frame, lookAlikes });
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
  const candidates = [...identities(nodes, source)]
    .filter(([, identity]) => identity === entry.identity)
    .map(([n]) => n);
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
