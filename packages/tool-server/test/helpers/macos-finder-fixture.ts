import { axNode, rect } from "./macos-tree-fixture";

type Json = Record<string, unknown>;

/**
 * A Finder window on a folder as `argent-macos-helper desktop-serve` reports it,
 * with what the app shows outside the window's tree: the menu bar, and a context
 * menu that hangs below the window.
 *
 * With a menu open, fractions are of the reference rect, which the helper grows
 * to hold the menu, so the window takes only the top 80% of it.
 */
export interface FinderState {
  files: string[];
  /** The context menu of a file is open. */
  contextMenu?: boolean;
  /** The File menu of the menu bar is open. */
  fileMenuOpen?: boolean;
}

/** The `Accessibility.getTree` parameters that choose what the helper reads of the menu bar. */
export interface FinderReadParams {
  menuBar?: unknown;
  menus?: unknown;
}

const BAR_TITLES = ["Apple", "Finder", "File", "Edit", "View", "Go", "Window", "Help"];

function fileRow(name: string, index: number, height: number): Json {
  const y = (0.15 + index * 0.05) * height;
  const cell = axNode("AXCell", rect(0.2, y, 0.8, 0.05 * height), {}, [
    axNode("AXImage", rect(0.21, y, 0.03, 0.05 * height), {}),
    axNode("AXTextField", rect(0.25, y, 0.4, 0.05 * height), { value: name }),
  ]);
  return axNode("AXRow", rect(0.2, y, 0.8, 0.05 * height), { subrole: "AXOutlineRow" }, [cell]);
}

function menuItem(title: string, index: number, attrs: Json = {}): Json {
  return axNode("AXMenuItem", rect(0.3, 0.3 + index * 0.06, 0.25, 0.06), { title, ...attrs });
}

/** The context menu of a file. Its last items hang below the window. */
function contextMenu(): Json {
  return axNode("AXMenu", rect(0.3, 0.3, 0.25, 0.66), {}, [
    menuItem("Open", 0),
    menuItem("Open With", 1, { hasMenu: true }),
    menuItem("", 2),
    menuItem("Move to Trash", 3),
    menuItem("", 4),
    menuItem("Get Info", 5),
    menuItem("Rename", 6),
    menuItem("Compress", 7, { enabled: false }),
    menuItem("Duplicate", 8),
    menuItem("Quick Look", 9),
    menuItem("Copy", 10),
  ]);
}

function barItem(title: string, attrs: Json = {}): Json {
  return { role: "AXMenuItem", title, ...attrs };
}

/** The items of File. With `shown` the menu is open, so each item carries its frame. */
function fileMenuItems(shown: boolean): Json[] {
  const items = [
    barItem("New Finder Window", { keyEquivalent: "n", modifiers: ["command"] }),
    barItem("New Folder", { keyEquivalent: "n", modifiers: ["command", "shift"] }),
    barItem("New Folder with Selection", { enabled: false }),
    barItem("Open", { keyEquivalent: "o", modifiers: ["command"] }),
    barItem("Open With", {
      children: [{ role: "AXMenu", children: [barItem("TextEdit"), barItem("Other…")] }],
    }),
    barItem("Close Window", { keyEquivalent: "w", modifiers: ["command"] }),
    barItem("Show Path Bar", { marked: true }),
  ];
  if (!shown) return items;
  return items.map((item, i) => ({
    ...item,
    normalizedFrame: rect(0.1, 0.02 + i * 0.03, 0.2, 0.03),
  }));
}

function readsMenu(title: string, params: FinderReadParams): boolean {
  if (params.menus === true) return true;
  const named = Array.isArray(params.menus) ? params.menus : [];
  return named.some((name) => String(name).toLowerCase() === title.toLowerCase());
}

function barMenu(title: string, state: FinderState, params: FinderReadParams): Json {
  const open = title === "File" && state.fileMenuOpen === true;
  const selected = open ? { selected: true } : {};
  if (!open && !readsMenu(title, params)) return { role: "AXMenuBarItem", title, hasMenu: true };
  const items = title === "File" ? fileMenuItems(open) : [barItem(`${title} Help`)];
  return {
    role: "AXMenuBarItem",
    title,
    ...selected,
    children: [{ role: "AXMenu", children: items }],
  };
}

function menuBar(state: FinderState, params: FinderReadParams): Json {
  return {
    role: "AXMenuBar",
    children: BAR_TITLES.map((title) => barMenu(title, state, params)),
  };
}

export function finderTree(state: FinderState, params: FinderReadParams = {}): Json {
  const height = state.contextMenu ? 0.8 : 1;
  const window = axNode(
    "AXWindow",
    rect(0, 0, 1, height),
    { title: "argent-menus", subrole: "AXStandardWindow", focused: true },
    [
      axNode("AXToolbar", rect(0, 0, 1, 0.08 * height), {}, [
        axNode("AXButton", rect(0.02, 0.02 * height, 0.03, 0.04 * height), { description: "Back" }),
      ]),
      axNode("AXScrollArea", rect(0.2, 0.1 * height, 0.8, 0.9 * height), {}, [
        axNode(
          "AXOutline",
          rect(0.2, 0.1 * height, 0.8, 0.9 * height),
          { description: "list view" },
          state.files.map((name, i) => fileRow(name, i, height))
        ),
      ]),
    ]
  );
  const roots: Json[] = [{ number: 0, kind: "window", root: window }];
  if (state.contextMenu) roots.push({ number: 1, kind: "menu", root: contextMenu() });
  if (params.menuBar === true) {
    roots.push({ number: roots.length, kind: "menubar", root: menuBar(state, params) });
  }
  return {
    source: "accessibility",
    outOfProcess: true,
    truncated: false,
    unreachableCount: 0,
    windows: roots,
  };
}
