import { createHash } from "node:crypto";
import type { DescribeFrame, DescribeNode, DescribeSource } from "./contract";
import { escapeForLine, fmtFrame, type PrintedNode } from "./format-tree";
import { labelIsText } from "../../utils/element-refs";

/**
 * What changed on a device's screen since its last `describe`: elements that
 * came and went, and elements whose label, value or state changed. An element
 * is known by its role and its identifier when no other element has it, else
 * also by its label, unless the label is a text field's text. A
 * moved element is not a change, so a scroll shows only the rows that came in
 * and went out, and a count of the moved ones. Lines show elements as the tree
 * prints them. Changed nesting, root, or keyboard get one line that sends the
 * caller to describe. A caller with a session gets the changes since its own
 * last describe of the device.
 */
interface ElementState {
  key: string;
  ref?: string;
  frame: DescribeFrame;
  /** Its role, label and identifier, without its ref. */
  name: string;
  label?: string;
  /** No other element of the describe has its role and identifier. */
  uniqueId: boolean;
  /** Its identifier is the app's own, not one Android gives views of every kind. */
  appId: boolean;
  state: string;
  /** Its tree line, without the indent and the ref. */
  line?: string;
  depth?: number;
}

const MAX_CHANGE_LINES = 12;
const SAME_PLACE = 0.02;
const MAX_BASELINES = 64;

interface Baseline {
  states: ElementState[];
  fingerprint: string;
  screen: string;
}

const lastSeen = new Map<string, Baseline>();

function stateOf(n: DescribeNode): string {
  const flags = [
    n.checked && "checked",
    n.selected && "selected",
    n.focused && "focused",
    n.disabled && "disabled",
  ].filter(Boolean);
  const value = n.value && n.value !== n.label ? `value="${escapeForLine(n.value)}"` : "";
  return [value, flags.length > 0 ? `[${flags.join(",")}]` : ""].filter(Boolean).join(" ");
}

function quoted(text: string | undefined): string {
  return text ? ` "${escapeForLine(text)}"` : "";
}

function elementState(
  n: DescribeNode,
  ref: string | undefined,
  printed: PrintedNode | undefined,
  uniqueId: boolean,
  source: DescribeSource
): ElementState {
  const label = quoted(n.label);
  const id = n.identifier ? ` id="${escapeForLine(n.identifier)}"` : "";
  const labelInKey = !uniqueId && !labelIsText(n, source);
  return {
    key: `${n.role}${labelInKey ? label : ""}${id}`,
    ref,
    frame: n.frame,
    name: `${n.role}${label}${id}`,
    ...(labelInKey ? {} : { label: n.label ?? "" }),
    uniqueId,
    appId: !n.identifier?.startsWith("android:"),
    state: stateOf(n),
    line: printed?.line,
    depth: printed?.depth,
  };
}

function roleAndId(n: DescribeNode): string | undefined {
  return n.identifier ? JSON.stringify([n.role, n.identifier]) : undefined;
}

function elementStates({ nodes, refs, printed, source }: ScreenRead): ElementState[] {
  const idCounts = new Map<string, number>();
  for (const id of nodes.map(roleAndId)) {
    if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  const hasUniqueId = (n: DescribeNode) => idCounts.get(roleAndId(n) ?? "") === 1;
  return nodes.map((n) => elementState(n, refs?.get(n), printed?.get(n), hasUniqueId(n), source));
}

function withState(e: ElementState): string {
  const name = e.ref ? `[${e.ref}] ${e.name}` : e.name;
  return e.state ? `${name} ${e.state}` : name;
}

/** The element as the tree prints it, else by its name and state. */
function shown(e: ElementState): string {
  if (!e.line) return withState(e);
  return e.ref ? `[${e.ref}] ${e.line}` : e.line;
}

function addedLine(e: ElementState): string {
  return `+ ${shown(e)}`;
}

/** A gone element's ref no longer names anything, so its line gives it as a past one. */
function goneLine(e: ElementState): string {
  const was = e.ref ? ` (was [${e.ref}])` : "";
  return `- ${shown({ ...e, ref: undefined })}${was}`;
}

function byKey(elements: readonly ElementState[]): Map<string, ElementState[]> {
  const groups = new Map<string, ElementState[]>();
  for (const e of elements) groups.set(e.key, [...(groups.get(e.key) ?? []), e]);
  return groups;
}

function onlyRenumbered(previous: ElementState, e: ElementState): boolean {
  const renumbered = previous.ref !== undefined && e.ref !== undefined && previous.ref !== e.ref;
  return renumbered && changeLine({ ...previous, ref: e.ref }, e) === undefined;
}

function keyCounts(elements: readonly ElementState[]): Map<string, number> {
  return new Map([...byKey(elements)].map(([key, group]) => [key, group.length]));
}

function changeLine(previous: ElementState, e: ElementState): string | undefined {
  const was: string[] = [];
  const bothLeftLabelOut = previous.label !== undefined && e.label !== undefined;
  if (bothLeftLabelOut && previous.label !== e.label)
    was.push(`"${escapeForLine(previous.label ?? "")}"`);
  if (previous.state !== e.state && (previous.state || was.length === 0)) {
    was.push(previous.state || "no value or state");
  }
  if (previous.ref) {
    if (previous.ref !== e.ref) was.push(`[${previous.ref}]`);
  } else if (e.ref) was.push("no ref");
  const reprinted =
    previous.line && previous.line !== e.line && sameBounds(previous.frame, e.frame);
  if (was.length === 0 && reprinted) was.push(previous.line!);
  return was.length > 0 ? `~ ${shown(e)} (was ${was.join(" ")})` : undefined;
}

interface ChangeLines {
  added: string[];
  changed: string[];
  removed: string[];
  /** Old and new refs of elements whose only change is their ref. */
  renumbered: string[];
  moved: number;
  other: number;
}

function samePlace(a: DescribeFrame, b: DescribeFrame): boolean {
  return Math.abs(a.x - b.x) <= SAME_PLACE && Math.abs(a.y - b.y) <= SAME_PLACE;
}

function sameBounds(a: DescribeFrame, b: DescribeFrame): boolean {
  return (
    samePlace(a, b) &&
    Math.abs(a.width - b.width) <= SAME_PLACE &&
    Math.abs(a.height - b.height) <= SAME_PLACE
  );
}

// Elements pair by ref first, whatever their keys: a key takes the label once
// a second element with the same role and identifier comes. Elements of one
// key then pair unchanged, then by a label the key leaves out, then in the
// same place, so a scrolled form pairs each field with itself. An element
// whose key holds its label or a unique identifier pairs last as the only one
// of the key left on both sides.
function pairUp(
  before: readonly ElementState[],
  after: readonly ElementState[]
): { previous: Map<ElementState, ElementState>; unpaired: Map<string, ElementState[]> } {
  const unpaired = byKey(before);
  const previous = new Map<ElementState, ElementState>();
  const take = (
    e: ElementState,
    groups: Iterable<ElementState[]>,
    matches: (p: ElementState) => boolean
  ) => {
    for (const group of groups) {
      const i = group.findIndex(matches);
      if (i < 0) continue;
      previous.set(e, group.splice(i, 1)[0]!);
      return;
    }
  };
  const beforeByRef = new Map(before.filter((p) => p.ref !== undefined).map((p) => [p.ref, p]));
  for (const e of after) {
    const p = e.ref === undefined ? undefined : beforeByRef.get(e.ref);
    if (p) take(e, [unpaired.get(p.key) ?? []], (q) => q === p);
  }
  const rules: ((p: ElementState, e: ElementState) => boolean)[] = [
    (p, e) => p.label === e.label && p.state === e.state,
    (p, e) => e.label !== undefined && p.label === e.label,
    (p, e) => samePlace(p.frame, e.frame),
  ];
  const sameKey = (e: ElementState) => [unpaired.get(e.key) ?? []];
  for (const rule of rules) {
    for (const e of after) if (!previous.has(e)) take(e, sameKey(e), (p) => rule(p, e));
  }
  for (const [key, left] of byKey(after.filter((e) => !previous.has(e)))) {
    const onlyOneEachSide = left.length === 1 && unpaired.get(key)?.length === 1;
    const sameElement = left[0]!.label === undefined || (left[0]!.uniqueId && left[0]!.appId);
    if (onlyOneEachSide && sameElement) take(left[0]!, sameKey(left[0]!), () => true);
  }
  return { previous, unpaired };
}

function diffLines(before: readonly ElementState[], after: readonly ElementState[]): ChangeLines {
  const { previous, unpaired } = pairUp(before, after);
  const lines: ChangeLines = {
    added: [],
    changed: [],
    removed: [],
    renumbered: [],
    moved: 0,
    other: 0,
  };
  const countsBefore = keyCounts(before);
  const countsAfter = keyCounts(after);
  const keptItsPlace = (p: ElementState, e: ElementState) =>
    samePlace(p.frame, e.frame) && countsBefore.get(e.key) === countsAfter.get(e.key);
  for (const e of after) {
    const p = previous.get(e);
    if (!p) {
      lines.added.push(addedLine(e));
      continue;
    }
    if (onlyRenumbered(p, e) && keptItsPlace(p, e)) {
      lines.renumbered.push(`${p.ref} -> ${e.ref}`);
    } else {
      const line = changeLine(p, e);
      if (line) lines.changed.push(line);
    }
    if (!sameBounds(p.frame, e.frame)) lines.moved++;
    if (p.depth !== e.depth) lines.other++;
  }
  for (const e of [...unpaired.values()].flat()) lines.removed.push(goneLine(e));
  return lines;
}

/** How many lines of each kind fit `budget`, shared out one line at a time. */
function shares(kinds: readonly string[][], budget: number): number[] {
  const taken = kinds.map(() => 0);
  let left = budget;
  const longest = Math.max(...kinds.map((kind) => kind.length));
  for (let round = 0; round < longest && left > 0; round++) {
    for (const [i, kind] of kinds.entries()) {
      if (left > 0 && round < kind.length) {
        taken[i]!++;
        left--;
      }
    }
  }
  return taken;
}

function capped({ added, changed, removed }: ChangeLines): string[] {
  const kinds = [added, changed, removed];
  const total = added.length + changed.length + removed.length;
  if (total <= MAX_CHANGE_LINES) return kinds.flat();
  const taken = shares(kinds, MAX_CHANGE_LINES - 1);
  const shown = kinds.flatMap((kind, i) => kind.slice(0, taken[i]));
  return [...shown, `… ${total - shown.length} more changes; call describe for the tree`];
}

function movedLine(moved: number): string[] {
  if (moved === 0) return [];
  if (moved === 1) return ["… 1 element moved; call describe for its place"];
  return [`… ${moved} elements moved; call describe for their places`];
}

function otherLine(other: number): string[] {
  return other > 0 ? ["… other details changed; call describe for them"] : [];
}

function renumberedLine(renumbered: readonly string[]): string[] {
  if (renumbered.length === 0) return [];
  if (renumbered.length > MAX_CHANGE_LINES) {
    return [`… ${renumbered.length} refs renumbered; call describe for the tree`];
  }
  return [`~ refs renumbered: ${renumbered.join(", ")}`];
}

function changeText(lines: ChangeLines): string[] {
  return [
    ...capped(lines),
    ...renumberedLine(lines.renumbered),
    ...movedLine(lines.moved),
    ...otherLine(lines.other),
  ];
}

function remember(key: string, baseline: Baseline): void {
  lastSeen.delete(key);
  lastSeen.set(key, baseline);
  if (lastSeen.size > MAX_BASELINES) lastSeen.delete(lastSeen.keys().next().value!);
}

/**
 * Identifies a describe's text. Same as `describeFingerprint` in
 * @argent/tools-client, which an MCP server compares with `since`.
 */
export function describeFingerprint(description: string): string {
  return createHash("sha256").update(description).digest("base64url").slice(0, 12);
}

export interface ScreenChanges {
  lines: string[];
  /** The fingerprint of the describe the lines compare against. */
  since: string;
}

export interface ScreenRead {
  deviceId: string;
  nodes: readonly DescribeNode[];
  refs?: ReadonlyMap<DescribeNode, string>;
  /** How the tree prints each node. */
  printed?: ReadonlyMap<DescribeNode, PrintedNode>;
  source: DescribeSource;
  session?: string;
  /** The tree text, which the fingerprint identifies. */
  description: string;
  /** The software keyboard's frame, when the tree shows one. */
  keyboard?: DescribeFrame;
  root?: DescribeNode;
}

function screenOf({ root, keyboard }: ScreenRead): string {
  const rootLine = root && [root.role, root.label, root.value, root.identifier, root.hint];
  return JSON.stringify([rootLine, root && fmtFrame(root.frame), keyboard && fmtFrame(keyboard)]);
}

/**
 * Record the elements of a describe and return the change lines against the
 * device's previous one, or `undefined` when there was none. With a `session`,
 * the previous one is that session's last describe of the device.
 */
export function recordScreenChanges(read: ScreenRead): ScreenChanges | undefined {
  const now: Baseline = {
    states: elementStates(read),
    fingerprint: describeFingerprint(read.description),
    screen: screenOf(read),
  };
  const sessionKey =
    read.session === undefined ? undefined : JSON.stringify([read.deviceId, read.session]);
  const before = lastSeen.get(sessionKey ?? read.deviceId);
  remember(read.deviceId, now);
  if (sessionKey !== undefined) remember(sessionKey, now);
  if (!before) return undefined;
  const lines = diffLines(before.states, now.states);
  if (before.screen !== now.screen) lines.other++;
  return { lines: changeText(lines), since: before.fingerprint };
}

/** Test helper: forgets every device's last describe. */
export function resetScreenChanges(): void {
  lastSeen.clear();
}
