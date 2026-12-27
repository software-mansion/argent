import { describe, expect, it } from "vitest";
import type { AppMenus, Catalog, MenuItem } from "../src/tools/mac-run/commands/catalog";
import { decide, prepareCatalog, prepareMenus, search } from "../src/tools/mac-run/commands/find";

const item = (path: string, handle: number, state: Partial<MenuItem> = {}): MenuItem => ({
  path: path.split(" > "),
  handle,
  ...state,
});

const notes: AppMenus = {
  app: { pid: 1, bundleId: "com.apple.Notes", name: "Notes", path: "/System/Apps/Notes.app" },
  items: [
    item("Notes > About Notes", 1),
    item("File > New Note", 2),
    item("File > Delete Note", 3),
    item("Edit > Paste", 4),
    item("Format > Font > Bold", 5),
    item("Format > Font > Bigger", 6),
    item("View > Hide Folders", 7),
    item("View > as List", 8, { marked: true }),
    item("View > as Gallery", 9),
    item("View > Sort By > Title", 10),
    item("View > Sort By > Date Edited", 11, { marked: true }),
    item("View > Group By > Title", 12),
    item("Edit > Undo", 13, { enabled: false }),
  ],
  aliases: { "Bold": ["Pogrubienie"], "Hide Folders": ["Ukryj katalogi"] },
};

const catalog: Catalog = {
  apps: [
    { names: ["Photos", "Zdjęcia"], path: "/System/Apps/Photos.app", bundleId: "com.apple.Photos" },
  ],
  folders: [{ names: ["Downloads", "Pobrane"], path: "~/Downloads" }],
  panes: [{ names: ["Displays", "Monitory"], id: "displays", settings: [] }],
};

function find(text: string) {
  return decide(
    search({ text, menus: prepareMenus(notes), catalog: prepareCatalog(catalog, ["Water plants"]) })
  );
}

const runs = (text: string) => find(text).find(({ runnable }) => runnable)?.line;

describe("finding commands of the Mac", () => {
  it.each([
    ["please make this bold", "menu Format > Font > Bold"],
    ["zrób pogrubienie", "menu Format > Font > Bold"],
    ["hide the folders", "menu View > Hide Folders"],
    ["sort by title", "menu View > Sort By > Title"],
    ["open Photos", "open Photos"],
    ["otwórz zdjęcia", "open Photos"],
    ["open the downloads folder", "open ~/Downloads"],
    ["open display settings", "open x-apple.systempreferences:displays"],
  ])("runs %s", (text, line) => {
    expect(runs(text)).toBe(line);
  });

  it.each([
    ["a word of the app's name", "paste is not on the menu"],
    ["a question", "why is this bold"],
    ["a condition", "make it bold when I say so"],
    ["an app that is not there", "open Photoshop"],
    ["a title that two submenus share", "title"],
    ["a sentence that is no command", "a bigger house for my parents"],
    ["a single word, which can be an answer", "bold"],
    ["a word that the title does not have", "sort the summer notes by title"],
    ["a note whose name starts like a command", "open the note about"],
    ["a command with a second one", "make it bold and send it to Anna"],
  ])("runs nothing for %s", (_, text) => {
    expect(runs(text)).toBeUndefined();
  });

  it("offers what deletes something, runs a shortcut, or is off now, and says why it does not run", () => {
    expect(find("delete the note")[0]).toMatchObject({ blocked: "destructive", runnable: false });
    expect(find("water plants")[0]).toMatchObject({ blocked: "runs a shortcut", runnable: false });
    expect(find("undo")[0]).toMatchObject({ blocked: "disabled", runnable: false });
    expect(find("show the folders")[0]).toMatchObject({ blocked: "already so", runnable: false });
  });

  it("offers a command in other words as the best hint", () => {
    expect(find("show it as a gallery")[0]).toMatchObject({
      line: "menu View > as Gallery",
      runnable: false,
    });
  });

  it("takes Redo for what it is when another language calls it Restore", () => {
    const redo = { ...notes, items: [item("Edit > Redo", 1)], aliases: { Redo: ["Przywróć"] } };
    const hits = search({
      text: "make redo",
      menus: prepareMenus(redo),
      catalog: prepareCatalog(catalog, []),
    });
    expect(decide(hits)[0]).toMatchObject({ line: "menu Edit > Redo", runnable: true });
  });

  it("says what proves that a command was done", () => {
    expect(find("hide the folders")[0]?.expect).toBe("View > Show Folders");
    expect(find("show as gallery")[0]?.expect).toBe("View > as Gallery | is checked");
    expect(find("make it bold")[0]?.expect).toBeUndefined();
  });
});
