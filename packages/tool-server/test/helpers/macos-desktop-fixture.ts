import { axNode, rect } from "./macos-tree-fixture";

type Json = Record<string, unknown>;

/**
 * A Notes window as `argent-macos-helper desktop-serve` reports it: toolbar
 * buttons named only by a description or a help text, a folder outline and a
 * note table whose rows hold cells of static text, a text area with the note,
 * and the window buttons and scroll bars AppKit adds to every window.
 */
export interface NotesState {
  noteTitles?: string[];
  selectedNote?: number;
  body?: string;
  bodyFocused?: boolean;
  sheet?: boolean;
  /** Rows of the note table that the helper left out because they are scrolled out of view. */
  scrolledOutNotes?: number;
}

const DEFAULT_TITLES = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`);

function windowButtons(): Json[] {
  return ["AXCloseButton", "AXMinimizeButton", "AXFullScreenButton"].map((subrole, i) =>
    axNode("AXButton", rect(0.01 + i * 0.02, 0.01, 0.015, 0.02), { subrole })
  );
}

function scrollBar(x: number): Json {
  return axNode("AXScrollBar", rect(x, 0.1, 0.01, 0.85), { value: "0" }, [
    axNode("AXValueIndicator", rect(x, 0.1, 0.01, 0.2), { value: "0" }),
  ]);
}

function folderRow(name: string, count: string, index: number, selected: boolean): Json {
  const y = 0.1 + index * 0.04;
  const cell = axNode("AXCell", rect(0, y, 0.2, 0.04), {}, [
    axNode("AXImage", rect(0.01, y, 0.02, 0.04), {}),
    axNode("AXStaticText", rect(0.04, y, 0.1, 0.04), { value: name }),
    axNode("AXStaticText", rect(0.16, y, 0.03, 0.04), { value: count }),
  ]);
  return axNode("AXRow", rect(0, y, 0.2, 0.04), { subrole: "AXOutlineRow", selected }, [cell]);
}

function noteRow(title: string, index: number, selected: boolean): Json {
  const y = 0.1 + index * 0.04;
  const cell = axNode("AXCell", rect(0.2, y, 0.25, 0.04), {}, [
    axNode("AXStaticText", rect(0.21, y, 0.2, 0.02), { value: title }),
    axNode("AXStaticText", rect(0.21, y + 0.02, 0.2, 0.02), { value: "Yesterday" }),
  ]);
  return axNode("AXRow", rect(0.2, y, 0.25, 0.04), { selected }, [cell]);
}

function saveSheet(): Json {
  return axNode("AXSheet", rect(0.3, 0.05, 0.4, 0.3), {}, [
    axNode("AXStaticText", rect(0.32, 0.08, 0.3, 0.03), { value: "Export note as PDF" }),
    axNode("AXTextField", rect(0.32, 0.14, 0.3, 0.04), {
      titleElement: "Save As:",
      value: "Note 1",
      focused: true,
    }),
    axNode("AXButton", rect(0.5, 0.28, 0.08, 0.04), { title: "Cancel" }),
    axNode("AXButton", rect(0.6, 0.28, 0.08, 0.04), { title: "Save" }),
  ]);
}

export function notesTree(state: NotesState = {}): Json {
  const titles = state.noteTitles ?? DEFAULT_TITLES;
  const selectedNote = state.selectedNote ?? 0;
  const folders = [
    ["All iCloud", "20"],
    ["Notes", "18"],
    ["Recently Deleted", "2"],
  ] as const;
  const toolbar = [
    axNode("AXButton", rect(0.21, 0.02, 0.03, 0.04), { description: "New Note" }),
    axNode("AXButton", rect(0.25, 0.02, 0.03, 0.04), { help: "Delete the selected note" }),
    axNode("AXButton", rect(0.29, 0.02, 0.03, 0.04), { identifier: "share-button" }),
    axNode("AXButton", rect(0.33, 0.02, 0.03, 0.04), { roleDescription: "format picker" }),
    axNode("AXButton", rect(0.37, 0.02, 0.03, 0.04), { roleDescription: "button" }),
    axNode("AXTextField", rect(0.8, 0.02, 0.18, 0.04), {
      subrole: "AXSearchField",
      placeholder: "Search",
    }),
  ];
  const window = axNode(
    "AXWindow",
    rect(0, 0, 1, 1),
    { title: "Notes", subrole: "AXStandardWindow", focused: true },
    [
      ...windowButtons(),
      axNode("AXToolbar", rect(0.2, 0, 0.8, 0.08), {}, toolbar),
      axNode("AXScrollArea", rect(0, 0.1, 0.2, 0.9), {}, [
        axNode(
          "AXOutline",
          rect(0, 0.1, 0.2, 0.9),
          { description: "Folders" },
          folders.map(([name, count], i) => folderRow(name, count, i, i === 1))
        ),
        scrollBar(0.19),
      ]),
      axNode("AXScrollArea", rect(0.2, 0.1, 0.25, 0.9), {}, [
        axNode(
          "AXTable",
          rect(0.2, 0.1, 0.25, 0.9),
          { description: "Notes", scrolledOutRows: state.scrolledOutNotes },
          [
            ...titles.map((title, i) => noteRow(title, i, i === selectedNote)),
            axNode("AXColumn", rect(0.2, 0.1, 0.25, 0.9), {}),
          ]
        ),
        scrollBar(0.44),
      ]),
      axNode("AXScrollArea", rect(0.45, 0.1, 0.55, 0.9), {}, [
        axNode("AXTextArea", rect(0.45, 0.1, 0.55, 0.9), {
          value: state.body ?? "Note 1\nBuy milk and eggs.",
          focused: state.bodyFocused === true,
        }),
      ]),
      ...(state.sheet ? [saveSheet()] : []),
    ]
  );
  return {
    source: "accessibility",
    outOfProcess: true,
    truncated: false,
    unreachableCount: 0,
    windows: [{ number: 0, kind: "window", root: window }],
  };
}
