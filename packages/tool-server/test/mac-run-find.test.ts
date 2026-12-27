import { describe, expect, it } from "vitest";
import { elementToUse, findMatches, type Query } from "../src/tools/mac-run/find";
import type { LeanNode } from "../src/tools/describe/platforms/macos-desktop-lean";

let nextRef = 1;

function node(role: string, label: string | undefined, parts: Partial<LeanNode> = {}): LeanNode {
  const actionable = parts.actionable ?? !["text", "group", "window"].includes(role);
  return {
    axRole: role === "window" ? "AXWindow" : `AX${role}`,
    role,
    label,
    flags: [],
    focused: false,
    frame: { x: 0, y: 0, width: 0.1, height: 0.04 },
    children: [],
    ...(actionable ? { ref: `e${nextRef++}` } : {}),
    ...parts,
    actionable,
  };
}

function at(x: number, y: number, width = 0.1, height = 0.04): Pick<LeanNode, "frame"> {
  return { frame: { x, y, width, height } };
}

function used(nodes: LeanNode[], query: Query): LeanNode | undefined {
  const best = findMatches(nodes, query)[0];
  return best && elementToUse(best.node, nodes, query);
}

describe("findMatches", () => {
  it("finds nothing near a text that the screen does not show", () => {
    const nodes = [node("switch", "Mark as Completed"), node("switch", "Mark as Completed")];
    expect(findMatches(nodes, { text: "Mark as Completed", near: "Pay", use: "press" })).toEqual(
      []
    );
  });

  it("takes the exact text over an earlier element that only holds it", () => {
    const save = node("button", "Save");
    const nodes = [
      node("window", "Notes", { children: [node("button", "Save as template"), save] }),
    ];
    expect(used(nodes, { text: "save", use: "press" })).toBe(save);
  });

  it("finds a text in a document only within one line, unless it names the line break", () => {
    const value = "Vendor: Oak\nInvoice total:\n1,475.60 EUR\nPaid: no";
    const shows = (text: string) =>
      findMatches([node("textarea", "Text", { value })], { text, use: "see" }).length > 0;
    expect(shows("Invoice total: 1,475.60 EUR")).toBe(false);
    expect(shows("Invoice total:\\n1,475.60 EUR")).toBe(true);
    expect(shows("1,475.60 EUR")).toBe(true);
    expect(shows("Oak Vendor")).toBe(true);
    const slider = node("slider", "Volume", { value: "30" });
    expect(findMatches([slider], { text: "Volume 30", use: "see" })).toHaveLength(1);
  });

  it("finds a row by one piece of its joined label", () => {
    const row = node("row", "jan.pdf | Today at 9:00 | 20 KB");
    expect(findMatches([row], { text: "jan.pdf", use: "press" })[0]).toMatchObject({
      node: row,
      closeness: 0,
    });
  });

  it("does not take a window by its title when it looks for something to click", () => {
    const nodes = [node("window", "Export", { children: [node("button", "Cancel")] })];
    expect(findMatches(nodes, { text: "Export", use: "press" })).toEqual([]);
    expect(findMatches(nodes, { text: "Export", use: "see" })).toHaveLength(1);
  });

  it("clicks the switch on the line of a text, not the one below", () => {
    const wanted = node("switch", undefined, at(0.8, 0.2));
    const nodes = [
      node("text", "Show previews", at(0.1, 0.2)),
      wanted,
      node("text", "Play sounds", at(0.1, 0.3)),
      node("switch", undefined, at(0.8, 0.3)),
    ];
    expect(used(nodes, { text: "Show previews", use: "press" })).toBe(wanted);
    expect(used(nodes, { text: "Show previews", role: "switch", use: "press" })).toBe(wanted);
  });

  it("types into the field beside or under its label", () => {
    const beside = node("field", undefined, at(0.3, 0.1));
    const under = node("field", undefined, at(0.1, 0.35));
    const nodes = [
      node("text", "Name:", at(0.1, 0.1)),
      beside,
      node("text", "Street", at(0.1, 0.3)),
      under,
    ];
    expect(used(nodes, { text: "Name", use: "field" })).toBe(beside);
    expect(used(nodes, { text: "Street", use: "field" })).toBe(under);
  });

  it("chooses from the popup beside its label, not in a field further along the line", () => {
    const format = node("popup", undefined, at(0.3, 0.2));
    const nodes = [
      node("text", "Format:", at(0.1, 0.2)),
      format,
      node("field", undefined, at(0.6, 0.2)),
    ];
    expect(used(nodes, { text: "Format", use: "field" })).toBe(format);
  });

  it("takes the repeated button in the row that `near` names", () => {
    const rows = ["Draft 1", "Draft 2", "Draft 3"].map((label, index) =>
      node("row", label, {
        ...at(0, index / 10, 1),
        children: [node("button", "Delete", at(0.9, index / 10))],
      })
    );
    const query: Query = { text: "Delete", near: "Draft 2", use: "press" };
    expect(used(rows, query)).toBe(rows[1]!.children[0]);
  });

  it("clicks the row and not the name field in it, which would rename the entry", () => {
    const name = node("field", "Groceries");
    const row = node("row", "Groceries, 3 items", { children: [name] });
    expect(used([row], { text: "Groceries", use: "press" })).toBe(row);
    expect(used([row], { text: "Groceries", use: "field" })).toBe(name);
  });

  it("does not find a short word inside a longer one", () => {
    const wanted = node("field", "Go to page");
    expect(findMatches([node("field", "Photos"), wanted], { text: "to", use: "field" })).toEqual([
      expect.objectContaining({ node: wanted }),
    ]);
  });

  it.each(["Wi\u2011Fi", "Wi\u2014Fi", "Wi\u2212Fi"])("finds %s by a plain hyphen", (name) => {
    expect(findMatches([node("button", name)], { text: "Wi-Fi", use: "press" })).toMatchObject([
      { closeness: 0 },
    ]);
  });

  it("finds a number whether or not its thousands are separated", () => {
    const total = node("text", "Total: 1,234,567.5");
    expect(findMatches([total], { text: "1234567.5", use: "see" })).toHaveLength(1);
    expect(findMatches([node("text", "12, 345")], { text: "12345", use: "see" })).toEqual([]);
  });

  it("takes the only element of a role when no text says the name of that role", () => {
    const body = node("textarea", "First Text View");
    expect(used([node("button", "Bold"), body], { text: "textarea", use: "field" })).toBe(body);
  });

  it("takes no link or button of another name for the text it stands beside", () => {
    const paragraph = node("group", "Lakes of the north, see also Rivers", {
      children: [node("link", "Rivers", at(0.6, 0.2))],
    });
    const nodes = [
      paragraph,
      node("text", "Lakes", at(0.1, 0.4)),
      node("radio", "Map", at(0.3, 0.4)),
    ];
    expect(used(nodes, { text: "Lakes", role: "link", use: "press" })).toBeUndefined();
    expect(used(nodes, { text: "Lakes", role: "tab", use: "press" })).toBeUndefined();
    expect(used(nodes, { text: "Lakes", use: "press" })?.role).toBe("text");
  });

  it("takes no checkbox of another name, or of another page, for the text it stands beside", () => {
    const text = node("text", "Message 12", at(0.1, 0.4));
    const press = { text: "Message 12", use: "press" } as const;
    expect(used([text, node("checkbox", "Send reports", at(0.8, 0.4))], press)).toBe(text);
    const inPage = { ...text, page: 7 };
    const outside = node("checkbox", undefined, at(0.8, 0.4));
    expect(used([inPage, outside], press)).toBe(inPage);
  });

  it("still takes a button without a text of its own for the text beside it", () => {
    const color = node("button", "color well", { ...at(0.3, 0.2), describedOnly: true });
    const nodes = [node("text", "Color:", at(0.1, 0.2)), color];
    expect(used(nodes, { text: "Color", role: "button", use: "press" })).toBe(color);
  });

  it("clicks the text of a page and not the page or the list of the same name", () => {
    const heading = node("text", "Harbor", at(0.1, 0.2));
    const nodes = [
      node("web", "Harbor", { axRole: "AXWebArea", actionable: true, children: [heading] }),
      node("list", "Harbor"),
    ];
    expect(used(nodes, { text: "Harbor", use: "press" })).toBe(heading);
  });
});
