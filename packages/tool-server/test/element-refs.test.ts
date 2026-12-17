import { beforeEach, describe, expect, it } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { DescribeFrame, DescribeNode, DescribeSource } from "../src/tools/describe/contract";
import {
  formatDescribeTree,
  layoutDescribeTree,
  layoutNodes,
} from "../src/tools/describe/format-tree";
import { parseUiAutomatorDump } from "../src/tools/describe/platforms/android/uiautomator-parser";
import { assignElementRefs, locateElementRef, resetElementRefs } from "../src/utils/element-refs";

const DEVICE = "sim-1";

function frame(y: number, x = 0.1): DescribeFrame {
  return { x, y, width: 0.3, height: 0.05 };
}

function node(role: string, label: string, f: DescribeFrame): DescribeNode {
  return { role, label, frame: f, children: [] };
}

function screen(...children: DescribeNode[]): DescribeNode {
  return { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children };
}

function describeText(root: DescribeNode, source: DescribeSource = "ax-service"): string {
  const opts = { source };
  const items = layoutDescribeTree(root, opts);
  const refs = assignElementRefs(DEVICE, layoutNodes(items), source);
  return formatDescribeTree(root, { ...opts, refs }, items);
}

function failureCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return getFailureSignal(err)?.error_code;
  }
  return undefined;
}

function locatedOrNone(ref: string, nodes: DescribeNode[]): DescribeNode | undefined {
  return failureCode(() => locateElementRef(DEVICE, ref, nodes, "ax-service"))
    ? undefined
    : locateElementRef(DEVICE, ref, nodes, "ax-service");
}

describe("element refs", () => {
  beforeEach(() => resetElementRefs());

  it("prefixes only the actionable lines, in reading order", () => {
    const text = describeText(
      screen(
        node("AXButton", "Done", frame(0.5)),
        node("AXStaticText", "Title", frame(0.1)),
        node("AXTextField", "Search", frame(0.2))
      )
    );
    expect(text).toContain('[e1] AXTextField "Search"');
    expect(text).toContain('[e2] AXButton "Done"');
    expect(text).toMatch(/^ {2}AXStaticText "Title"/m);
  });

  it("gives no ref to an element outside a web page's window", () => {
    const below = {
      ...node("button", "Submit", frame(1)),
      frame: { x: 0.1, y: 1, width: 0.3, height: 0 },
    };
    const text = describeText(screen(node("button", "Search", frame(0.1)), below), "cdp-dom");
    expect(text).toContain('[e1] button "Search"');
    expect(text).not.toContain("[e2]");
  });

  it("leaves text outside a web page's window out of the bottom row's text", () => {
    const row = (name: string, y: number) => [
      node("span", name, { x: 0.05, y, width: 0.3, height: 0.05 }),
      node("button", "Delete", { x: 0.6, y, width: 0.2, height: 0.05 }),
    ];
    const outside = (label: string) =>
      node("span", label, { x: 0.05, y: 1, width: 0.3, height: 0 });
    const rows = [...row("Item 1", 0.9), ...row("Item 2", 0.95)];
    describeText(screen(...rows, outside("Item 3")), "cdp-dom");
    expect(locateElementRef(DEVICE, "e2", [...rows, outside("Item 4")], "cdp-dom")).toBe(rows[3]);
  });

  it("keeps the ref of an element a new describe finds again and never reuses a ref", () => {
    describeText(screen(node("AXButton", "A", frame(0.1)), node("AXButton", "B", frame(0.2))));
    const text = describeText(
      screen(node("AXButton", "B", frame(0.3)), node("AXButton", "C", frame(0.4)))
    );
    expect(text).toContain('[e2] AXButton "B"');
    expect(text).toContain('[e3] AXButton "C"');
    expect(failureCode(() => locateElementRef(DEVICE, "e1", [], "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("finds a moved element at its new frame", () => {
    describeText(screen(node("AXButton", "General", frame(0.4))));
    const moved = node("AXButton", "General", frame(0.2));
    expect(locateElementRef(DEVICE, "e1", [moved], "ax-service")).toBe(moved);
  });

  it("reports an element that is gone as stale", () => {
    describeText(screen(node("AXButton", "General", frame(0.4))));
    const other = node("AXButton", "Privacy", frame(0.4));
    expect(failureCode(() => locateElementRef(DEVICE, "e1", [other], "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("tells look-alike elements apart by place, and refuses when they all moved", () => {
    describeText(
      screen(node("AXButton", "Delete", frame(0.2)), node("AXButton", "Delete", frame(0.4)))
    );
    const first = node("AXButton", "Delete", frame(0.2));
    const second = node("AXButton", "Delete", frame(0.4));
    expect(locateElementRef(DEVICE, "e2", [first, second], "ax-service")).toBe(second);

    const scrolled = [
      node("AXButton", "Delete", frame(0.6)),
      node("AXButton", "Delete", frame(0.8)),
    ];
    expect(failureCode(() => locateElementRef(DEVICE, "e2", scrolled, "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_AMBIGUOUS
    );
  });

  it("fails a look-alike's ref once another took its place, and renumbers the rest", () => {
    const rows = (...ys: number[]) => ys.map((y) => node("AXButton", "Delete", frame(y)));
    describeText(screen(...rows(0.2, 0.3, 0.4)));
    const afterDelete = rows(0.2, 0.3);
    expect(failureCode(() => locateElementRef(DEVICE, "e2", afterDelete, "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );

    const text = describeText(screen(...afterDelete));
    expect(text).toContain('[e4] AXButton "Delete"');
    expect(text).toContain('[e5] AXButton "Delete"');
    expect(failureCode(() => locateElementRef(DEVICE, "e2", afterDelete, "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("keeps look-alikes' refs on a re-read of an unchanged screen", () => {
    const rows = () => [0.2, 0.3].map((y) => node("AXButton", "Delete", frame(y)));
    describeText(screen(...rows()));
    const text = describeText(screen(...rows()));
    expect(text).toContain('[e1] AXButton "Delete"');
    expect(text).toContain('[e2] AXButton "Delete"');
  });

  it("keeps an Android text field's ref when the text it holds becomes its label", () => {
    const fields = (company: string) => [
      node("TextField", company, frame(0.2)),
      node("TextField", "Title", frame(0.3)),
    ];
    describeText(screen(...fields("Company")), "uiautomator");
    const filled = fields("Acme");
    expect(locateElementRef(DEVICE, "e1", filled, "uiautomator")).toBe(filled[0]);
    expect(describeText(screen(...filled), "uiautomator")).toContain('[e1] TextField "Acme"');
  });

  it("keeps Android text fields' refs by their hints while filling scrolls the form", () => {
    const field = (text: string, hint: string, top: number) =>
      `<node class="android.widget.EditText" text="${text}" hint="${hint}" clickable="true" bounds="[100,${top}][900,${top + 100}]"/>`;
    const dump = (...fields: string[]) =>
      parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000);
    const nodesOf = (root: DescribeNode) =>
      layoutNodes(layoutDescribeTree(root, { source: "android-devtools" }));
    describeText(
      dump(
        field("First name", "First name", 600),
        field("Last name", "Last name", 800),
        field("Company", "Company", 1000),
        field("Notes", "Notes", 1800)
      ),
      "android-devtools"
    );
    const filled = nodesOf(
      dump(
        field("Ann", "First name", 300),
        field("Last name", "Last name", 500),
        field("Company", "Company", 700)
      )
    );
    expect(locateElementRef(DEVICE, "e2", filled, "android-devtools").label).toBe("Last name");
    expect(locateElementRef(DEVICE, "e1", filled, "android-devtools").label).toBe("Ann");
  });

  it("keeps a Compose text field's ref by the label it draws inside itself", () => {
    const company = (text: string, top: number, inside: string) =>
      `<node class="android.widget.EditText" text="${text}" clickable="true" bounds="[100,${top}][900,${top + 100}]">${inside}</node>`;
    const label = (top: number) =>
      `<node class="android.widget.TextView" text="Company" bounds="[120,${top}][400,${top + 40}]"/>`;
    const clear = (top: number) =>
      `<node class="android.view.View" content-desc="Delete Company" clickable="true" bounds="[800,${top}][900,${top + 100}]"/>`;
    const notes = (top: number) =>
      `<node class="android.widget.EditText" text="" clickable="true" bounds="[100,${top}][900,${top + 100}]"><node class="android.widget.TextView" text="Notes" bounds="[120,${top + 30}][400,${top + 70}]"/></node>`;
    const dump = (...fields: string[]) =>
      parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000);
    describeText(dump(company("", 600, label(630)), notes(800)), "android-devtools");
    const filled = layoutNodes(
      layoutDescribeTree(dump(company("Acme", 500, label(490) + clear(500)), notes(700)), {
        source: "android-devtools",
      })
    );
    expect(locateElementRef(DEVICE, "e1", filled, "android-devtools").label).toBe("Acme");
    expect(locateElementRef(DEVICE, "e2", filled, "android-devtools").label).toBe("Notes");
  });

  it("gives no Compose field the ref of another field whose drawn label it took with focus", () => {
    const phone = (text: string, label: string, top: number, focused: boolean) =>
      `<node class="android.widget.EditText" text="${text}" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 100}]"><node class="android.widget.TextView" text="${label}" bounds="[120,${top}][400,${top + 40}]"/></node>`;
    const dump = (...fields: string[]) =>
      parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000);
    describeText(
      dump(phone("+1", "Phone (Mobile)", 600, false), phone("+1", "Phone", 800, true)),
      "android-devtools"
    );
    const moved = layoutNodes(
      layoutDescribeTree(
        dump(phone("2125551111", "Phone", 600, true), phone("+1", "Phone (Home)", 800, false)),
        { source: "android-devtools" }
      )
    );
    expect(failureCode(() => locateElementRef(DEVICE, "e2", moved, "android-devtools"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  describe("Compose fields whose drawn labels move with focus", () => {
    const field = (text: string, label: string, top: number, focused = false, id = "") =>
      `<node class="android.widget.EditText" text="${text}" resource-id="${id}" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 80}]"><node class="android.widget.TextView" text="${label}" bounds="[120,${top}][400,${top + 30}]"/></node>`;
    const read = (...fields: string[]) =>
      layoutNodes(
        layoutDescribeTree(
          parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000),
          { source: "android-devtools" }
        )
      );
    const locate = (ref: string, nodes: DescribeNode[]) =>
      locateElementRef(DEVICE, ref, nodes, "android-devtools");

    it("gives no field the ref of the field it took a label from when focus moves onto that field", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("", "Name", 100),
          field("(212) 555-3333", "Phone", 200, true),
          field("Work", "Label", 300),
          field("+1", "Phone (Work)", 400)
        ),
        "android-devtools"
      );
      const secondFocused = read(
        field("", "Name", 100),
        field("(212) 555-3333", "Phone (Work)", 200),
        field("+1", "Phone", 300, true),
        field("Work", "Label", 400)
      );
      expect(failureCode(() => locate("e4", secondFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });

    it("gives no field the ref of the field it took a label from when the form also scrolls", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("Acme", "Company", 100),
          field("2125551111", "Phone", 200, true),
          field("Work", "Label", 300),
          field("+1", "Phone (Work)", 400)
        ),
        "android-devtools"
      );
      const secondFocused = read(
        field("2125551111", "Phone (Work)", 100),
        field("+1", "Phone", 200, true),
        field("Work", "Label", 300),
        field("", "Notes", 400)
      );
      expect(failureCode(() => locate("e4", secondFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });

    it("gives no focused field the ref of another that took focus and scrolled to the top", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("Acme", "Company", 100),
          field("2125551111", "Phone", 200, true),
          field("Mobile", "Label", 300),
          field("+1", "Phone (Home)", 400),
          field("", "Notes", 500)
        ),
        "android-devtools"
      );
      const homeFocused = read(field("+1", "Phone", 100, true), field("Home", "Label", 200));
      expect(failureCode(() => locate("e2", homeFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
      expect(failureCode(() => locate("e3", homeFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });

    it("gives no focused field the ref of the next one that took focus as the form scrolled", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("2125551111", "Phone", 100, true),
          field("+1", "Phone (Work)", 200),
          field("+1", "Phone (Home)", 300)
        ),
        "android-devtools"
      );
      const workFocused = read(
        field("2125552222", "Phone", 100, true),
        field("+1", "Phone (Home)", 200),
        field("", "Email", 300)
      );
      expect(failureCode(() => locate("e1", workFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });

    it("gives no Label dropdown the ref of the one that was under another focused field", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("+1", "Phone (Mobile)", 100),
          field("+1", "Phone", 200, true),
          field("Home", "Label", 300)
        ),
        "android-devtools"
      );
      const mobileFocused = read(
        field("2125551111", "Phone", 100, true),
        field("Mobile", "Label", 200),
        field("+1", "Phone (Home)", 300)
      );
      expect(failureCode(() => locate("e3", mobileFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });

    it("gives no Label dropdown the ref of another when focus moves between fields of another kind", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("2125551111", "Phone", 100, true, "phone"),
          field("Mobile", "Label", 200),
          field("+1", "Phone (Work)", 300, false, "phone")
        ),
        "android-devtools"
      );
      const secondFocused = read(
        field("2125551111", "Phone (Mobile)", 100, false, "phone"),
        field("+1", "Phone", 200, true, "phone"),
        field("Work", "Label", 300)
      );
      expect(failureCode(() => locate("e2", secondFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });

    it("keeps a field's ref when a Label dropdown opens under a newly focused field above it", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("", "First name", 100),
          field("", "Company", 200),
          field("+1", "Phone (Mobile)", 300),
          field("", "Notes", 400)
        ),
        "android-devtools"
      );
      const phoneFocused = read(
        field("", "First name", 100),
        field("Acme", "Company", 200),
        field("2125551234", "Phone", 300, true),
        field("Mobile", "Label", 400),
        field("", "Notes", 500)
      );
      expect(locate("e4", phoneFocused).hint).toBe("Notes");
    });

    it("keeps the refs of fields around a field that takes focus from the one above it", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("", "First name", 100),
          field("Acme", "Company", 200, true),
          field("+1", "Phone (Mobile)", 300),
          field("", "Notes", 400)
        ),
        "android-devtools"
      );
      const phoneFocused = read(
        field("", "First name", 100),
        field("Acme", "Company", 200),
        field("2125551234", "Phone", 300, true),
        field("Mobile", "Label", 400),
        field("", "Notes", 500)
      );
      expect(locate("e1", phoneFocused).hint).toBe("First name");
      expect(locate("e4", phoneFocused).hint).toBe("Notes");
    });

    it("keeps the refs of fields whose places stay while focus moves among the others", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("", "Company", 100),
          field("+1", "Phone (Mobile)", 200),
          field("", "Notes", 300)
        ),
        "android-devtools"
      );
      const phoneFocused = read(
        field("Acme", "Company", 100),
        field("2125551234", "Phone", 200, true),
        field("", "Notes", 300)
      );
      expect(locate("e1", phoneFocused).hint).toBe("Company");
      expect(locate("e3", phoneFocused).hint).toBe("Notes");
    });

    it("keeps the refs of fields below one whose placeholder went as it was filled", () => {
      const filled = (text: string, top: number, focused = false) =>
        `<node class="android.widget.EditText" text="${text}" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 80}]"/>`;
      const names = ["Search", "Username", "Email", "Phone", "Password"];
      assignElementRefs(
        DEVICE,
        read(...names.map((name, i) => field("", name, 100 * (i + 1)))),
        "android-devtools"
      );
      const afterTwo = read(
        filled("paris", 100),
        filled("ann", 200, true),
        ...names.slice(2).map((name, i) => field("", name, 100 * (i + 3)))
      );
      expect(locate("e3", afterTwo).hint).toBe("Email");
      expect(locate("e5", afterTwo).hint).toBe("Password");
    });

    it("keeps the ref of the field below a focused one whose placeholder went as it was typed into", () => {
      const typed = `<node class="android.widget.EditText" text="paris" focused="true" clickable="true" bounds="[100,100][900,180]"/>`;
      assignElementRefs(
        DEVICE,
        read(field("", "Search", 100, true), field("", "Email", 200)),
        "android-devtools"
      );
      expect(locate("e2", read(typed, field("", "Email", 200))).hint).toBe("Email");
    });

    it("gives no Label dropdown the ref of the one under another field that took focus in its place", () => {
      assignElementRefs(
        DEVICE,
        read(
          field("2125553333", "Phone", 100, true),
          field("Work", "Label", 200),
          field("", "Notes", 300)
        ),
        "android-devtools"
      );
      const addressFocused = read(
        field("", "Address", 100, true),
        field("Home", "Label", 200),
        field("", "Notes", 300)
      );
      expect(failureCode(() => locate("e2", addressFocused))).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
    });
  });

  it("keeps an unfocused Compose field's ref while another field scrolls out", () => {
    const field = (label: string, top: number, focused = false) =>
      `<node class="android.widget.EditText" text="" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 100}]"><node class="android.widget.TextView" text="${label}" bounds="[120,${top}][400,${top + 40}]"/></node>`;
    const dump = (...fields: string[]) =>
      parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000);
    describeText(
      dump(field("First name", 600), field("Last name", 800), field("Notes", 1800)),
      "android-devtools"
    );
    const scrolled = layoutNodes(
      layoutDescribeTree(dump(field("First name", 300, true), field("Last name", 500)), {
        source: "android-devtools",
      })
    );
    expect(locateElementRef(DEVICE, "e2", scrolled, "android-devtools").hint).toBe("Last name");
  });

  it("keeps a focused Compose field's ref while the keyboard hides the fields below it", () => {
    const field = (label: string, top: number, focused = false) =>
      `<node class="android.widget.EditText" text="" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 100}]"><node class="android.widget.TextView" text="${label}" bounds="[120,${top}][400,${top + 40}]"/></node>`;
    const dump = (...fields: string[]) =>
      parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000);
    describeText(
      dump(field("Name", 600), field("Company", 800), field("Notes", 1800)),
      "android-devtools"
    );
    const typing = layoutNodes(
      layoutDescribeTree(dump(field("Name", 500), field("Company", 700, true)), {
        source: "android-devtools",
      })
    );
    expect(locateElementRef(DEVICE, "e2", typing, "android-devtools").hint).toBe("Company");
  });

  it("gives no focused Compose field the ref of a field it looks like in another group or at the top", () => {
    const field = (label: string, top: number, focused = false) =>
      `<node class="android.widget.EditText" text="" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 100}]"><node class="android.widget.TextView" text="${label}" bounds="[120,${top}][400,${top + 40}]"/></node>`;
    const dump = (...fields: string[]) =>
      layoutNodes(
        layoutDescribeTree(
          parseUiAutomatorDump(`<hierarchy>${fields.join("")}</hierarchy>`, 1000, 2000),
          { source: "android-devtools" }
        )
      );
    const stale = (ref: string, nodes: DescribeNode[]) =>
      failureCode(() => locateElementRef(DEVICE, ref, nodes, "android-devtools"));

    assignElementRefs(
      DEVICE,
      dump(
        field("Email (Home)", 200),
        field("Label", 300),
        field("Email", 400, true),
        field("Label", 500)
      ),
      "android-devtools"
    );
    const homeFocused = dump(
      field("Phone (Home)", 0),
      field("Label", 100),
      field("Email", 200, true),
      field("Label", 300),
      field("Email (Work)", 400)
    );
    expect(stale("e3", homeFocused)).toBe(FAILURE_CODES.ELEMENT_REF_STALE);

    assignElementRefs(
      DEVICE,
      dump(field("Phone", 200, true), field("Phone (Home)", 400)),
      "android-devtools"
    );
    const scrolled = dump(field("Phone", 200, true), field("Phone (Work)", 400));
    expect(stale("e5", scrolled)).toBe(FAILURE_CODES.ELEMENT_REF_STALE);
  });

  it("keeps the refs of look-alike Compose fields, one focused, on an unchanged screen", () => {
    const field = (top: number, focused = false) =>
      `<node class="android.widget.EditText" text="" focused="${focused}" clickable="true" bounds="[100,${top}][900,${top + 100}]"><node class="android.widget.TextView" text="Item" bounds="[120,${top}][400,${top + 40}]"/></node>`;
    const nodes = layoutNodes(
      layoutDescribeTree(
        parseUiAutomatorDump(`<hierarchy>${field(200)}${field(400, true)}</hierarchy>`, 1000, 2000),
        { source: "android-devtools" }
      )
    );
    assignElementRefs(DEVICE, nodes, "android-devtools");
    expect(locateElementRef(DEVICE, "e1", nodes, "android-devtools")).toBe(nodes[0]);
    expect(locateElementRef(DEVICE, "e2", nodes, "android-devtools")).toBe(nodes[1]);
  });

  it("keeps a lone Android field's ref when the placeholder it draws goes", () => {
    const message = (text: string, inside: string) =>
      `<hierarchy><node class="android.widget.EditText" text="${text}" clickable="true" bounds="[100,1800][900,1900]">${inside}</node></hierarchy>`;
    const placeholder = `<node class="android.widget.TextView" text="Message" bounds="[120,1830][400,1870]"/>`;
    describeText(parseUiAutomatorDump(message("", placeholder), 1000, 2000), "android-devtools");
    const typed = layoutNodes(
      layoutDescribeTree(parseUiAutomatorDump(message("hi", ""), 1000, 2000), {
        source: "android-devtools",
      })
    );
    expect(locateElementRef(DEVICE, "e1", typed, "android-devtools").label).toBe("hi");
  });

  it("gives no lone Android field the ref of a lone field with another hint", () => {
    const screenWith = (hint: string) =>
      parseUiAutomatorDump(
        `<hierarchy><node class="android.widget.EditText" text="" hint="${hint}" clickable="true" bounds="[100,200][900,300]"/></hierarchy>`,
        1000,
        2000
      );
    describeText(screenWith("Search"), "android-devtools");
    const other = layoutNodes(
      layoutDescribeTree(screenWith("Write a comment"), { source: "android-devtools" })
    );
    expect(failureCode(() => locateElementRef(DEVICE, "e1", other, "android-devtools"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("tells iOS text fields apart by label when a form scrolls", () => {
    describeText(
      screen(node("AXTextField", "Name", frame(0.2)), node("AXTextField", "Email", frame(0.3)))
    );
    const scrolled = [
      node("AXTextField", "Email", frame(0.2)),
      node("AXTextField", "Phone", frame(0.3)),
    ];
    expect(locateElementRef(DEVICE, "e2", scrolled, "ax-service")).toBe(scrolled[0]);
  });

  it("tells look-alike row buttons apart by the text on their row", () => {
    const row = (name: string, y: number) => [
      node("AXStaticText", name, frame(y, 0.05)),
      node("AXButton", "Delete", frame(y, 0.6)),
    ];
    describeText(screen(...row("Item 1", 0.2), ...row("Item 2", 0.3), ...row("Item 3", 0.4)));
    const afterDelete = [...row("Item 2", 0.2), ...row("Item 3", 0.3), ...row("Item 4", 0.4)];
    expect(failureCode(() => locateElementRef(DEVICE, "e1", afterDelete, "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
    expect(locateElementRef(DEVICE, "e2", afterDelete, "ax-service")).toBe(afterDelete[1]);
    expect(describeText(screen(...afterDelete))).toMatch(
      /\[e2\] AXButton "Delete"[^\n]*\n[^\n]*Item 3/
    );
  });

  it("tells look-alike buttons apart by a clickable row's label", () => {
    const row = (name: string, y: number): DescribeNode[] => [
      { ...node("Button", name, frame(y, 0.05)), clickable: true },
      { ...node("Button", "Delete", frame(y, 0.6)), clickable: true },
    ];
    describeText(screen(...row("Item 1", 0.2), ...row("Item 2", 0.3)), "uiautomator");
    const afterDelete = [...row("Item 2", 0.2), ...row("Item 3", 0.3)];
    expect(locateElementRef(DEVICE, "e4", afterDelete, "uiautomator")).toBe(afterDelete[1]);
  });

  it("tells look-alike buttons apart by a Mac app's static text that holds its text as a value", () => {
    const row = (name: string, y: number): DescribeNode[] => [
      { ...node("AXStaticText", "", frame(y, 0.05)), value: name },
      node("AXButton", "Delete", frame(y, 0.6)),
    ];
    const inWindow = (...rows: DescribeNode[]) =>
      screen({ ...screen(...rows), role: "AXWindow", label: "Groceries" });
    describeText(
      inWindow(...row("Milk", 0.45), ...row("Eggs", 0.55), ...row("Bread", 0.65)),
      "macos-fallback"
    );
    const afterDelete = [...row("Milk", 0.55), ...row("Bread", 0.65)];
    expect(describeText(inWindow(...afterDelete), "macos-fallback")).toMatch(
      /Milk[^\n]*\n[^\n]*\[e1\] AXButton "Delete"[\s\S]*Bread[^\n]*\n[^\n]*\[e3\] AXButton "Delete"/
    );
  });

  it("keeps a row button's ref while look-alikes of it come and go", () => {
    const row = (name: string, y: number) => [
      node("AXStaticText", name, frame(y, 0.05)),
      node("AXButton", "Delete", frame(y, 0.6)),
    ];
    describeText(screen(...row("Milk", 0.2), ...row("Bread", 0.3)));
    const onlyBread = row("Bread", 0.2);
    expect(locateElementRef(DEVICE, "e2", onlyBread, "ax-service")).toBe(onlyBread[1]);
    expect(describeText(screen(...onlyBread))).toContain('[e2] AXButton "Delete"');
    const withButter = [...row("Butter", 0.2), ...row("Bread", 0.3)];
    expect(locateElementRef(DEVICE, "e2", withButter, "ax-service")).toBe(withButter[3]);
    expect(describeText(screen(...withButter))).toMatch(/\[e3\] AXButton[\s\S]*\[e2\] AXButton/);
  });

  it("refuses identical look-alikes once anything on the screen moved", () => {
    const rows = (...ys: number[]) => ys.map((y) => node("AXButton", "Delete", frame(y)));
    describeText(screen(...rows(0.2, 0.3)));
    const shifted = [node("AXStaticText", "Header", frame(0.05)), ...rows(0.2, 0.3)];
    expect(failureCode(() => locateElementRef(DEVICE, "e1", shifted, "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_AMBIGUOUS
    );
  });

  it("fails the ref of a lone button once its row shows another item", () => {
    const row = (name: string) => [
      node("AXStaticText", name, frame(0.2, 0.05)),
      node("AXButton", "Accept", frame(0.2, 0.6)),
    ];
    describeText(screen(...row("Alice")));
    expect(failureCode(() => locateElementRef(DEVICE, "e1", row("Bob"), "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("keeps the ref of a send button while the message field beside it fills", () => {
    const chat = (text: string) =>
      parseUiAutomatorDump(
        `<hierarchy><node class="android.widget.EditText" text="${text}" clickable="true" bounds="[0,1800][800,1900]"/><node class="android.widget.ImageButton" content-desc="Send" clickable="true" bounds="[800,1800][1000,1900]"/></hierarchy>`,
        1000,
        2000
      );
    expect(describeText(chat(""), "android-devtools")).toContain('[e2] Button "Send"');
    const typed = layoutNodes(
      layoutDescribeTree(chat("hello there"), { source: "android-devtools" })
    );
    expect(locateElementRef(DEVICE, "e2", typed, "android-devtools").label).toBe("Send");
  });

  it("keeps the ref of a stepper button while the count on its row changes", () => {
    const row = (count: string) => [
      node("AXStaticText", "Coffee", frame(0.2, 0.05)),
      node("AXStaticText", count, frame(0.2, 0.5)),
      node("AXButton", "Increment", frame(0.2, 0.7)),
    ];
    describeText(screen(...row("1")));
    const two = row("2");
    expect(locateElementRef(DEVICE, "e1", two, "ax-service")).toBe(two[2]);
  });

  it("fails the ref of a lone button once its row shows another person with the same status", () => {
    const row = (name: string) => [
      node("AXStaticText", name, frame(0.2, 0.05)),
      node("AXStaticText", "Online", frame(0.2, 0.3)),
      node("AXButton", "Call", frame(0.2, 0.6)),
    ];
    describeText(screen(...row("Alice")));
    expect(failureCode(() => locateElementRef(DEVICE, "e1", row("Bob"), "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("fails the ref of a lone Android button once the clickable row beside it shows another person", () => {
    const request = (name: string) =>
      parseUiAutomatorDump(
        `<hierarchy><node class="android.widget.LinearLayout" clickable="true" bounds="[0,400][700,500]"><node class="android.widget.TextView" text="${name} wants to connect" bounds="[20,420][680,480]"/></node><node class="android.widget.Button" text="Accept" clickable="true" bounds="[700,400][1000,500]"/></hierarchy>`,
        1000,
        2000
      );
    const refs = describeText(request("Alice"), "android-devtools");
    const accept = /\[(e\d+)\] Button "Accept"/.exec(refs)![1]!;
    const bob = layoutNodes(layoutDescribeTree(request("Bob"), { source: "android-devtools" }));
    expect(failureCode(() => locateElementRef(DEVICE, accept, bob, "android-devtools"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("keeps the ref of a Go button while the search field beside it shows a Clear button", () => {
    const field = { ...node("AXTextField", "", frame(0.2, 0.05)), value: "Search" };
    const go = node("AXButton", "Go", frame(0.2, 0.6));
    describeText(screen(field, go));
    const filled = [
      { ...field, value: "pizza" },
      node("AXButton", "Clear text", { x: 0.3, y: 0.21, width: 0.04, height: 0.03 }),
      go,
    ];
    expect(locateElementRef(DEVICE, "e2", filled, "ax-service")).toBe(go);
  });

  it("tells web buttons apart by the text they show as their value", () => {
    const button = (text: string, y: number): DescribeNode => ({
      role: "button",
      value: text,
      frame: frame(y),
      children: [],
    });
    describeText(screen(button("Archive", 0.2), button("Reply", 0.4)), "cdp-dom");
    const renamed = [button("Delete forever", 0.2), button("Reply", 0.4)];
    expect(failureCode(() => locateElementRef(DEVICE, "e1", renamed, "cdp-dom"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
    expect(locateElementRef(DEVICE, "e2", renamed, "cdp-dom")).toBe(renamed[1]);
  });

  describe("items whose button rows repeat", () => {
    const BUTTONS = ["Reply", "Repost", "Like", "Share"];
    const post = (author: string, i: number) => {
      const y = 0.15 + 0.2 * i;
      return [
        node("AXStaticText", author, frame(y, 0.05)),
        node("AXStaticText", "Shipped it", frame(y + 0.05, 0.05)),
        ...BUTTONS.map((label, b) =>
          node("AXButton", label, { x: 0.05 + 0.22 * b, y: y + 0.1, width: 0.2, height: 0.05 })
        ),
      ];
    };
    const feed = (updated: string, ...authors: string[]) => [
      node("AXStaticText", updated, frame(0.02)),
      ...authors.flatMap(post),
    ];
    const refOf = (text: string, author: string, label: string) =>
      new RegExp(`${author}[\\s\\S]*?\\[(e\\d+)\\] AXButton "${label}"`).exec(text)![1]!;

    it("keeps the button refs of items below a label that changes", () => {
      const before = describeText(screen(...feed("Updated 1 min ago", "Ann", "Bob", "Cy", "Dee")));
      const bobLike = refOf(before, "Bob", "Like");
      const cyLike = refOf(before, "Cy", "Like");
      const later = feed("Updated 2 min ago", "Ann", "Bob", "Cy", "Dee");
      expect(locateElementRef(DEVICE, bobLike, later, "ax-service")).toBe(later[11]);
      const text = describeText(screen(...later));
      expect([refOf(text, "Bob", "Like"), refOf(text, "Cy", "Like")]).toEqual([bobLike, cyLike]);
    });

    it("fails the ref of a button whose item now shows other content", () => {
      const orders = (first: number) => [0, 1, 2].map((i) => `Order #${first + i}`);
      const before = describeText(screen(...feed("Updated", ...orders(1001))));
      const like = refOf(before, "Order #1002", "Like");
      const paged = feed("Updated", ...orders(1011));
      expect(failureCode(() => locateElementRef(DEVICE, like, paged, "ax-service"))).toBe(
        FAILURE_CODES.ELEMENT_REF_STALE
      );
    });

    it("fails the ref of a deleted item's button once the next item slides under the same header", () => {
      const order = (name: string, y: number) => [
        node("AXStaticText", name, frame(y, 0.05)),
        node("AXButton", "View", { x: 0.05, y: y + 0.06, width: 0.2, height: 0.05 }),
        node("AXButton", "Delete", { x: 0.3, y: y + 0.06, width: 0.2, height: 0.05 }),
      ];
      const header = (y: number) => node("AXStaticText", "Yesterday", frame(y, 0.05));
      const before = [
        ...order("Order A", 0.1),
        header(0.25),
        ...order("Order C", 0.32),
        ...order("Order D", 0.5),
      ];
      const text = describeText(screen(...before));
      const deleteC = refOf(text, "Order C", "Delete");
      const after = [...order("Order A", 0.1), header(0.25), ...order("Order D", 0.32)];
      expect(failureCode(() => locateElementRef(DEVICE, deleteC, after, "ax-service"))).toBe(
        FAILURE_CODES.ELEMENT_REF_STALE
      );
    });

    it("leaves a labeled container out of an item's texts", () => {
      const timeline = (y: number): DescribeNode => ({
        role: "region",
        label: "Timeline",
        frame: { x: 0, y, width: 1, height: 0.3 },
        children: [],
      });
      const before = [timeline(0.3), ...feed("Updated", "Ann", "Bob", "Cy", "Dee").slice(1)];
      const text = describeText(screen(...before), "cdp-dom");
      const cyLike = refOf(text, "Cy", "Like");
      const scrolled = [timeline(0.3), ...feed("Updated", "Bob", "Cy", "Dee").slice(1)];
      expect(locateElementRef(DEVICE, cyLike, scrolled, "cdp-dom")).toBe(scrolled[11]);
    });

    it("gives no item names when an item shows no text, so its buttons resolve only by place", () => {
      const before = [...feed("Updated", "Ann", "Bob"), ...post("Cy", 2).slice(2)];
      const text = describeText(screen(...before));
      const like = /\[(e\d+)\] AXButton "Like"(?![\s\S]*AXButton "Like")/.exec(text)![1]!;
      const later = [...feed("Updated later", "Ann", "Bob"), ...post("Cy", 2).slice(2)];
      expect(failureCode(() => locateElementRef(DEVICE, like, later, "ax-service"))).toBe(
        FAILURE_CODES.ELEMENT_REF_AMBIGUOUS
      );
    });

    it("gives no ref of a tall first item to the item that replaced it", () => {
      const bar = (y: number) =>
        BUTTONS.map((label, b) =>
          node("AXButton", label, { x: 0.05 + 0.22 * b, y, width: 0.2, height: 0.05 })
        );
      const tall = (author: string) => [
        node("AXStaticText", author, frame(0.05, 0.05)),
        node("AXStaticText", `A long story by ${author}`, {
          x: 0.05,
          y: 0.1,
          width: 0.9,
          height: 0.25,
        }),
        node("AXStaticText", "2h", frame(0.36, 0.05)),
        ...bar(0.42),
      ];
      const rest = [...post("Bob", 2), ...post("Cy", 3)];
      const before = describeText(screen(...tall("Ann"), ...rest));
      const annLike = refOf(before, "Ann", "Like");
      const replaced = [...tall("Dee"), ...rest];
      expect(locatedOrNone(annLike, replaced)).toBeUndefined();
    });

    it("gives no ref to an item inserted above the item whose text sits below its buttons", () => {
      const card = (name: string, y: number) => [
        node("AXButton", "Archive", { x: 0.05, y, width: 0.2, height: 0.05 }),
        node("AXButton", "Delete", { x: 0.3, y, width: 0.2, height: 0.05 }),
        node("AXStaticText", name, frame(y + 0.06, 0.05)),
      ];
      const header = node("AXStaticText", "Orders", frame(0.02, 0.05));
      const before = [
        header,
        ...card("Order A", 0.1),
        ...card("Order B", 0.25),
        ...card("Order C", 0.4),
      ];
      const text = describeText(screen(...before));
      const deleteB = /\[(e\d+)\] AXButton "Delete"[^\n]*\n[^\n]*Order B/.exec(text)![1]!;
      const inserted = [
        header,
        ...card("Order A", 0.1),
        ...card("Order N", 0.25),
        ...card("Order B", 0.4),
        ...card("Order C", 0.55),
      ];
      const found = locatedOrNone(deleteB, inserted);
      expect(found === undefined || found === inserted[8]).toBe(true);
    });

    const listItem = (name: string, y: number) => [
      node("AXStaticText", name, frame(y, 0.05)),
      node("AXButton", "Delete", { x: 0.05, y: y + 0.06, width: 0.2, height: 0.05 }),
    ];

    it("gives no ref of a card to the card that replaced it beside another", () => {
      const card = (name: string, x: number) => [
        node("AXStaticText", name, { x, y: 0.2, width: 0.4, height: 0.05 }),
        node("AXButton", "Delete", { x, y: 0.3, width: 0.2, height: 0.05 }),
      ];
      const shop = (right: string) => [
        node("AXStaticText", "Shop", frame(0.05)),
        ...card("Photo P", 0.05),
        ...card(right, 0.55),
        node("AXStaticText", "Footer", frame(0.9)),
      ];
      const text = describeText(screen(...shop("Photo Q")));
      const deleteQ = [...text.matchAll(/\[(e\d+)\] AXButton "Delete"/g)][1]![1]!;
      expect(locatedOrNone(deleteQ, shop("Photo Z"))).toBeUndefined();
    });

    it("gives no ref of a deleted item to an identical item still on screen", () => {
      const names = ["Order X", "Coffee $5", "Coffee $5", "Order B"];
      const before = names.flatMap((name, i) => listItem(name, 0.1 + 0.15 * i));
      const text = describeText(screen(...before));
      const secondCoffee = [...text.matchAll(/\[(e\d+)\] AXButton "Delete"/g)][2]![1]!;
      const after = ["Order X", "Coffee $5", "Order B"].flatMap((name, i) =>
        listItem(name, 0.1 + 0.15 * i)
      );
      expect(locatedOrNone(secondCoffee, after)).toBeUndefined();
    });

    it("gives no ref of a deleted item to an identical item beside a sidebar", () => {
      const sidebar = [
        node("AXStaticText", "Inbox", { x: 0.7, y: 0.38, width: 0.2, height: 0.05 }),
        node("AXStaticText", "Archive", { x: 0.7, y: 0.53, width: 0.2, height: 0.05 }),
      ];
      const list = (...names: string[]) =>
        [...names.flatMap((name, i) => listItem(name, 0.1 + 0.15 * i)), ...sidebar].sort(
          (a, b) => a.frame.y - b.frame.y
        );
      const text = describeText(
        screen(...list("Order X", "Coffee", "Coffee", "Coffee", "Order B"))
      );
      const firstCoffee = [...text.matchAll(/\[(e\d+)\] AXButton "Delete"/g)][1]![1]!;
      expect(
        locatedOrNone(firstCoffee, list("Order X", "Coffee", "Coffee", "Order B"))
      ).toBeUndefined();
    });

    it("gives no ref of a deleted item to an identical item beside a sidebar with an icon on a row", () => {
      const sidebar = [
        node("AXStaticText", "Inbox", { x: 0.7, y: 0.38, width: 0.2, height: 0.05 }),
        node("AXImage", "", { x: 0.7, y: 0.465, width: 0.05, height: 0.03 }),
        node("AXStaticText", "Archive", { x: 0.7, y: 0.53, width: 0.2, height: 0.05 }),
      ];
      const list = (...names: string[]) =>
        [...names.flatMap((name, i) => listItem(name, 0.1 + 0.15 * i)), ...sidebar].sort(
          (a, b) => a.frame.y - b.frame.y
        );
      const text = describeText(
        screen(...list("Order X", "Coffee", "Coffee", "Coffee", "Order B"))
      );
      const firstCoffee = [...text.matchAll(/\[(e\d+)\] AXButton "Delete"/g)][1]![1]!;
      expect(
        locatedOrNone(firstCoffee, list("Order X", "Coffee", "Coffee", "Order B"))
      ).toBeUndefined();
    });

    it("gives no ref to a mail whose subject beside its narrow button row changed", () => {
      const mail = (sender: string, subject: string, y: number) => [
        node("AXStaticText", sender, { x: 0.05, y, width: 0.2, height: 0.05 }),
        node("AXStaticText", subject, { x: 0.35, y, width: 0.6, height: 0.05 }),
        node("AXButton", "Delete", { x: 0.05, y: y + 0.07, width: 0.2, height: 0.05 }),
      ];
      const inbox = (...mails: [string, string][]) =>
        mails.flatMap(([sender, subject], i) => mail(sender, subject, 0.1 + 0.15 * i));
      const text = describeText(
        screen(...inbox(["Q", "s0"], ["Ann", "Lunch?"], ["Bob", "Re: Lunch?"], ["Dan", "s3"]))
      );
      const annDelete = [...text.matchAll(/\[(e\d+)\] AXButton "Delete"/g)][1]![1]!;
      const later = inbox(
        ["Eve", "s4"],
        ["Ann", "Invoice overdue"],
        ["Bob", "Payroll"],
        ["Fay", "s5"]
      );
      expect(locatedOrNone(annDelete, later)).toBeUndefined();
    });

    it("gives no ref of a top item whose text scrolled off to the item that took its place", () => {
      const topDelete = (y: number) =>
        node("AXButton", "Delete", { x: 0.05, y, width: 0.2, height: 0.05 });
      const before = [topDelete(0.03), ...listItem("Order B", 0.15), ...listItem("Order C", 0.3)];
      const text = describeText(screen(...before));
      const top = /\[(e\d+)\] AXButton "Delete"/.exec(text)![1]!;
      const shifted = [topDelete(0.05), ...listItem("Order B", 0.15), ...listItem("Order C", 0.3)];
      expect(locatedOrNone(top, shifted)).toBeUndefined();
    });

    it("gives no ref of a card in a staggered grid to the card that replaced it", () => {
      const like = (x: number, y: number) =>
        node("AXButton", "Like", { x, y, width: 0.2, height: 0.05 });
      const grid = (photo: string) => [
        like(0.05, 0.2),
        node("AXImage", photo, { x: 0.55, y: 0.05, width: 0.4, height: 0.3 }),
        node("AXStaticText", "L2 title", { x: 0.05, y: 0.28, width: 0.4, height: 0.05 }),
        like(0.55, 0.4),
        node("AXStaticText", "L2 caption", { x: 0.05, y: 0.5, width: 0.4, height: 0.05 }),
        like(0.05, 0.6),
      ];
      const text = describeText(screen(...grid("Photo P")));
      const rightLike = [...text.matchAll(/\[(e\d+)\] AXButton "Like"/g)][1]![1]!;
      expect(locatedOrNone(rightLike, grid("Photo Q"))).toBeUndefined();
    });

    it("gives no ref of a card in a staggered grid with wide buttons to the card that replaced it", () => {
      const grid = (photo: string) => [
        node("AXButton", "Like", { x: 0.05, y: 0.2, width: 0.55, height: 0.05 }),
        node("AXImage", photo, { x: 0.55, y: 0.05, width: 0.4, height: 0.3 }),
        node("AXStaticText", "L2 title", { x: 0.05, y: 0.28, width: 0.4, height: 0.05 }),
        node("AXButton", "Like", { x: 0.55, y: 0.4, width: 0.2, height: 0.05 }),
        node("AXStaticText", "L2 caption", { x: 0.05, y: 0.5, width: 0.4, height: 0.05 }),
        node("AXButton", "Like", { x: 0.05, y: 0.6, width: 0.55, height: 0.05 }),
      ];
      const text = describeText(screen(...grid("Photo P")));
      const rightLike = [...text.matchAll(/\[(e\d+)\] AXButton "Like"/g)][1]![1]!;
      expect(locatedOrNone(rightLike, grid("Photo Q"))).toBeUndefined();
    });

    it("gives no ref to an item whose title reaches into its button row", () => {
      const item = (title: string, time: string, y: number) => [
        node("AXStaticText", title, { x: 0.05, y, width: 0.6, height: 0.04 }),
        node("AXButton", "More", { x: 0.8, y: y + 0.025, width: 0.1, height: 0.04 }),
        node("AXStaticText", time, { x: 0.05, y: y + 0.07, width: 0.2, height: 0.03 }),
      ];
      const list = (second: string) =>
        [
          ["A", "1h"],
          [second, "2h"],
          ["C", "3h"],
          ["D", "4h"],
        ].flatMap(([title, time], i) => item(title!, time!, 0.1 + 0.15 * i));
      const text = describeText(screen(...list("B")));
      const more = [...text.matchAll(/\[(e\d+)\] AXButton "More"/g)][1]![1]!;
      expect(locatedOrNone(more, list("X"))).toBeUndefined();
    });

    it("gives no ref to an item whose texts moved across the row of its neighbor", () => {
      const like = (y: number) =>
        node("AXButton", "Like", { x: 0.05, y, width: 0.2, height: 0.05 });
      const text = (label: string, y: number) => node("AXStaticText", label, frame(y, 0.04));
      const before = [
        like(0.1),
        text("Alice", 0.17),
        text("2h", 0.22),
        like(0.3),
        text("Bob", 0.38),
        like(0.45),
      ];
      const after = [
        like(0.1),
        text("Alice", 0.17),
        like(0.25),
        text("2h", 0.32),
        text("Bob", 0.38),
        like(0.45),
      ];
      const described = describeText(screen(...before));
      const middle = [...described.matchAll(/\[(e\d+)\] AXButton "Like"/g)][1]![1]!;
      expect(locatedOrNone(middle, after)).toBeUndefined();
    });

    it("fails the refs of identical items once one of them went", () => {
      const before = describeText(screen(...feed("Updated", "Ann", "Ann", "Bob")));
      const likes = [...before.matchAll(/\[(e\d+)\] AXButton "Like"/g)].map((m) => m[1]!);
      const later = feed("Updated", "Ann", "Bob");
      for (const like of likes.slice(0, 2)) expect(locatedOrNone(like, later)).toBeUndefined();
    });
  });

  it("keeps each device's refs apart", () => {
    describeText(screen(node("AXButton", "A", frame(0.1))));
    expect(failureCode(() => locateElementRef("sim-2", "e1", [], "ax-service"))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });
});
