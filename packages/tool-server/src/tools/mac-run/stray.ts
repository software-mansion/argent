import { comparable, leanLine, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { elementToUse, isRef, startsWithWords, type Match, type Query } from "./find";
import { isBrowserWindow } from "./page";

/** What only resembles the name in a step and lies around the content of a window, such as a button of the browser. */

/** They show over the window, with a content of their own. */
const OVER_WINDOW_ROLES: ReadonlySet<string> = new Set(["sheet", "dialog", "popover", "menu"]);

function outsideContent(node: LeanNode, isInBrowser: boolean): LeanNode[] {
  if (node.axRole === "AXMenuBarItem") return [node];
  const isContent = OVER_WINDOW_ROLES.has(node.role) || node.axRole === "AXWebArea";
  if (isContent || node.page !== undefined) return [];
  const inner = node.children.flatMap((child) => outsideContent(child, isInBrowser));
  return isInBrowser || node.inToolbar ? [node, ...inner] : inner;
}

const NAME_CUT = 60;
const NO_TOOL_ROLES: ReadonlySet<string> = new Set(["text", "image"]);

/** They show over the page of a browser and leave it open for clicks, unlike a sheet. */
const DIALOG_ROLES: ReadonlySet<string> = new Set(["dialog", "popover"]);
/** What a name has to fit from its start in a dialog of a browser. */
const ANSWER_ROLES: ReadonlySet<string> = new Set(["button", "checkbox", "switch", "radio"]);

const namesNoText = ({ text }: Query) => !text || isRef(text);

const isDisabled = ({ flags }: LeanNode) => flags.includes("disabled");

function inDialogs(node: LeanNode, isInside = false): LeanNode[] {
  if (node.page !== undefined || node.axRole === "AXWebArea") return [];
  const isIn = isInside || DIALOG_ROLES.has(node.role);
  const inner = node.children.flatMap((child) => inDialogs(child, isIn));
  return isIn ? [node, ...inner] : inner;
}

const CLOSES = /^(?:close|zamknij)(?: (?:(?:this|the) )?(?:tab|window|button|kartę|okno))?$/;

/** The buttons of a browser that can close a tab or its window, such as each button in a tab. */
function closersIn(node: LeanNode, isInTab = false): LeanNode[] {
  if (node.page !== undefined || node.axRole === "AXWebArea") return [];
  const inner = node.children.flatMap((child) => closersIn(child, isInTab || node.role === "tab"));
  const isCloser = node.role === "button" && (isInTab || CLOSES.test(comparable(node.label ?? "")));
  return isCloser ? [node, ...inner] : inner;
}

const CLOSES_TABS = /^(?:close|zamknij)\b.*\b(?:tab|window|kart|okn)/;

const closesByName = ({ role, label }: LeanNode, name: RegExp) =>
  role === "item" && name.test(comparable(label ?? ""));

/**
 * The items of a menu that close tabs. Their own names tell them from the choices of a page: Chrome
 * has a mere "Close" beside "Close Other Tabs" in the menu of a tab.
 */
function closersOfMenu({ children }: LeanNode): LeanNode[] {
  if (!children.some((item) => closesByName(item, CLOSES_TABS))) return [];
  return children.filter((item) => closesByName(item, CLOSES_TABS) || closesByName(item, CLOSES));
}

function closingItemsIn(node: LeanNode): LeanNode[] {
  if (node.page !== undefined || node.axRole === "AXWebArea") return [];
  return [...closersOfMenu(node), ...node.children.flatMap(closingItemsIn)];
}

const MERELY_CLOSES = /^(?:close|zamknij)$/;
const NAMES_ONE_TAB = /^(?:close|zamknij) (?:(?:this|the) )?(?:tab|kartę)$/;

/** The mere "Close" in the open menu of a tab, for a step that says "Close Tab": it closes that very tab. */
export function closeOfTabMenu(
  menu: LeanNode | undefined,
  { text, role, near, nth }: Query
): LeanNode | undefined {
  if (
    !menu ||
    menu.page !== undefined ||
    role ||
    near ||
    nth ||
    !NAMES_ONE_TAB.test(comparable(text ?? ""))
  )
    return undefined;
  const closers = closersOfMenu(menu);
  const isNamed = closers.some((item) => closesByName(item, NAMES_ONE_TAB));
  return isNamed ? undefined : closers.find((item) => closesByName(item, MERELY_CLOSES));
}

function outsideOf(nodes: readonly LeanNode[], isChromium: boolean) {
  const ofBrowser = new Set<LeanNode>();
  const inToolbar = new Set<LeanNode>();
  const inDialog = new Set<LeanNode>();
  const closers = new Set<LeanNode>();
  const isInBrowser = nodes.some((root) => isBrowserWindow(root, isChromium));
  for (const root of nodes) {
    const isBrowser = isBrowserWindow(root, isChromium);
    const into = isBrowser ? ofBrowser : inToolbar;
    for (const node of outsideContent(root, isBrowser)) into.add(node);
    if (isInBrowser) for (const node of inDialogs(root)) inDialog.add(node);
    if (isInBrowser) for (const node of closingItemsIn(root)) closers.add(node);
    if (isBrowser) for (const node of closersIn(root)) if (ofBrowser.has(node)) closers.add(node);
  }
  return { ofBrowser, inToolbar, inDialog, closers };
}

type Outside = ReturnType<typeof outsideOf>;

const isInPage = ({ node }: Match) => node.page !== undefined;

/** The matches without those of the browser itself that the page has under the same name. */
function pageBeforeBrowser(matches: readonly Match[], { ofBrowser }: Outside): Match[] {
  const inPage = matches.filter(isInPage).map(({ closeness }) => closeness);
  const best = Math.min(...inPage);
  return matches.filter(({ node, closeness }) => !ofBrowser.has(node) || closeness < best);
}

function isTied(matches: readonly Match[], query: Query, { inDialog }: Outside): boolean {
  if (namesNoText(query) || query.near || query.nth) return false;
  const best = matches.filter(({ closeness }) => closeness === matches[0]!.closeness);
  return best.some(isInPage) && best.some(({ node }) => inDialog.has(node));
}

const NAMES_TAB = /\b(?:tab|window)s?\b|\bkart[aęyo]|\bokn[oa]/i;

function closesTab({ node, closeness }: Match, { text }: Query, { closers }: Outside): boolean {
  if (!closers.has(node)) return false;
  const mayBeOther = node.role === "item" && closeness > 0;
  return mayBeOther || !NAMES_TAB.test(text ?? "");
}

const ONLY_TO_CLOSE_TAB =
  "use `key command+w` only if the user asked to close the tab or the window, and otherwise look at the page again";

/** The matches without what closes a tab, and none when the best one does, unless the step names the tab. */
export function withoutClosers(
  matches: Match[],
  nodes: readonly LeanNode[],
  query: Query,
  isChromium: boolean
): Match[] {
  if (matches.length === 0) return matches;
  const outside = outsideOf(nodes, isChromium);
  if (closesTab(matches[0]!, query, outside)) return [];
  return matches.filter((match) => !closesTab(match, query, outside));
}

/** Refuses a click on a place where a button of the browser can close the tab. */
export function requireNoCloser(
  hit: readonly LeanNode[],
  nodes: readonly LeanNode[],
  isChromium: boolean
): void {
  const { closers } = outsideOf(nodes, isChromium);
  if (!hit.some((node) => closers.has(node))) return;
  throw new Error(
    `a button of the browser that can close the tab is there, so nothing was clicked: ${ONLY_TO_CLOSE_TAB}`
  );
}

function tellCloser(matches: readonly Match[], query: Query, { closers }: Outside): string {
  const item = matches.find(({ node }) => node.role === "item" && closers.has(node))?.node;
  if (item) {
    const name = JSON.stringify(item.label);
    const isNamedByTab = NAMES_TAB.test(item.label ?? "");
    const hint = isNamedByTab
      ? "name it in full only if the user asked for that"
      : "use `click Close Tab` only if the user asked to close the tab with that menu";
    return `is only ${name} in a menu of the browser, which can close the tab with all that is typed in it, so nothing was clicked: ${hint}`;
  }
  const refusal =
    "is only a button of the browser, which can close the tab with all that is typed in it, so nothing was clicked";
  if (namesNoText(query)) return `${refusal}: ${ONLY_TO_CLOSE_TAB}`;
  const like = matches.find(
    (match) => isInPage(match) && (match.node.actionable || match.closeness < 2)
  );
  const inPage = like
    ? `The page shows only ${leanLine({ ...like.node, focused: false }, NAME_CUT, false)}, which has another name`
    : "The page shows nothing with that name";
  return `${refusal}. ${inPage}: ${ONLY_TO_CLOSE_TAB}`;
}

const NAMES_ADDRESS = /\b(?:address|url|omnibox)\b|\badres/i;

/**
 * The matches for a text that is typed. The address field opens whatever is sent in it, so a field
 * around the page counts only by the start of its name or as the address field.
 */
export function withoutBrowserFields(
  matches: Match[],
  nodes: readonly LeanNode[],
  query: Query,
  isChromium: boolean
): Match[] {
  const { text } = query;
  if (matches.length === 0 || isRef(text ?? "")) return matches;
  const outside = outsideOf(nodes, isChromium);
  const isMeant = ({ node }: Match) => {
    const { label = "" } = elementToUse(node, nodes, query);
    return !text || startsWithWords(label, text) || NAMES_ADDRESS.test(text);
  };
  return pageBeforeBrowser(matches, outside).filter(
    (match) => !outside.ofBrowser.has(match.node) || isMeant(match)
  );
}

/** Why a click takes neither the element of the page nor that of the browser. */
export function unclearPlace(
  matches: readonly Match[],
  nodes: readonly LeanNode[],
  query: Query,
  isChromium: boolean
): string | undefined {
  if (matches.length === 0) return undefined;
  const outside = outsideOf(nodes, isChromium);
  if (isTied(matches, query, outside)) {
    return "is both in the page and in a dialog of the browser, so nothing was clicked: say which one with `near`";
  }
  const isRefused = matches.some((match) => closesTab(match, query, outside));
  return isRefused ? tellCloser(matches, query, outside) : undefined;
}

/** Whether the best match is a part of the browser around the page. */
export function isOfBrowser(
  [best]: readonly Match[],
  nodes: readonly LeanNode[],
  isChromium: boolean
): boolean {
  return best !== undefined && outsideOf(nodes, isChromium).ofBrowser.has(best.node);
}

/**
 * What there is to press in a toolbar outside a browser and has a name that goes on after the words
 * of the query, such as "Add Event" for "Add". The disabled ones count only without another.
 */
export function toolsStartingWith(
  matches: readonly Match[],
  nodes: readonly LeanNode[],
  query: Query,
  isChromium: boolean
): LeanNode[] {
  const { inToolbar } = outsideOf(nodes, isChromium);
  const { text } = query;
  const used = matches.map(({ node }) => elementToUse(node, nodes, query));
  const tools = [...new Set(used)].filter(
    (node) =>
      inToolbar.has(node) &&
      node.axRole !== "AXMenuBarItem" &&
      !NO_TOOL_ROLES.has(node.role) &&
      startsWithWords(node.label ?? "", text ?? "")
  );
  const enabled = tools.filter((node) => !isDisabled(node));
  return enabled.length > 0 ? enabled : tools;
}

/** The matches of a click without the strays among them, and none when several tools fit equally. */
export function withoutStrays(
  matches: Match[],
  nodes: readonly LeanNode[],
  query: Query,
  isChromium: boolean
): Match[] {
  if (matches.length === 0 || namesNoText(query)) return matches;
  const outside = outsideOf(nodes, isChromium);
  const kept = pageBeforeBrowser(matches, outside);
  if (isTied(matches, query, outside)) return [];
  // A tab is named by the start of its title, which nobody knows in full.
  if (query.role === "tab") return kept;
  const { ofBrowser, inToolbar, inDialog } = outside;
  const tools = toolsStartingWith(kept, nodes, query, isChromium);
  const isExact = kept[0]!.closeness === 0;
  if (tools.length > 1 && !isExact) return [];
  const isMeant = ({ node, closeness }: Match) => {
    const used = elementToUse(node, nodes, query);
    const isNamed = closeness === 0 && (used === node || node.role === "text");
    const isLooseAnswer = closeness > 1 && inDialog.has(used) && ANSWER_ROLES.has(used.role);
    const isOutside = ofBrowser.has(used) || inToolbar.has(used) || isLooseAnswer;
    return isNamed || !isOutside || tools.includes(used);
  };
  return kept.filter(isMeant);
}
