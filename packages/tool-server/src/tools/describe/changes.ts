import type { DescribeNode } from "./contract";
import { escapeForLine } from "./format-tree";

/**
 * What changed on a device's screen since its last `describe`: elements that
 * came and went, by role, label and identifier, and elements whose value or
 * state changed. A moved element is not a change, so a scroll shows only the
 * rows that came in and went out.
 */
interface ElementState {
  key: string;
  name: string;
  state: string;
}

const MAX_CHANGE_LINES = 12;

const lastSeen = new Map<string, ElementState[]>();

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

function elementState(n: DescribeNode, ref: string | undefined): ElementState {
  const label = n.label ? ` "${escapeForLine(n.label)}"` : "";
  const id = n.identifier ? ` id="${escapeForLine(n.identifier)}"` : "";
  return {
    key: `${n.role}${label}${id}`,
    name: `${ref ? `[${ref}] ` : ""}${n.role}${label}${id}`,
    state: stateOf(n),
  };
}

function withState(e: ElementState): string {
  return e.state ? `${e.name} ${e.state}` : e.name;
}

function byKey(elements: readonly ElementState[]): Map<string, ElementState[]> {
  const groups = new Map<string, ElementState[]>();
  for (const e of elements) groups.set(e.key, [...(groups.get(e.key) ?? []), e]);
  return groups;
}

function diffLines(before: readonly ElementState[], after: readonly ElementState[]): string[] {
  const old = byKey(before);
  const lines: string[] = [];
  const kept = new Map<string, number>();
  for (const e of after) {
    const i = kept.get(e.key) ?? 0;
    kept.set(e.key, i + 1);
    const previous = old.get(e.key)?.[i];
    if (!previous) lines.push(`+ ${withState(e)}`);
    else if (previous.state !== e.state) {
      lines.push(`~ ${withState(e)} (was ${previous.state || "no value or state"})`);
    }
  }
  for (const [key, elements] of old) {
    for (const e of elements.slice(kept.get(key) ?? 0)) lines.push(`- ${withState(e)}`);
  }
  return lines;
}

function capped(lines: string[]): string[] {
  if (lines.length <= MAX_CHANGE_LINES) return lines;
  const shown = lines.slice(0, MAX_CHANGE_LINES - 1);
  return [...shown, `… ${lines.length - shown.length} more changes; call describe for the tree`];
}

/**
 * Record the elements of a describe of `deviceId` and return the change lines
 * against the previous one, or `undefined` when there was none.
 */
export function recordScreenChanges(
  deviceId: string,
  nodes: readonly DescribeNode[],
  refs: ReadonlyMap<DescribeNode, string> | undefined
): string[] | undefined {
  const now = nodes.map((n) => elementState(n, refs?.get(n)));
  const before = lastSeen.get(deviceId);
  lastSeen.set(deviceId, now);
  return before && capped(diffLines(before, now));
}

/** Test helper: forgets every device's last describe. */
export function resetScreenChanges(): void {
  lastSeen.clear();
}
