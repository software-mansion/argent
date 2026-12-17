/**
 * Shrinks or omits an element tree the agent already has. The tree appended
 * after an interaction often matches, or differs in a few elements from, the
 * tree the agent read last (a wait, a toggle, typing into a field), and every
 * full copy stays in context for the rest of the session. An identical tree is
 * replaced by a note. A changed tree is replaced by the element changes
 * `describe` reports, when they compare against the tree sent last, or else by
 * a `-` / `+` line diff. Each shortened tree gets its own id and names the id
 * it changes, so an agent that lacks that id knows to call `describe`. This
 * process cannot tell which agent on the connection received a tree (a parent
 * and its subagents share one), nor whether a client still holds an old result.
 */

import { randomInt } from "node:crypto";
import {
  isEffectivelyUnchangedTree,
  normalizeToolName,
  type DescribedRead,
} from "@argent/tools-client";

/**
 * Short results (unchanged notes, changes, or diffs) sent in a row after a
 * full tree before the full tree is sent again. It limits how long an agent
 * works from one old copy. Results of other tools between them are not counted, so it
 * does not bound how far back that copy is.
 */
export const MAX_UNCHANGED_IN_A_ROW = 3;

/**
 * Age of the last full tree past which it is sent again. After an idle gap the
 * conversation may have been cleared or compacted while this process kept
 * running.
 */
export const UNCHANGED_MAX_AGE_MS = 5 * 60_000;

/**
 * Changes or a diff are sent only when at most this fraction of the full
 * tree's length (at least a 40% reduction). Larger changes (navigation, big
 * modals) send the full tree, so the agent never rebuilds a mostly replaced
 * screen from a long list.
 */
const MAX_DIFF_RATIO = 0.6;

/** Upper bound on Myers edit distance before falling back to the full tree. */
const MAX_EDIT_DISTANCE = 256;

/** Unchanged lines shown before and after each diff hunk to disambiguate duplicates/order. */
const CONTEXT_LINES = 1;

/**
 * Starts the line `describe` adds when it caps its changes, elements moved, or
 * nesting, the root, or the keyboard changed: the changes then leave out what
 * the agent needs, such as new places to tap.
 */
const INCOMPLETE_CHANGES_PREFIX = "… ";

type TreeRenderMode = "full" | "changes" | "diff" | "unchanged";

interface SentTree {
  /** The id of the tree the agent read last: a full tree, or one changed by a short result. */
  id: string;
  tree: string;
  /** The tool whose result carried that tree. */
  tool: string;
  /** When the last full tree was sent. */
  sentAt: number;
  /** Short results (notes, changes, or diffs) sent since the last full tree. */
  shortResults: number;
  /** The fingerprint of the describe that gave the tree. */
  fingerprint?: string;
}

interface AfterAction {
  /** The text to append: the full tree under its id line, changes, a diff, or a note. */
  text: string;
  /** How the tree was rendered. */
  mode: TreeRenderMode;
  /** The tree is the one the agent read last for the device, whether or not a note replaced it. */
  identical: boolean;
  /** The tree matched the immediately previous turn's tree (ignoring a single trailing newline). */
  unchangedFromPrevious: boolean;
  /** An unchanged note replaced the tree. */
  note: boolean;
}

export interface TreeMemory {
  /**
   * Records a full tree the agent received another way: its own `describe`
   * call. Returns the id to send with it.
   */
  sent(udid: string, tree: string, toolName: string, fingerprint?: string): string;
  /**
   * What to append after an action: the full tree, `changes` from `describe`,
   * a diff, or a note.
   */
  afterAction(udid: string, tree: string, toolName: string, read?: DescribedRead): AfterAction;
  /** Drops the tree of a device: the result that carried it did not reach the agent. */
  forget(udid: string): void;
}

/** The line that gives a full tree its id. */
export function treeIdLine(id: string): string {
  return `Tree id: ${id}`;
}

/**
 * The note sent in place of a tree identical to tree `id`, which a `tool`
 * result returned. Identical text is all the comparison shows: `describe`
 * leaves out state an action can change (the value of a web input that has a
 * placeholder, a password), so the note must not say that nothing changed.
 */
export function unchangedTreeNote(id: string, tool: string): string {
  return `Element tree matches \`${id}\` from an earlier \`${tool}\` result. Actions may have effects the tree omits. Call \`describe\` if you lack that tree.`;
}

/** Header line of element changes that turn tree `base` into tree `id`. */
export function treeChangesHeader(id: string, base: string): string {
  return `Tree id: ${id}, \`${base}\` with these changes (+ new, - gone, ~ changed; call \`describe\` if you lack \`${base}\`):`;
}

/** Header line of a line diff that turns tree `base` into tree `id`. */
export function treeDiffHeader(id: string, base: string): string {
  return `Tree id: ${id}, \`${base}\` with these lines (- gone, + new; call \`describe\` if you lack \`${base}\`):`;
}

/**
 * Leading metadata lines (`Hint:`, `Source:`, `Mode:`) whose change means the
 * tree came from a different source/mode or carries a new degraded-read warning,
 * so the agent should see the full tree rather than a diff.
 */
function treeMetaSignature(tree: string): string {
  const meta: string[] = [];
  for (const line of tree.split("\n")) {
    if (line.startsWith("Hint: ") || line.startsWith("Source: ") || line.startsWith("Mode: ")) {
      meta.push(line);
    } else if (line.trim() !== "") {
      break;
    }
  }
  return meta.join("\n");
}

type EditOp = { kind: "eq" | "del" | "ins"; line: string };

/**
 * Order-preserving shortest edit script (Myers O((n+m)*D)) bounded by `maxD`.
 * Returns `null` when more than `maxD` single-line edits are needed.
 */
function myersDiff(a: readonly string[], b: readonly string[], maxD: number): EditOp[] | null {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(maxD, n + m);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x === n && y === m) {
        const ops: EditOp[] = [];
        let bx = n;
        let by = m;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step]!;
          const bk = bx - by;
          const prevK =
            bk === -step || (bk !== step && prevV[offset + bk - 1]! < prevV[offset + bk + 1]!)
              ? bk + 1
              : bk - 1;
          const prevX = prevV[offset + prevK]!;
          const prevY = prevX - prevK;
          while (bx > prevX && by > prevY) {
            bx--;
            by--;
            ops.push({ kind: "eq", line: a[bx]! });
          }
          if (bx === prevX) {
            by--;
            ops.push({ kind: "ins", line: b[by]! });
          } else {
            bx--;
            ops.push({ kind: "del", line: a[bx]! });
          }
        }
        while (bx > 0 && by > 0) {
          bx--;
          by--;
          ops.push({ kind: "eq", line: a[bx]! });
        }
        ops.reverse();
        return ops;
      }
    }
  }
  return null;
}

function diffLines(before: readonly string[], after: readonly string[]): EditOp[] | null {
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before[prefix] === after[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);
  const midOps =
    midBefore.length === 0 && midAfter.length === 0
      ? []
      : myersDiff(midBefore, midAfter, MAX_EDIT_DISTANCE);
  if (midOps === null) return null;

  const ops: EditOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "eq", line: before[i]! });
  for (const op of midOps) ops.push(op);
  for (let i = before.length - suffix; i < before.length; i++) {
    ops.push({ kind: "eq", line: before[i]! });
  }
  return ops;
}

function renderHunks(ops: readonly EditOp[]): string[] {
  const visible = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind === "eq") continue;
    const start = Math.max(0, i - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, i + CONTEXT_LINES);
    for (let j = start; j <= end; j++) visible[j] = 1;
  }

  const out: string[] = [];
  let inHunk = false;
  let hadHunk = false;
  for (let i = 0; i < ops.length; i++) {
    if (!visible[i]) {
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (hadHunk) out.push("...");
      inHunk = true;
      hadHunk = true;
    }
    const op = ops[i]!;
    if (op.kind === "del") out.push(`- ${op.line}`);
    else if (op.kind === "ins") out.push(`+ ${op.line}`);
    else out.push(`  ${op.line}`);
  }
  return out;
}

function stripTrailingNewline(tree: string): string {
  return tree.endsWith("\n") ? tree.slice(0, -1) : tree;
}

function splitTreeLines(tree: string): string[] {
  // Drop a single trailing newline so the last content line is not followed by a
  // phantom empty line, while preserving interior blank lines and exact order.
  return stripTrailingNewline(tree).split("\n");
}

const ELEMENT_REF_RE = /^(\s*)\[(e\d+)\] /;

function refOf(line: string): string | undefined {
  return ELEMENT_REF_RE.exec(line)?.[2];
}

function withoutRef(line: string): string {
  return line.replace(ELEMENT_REF_RE, "$1");
}

interface RefDiff {
  ops: EditOp[];
  /** `old -> new` for lines that kept their text and place under a new ref. */
  renumbered: string[];
}

/**
 * Puts the refs back into a diff of lines compared without them. A line that
 * only gained or lost its ref is a change; one that only changed its ref is
 * not, and is listed as renumbered.
 */
function withRefs(
  ops: readonly EditOp[],
  before: readonly string[],
  after: readonly string[]
): RefDiff {
  const diff: RefDiff = { ops: [], renumbered: [] };
  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op.kind === "del") diff.ops.push({ kind: "del", line: before[i++]! });
    else if (op.kind === "ins") diff.ops.push({ kind: "ins", line: after[j++]! });
    else {
      const was = refOf(before[i]!);
      const now = refOf(after[j]!);
      if (was !== now && (!was || !now)) {
        diff.ops.push({ kind: "del", line: before[i]! }, { kind: "ins", line: after[j]! });
      } else {
        if (was !== now) diff.renumbered.push(`${was} -> ${now}`);
        diff.ops.push({ kind: "eq", line: after[j]! });
      }
      i++;
      j++;
    }
  }
  return diff;
}

/**
 * An order-preserving `-` / `+` line diff (with surrounding context) from
 * `base` to `next`, without a header, then one line of the refs that changed
 * on unchanged lines. Null when the trees are identical, when line edits
 * exceed the bound, or when the diff exceeds `MAX_DIFF_RATIO` of `next`.
 */
export function formatTreeDiff(base: string, next: string): string | null {
  const before = splitTreeLines(base);
  const after = splitTreeLines(next);
  const compared = diffLines(before.map(withoutRef), after.map(withoutRef));
  if (compared === null) return null;
  const { ops, renumbered } = withRefs(compared, before, after);
  const changed = ops.some((op) => op.kind !== "eq");
  if (!changed && renumbered.length === 0) return null;
  const renumberedLine =
    renumbered.length > 0 ? [`~ refs renumbered: ${renumbered.join(", ")}`] : [];
  const text = [...(changed ? renderHunks(ops) : []), ...renumberedLine].join("\n");
  return fitsRatio(text, next) ? text : null;
}

function fitsRatio(text: string, tree: string): boolean {
  return text.length <= Math.floor(tree.length * MAX_DIFF_RATIO);
}

/** The `Hint:` lines before a tree's `Source:` line. */
function hintLines(tree: string): string {
  const source = tree.search(/^Source: /m);
  return source < 0 ? "" : tree.slice(0, source);
}

function usableChanges(
  last: SentTree,
  read: DescribedRead | undefined,
  tree: string
): string | null {
  const changes = read?.changes;
  if (!changes || changes.length === 0) return null;
  if (read?.changesSince === undefined || read.changesSince !== last.fingerprint) return null;
  if (hintLines(last.tree) !== hintLines(tree)) return null;
  if (changes.some((line) => line.startsWith(INCOMPLETE_CHANGES_PREFIX))) return null;
  const text = changes.join("\n");
  return fitsRatio(text, tree) ? text : null;
}

/** Tells the ids of this process from those of an earlier one in the same conversation. */
function randomTag(): string {
  return randomInt(36 ** 3)
    .toString(36)
    .padStart(3, "0");
}

/**
 * One per MCP session. It holds the tree the agent read last per device, a few
 * kB each. An exact equality check runs first so identical trees skip diffing.
 */
export function createTreeMemory(
  now: () => number = Date.now,
  tag: string = randomTag()
): TreeMemory {
  const lastSent = new Map<string, SentTree>();
  let count = 0;
  const nextId = () => `${tag}-${++count}`;

  const sent = (udid: string, tree: string, toolName: string, fingerprint?: string): string => {
    const id = nextId();
    lastSent.set(udid, {
      id,
      tree,
      tool: normalizeToolName(toolName),
      sentAt: now(),
      shortResults: 0,
      fingerprint,
    });
    return id;
  };

  const canShorten = (last: SentTree | undefined, tree: string): last is SentTree =>
    last !== undefined &&
    last.shortResults < MAX_UNCHANGED_IN_A_ROW &&
    now() - last.sentAt <= UNCHANGED_MAX_AGE_MS &&
    treeMetaSignature(last.tree) === treeMetaSignature(tree);

  const shortened = (
    last: SentTree,
    tree: string,
    toolName: string,
    read: DescribedRead | undefined
  ): { text: string; mode: TreeRenderMode } | null => {
    const changeText = usableChanges(last, read, tree);
    const diff = changeText === null ? formatTreeDiff(last.tree, tree) : null;
    if (changeText === null && diff === null) return null;
    const id = nextId();
    const text =
      changeText !== null
        ? `${treeChangesHeader(id, last.id)}\n${changeText}`
        : `${treeDiffHeader(id, last.id)}\n${diff}`;
    last.id = id;
    last.tree = tree;
    last.tool = normalizeToolName(toolName);
    last.shortResults += 1;
    last.fingerprint = read?.fingerprint;
    return { text, mode: changeText !== null ? "changes" : "diff" };
  };

  return {
    sent,
    afterAction(udid, tree, toolName, read) {
      const last = lastSent.get(udid);
      const identical =
        last !== undefined && stripTrailingNewline(last.tree) === stripTrailingNewline(tree);
      const unchangedFromPrevious = isEffectivelyUnchangedTree(last?.tree, tree);

      if (canShorten(last, tree)) {
        if (identical) {
          last.shortResults += 1;
          return {
            text: unchangedTreeNote(last.id, last.tool),
            mode: "unchanged",
            identical,
            unchangedFromPrevious,
            note: true,
          };
        }
        const short = shortened(last, tree, toolName, read);
        if (short !== null) {
          return { ...short, identical, unchangedFromPrevious, note: false };
        }
      }

      const id = sent(udid, tree, toolName, read?.fingerprint);
      return {
        text: `${treeIdLine(id)}\n${tree}`,
        mode: "full",
        identical,
        unchangedFromPrevious,
        note: false,
      };
    },
    forget(udid) {
      lastSent.delete(udid);
    },
  };
}
