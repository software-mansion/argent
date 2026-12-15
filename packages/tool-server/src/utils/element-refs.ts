import { FAILURE_CODES } from "@argent/registry";
import type { DescribeFrame, DescribeNode } from "../tools/describe/contract";
import { InvalidToolInputError } from "./capability";

/**
 * Short handles (`e1`, `e2`, ...) for the elements a `describe` printed that
 * take an action, so a caller can name an element instead of its coordinates.
 * Each device keeps the table of its last describe. An element that a new
 * describe finds again (same role, label and identifier) keeps its ref, so a
 * ref stays valid across reads while its element stays on screen; a new
 * element gets the next unused number, and a ref is never given to another
 * element.
 */
interface ElementRefEntry {
  role: string;
  label?: string;
  identifier?: string;
  frame: DescribeFrame;
}

interface DeviceRefs {
  entries: Map<string, ElementRefEntry>;
  next: number;
}

const devices = new Map<string, DeviceRefs>();

const ACTIONABLE_ROLE =
  /^(ax)?(button|switch|toggle|link|textfield|securetextfield|textarea|textbox|searchfield|searchbox|combobox|checkbox|radio|radiobutton|slider|seekbar|adjustable|incrementor|menuitem|popupbutton|tab|option|spinbutton)$/i;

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

function sameElement(entry: ElementRefEntry, n: DescribeNode): boolean {
  return (
    entry.role === n.role &&
    (entry.label ?? "") === (n.label ?? "") &&
    (entry.identifier ?? "") === (n.identifier ?? "")
  );
}

function centerDistance(a: DescribeFrame, b: DescribeFrame): number {
  return Math.hypot(
    a.x + a.width / 2 - (b.x + b.width / 2),
    a.y + a.height / 2 - (b.y + b.height / 2)
  );
}

function entryOf(n: DescribeNode): ElementRefEntry {
  return {
    role: n.role,
    frame: n.frame,
    ...(n.label ? { label: n.label } : {}),
    ...(n.identifier ? { identifier: n.identifier } : {}),
  };
}

function nearestUnclaimed(
  previous: Map<string, ElementRefEntry>,
  claimed: Set<string>,
  n: DescribeNode
): string | undefined {
  let best: { ref: string; distance: number } | undefined;
  for (const [ref, entry] of previous) {
    if (claimed.has(ref) || !sameElement(entry, n)) continue;
    const distance = centerDistance(entry.frame, n.frame);
    if (!best || distance < best.distance) best = { ref, distance };
  }
  return best?.ref;
}

/**
 * Give a ref to each actionable node of a describe of `deviceId`, in the
 * order given (the reading order of the tree text), and make them the
 * device's table.
 */
export function assignElementRefs(
  deviceId: string,
  nodes: readonly DescribeNode[]
): Map<DescribeNode, string> {
  const device = devices.get(deviceId) ?? { entries: new Map(), next: 1 };
  const entries = new Map<string, ElementRefEntry>();
  const refs = new Map<DescribeNode, string>();
  const claimed = new Set<string>();
  for (const n of nodes) {
    if (!isActionable(n)) continue;
    const ref = nearestUnclaimed(device.entries, claimed, n) ?? `e${device.next++}`;
    claimed.add(ref);
    entries.set(ref, entryOf(n));
    refs.set(n, ref);
  }
  devices.set(deviceId, { entries, next: device.next });
  return refs;
}

// How far an element may have moved and still be told apart from others like it.
const SAME_PLACE = 0.02;

function refError(code: "ELEMENT_REF_STALE" | "ELEMENT_REF_AMBIGUOUS", message: string) {
  return new InvalidToolInputError(`${message} Call describe again and use a ref from it.`, {
    error_code: FAILURE_CODES[code],
    failure_stage: "element_ref_resolve",
  });
}

/**
 * The node of `nodes` (a fresh read's tree text, in order) that `ref` names:
 * the only actionable one with the role, label and identifier the ref was
 * given for, or, of several, the one still where the ref's element was.
 */
export function locateElementRef(
  deviceId: string,
  ref: string,
  nodes: readonly DescribeNode[]
): DescribeNode {
  const entry = devices.get(deviceId)?.entries.get(ref);
  if (!entry) {
    throw refError("ELEMENT_REF_STALE", `Ref ${ref} is not in the last describe of this device.`);
  }
  const candidates = nodes.filter((n) => isActionable(n) && sameElement(entry, n));
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length === 0) {
    throw refError("ELEMENT_REF_STALE", `The element of ref ${ref} is no longer on screen.`);
  }
  const inPlace = candidates.filter((n) => centerDistance(n.frame, entry.frame) <= SAME_PLACE);
  if (inPlace.length === 1) return inPlace[0]!;
  throw refError(
    "ELEMENT_REF_AMBIGUOUS",
    `The screen shows ${candidates.length} elements like the one of ref ${ref}, so it cannot tell which one the ref names.`
  );
}

/** Test helper: forgets every device's table. */
export function resetElementRefs(): void {
  devices.clear();
}
