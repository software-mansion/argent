import type { DescribeFrame, DescribeNode } from "../contract";
import { escapeForLine, fmtFrame } from "../format-tree";
import {
  PIECE_SEPARATOR,
  editorLabel,
  isShortcutName,
  joinedLabel,
  readableText,
  wordsOfIdentifier,
} from "./macos-desktop-labels";

/**
 * The lean text of a Mac app read from outside its process: one short line per
 * element an agent can act on or has to read, with a ref (`e12`) the input
 * tools take as `target.ref`, so a step needs no coordinates.
 *
 * A label is the first of: the title, the description, the title UI element,
 * the placeholder (those four come merged from the adapter), the static text
 * inside the element, the help text, the app's identifier, and a role
 * description that says more than the role.
 *
 * The menu bar is one line of menu titles (`menubar: File Edit View`). A menu
 * that is open, or that the read was asked to go into, follows with its items,
 * each with a ref that is pressed by its path, with no pointer.
 */

export interface LeanNode {
  axRole: string;
  role: string;
  label?: string;
  /** The label is the help text, the identifier or the role description of an element that shows no text. */
  describedOnly?: boolean;
  /** A text the element or a static text inside it carries: the helper checks it before acting. */
  ownText?: string;
  value?: string;
  identifier?: string;
  /** State words, without `focused`. */
  flags: string[];
  focused: boolean;
  /** Takes a ref: a control, a text input, or a list that scrolls. */
  actionable: boolean;
  frame: DescribeFrame;
  ref?: string;
  /** The helper's number for the element of this read. */
  handle?: number;
  /** The helper's number for the web page that the element is in. */
  page?: number;
  /** In the toolbar of a window. */
  inToolbar?: boolean;
  /** In the menu bar: the titles from the bar down to this menu or item. */
  menuPath?: string[];
  children: LeanNode[];
}

export interface LeanSelector {
  ref?: string;
  text?: string;
  identifier?: string;
  role?: string;
}

export interface LeanScope {
  under?: LeanSelector;
  filter?: string;
  interactive?: boolean;
  maxDepth?: number;
}

const SHORT_ROLES: Record<string, string> = {
  AXButton: "button",
  AXTextField: "field",
  AXTextArea: "textarea",
  AXStaticText: "text",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXPopUpButton: "popup",
  AXMenuButton: "menubutton",
  AXMenuItem: "item",
  AXMenuBarItem: "item",
  AXMenu: "menu",
  AXLink: "link",
  AXImage: "image",
  AXRow: "row",
  AXCell: "cell",
  AXTable: "table",
  AXOutline: "outline",
  AXList: "list",
  AXBrowser: "browser",
  AXScrollArea: "scroll",
  AXWindow: "window",
  AXSheet: "sheet",
  AXPopover: "popover",
  AXTabGroup: "tabs",
  AXSlider: "slider",
  AXComboBox: "combo",
  AXDisclosureTriangle: "disclosure",
  AXToolbar: "toolbar",
  AXGroup: "group",
  AXHeading: "heading",
  AXWebArea: "web",
  AXIncrementor: "stepper",
  AXColorWell: "color",
  AXDateTimeArea: "date",
};

const SHORT_SUBROLES: Record<string, string> = {
  AXSearchField: "search",
  AXTabButton: "tab",
  AXSwitch: "switch",
  AXToggle: "switch",
  AXDialog: "dialog",
  AXSystemDialog: "dialog",
};

const DROPPED_ROLES: ReadonlySet<string> = new Set([
  "AXScrollBar",
  "AXValueIndicator",
  "AXGrowArea",
  "AXColumn",
  "AXRuler",
  "AXRulerMarker",
  "AXHandle",
  "AXSplitter",
  "AXMatte",
]);

/** The close, minimize, zoom and full screen buttons of a window: the keyboard does all four. */
const WINDOW_BUTTON_SUBROLES: ReadonlySet<string> = new Set([
  "AXCloseButton",
  "AXMinimizeButton",
  "AXZoomButton",
  "AXFullScreenButton",
]);

/** Kept without a label: they say what their children belong to. */
export const STRUCTURAL_ROLES: ReadonlySet<string> = new Set([
  "AXWindow",
  "AXSheet",
  "AXPopover",
  "AXMenu",
  "AXMenuBar",
  "AXDrawer",
]);

/** Lists: kept as the scroll target and the scope of their rows. */
const LIST_ROLES: ReadonlySet<string> = new Set(["AXTable", "AXOutline", "AXList", "AXBrowser"]);

/** Take the text inside them as their label. */
const ABSORBING_ROLES: ReadonlySet<string> = new Set(["AXRow", "AXCell", "AXMenuItem"]);

/** Leaves whose text a row, a cell or a control takes. */
const ABSORBED_ROLES: ReadonlySet<string> = new Set(["text", "image", "cell", "heading", "group"]);

/** Roles that say nothing about the element: a leaf reads as text, any other as a group. */
const VAGUE_ROLES: ReadonlySet<string> = new Set(["AXUnknown", "AXGenericElement"]);

/** Containers that say nothing without a label, also while they hold the keyboard focus. */
const PLAIN_CONTAINER_ROLES: ReadonlySet<string> = new Set(["AXGroup", ...VAGUE_ROLES]);

const TEXT_INPUT_ROLES: ReadonlySet<string> = new Set(["AXTextField", "AXTextArea", "AXComboBox"]);

/** Role descriptions that repeat the role, compared without spaces and case. */
const PLAIN_ROLE_DESCRIPTIONS: ReadonlySet<string> = new Set([
  "textentryarea",
  "tablerow",
  "outlinerow",
  "searchtextfield",
  "securetextfield",
  "standardwindow",
  "toggle",
  "htmlcontent",
]);

/** State word of a page that still loads. */
export const LOADING_FLAG = "loading";

export const TEXT_CUT = 100;
const SCOPED_TEXT_CUT = 1000;
const ROW_RUN_LIMIT = 12;
const FILTER_LIMIT = 50;
const MENU_PATH_SEPARATOR = " > ";

/** The lean name of an accessibility role: `AXTextField` with the subrole `AXSearchField` is `search`. */
export function leanRole(role: string, subrole?: string): string {
  return (
    SHORT_SUBROLES[subrole ?? ""] ?? SHORT_ROLES[role] ?? role.replace(/^AX/, "").toLowerCase()
  );
}

function squash(text: string): string {
  return text.replace(/[^a-z]/gi, "").toLowerCase();
}

/** The role description of a custom control, when it says more than the role does. */
function tellingRoleDescription(node: DescribeNode, role: string): string | undefined {
  const described = node.roleDescription;
  if (!described) return undefined;
  const plain = squash(described);
  const repeatsRole =
    plain === squash(role) ||
    plain === squash(node.role.replace(/^AX/, "")) ||
    PLAIN_ROLE_DESCRIPTIONS.has(plain);
  return repeatsRole ? undefined : described;
}

function isAbsorbedLeaf(node: LeanNode): boolean {
  return node.children.length === 0 && !node.focused && ABSORBED_ROLES.has(node.role);
}

/** A labeled container around the element it is named after, which stands for both. */
function isEcho(node: LeanNode, label: string | undefined): boolean {
  const plain = !node.actionable && !node.value && node.flags.length === 0;
  return plain && node.label === label && !STRUCTURAL_ROLES.has(node.axRole);
}

/** Leaves out the elements inside that only repeat the label around them. */
function withoutEchoes(children: readonly LeanNode[], label: string | undefined): LeanNode[] {
  if (!label) return [...children];
  return children.flatMap((child) =>
    isEcho(child, label) ? withoutEchoes(child.children, label) : [child]
  );
}

/** Leaves out a static text that a control beside it carries as its label. */
function withoutCaptions(children: readonly LeanNode[]): LeanNode[] {
  const isControl = ({ actionable, role }: LeanNode) => actionable && role !== "text";
  const controls = new Set(children.filter(isControl).map(({ label }) => label));
  const isCaption = (node: LeanNode) =>
    !node.actionable &&
    node.role === "text" &&
    !node.value &&
    node.children.length === 0 &&
    controls.has(node.label);
  return children.filter((child) => !isCaption(child));
}

/** What a box says that is neither on nor off. */
const MIXED_VALUE = "2";

function stateFlags(node: DescribeNode): string[] {
  const flags: string[] = [];
  if (node.checked) flags.push("checked");
  if (node.checkable && node.value === MIXED_VALUE) flags.push("mixed");
  if (node.selected) flags.push("selected");
  if (node.disabled) flags.push("disabled");
  if (node.hasMenu) flags.push("submenu");
  if (node.password) flags.push("secure");
  if (node.scrollHidden) flags.push(`+${node.scrollHidden} hidden`);
  return flags;
}

function isDropped(node: DescribeNode): boolean {
  return (
    DROPPED_ROLES.has(node.role) ||
    (node.role === "AXButton" && WINDOW_BUTTON_SUBROLES.has(node.subrole ?? ""))
  );
}

/** A scroll area around one list or text view: the child stands for it, with its hidden count. */
function scrollAreaStandIn(node: DescribeNode, children: LeanNode[]): LeanNode | undefined {
  const only = children.length === 1 ? children[0]! : undefined;
  if (node.role !== "AXScrollArea" || node.label || !only) return undefined;
  if (!LIST_ROLES.has(only.axRole) && only.axRole !== "AXTextArea") return undefined;
  if (node.scrollHidden) only.flags.push(`+${node.scrollHidden} hidden`);
  return only;
}

/** The items a menu bar item or a menu item holds: those of its menu, when the read went into it. */
function heldItems(holder: DescribeNode): DescribeNode[] {
  return holder.children.flatMap((child) => (child.role === "AXMenu" ? child.children : []));
}

function barMenuFlags(menu: DescribeNode): string[] {
  return [...(menu.disabled ? ["disabled"] : []), ...(menu.selected ? ["open"] : [])];
}

/** A menu of the bar, or an item below it, with the path that chooses it. */
function leanMenuEntry(entry: DescribeNode, above: readonly string[]): LeanNode[] {
  if (!entry.label) return [];
  const menuPath = [...above, entry.label];
  const inBar = entry.role === "AXMenuBarItem";
  return [
    {
      axRole: entry.role,
      role: inBar ? "menu" : "item",
      label: entry.label,
      ownText: entry.label,
      identifier: entry.identifier,
      flags: inBar ? barMenuFlags(entry) : stateFlags(entry),
      focused: false,
      actionable: !inBar,
      frame: entry.frame,
      menuPath,
      children: heldItems(entry).flatMap((item) => leanMenuEntry(item, menuPath)),
    },
  ];
}

function leanMenuBar(bar: DescribeNode): LeanNode {
  return {
    axRole: bar.role,
    role: "menubar",
    flags: [],
    focused: false,
    actionable: false,
    frame: bar.frame,
    children: bar.children.flatMap((menu) => leanMenuEntry(menu, [])),
  };
}

/** An icon in a list is an item to click or open, as in the icon view of Finder. */
function asListItem(child: LeanNode): LeanNode {
  const isIcon = child.role === "image" && Boolean(child.label);
  return isIcon ? { ...child, actionable: true } : child;
}

interface Naming {
  label?: string;
  ownText?: string;
  /** What stays inside once the label took its texts. */
  children: LeanNode[];
}

/** The label of an element: its own, with the texts inside a control, a row or a cell. */
function nameElement(node: DescribeNode, inner: readonly LeanNode[]): Naming {
  const text = node.role === "AXStaticText" ? (node.label ?? node.value) : node.label;
  const raw = text?.trim() || undefined;
  const own = editorLabel(readableText(raw));
  const children = withoutEchoes(inner, own);
  const outsideLabel = children.filter((child) => !isAbsorbedLeaf(child));
  if (TEXT_INPUT_ROLES.has(node.role) || isShortcutName(own)) {
    return { label: own, ownText: raw, children: outsideLabel };
  }
  if (!node.clickable && !ABSORBING_ROLES.has(node.role)) {
    return { label: own, ownText: raw, children };
  }
  const leaves = children.filter(isAbsorbedLeaf);
  return {
    label: joinedLabel(
      own,
      leaves.flatMap((leaf) => [leaf.label, leaf.value])
    ),
    ownText: raw ?? leaves.find((leaf) => leaf.ownText)?.ownText,
    children: outsideLabel,
  };
}

/** The name of a control that shows no text: its help text, its identifier or its role description. */
function nameTextless(node: DescribeNode, role: string): Pick<Naming, "label" | "ownText"> {
  return {
    label:
      node.hint ?? wordsOfIdentifier(node.identifier, role) ?? tellingRoleDescription(node, role),
    ownText: node.hint ?? node.identifier,
  };
}

const HEADING_LEVEL = /^\d$/;

function valueOf(node: DescribeNode, label: string | undefined): string | undefined {
  if (node.checkable) return undefined;
  if (node.role === "AXHeading" && HEADING_LEVEL.test(node.value ?? "")) return undefined;
  const value = TEXT_INPUT_ROLES.has(node.role) ? node.value : readableText(node.value);
  return value === label || value === node.label ? undefined : value;
}

function vagueRole(actionable: boolean, children: readonly LeanNode[]): string {
  return actionable || children.length > 0 ? "group" : "text";
}

/** `inner` in place of the element around it, with that one's state. */
function standingFor(outer: LeanNode, inner: LeanNode): LeanNode {
  const flags = [...new Set([...outer.flags, ...inner.flags])];
  return { ...inner, flags, focused: outer.focused || inner.focused };
}

/**
 * The one element that stands for `outer` and its only child: the control in a
 * container or a control of the same name, and a row without a label for the
 * row or cell that fills it.
 */
function mergedWithOnlyChild(outer: LeanNode): LeanNode | undefined {
  const only = outer.children.length === 1 ? outer.children[0]! : undefined;
  if (!only?.label || outer.value) return undefined;
  const isRowOfOne = outer.role === "row" && !outer.label && isRepeated(only);
  if (isRowOfOne) {
    const { axRole, role, frame, handle, identifier = only.identifier } = outer;
    return { ...standingFor(outer, only), axRole, role, frame, handle, identifier };
  }
  const saysOuterLabel =
    only.label === outer.label || only.label.startsWith(`${outer.label}${PIECE_SEPARATOR}`);
  const isWrapper = PLAIN_CONTAINER_ROLES.has(outer.axRole) || only.role === outer.role;
  return only.actionable && saysOuterLabel && isWrapper ? standingFor(outer, only) : undefined;
}

/** What Safari puts into the identifier of the view around a page that still loads. */
const LOADING_VIEW = /\bIsPageLoaded=false\b/;

function markLoading(nodes: readonly LeanNode[]): void {
  walkLean(nodes, (node) => {
    if (node.axRole === "AXWebArea") node.flags.push(LOADING_FLAG);
  });
}

/** The page itself is left out where it has no name. The inner one of two pages keeps its mark. */
function markPage(nodes: readonly LeanNode[], page: number): void {
  walkLean(nodes, (node) => {
    node.page ??= page;
  });
}

function markToolbar(nodes: readonly LeanNode[]): LeanNode[] {
  walkLean(nodes, (node) => {
    node.inToolbar = true;
  });
  return [...nodes];
}

function leanChildren(node: DescribeNode): LeanNode[] {
  return node.children.flatMap((child) => {
    const isWindowToolbar = node.role === "AXWindow" && child.role === "AXToolbar";
    return isWindowToolbar ? markToolbar(leanNode(child)) : leanNode(child);
  });
}

function leanNode(node: DescribeNode): LeanNode[] {
  if (isDropped(node)) return [];
  if (node.role === "AXMenuBar") return [leanMenuBar(node)];
  // What sits inside a secure field can spell out the secret.
  const inner = node.password ? [] : withoutCaptions(leanChildren(node));
  if (LOADING_VIEW.test(node.identifier ?? "")) markLoading(inner);
  if (node.role === "AXWebArea" && node.handle !== undefined) markPage(inner, node.handle);
  const standIn = scrollAreaStandIn(node, inner);
  if (standIn) return [standIn];

  const scrolls = node.role === "AXScrollArea" && Boolean(node.scrollHidden);
  const actionable = Boolean(node.clickable) || LIST_ROLES.has(node.role) || scrolls;
  const { children: inside, ...named } = nameElement(node, inner);
  const children = node.role === "AXList" ? inside.map(asListItem) : inside;
  const isSeparator = node.role === "AXMenuItem" && !named.label && children.length === 0;
  if (isSeparator) return [];
  const role = VAGUE_ROLES.has(node.role)
    ? vagueRole(actionable, children)
    : leanRole(node.role, node.subrole);
  const describedOnly = !named.label && actionable;
  const { label, ownText } = describedOnly ? nameTextless(node, role) : named;

  const value = valueOf(node, label);
  const focused = node.focused === true;
  const isPlainContainer =
    PLAIN_CONTAINER_ROLES.has(node.role) && !label && !value && children.length > 0;
  const isBareCell = node.role === "AXCell" && !label && !focused && children.length > 0;
  if ((isPlainContainer && !actionable) || isBareCell) return children;
  const kept =
    actionable || focused || Boolean(label) || Boolean(value) || STRUCTURAL_ROLES.has(node.role);
  if (!kept) return children;

  const lean: LeanNode = {
    axRole: node.role,
    role,
    label,
    describedOnly,
    ownText,
    value,
    identifier: node.identifier,
    flags: stateFlags(node),
    focused,
    actionable: actionable || focused,
    frame: node.frame,
    handle: node.handle,
    children,
  };
  if (node.page !== undefined) markPage([lean], node.page);
  return [mergedWithOnlyChild(lean) ?? lean];
}

/** The lean elements of a `describe` tree of a Mac app (its root is the application). */
export function buildLeanTree(root: DescribeNode): LeanNode[] {
  return root.children.flatMap(leanNode);
}

/**
 * Visits every element with the label of the row or cell around it. The same
 * button repeats in every row, and the row's label keeps their refs apart when
 * a row above goes away.
 */
function walkLeanInRows(
  nodes: readonly LeanNode[],
  rowLabel: string | undefined,
  visit: (node: LeanNode, rowLabel: string | undefined) => void
): void {
  for (const node of nodes) {
    visit(node, rowLabel);
    const inner = isRepeated(node) && node.label ? node.label : rowLabel;
    walkLeanInRows(node.children, inner, visit);
  }
}

export function walkLean(nodes: readonly LeanNode[], visit: (node: LeanNode) => void): void {
  for (const node of nodes) {
    visit(node);
    walkLean(node.children, visit);
  }
}

/** The element with the keyboard focus: the innermost one when a parent says so too. */
export function focusedLean(nodes: readonly LeanNode[]): LeanNode | undefined {
  let focused: LeanNode | undefined;
  walkLean(nodes, (node) => {
    if (node.focused) focused = node;
  });
  return focused;
}

// ── Refs ────────────────────────────────────────────────────────────────────

const REF_KEYS_LIMIT = 5000;

/**
 * The refs of one app. An element keeps its ref from read to read while its
 * role, identifier and label stay, so a ref an agent holds never names another
 * element, and a change of one element reads as a change of its line.
 */
export class LeanRefs {
  private next = 1;
  private readonly refByKey = new Map<string, string>();
  private readonly menuPathByRef = new Map<string, string[]>();
  private onScreen = new Map<string, LeanNode>();

  /** Sets `ref` on every actionable element of a full read. */
  assign(nodes: readonly LeanNode[]): void {
    if (this.refByKey.size > REF_KEYS_LIMIT) {
      this.refByKey.clear();
      this.menuPathByRef.clear();
    }
    const seen = new Map<string, number>();
    const onScreen = new Map<string, LeanNode>();
    walkLeanInRows(nodes, undefined, (node, rowLabel) => {
      if (!node.actionable) return;
      // The same title sits in several menus, and a read goes into only some of them.
      const around = node.menuPath
        ? node.menuPath.slice(0, -1).join(MENU_PATH_SEPARATOR)
        : rowLabel;
      const base = [node.axRole, node.identifier ?? "", node.label ?? "", around ?? ""].join(
        "\u0000"
      );
      const ordinal = seen.get(base) ?? 0;
      seen.set(base, ordinal + 1);
      const key = `${base}\u0000${ordinal}`;
      const ref = this.refByKey.get(key) ?? `e${this.next++}`;
      this.refByKey.set(key, ref);
      node.ref = ref;
      onScreen.set(ref, node);
      if (node.menuPath) this.menuPathByRef.set(ref, node.menuPath);
    });
    this.onScreen = onScreen;
  }

  /**
   * The menu path of `ref`, when it names an item of the menu bar. It holds from
   * read to read: such an item is chosen by its path, shown or not.
   */
  menuPath(ref: string): string[] | undefined {
    return this.menuPathByRef.get(ref);
  }

  /** The element of `ref` in the last read, or undefined when that read did not show it. */
  node(ref: string): LeanNode | undefined {
    return this.onScreen.get(ref);
  }

  /** What an earlier read knew of `ref`, for an element that the last read no longer shows. */
  identity(ref: string): LeanSelector | undefined {
    for (const [key, known] of this.refByKey) {
      if (known !== ref) continue;
      const [role, identifier, label] = key.split("\u0000");
      const text = label?.split(PIECE_SEPARATOR)[0];
      return { role, identifier: identifier || undefined, text: text || undefined };
    }
    return undefined;
  }
}

// ── Selectors ───────────────────────────────────────────────────────────────

const CUT_MARK = /…\+\d+$/;

const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export const withoutMarks = (text: string) => text.replace(DIRECTION_MARKS, "");

/** The comma or space between thousands, as in "1,776". */
const DIGIT_GROUPS = /(?<=\d)[,\u00a0\u202f](?=(?:\d{3})+(?!\d))/g;

/** A text as selectors compare it: typographic quotes, hyphens, dots, digit groups, line breaks and case do not count. */
export function comparable(text: string): string {
  return text
    .replace(CUT_MARK, "")
    .replace(DIRECTION_MARKS, "")
    .replace(DIGIT_GROUPS, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/\\n|\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The texts a selector finds a node by. A row without a label is found by the fields in it. */
export function textsOf(node: LeanNode): string[] {
  const texts = [node.label, node.value];
  if (isRepeated(node) && !node.label) {
    walkLean(node.children, (inner) => texts.push(inner.label, inner.value));
  }
  return texts.filter((text) => text !== undefined).map(comparable);
}

export function hasRole(node: LeanNode, wanted: string): boolean {
  const role = wanted.toLowerCase();
  return node.role === role || node.axRole.toLowerCase().includes(role);
}

function matchesSelector(node: LeanNode, selector: LeanSelector): boolean {
  if (selector.ref !== undefined && node.ref !== selector.ref) return false;
  if (selector.identifier && node.identifier?.toLowerCase() !== selector.identifier.toLowerCase()) {
    return false;
  }
  if (selector.role && !hasRole(node, selector.role)) return false;
  if (!selector.text) return true;
  const text = comparable(selector.text);
  return textsOf(node).some((carried) => carried.includes(text));
}

function isExactText(node: LeanNode, text: string | undefined): boolean {
  return text !== undefined && textsOf(node).includes(comparable(text));
}

/**
 * The elements a selector names, best first: one whose label or value is the
 * text exactly, then one that takes a ref, then reading order. `text` is a
 * case-insensitive substring of the label or value, `role` the lean role
 * (`button`) or a substring of the AX role, `identifier` the exact identifier.
 */
export function findLean(nodes: readonly LeanNode[], selector: LeanSelector): LeanNode[] {
  const matches: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (matchesSelector(node, selector)) matches.push(node);
  });
  const rank = (node: LeanNode): number =>
    (isExactText(node, selector.text) ? 0 : 2) + (node.actionable ? 0 : 1);
  return bestFirst(matches, rank);
}

/** Lowest rank first, reading order within a rank. */
function bestFirst(nodes: readonly LeanNode[], rank: (node: LeanNode) => number): LeanNode[] {
  return nodes
    .map((node, index) => ({ node, index, rank: rank(node) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ node }) => node);
}

export function wordsOf(text: string): string[] {
  return comparable(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** How much of `wanted` a node says, from 0 to 1: a word counts when either one starts the other. */
function wordOverlap(node: LeanNode, wanted: readonly string[]): number {
  if (wanted.length === 0) return 0;
  const said = [...textsOf(node), node.identifier ?? ""].flatMap(wordsOf);
  const isSaid = (word: string) =>
    said.some((other) => other.startsWith(word) || (other.length > 2 && word.startsWith(other)));
  return wanted.filter(isSaid).length / wanted.length;
}

const CLOSEST_LIMIT = 5;

/**
 * The controls nearest to a selector that names nothing: those that share its
 * words, the wanted role first, else the first ones of that role.
 */
export function closestLean(nodes: readonly LeanNode[], selector: LeanSelector): LeanNode[] {
  const wanted = wordsOf(selector.text ?? selector.identifier ?? "");
  const isWantedRole = (node: LeanNode) =>
    selector.role !== undefined && hasRole(node, selector.role);
  const controls: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (node.actionable) controls.push(node);
  });
  const overlaps = new Map(controls.map((node) => [node, wordOverlap(node, wanted)]));
  const alike = controls.filter((node) => overlaps.get(node)! > 0);
  const candidates = alike.length > 0 ? alike : controls.filter(isWantedRole);
  const rank = (node: LeanNode) => -(overlaps.get(node)! + (isWantedRole(node) ? 0.5 : 0));
  return bestFirst(candidates, rank).slice(0, CLOSEST_LIMIT);
}

// ── Text ────────────────────────────────────────────────────────────────────

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const end = isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit;
  return `${text.slice(0, end)}…+${text.length - end}`;
}

export function quoted(text: string, limit: number): string {
  return `"${escapeForLine(cut(text, limit))}"`;
}

function saysSomething(node: LeanNode): boolean {
  return Boolean(node.label || node.value);
}

function isPlaced(node: LeanNode): boolean {
  if (!node.ref || saysSomething(node) || node.role === "slider") return false;
  return !(isRepeated(node) && node.children.some(saysSomething));
}

/** Whether a line of the read carries a place (`@12,4`). */
function hasPlacedControls(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, (node) => {
    if (isPlaced(node)) found = true;
  });
  return found;
}

/** Where an element without a label sits: its center in percent of the window (`@12,4`). */
function place(node: LeanNode): string {
  const x = Math.round((node.frame.x + node.frame.width / 2) * 100);
  const y = Math.round((node.frame.y + node.frame.height / 2) * 100);
  return `@${x},${y}`;
}

/**
 * One element as a line, without indentation. With `placed`, a control without
 * a label or a value carries its place, which tells it from its neighbors.
 */
export function leanLine(node: LeanNode, limit = TEXT_CUT, placed = true): string {
  const parts = [node.role];
  if (node.label) parts.push(quoted(node.label, limit));
  if (node.value) parts.push(`=${quoted(node.value, limit)}`);
  parts.push(...node.flags);
  if (node.focused) parts.push("focused");
  if (node.ref) parts.push(node.ref);
  if (node.role === "slider") parts.push(fmtFrame(node.frame));
  else if (placed && isPlaced(node)) parts.push(place(node));
  return parts.join(" ");
}

function countNodes(nodes: readonly LeanNode[]): number {
  let count = 0;
  walkLean(nodes, () => count++);
  return count;
}

export function isRepeated(node: LeanNode): boolean {
  return node.role === "row" || node.role === "cell";
}

function isPinned(node: LeanNode): boolean {
  let pinned = false;
  walkLean([node], (inner) => {
    if (inner.focused || inner.flags.includes("selected")) pinned = true;
  });
  return pinned;
}

interface RenderOptions {
  limit: number;
  /** Characters of the text of a document to print. */
  documentLimit?: number;
  /** How many rows or cells of a long run to print. */
  rowLimit: number;
  /** What a line that counts the rows left out says of how to read them. */
  howToReadRows?: (list: LeanNode) => string;
  maxDepth?: number;
}

/**
 * The children to print: of a long run of rows or cells, the first
 * `rowLimit` and the selected and focused ones, with the count of
 * the rest.
 */
function childrenToPrint(
  parent: LeanNode | undefined,
  children: readonly LeanNode[],
  rowLimit: number
): { shown: LeanNode[]; omitted: number; omittedRole?: string } {
  const repeated = children.filter(isRepeated);
  if (repeated.length <= rowLimit + 2 || !parent?.ref) {
    return { shown: [...children], omitted: 0 };
  }
  const head = new Set(repeated.slice(0, rowLimit));
  const shown = children.filter((c) => !isRepeated(c) || head.has(c) || isPinned(c));
  return {
    shown,
    omitted: children.length - shown.length,
    omittedRole: repeated[rowLimit]!.role,
  };
}

function barTitle(title: string): string {
  return /\s/.test(title) ? `"${escapeForLine(title)}"` : title;
}

/** The menu bar as one line of menu titles. */
export function menuBarLine(bar: LeanNode): string {
  return `menubar: ${bar.children.map((menu) => barTitle(menu.label ?? "")).join(" ")}`;
}

export function isMenuBar(node: LeanNode): boolean {
  return node.axRole === "AXMenuBar";
}

const TEXT_RUN_MIN = 3;

function isPlainText(node: LeanNode): boolean {
  const isBare = !node.value && !node.ref && node.flags.length === 0;
  return node.role === "text" && isBare && node.children.length === 0;
}

/** How many plain texts follow each other from `start`. */
function textRunLength(nodes: readonly LeanNode[], start: number): number {
  let end = start;
  while (end < nodes.length && isPlainText(nodes[end]!)) end++;
  return end - start;
}

/** Texts that follow each other, on one line: `text "Users" "Developer" "argent"`. */
function textRunLine(run: readonly LeanNode[], limit: number): string {
  return `text ${run.map((node) => quoted(node.label ?? "", limit)).join(" ")}`;
}

/**
 * A row that holds its name in the field of its first cell, as a file list of
 * Finder, on one line: the name, the other texts of the row and the ref of the cell.
 */
function withNameOfFirstCell(row: LeanNode): LeanNode {
  const [cell, ...otherCells] = row.children;
  if (row.role !== "row" || cell?.role !== "cell" || !cell.label) return row;
  const isName = (inner: LeanNode) => inner.role === "field" && inner.value === cell.label;
  const [field, ...rest] = cell.children;
  if (!field || !isName(field) || field.focused) return row;
  const label = [cell.label, row.label].filter(Boolean).join(PIECE_SEPARATOR);
  return { ...row, label, ref: cell.ref, children: [...rest, ...otherCells] };
}

function renderNodes(
  nodes: readonly LeanNode[],
  depth: number,
  parent: LeanNode | undefined,
  options: RenderOptions,
  lines: string[]
): void {
  const pad = " ".repeat(depth);
  const { shown, omitted, omittedRole } = childrenToPrint(parent, nodes, options.rowLimit);
  for (let i = 0; i < shown.length; i++) {
    const run = textRunLength(shown, i);
    if (run >= TEXT_RUN_MIN) {
      lines.push(`${pad}${textRunLine(shown.slice(i, i + run), options.limit)}`);
      i += run - 1;
      continue;
    }
    const node = withNameOfFirstCell(shown[i]!);
    if (isMenuBar(node)) {
      lines.push(`${pad}${menuBarLine(node)}`);
      const readMenus = node.children.filter((menu) => menu.children.length > 0);
      renderNodes(readMenus, depth + 1, node, options, lines);
      continue;
    }
    const cutHere = options.maxDepth !== undefined && depth >= options.maxDepth;
    const inside = cutHere ? countNodes(node.children) : 0;
    const limit = node.role === "textarea" ? options.documentLimit : undefined;
    lines.push(
      `${pad}${leanLine(node, limit ?? options.limit)}${inside > 0 ? ` +${inside} inside` : ""}`
    );
    if (!cutHere) renderNodes(node.children, depth + 1, node, options, lines);
  }
  if (omitted > 0) {
    const howToRead = options.howToReadRows?.(parent!) ?? `describe under: ${parent!.ref}`;
    lines.push(`${pad}… ${omitted} more ${omittedRole}s (${howToRead})`);
  }
}

/** The lines of `nodes` as a read prints them, the first level without indentation. */
export function leanLines(
  nodes: readonly LeanNode[],
  parent?: LeanNode,
  options: Partial<RenderOptions> = {}
): string[] {
  const lines: string[] = [];
  renderNodes(nodes, 0, parent, { limit: TEXT_CUT, rowLimit: ROW_RUN_LIMIT, ...options }, lines);
  return lines;
}

function interactiveOnly(nodes: readonly LeanNode[]): LeanNode[] {
  return nodes.flatMap((node) => {
    const children = interactiveOnly(node.children);
    const kept = node.ref || STRUCTURAL_ROLES.has(node.axRole) || node.axRole === "AXMenuBarItem";
    return kept ? [{ ...node, children }] : children;
  });
}

function has(text: string | undefined, needle: string): boolean {
  return text !== undefined && text.toLowerCase().includes(needle);
}

function filtered(nodes: readonly LeanNode[], filter: string): LeanNode[] {
  const needle = filter.toLowerCase();
  const matches: LeanNode[] = [];
  walkLean(nodes, (node) => {
    if (has(node.label, needle) || has(node.value, needle) || has(node.identifier, needle)) {
      const label = node.menuPath ? node.menuPath.join(MENU_PATH_SEPARATOR) : node.label;
      matches.push({ ...node, label, children: [] });
    }
  });
  return matches;
}

const HIDDEN_FLAG = /^\+\d+ hidden$/;

/** Whether a list or a scroll area of the read holds elements scrolled out of view. */
function hasScrolledOut(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, (node) => {
    if (node.flags.some((flag) => HIDDEN_FLAG.test(flag))) found = true;
  });
  return found;
}

export interface LeanRender {
  text: string;
  /** `under` named no element of the read. */
  scopeMissed: boolean;
}

/** The first line of a read: the app, and how to act on what follows. */
export function leanHeader(bundleId: string, nodes: readonly LeanNode[]): string {
  const scrolledOut = hasScrolledOut(nodes)
    ? "; +N hidden: scrolled out of view, a target by role and text scrolls to one"
    : "";
  const placed = hasPlacedControls(nodes) ? "; @x,y: place in the window, in percent" : "";
  return `${bundleId} (act on a ref with target: {ref}${scrolledOut}${placed})`;
}

/** The lean text of a read, narrowed by `scope`. Refs must be assigned first. */
export function renderLean(
  header: string,
  nodes: readonly LeanNode[],
  scope: LeanScope = {}
): LeanRender {
  let scoped: readonly LeanNode[] = nodes;
  if (scope.under) {
    const root = findLean(nodes, scope.under)[0];
    if (!root) return { text: `${header}\n`, scopeMissed: true };
    scoped = [root];
  }
  if (scope.interactive) scoped = interactiveOnly(scoped);
  const lines = [header];
  const narrowed = scope.under !== undefined || scope.filter !== undefined;
  const options: RenderOptions = {
    limit: narrowed ? SCOPED_TEXT_CUT : TEXT_CUT,
    rowLimit: narrowed ? Infinity : ROW_RUN_LIMIT,
    maxDepth: scope.maxDepth,
  };
  if (scope.filter) {
    const matches = filtered(scoped, scope.filter);
    renderNodes(matches.slice(0, FILTER_LIMIT), 0, undefined, options, lines);
    if (matches.length > FILTER_LIMIT) {
      lines.push(`… ${matches.length - FILTER_LIMIT} more matches (narrow the filter)`);
    }
  } else {
    renderNodes(scoped, 0, undefined, options, lines);
  }
  return { text: `${lines.join("\n")}\n`, scopeMissed: false };
}
