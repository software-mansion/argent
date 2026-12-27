import { describe, expect, it } from "vitest";
import { formatDescribeTree } from "../src/tools/describe/format-tree";
import { projectMacosDescribeTree, readMacosTree } from "../src/tools/describe/platforms/macos";
import {
  LeanRefs,
  buildLeanTree,
  findLean,
  leanLine,
  renderLean,
  type LeanNode,
  type LeanScope,
} from "../src/tools/describe/platforms/macos-desktop-lean";
import { leanChanges, leanSnapshot } from "../src/tools/describe/platforms/macos-desktop-changes";
import { notesTree, type NotesState } from "./helpers/macos-desktop-fixture";
import { fakeMacosLibrary } from "./helpers/macos-tree-fixture";

async function describeData(state?: NotesState) {
  const read = await readMacosTree(fakeMacosLibrary({ trees: [notesTree(state)] }).api);
  return projectMacosDescribeTree(read);
}

async function leanNotes(refs: LeanRefs, state?: NotesState): Promise<LeanNode[]> {
  const nodes = buildLeanTree((await describeData(state)).tree);
  refs.assign(nodes);
  return nodes;
}

async function leanText(state?: NotesState, scope?: LeanScope): Promise<string> {
  return renderLean("notes", await leanNotes(new LeanRefs(), state), scope).text;
}

describe("the lean text of a Mac app read from outside its process", () => {
  it("prints one short line per element, with refs, and a place only for a control without a label", async () => {
    expect(await leanText()).toBe(
      [
        "notes",
        'window "Notes"',
        ' button "New Note" e1',
        ' button "Delete the selected note" e2',
        ' button "share" e3',
        ' button "format picker" e4',
        " button e5 @39,4",
        ' search "Search" e6',
        ' outline "Folders" e7',
        '  row "All iCloud | 20" e8',
        '  row "Notes | 18" selected e9',
        '  row "Recently Deleted | 2" e10',
        ' table "Notes" e11',
        '  row "Note 1 | Yesterday" selected e12',
        ...Array.from({ length: 11 }, (_, i) => `  row "Note ${i + 2} | Yesterday" e${i + 13}`),
        "  … 8 more rows (describe under: e11)",
        ' textarea ="Note 1\\nBuy milk and eggs." e32',
        "",
      ].join("\n")
    );
  });

  it("is a fraction of the size of the tree the other Mac apps print", async () => {
    const data = await describeData();
    const full = formatDescribeTree(data.tree, { source: data.source });
    const lean = await leanText();
    expect(lean.length).toBeLessThan(full.length * 0.4);
  });

  it("keeps a selected row that the row limit would leave out", async () => {
    const text = await leanText({ selectedNote: 17 });
    expect(text).toContain('  row "Note 18 | Yesterday" selected e29');
    expect(text).toContain("… 7 more rows (describe under: e11)");
  });

  it("keeps a static text that has the focus, as the selected event in a month of Calendar", () => {
    const frame = { x: 0, y: 0, width: 1, height: 0.1 };
    const event = { role: "AXStaticText", label: "Dentist", focused: true, frame, children: [] };
    const day = { role: "AXList", label: "July 16", frame, children: [event] };
    const root = { role: "AXApplication", frame, children: [day] };
    expect(renderLean("calendar", buildLeanTree(root)).text).toContain('text "Dentist" focused');
  });

  it("prints the value of a static text that also has a label", () => {
    const frame = { x: 0, y: 0, width: 1, height: 0.1 };
    const display = { role: "AXStaticText", label: "Edit field", value: "42", frame, children: [] };
    const root = { role: "AXApplication", frame, children: [display] };
    expect(renderLean("calculator", buildLeanTree(root)).text).toContain('text "Edit field" ="42"');
  });

  it("cuts a long value and says how much is left", async () => {
    const text = await leanText({ body: "x".repeat(350) });
    expect(text).toContain(` textarea ="${"x".repeat(100)}…+250" e32`);
  });

  it("names a field by its title element and nests a sheet's controls under it", async () => {
    const text = await leanText({ sheet: true });
    expect(text).toContain(
      [
        " sheet",
        '  text "Export note as PDF"',
        '  field "Save As:" ="Note 1" focused e33',
        '  button "Cancel" e34',
        '  button "Save" e35',
      ].join("\n")
    );
  });
});

describe("a narrowed read", () => {
  it("under: prints one element's subtree with every row", async () => {
    const text = await leanText(undefined, { under: { ref: "e11" } });
    expect(text.split("\n").slice(0, 2)).toEqual(["notes", 'table "Notes" e11']);
    expect(text).toContain(' row "Note 20 | Yesterday" e31');
    expect(text).not.toContain("more rows");
    expect(text).not.toContain("Folders");
  });

  it("under: prints a long value whole", async () => {
    const text = await leanText({ body: "y".repeat(350) }, { under: { role: "textarea" } });
    expect(text).toContain("y".repeat(350));
  });

  it("filter: lists only the elements that hold the text, also past the row limit", async () => {
    expect(await leanText(undefined, { filter: "note 19" })).toBe(
      'notes\nrow "Note 19 | Yesterday" e30\n'
    );
  });

  it("interactive: leaves out what has no ref", async () => {
    const text = await leanText({ sheet: true }, { interactive: true });
    expect(text).not.toContain("Export note as PDF");
    expect(text).toContain('  button "Save" e35');
  });

  it("maxDepth: stops at a level and counts what is inside", async () => {
    const text = await leanText(undefined, { maxDepth: 1 });
    expect(text).toContain(' outline "Folders" e7 +3 inside');
    expect(text).not.toContain("All iCloud");
  });

  it("reports an `under` that names nothing", async () => {
    const nodes = await leanNotes(new LeanRefs());
    expect(renderLean("notes", nodes, { under: { ref: "e999" } }).scopeMissed).toBe(true);
  });
});

describe("refs", () => {
  it("keep naming the same element when the screen changes around it", async () => {
    const refs = new LeanRefs();
    await leanNotes(refs);
    const titles = ["Argent spike", ...Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`)];
    const after = await leanNotes(refs, { noteTitles: titles, sheet: true });

    expect(leanLine(refs.node("e13")!)).toBe('row "Note 2 | Yesterday" e13');
    expect(leanLine(refs.node("e32")!)).toContain("textarea");
    const added = findLean(after, { text: "Argent spike" })[0]!;
    expect(Number(added.ref!.slice(1))).toBeGreaterThan(32);
  });

  it("drop an element that left the screen", async () => {
    const refs = new LeanRefs();
    await leanNotes(refs, { sheet: true });
    expect(refs.node("e35")).toBeDefined();
    await leanNotes(refs);
    expect(refs.node("e35")).toBeUndefined();
  });
});

describe("a selector", () => {
  it("takes the element whose label is the text exactly before one that contains it", async () => {
    const nodes = await leanNotes(new LeanRefs());
    const matches = findLean(nodes, { text: "notes" });
    expect(matches.map((n) => leanLine(n))).toEqual([
      'table "Notes" e11',
      'window "Notes"',
      'row "Notes | 18" selected e9',
    ]);
  });

  it("matches a role by its lean name and by its AX name", async () => {
    const nodes = await leanNotes(new LeanRefs());
    expect(findLean(nodes, { role: "search" }).map((n) => n.ref)).toEqual(["e6"]);
    expect(findLean(nodes, { role: "AXOutline" }).map((n) => n.ref)).toEqual(["e7"]);
    expect(findLean(nodes, { role: "row", text: "recently" }).map((n) => n.ref)).toEqual(["e10"]);
    expect(findLean(nodes, { identifier: "SHARE-button" }).map((n) => n.ref)).toEqual(["e3"]);
  });
});

describe("the changes between two reads", () => {
  async function changes(before: NotesState, after: NotesState): Promise<string> {
    const refs = new LeanRefs();
    const earlier = leanSnapshot(await leanNotes(refs, before));
    return leanChanges(earlier, leanSnapshot(await leanNotes(refs, after)));
  }

  it("is none when nothing changed", async () => {
    expect(await changes({}, {})).toBe("none");
  });

  it("shows a sheet as a read does, with what took the focus in it", async () => {
    expect(await changes({}, { sheet: true })).toBe(
      [
        "+ sheet",
        ' text "Export note as PDF"',
        ' field "Save As:" ="Note 1" focused e33',
        ' button "Cancel" e34',
        ' button "Save" e35',
      ].join("\n")
    );
  });

  it("shows the end of a long value when the change lies past the cut", async () => {
    const body = "z".repeat(300);
    const text = await changes({ body }, { body: `${body} added at the end` });
    expect(text).toMatch(/^~ textarea ="….*added at the end" e32$/);
  });

  it("names a row that went and one that came, and caps a long list", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Renamed ${i + 1}`);
    const lines = (await changes({}, { noteTitles: titles })).split("\n");
    expect(lines[0]).toBe('+ row "Renamed 1 | Yesterday" selected e33');
    expect(lines.slice(12)).toEqual([
      "… 8 more rows (describe under: e11)",
      '- row "Note 1 | Yesterday" e12',
      '- row "Note 2 | Yesterday" e13',
      '- row "Note 3 | Yesterday" e14',
      '- row "Note 4 | Yesterday" e15',
      '- row "Note 5 | Yesterday" e16',
      "- 15 more",
    ]);
  });
});
