import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";

/** The web page in the window of a browser, apart from the fields of the browser around it. */

const PAGE_ROLE = "AXWebArea";
const ENTRY_ROLES: ReadonlySet<string> = new Set(["field", "search", "combo"]);
const LEADS_ELSEWHERE: ReadonlySet<string> = new Set(["link", "button"]);
const ADDRESS = /^\S+\.\S+$|:\/\//;

function pageIn(node: LeanNode): LeanNode | undefined {
  if (node.axRole === PAGE_ROLE) return node;
  for (const child of node.children) {
    const page = pageIn(child);
    if (page) return page;
  }
  return undefined;
}

function entriesOutsidePage(node: LeanNode): LeanNode[] {
  if (node.axRole === PAGE_ROLE || node.page !== undefined) return [];
  const own = ENTRY_ROLES.has(node.role) ? [node] : [];
  return [...own, ...node.children.flatMap(entriesOutsidePage)];
}

/** The address field of Safari, which shows before the first page does. */
function isAddressField({ identifier }: LeanNode): boolean {
  return identifier === "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD";
}

/**
 * The fields of a browser itself. An Electron app has a page as well and no field
 * outside it, and a window without a page has fields of its own.
 */
export function browserFields(nodes: readonly LeanNode[]): ReadonlySet<LeanNode> {
  const fields = nodes.flatMap((window) => {
    const entries = entriesOutsidePage(window);
    return pageIn(window) ? entries : entries.filter(isAddressField);
  });
  return new Set(fields);
}

/** Whether the read holds something of a web page. The page itself is left out when it is called like its window. */
export function holdsPage(nodes: readonly LeanNode[]): boolean {
  let found = false;
  walkLean(nodes, ({ page }) => {
    if (page !== undefined) found = true;
  });
  return found;
}

/** An Electron app has no field outside its page, unlike a browser. */
export function isBrowserWindow(window: LeanNode, isChromium: boolean): boolean {
  return entriesOutsidePage(window).some((entry) => isChromium || isAddressField(entry));
}

export function isAddress(text: string): boolean {
  return ADDRESS.test(text.trim());
}

/** Tells the page of a browser from the next one. */
export function pageMark(nodes: readonly LeanNode[]): string | undefined {
  const window = nodes.find((root) => pageIn(root) && entriesOutsidePage(root).length > 0);
  const page = window && pageIn(window);
  return page && `${page.handle} ${page.label ?? ""}`;
}

/** Whether a click on the element can open another page. */
export function canLeavePage(node: LeanNode, nodes: readonly LeanNode[]): boolean {
  let isInPage = false;
  walkLean(
    nodes.flatMap((window) => pageIn(window) ?? []),
    (inner) => {
      if (inner.ref !== undefined && inner.ref === node.ref) isInPage = true;
    }
  );
  return isInPage && LEADS_ELSEWHERE.has(node.role);
}
