import {
  TEXT_CUT,
  isMenuBar,
  isRepeated,
  leanLine,
  leanLines,
  quoted,
  walkLean,
  type LeanNode,
} from "./macos-desktop-lean";

/**
 * What an action changed on the screen of a Mac app, as the lines the agent
 * needs to choose the next action: new elements stand under their containers
 * with their refs, as in a read.
 */

interface SnapshotEntry {
  /** The whole line, uncut, without `focused`: what a change is judged on. */
  full: string;
  node: LeanNode;
  parent?: LeanNode;
}

export interface LeanSnapshot {
  nodes: readonly LeanNode[];
  entries: Map<string, SnapshotEntry>;
  keys: Map<LeanNode, string>;
  focusedKey?: string;
}

const UNCUT = Number.MAX_SAFE_INTEGER;
const CHANGES_LIMIT = 40;
const GONE_LIMIT = 5;
const OPENED_MENU_ITEMS_LIMIT = 30;
const CHANGED_TEXT_TAIL = 80;
const FORMER_TEXT_CUT = 40;

function isClosedBarMenu(node: LeanNode): boolean {
  return node.axRole === "AXMenuBarItem" && node.children.length === 0;
}

export function leanSnapshot(nodes: readonly LeanNode[]): LeanSnapshot {
  const entries = new Map<string, SnapshotEntry>();
  const keys = new Map<LeanNode, string>();
  const repeats = new Map<string, number>();
  let focusedKey: string | undefined;
  const add = (node: LeanNode, parent: LeanNode | undefined): void => {
    if (isClosedBarMenu(node)) return;
    if (!isMenuBar(node)) {
      const full = leanLine({ ...node, focused: false }, UNCUT, false);
      const repeat = repeats.get(full) ?? 0;
      repeats.set(full, repeat + 1);
      const key = node.ref ?? `${full}\u0000${repeat}`;
      entries.set(key, { full, node, parent });
      keys.set(node, key);
      if (node.focused) focusedKey = key;
    }
    for (const child of node.children) add(child, node);
  };
  for (const node of nodes) add(node, undefined);
  return { nodes, entries, keys, focusedKey };
}

function isWindow(node: LeanNode): boolean {
  return node.axRole === "AXWindow" || node.axRole === "AXSheet";
}

function refsIn(node: LeanNode): Set<string> {
  const refs = new Set<string>();
  walkLean([node], (inner) => {
    if (inner.ref) refs.add(inner.ref);
  });
  return refs;
}

const SAME_WINDOW_SHARE = 0.4;

/** Whether two reads show one window, whose title may have changed: most of its controls stayed. */
function isSameWindow(before: LeanNode, after: LeanNode): boolean {
  if (before.axRole !== after.axRole) return false;
  const [earlier, later] = [refsIn(before), refsIn(after)];
  const shared = [...later].filter((ref) => earlier.has(ref)).length;
  return shared > 0 && shared >= Math.max(earlier.size, later.size) * SAME_WINDOW_SHARE;
}

const SAME_LINE_SLACK = 0.005;

/** Whether `after` shows where `before` was: a counter, or Play that became Pause. */
function takesPlaceOf(before: LeanNode, after: LeanNode): boolean {
  const [a, b] = [before.frame, after.frame];
  const isOneLine =
    Math.abs(a.y - b.y) < SAME_LINE_SLACK && Math.abs(a.height - b.height) < SAME_LINE_SLACK;
  const overlaps = a.x < b.x + b.width && b.x < a.x + a.width;
  return before.axRole === after.axRole && isOneLine && overlaps;
}

function isLeaf(node: LeanNode): boolean {
  return node.children.length === 0 && !isRepeated(node) && !isMenuEntry(node);
}

function isMenuEntry(node: LeanNode): boolean {
  return node.axRole === "AXMenuItem" || node.axRole === "AXMenuBarItem";
}

function missingFrom(other: LeanSnapshot, snapshot: LeanSnapshot): SnapshotEntry[] {
  return [...snapshot.entries].filter(([key]) => !other.entries.has(key)).map(([, entry]) => entry);
}

/** For each new element that took over from a gone one: that one's entry. */
function successions(before: LeanSnapshot, after: LeanSnapshot): Map<LeanNode, SnapshotEntry> {
  const gone = missingFrom(after, before);
  const taken = new Map<LeanNode, SnapshotEntry>();
  for (const { node } of missingFrom(before, after)) {
    const index = gone.findIndex(({ node: former }) => {
      if (isWindow(node)) return isSameWindow(former, node);
      return isLeaf(node) && isLeaf(former) && takesPlaceOf(former, node);
    });
    if (index >= 0) taken.set(node, gone.splice(index, 1)[0]!);
  }
  return taken;
}

/** The end of a text whose change lies past the cut, else the text. */
function showingChange(before: string | undefined, after: string | undefined): string | undefined {
  if (!after || before === after || after.length <= TEXT_CUT) return after;
  const changeIsCut = before?.slice(0, TEXT_CUT) === after.slice(0, TEXT_CUT);
  return changeIsCut ? `…${after.slice(-CHANGED_TEXT_TAIL)}` : after;
}

function changedLine(before: LeanNode, after: LeanNode): string {
  const line = leanLine({
    ...after,
    label: showingChange(before.label, after.label),
    value: showingChange(before.value, after.value),
  });
  const isRenamed = before.label !== undefined && before.label !== after.label;
  return isRenamed ? `${line} (was ${quoted(before.label!, FORMER_TEXT_CUT)})` : line;
}

function holdsMenuItems(node: LeanNode): boolean {
  const isMenu = node.axRole === "AXMenu" || node.axRole === "AXMenuBarItem";
  return isMenu && node.children.length > 0;
}

/** The menus of `after` that `before` did not show open. */
function openedMenus(before: LeanSnapshot, after: LeanSnapshot): Set<LeanNode> {
  const opened = [...after.entries]
    .filter(([key, { node }]) => {
      const earlier = before.entries.get(key);
      return holdsMenuItems(node) && !(earlier && holdsMenuItems(earlier.node));
    })
    .map(([, { node }]) => node);
  return new Set(opened);
}

/** A menu that opened, with its items under it, so choosing one needs no `describe`. */
function openedMenuLines(menu: LeanNode): string[] {
  const items = menu.children.slice(0, OPENED_MENU_ITEMS_LIMIT);
  const lines = [`+ ${leanLine(menu)}`, ...items.map((item) => ` ${leanLine(item)}`)];
  const more = menu.children.length - items.length;
  if (more > 0) lines.push(` … ${more} more items (describe)`);
  return lines;
}

function marked(line: string): string {
  return /^[ …]/.test(line) ? line : `+ ${line}`;
}

/** The new and the changed elements in reading order, a new container with all it holds. */
function newAndChangedLines(
  before: LeanSnapshot,
  after: LeanSnapshot,
  former: Map<LeanNode, SnapshotEntry>
): string[] {
  const opened = openedMenus(before, after);
  const lines = [...opened].flatMap(openedMenuLines);
  const visit = (nodes: readonly LeanNode[], parent: LeanNode | undefined): void => {
    let added: LeanNode[] = [];
    const printAdded = () => {
      lines.push(...leanLines(added, parent).map(marked));
      added = [];
    };
    for (const node of nodes) {
      const key = after.keys.get(node);
      if (opened.has(node) || isClosedBarMenu(node)) continue;
      const earlier = former.get(node) ?? before.entries.get(key ?? "");
      if (key !== undefined && !earlier) {
        added.push(node);
        continue;
      }
      printAdded();
      const isChanged = earlier && earlier.full !== after.entries.get(key!)!.full;
      if (isChanged) lines.push(`~ ${changedLine(earlier.node, node)}`);
      visit(node.children, node);
    }
    printAdded();
  };
  visit(after.nodes, undefined);
  return lines;
}

/** The outermost elements that went away. */
function goneLines(
  before: LeanSnapshot,
  after: LeanSnapshot,
  former: Map<LeanNode, SnapshotEntry>
): string[] {
  const succeeded = new Set(former.values());
  const gone = missingFrom(after, before).filter((entry) => !succeeded.has(entry));
  const goneNodes = new Set(gone.map(({ node }) => node));
  const outermost = gone.filter(({ parent }) => !parent || !goneNodes.has(parent));
  const lines = outermost
    .slice(0, GONE_LIMIT)
    .map(({ node }) => `- ${leanLine({ ...node, value: undefined, flags: [], focused: false })}`);
  const more = outermost.length - lines.length;
  return more > 0 ? [...lines, `- ${more} more`] : lines;
}

function focusLine(before: LeanSnapshot, after: LeanSnapshot, shown: readonly string[]): string[] {
  const focused = after.focusedKey ? after.entries.get(after.focusedKey)?.node : undefined;
  if (!focused || after.focusedKey === before.focusedKey) return [];
  const isShown = shown.some((line) => line.endsWith(leanLine(focused)));
  return isShown ? [] : [`focus: ${leanLine({ ...focused, focused: false })}`];
}

/**
 * What changed between two reads, as lines: `focus:` the element that took
 * focus, `+` appeared, `~` changed, `-` gone. "none" when nothing changed.
 */
export function leanChanges(before: LeanSnapshot, after: LeanSnapshot): string {
  const former = successions(before, after);
  const news = newAndChangedLines(before, after, former);
  const shown = news.slice(0, CHANGES_LIMIT);
  if (news.length > shown.length) {
    shown.push(`… ${news.length - shown.length} more lines (describe)`);
  }
  const lines = [...focusLine(before, after, shown), ...shown, ...goneLines(before, after, former)];
  return lines.length > 0 ? lines.join("\n") : "none";
}

function windowsOf(snapshot: LeanSnapshot): LeanNode[] {
  return snapshot.nodes.filter((node) => node.axRole === "AXWindow");
}

/** Whether both reads show one and the same front window. */
export function showsSameWindow(a: LeanSnapshot, b: LeanSnapshot): boolean {
  const isSame = (one: LeanNode, other: LeanNode) =>
    one.label === other.label || isSameWindow(one, other);
  return windowsOf(a).some((one) => windowsOf(b).some((other) => isSame(one, other)));
}
