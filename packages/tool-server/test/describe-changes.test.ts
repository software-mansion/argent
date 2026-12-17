import { beforeEach, describe, expect, it } from "vitest";
import type { DescribeNode, DescribeSource } from "../src/tools/describe/contract";
import { printedNode } from "../src/tools/describe/format-tree";
import {
  describeFingerprint,
  recordScreenChanges as record,
  resetScreenChanges,
} from "../src/tools/describe/changes";

function recordScreenChanges(
  deviceId: string,
  nodes: DescribeNode[],
  refs: ReadonlyMap<DescribeNode, string> | undefined,
  source: DescribeSource,
  session?: string
) {
  return record({ deviceId, nodes, refs, source, session, description: "" })?.lines;
}

function el(role: string, label: string, y: number, extra: Partial<DescribeNode> = {}) {
  return { role, label, frame: { x: 0, y, width: 1, height: 0.05 }, children: [], ...extra };
}

beforeEach(() => resetScreenChanges());

describe("describe changes", () => {
  it("has nothing to compare on a device's first describe", () => {
    expect(
      recordScreenChanges("d", [el("AXButton", "A", 0.1)], undefined, "ax-service")
    ).toBeUndefined();
  });

  it("lists elements that came, went, or changed state, and counts moves", () => {
    const wifiOff = el("AXSwitch", "Wi-Fi", 0.2, { value: "0" });
    recordScreenChanges(
      "d",
      [el("AXButton", "Edit", 0.1), wifiOff, el("AXStaticText", "Row", 0.3)],
      undefined,
      "ax-service"
    );

    const wifiOn = el("AXSwitch", "Wi-Fi", 0.2, { value: "1" });
    const done = el("AXButton", "Done", 0.1);
    const refs = new Map([
      [wifiOn, "e2"],
      [done, "e4"],
    ]);
    const lines = recordScreenChanges(
      "d",
      [done, wifiOn, el("AXStaticText", "Row", 0.6)],
      refs,
      "ax-service"
    );

    expect(lines).toEqual([
      '+ [e4] AXButton "Done"',
      '~ [e2] AXSwitch "Wi-Fi" value="1" (was value="0" no ref)',
      '- AXButton "Edit"',
      "… 1 element moved; call describe for its place",
    ]);
  });

  it("counts look-alike elements", () => {
    recordScreenChanges("d", [el("AXButton", "Delete", 0.1)], undefined, "ax-service");
    const lines = recordScreenChanges(
      "d",
      [el("AXButton", "Delete", 0.1), el("AXButton", "Delete", 0.2)],
      undefined,
      "ax-service"
    );
    expect(lines).toEqual(['+ AXButton "Delete"']);
  });

  it("reports a new label of an element with its own id, or of an Android text field, as a change", () => {
    recordScreenChanges(
      "d",
      [el("AXStaticText", "deleted=", 0.1, { identifier: "log" }), el("TextField", "Company", 0.2)],
      undefined,
      "uiautomator"
    );
    const lines = recordScreenChanges(
      "d",
      [
        el("AXStaticText", "deleted=Item 2", 0.1, { identifier: "log" }),
        el("TextField", "Acme", 0.2, { focused: true }),
      ],
      undefined,
      "uiautomator"
    );
    expect(lines).toEqual([
      '~ AXStaticText "deleted=Item 2" id="log" (was "deleted=")',
      '~ TextField "Acme" [focused] (was "Company")',
    ]);
  });

  it("reports a new label of an element with its own id that also moved as a change", () => {
    const log = (label: string, x: number) =>
      el("AXStaticText", label, 0.1, {
        identifier: "log",
        frame: { x, y: 0.1, width: 0.2, height: 0.03 },
      });
    recordScreenChanges("d", [log("deleted=", 0.423)], undefined, "ax-service");
    const lines = recordScreenChanges("d", [log("deleted=Item 2", 0.36)], undefined, "ax-service");
    expect(lines).toEqual([
      '~ AXStaticText "deleted=Item 2" id="log" (was "deleted=")',
      "… 1 element moved; call describe for its place",
    ]);
  });

  it("does not pair two texts that each are the only one with an Android framework id", () => {
    const title = (label: string, y: number) =>
      el("StaticText", label, y, { identifier: "android:id/title" });
    recordScreenChanges("d", [title("Connection preferences", 0.131)], undefined, "uiautomator");
    const lines = recordScreenChanges(
      "d",
      [title("No recent search results", 0.431)],
      undefined,
      "uiautomator"
    );
    expect(lines).toEqual([
      '+ StaticText "No recent search results" id="android:id/title"',
      '- StaticText "Connection preferences" id="android:id/title"',
    ]);
  });

  it("keeps an iOS text field's label, which is not its text, in its key", () => {
    const field = (label: string, y: number) => el("AXTextField", label, y);
    recordScreenChanges("d", [field("Name", 0.1), field("Email", 0.2)], undefined, "ax-service");
    const lines = recordScreenChanges(
      "d",
      [field("Name", 0.1), field("Middle name", 0.2), field("Email", 0.3)],
      undefined,
      "ax-service"
    );
    expect(lines).toEqual([
      '+ AXTextField "Middle name"',
      "… 1 element moved; call describe for its place",
    ]);
  });

  it("shows a scrolled Android form without changes to its fields", () => {
    const fields = (...labels: string[]) =>
      labels.map((label, i) => el("TextField", label, 0.1 + i * 0.1));
    recordScreenChanges("d", fields("First", "Last", "Company"), undefined, "uiautomator");
    const lines = recordScreenChanges(
      "d",
      fields("Last", "Company", "Phone"),
      undefined,
      "uiautomator"
    );
    expect(lines).toEqual([
      '+ TextField "Phone"',
      '- TextField "First"',
      "… 2 elements moved; call describe for their places",
    ]);
  });

  it("names the row a Mac app lost, whose texts are values and whose buttons look alike", () => {
    const row = (name: string, y: number, ref: string) => {
      const button = el("AXButton", "Delete", y);
      return {
        nodes: [el("AXStaticText", "", y, { value: name }), button],
        ref: [button, ref] as const,
      };
    };
    const before = [row("Milk", 0.1, "e1"), row("Eggs", 0.2, "e2"), row("Bread", 0.3, "e3")];
    recordScreenChanges(
      "d",
      before.flatMap((r) => r.nodes),
      new Map(before.map((r) => r.ref)),
      "macos-fallback"
    );
    const after = [row("Milk", 0.1, "e1"), row("Bread", 0.2, "e3")];
    const lines = recordScreenChanges(
      "d",
      after.flatMap((r) => r.nodes),
      new Map(after.map((r) => r.ref)),
      "macos-fallback"
    );
    expect(lines).toEqual([
      '- AXStaticText value="Eggs"',
      '- AXButton "Delete" (was [e2])',
      "… 2 elements moved; call describe for their places",
    ]);
  });

  it("pairs a Mac app's texts by place, not by an empty label", () => {
    const text = (value: string, y: number) => el("AXStaticText", "", y, { value });
    recordScreenChanges(
      "d",
      [text("Milk", 0.1), text("Eggs", 0.2), text("Total: 2", 0.3)],
      undefined,
      "macos-fallback"
    );
    const lines = recordScreenChanges(
      "d",
      [text("Eggs", 0.1), text("Total: 1", 0.3)],
      undefined,
      "macos-fallback"
    );
    expect(lines).toEqual([
      '~ AXStaticText value="Total: 1" (was value="Total: 2")',
      '- AXStaticText value="Milk"',
      "… 1 element moved; call describe for its place",
    ]);
  });

  it("names an element's new ref and the ref a gone element had", () => {
    const save = el("AXButton", "Save", 0.1);
    const close = el("AXButton", "Close", 0.2);
    recordScreenChanges(
      "d",
      [save, close],
      new Map([
        [save, "e1"],
        [close, "e2"],
      ]),
      "ax-service"
    );
    const saveAgain = el("AXButton", "Save", 0.1);
    const lines = recordScreenChanges("d", [saveAgain], new Map([[saveAgain, "e7"]]), "ax-service");
    expect(lines).toEqual(['- AXButton "Close" (was [e2])', "~ refs renumbered: e1 -> e7"]);
  });

  it("gives each look-alike's old ref on its own line once a look-alike went", () => {
    const likes = (...ys: number[]) => ys.map((y) => el("AXButton", "Like", y));
    const before = likes(0.1, 0.3);
    recordScreenChanges("d", before, new Map(before.map((n, i) => [n, `e${i + 1}`])), "ax-service");
    const after = likes(0.1);
    const lines = recordScreenChanges("d", after, new Map([[after[0]!, "e9"]]), "ax-service");
    expect(lines).not.toContainEqual(expect.stringContaining("refs renumbered"));
    expect(lines).toContainEqual(expect.stringContaining("(was [e1])"));
  });

  it("gives a look-alike that scrolled in its own line instead of a renumbered ref", () => {
    const likes = (...ys: number[]) => ys.map((y) => el("AXButton", "Like", y));
    const before = likes(0.1, 0.3, 0.5);
    recordScreenChanges("d", before, new Map(before.map((n, i) => [n, `e${i + 1}`])), "ax-service");
    const after = likes(0.1, 0.3, 0.5);
    const refs = new Map([
      [after[0]!, "e2"],
      [after[1]!, "e3"],
      [after[2]!, "e9"],
    ]);
    const lines = recordScreenChanges("d", after, refs, "ax-service");
    expect(lines).not.toContainEqual(expect.stringContaining("refs renumbered"));
    expect(lines).toContainEqual(expect.stringContaining("[e9]"));
  });

  it("compares a session's describe with that session's last one", () => {
    const off = el("AXSwitch", "Wi-Fi", 0.2, { value: "0" });
    const on = el("AXSwitch", "Wi-Fi", 0.2, { value: "1" });
    recordScreenChanges("d", [off], undefined, "ax-service", "agent");
    recordScreenChanges("d", [on], undefined, "ax-service", "other");
    recordScreenChanges("d", [on], undefined, "ax-service");

    expect(recordScreenChanges("d", [on], undefined, "ax-service", "agent")).toEqual([
      '~ AXSwitch "Wi-Fi" value="1" (was value="0")',
    ]);
    expect(recordScreenChanges("d", [on], undefined, "ax-service")).toEqual([]);
    expect(recordScreenChanges("d", [on], undefined, "ax-service", "new")).toBeUndefined();
  });

  it("pairs an element by its ref when a look-alike's coming puts its label in its key", () => {
    const id = "android:id/switch_widget";
    const useWifi = el("Switch", "Use Wi-Fi", 0.2, { identifier: id, checked: true });
    recordScreenChanges("d", [useWifi], new Map([[useWifi, "e58"]]), "uiautomator");

    const off = el("Switch", "Use Wi-Fi", 0.2, { identifier: id });
    const scanning = el("Switch", "Wi-Fi scanning", 0.4, { identifier: id });
    const lines = recordScreenChanges(
      "d",
      [off, scanning],
      new Map([
        [off, "e58"],
        [scanning, "e64"],
      ]),
      "uiautomator"
    );

    expect(lines).toEqual([
      `+ [e64] Switch "Wi-Fi scanning" id="${id}"`,
      `~ [e58] Switch "Use Wi-Fi" id="${id}" (was [checked])`,
    ]);
  });

  it("counts an element that changed and moved, or grew, as moved", () => {
    recordScreenChanges(
      "d",
      [
        el("AXStaticText", "Total", 0.5, { identifier: "total", value: "1" }),
        el("AXTextArea", "Notes", 0.7),
      ],
      undefined,
      "ax-service"
    );
    const notes = el("AXTextArea", "Notes", 0.7, { value: "hi" });
    notes.frame.height = 0.3;
    const lines = recordScreenChanges(
      "d",
      [el("AXStaticText", "Total", 0.6, { identifier: "total", value: "2" }), notes],
      undefined,
      "ax-service"
    );
    expect(lines).toEqual([
      '~ AXStaticText "Total" id="total" value="2" (was value="1")',
      '~ AXTextArea "Notes" value="hi" (was no value or state)',
      "… 2 elements moved; call describe for their places",
    ]);
  });

  it("names the ref an element lost", () => {
    const go = el("AXButton", "Continue", 0.4);
    recordScreenChanges("d", [go], new Map([[go, "e1"]]), "ax-service");
    const off = el("AXButton", "Continue", 0.4, { value: "off" });
    expect(recordScreenChanges("d", [off], undefined, "ax-service")).toEqual([
      '~ AXButton "Continue" value="off" (was no value or state [e1])',
    ]);
  });

  it("names the describe its changes compare against", () => {
    const a = el("AXButton", "A", 0.1);
    const read = { deviceId: "d", nodes: [a], source: "ax-service" as const };
    expect(record({ ...read, description: "tree one" })).toBeUndefined();
    expect(record({ ...read, description: "tree two" })?.since).toBe(
      describeFingerprint("tree one")
    );
  });

  describe("with the lines the tree prints", () => {
    const printed = (...nodes: DescribeNode[]) =>
      new Map(
        nodes.map((node) => [
          node,
          printedNode({ node, depth: 0, fullFrame: false }, "uiautomator"),
        ])
      );
    const read = { deviceId: "d", source: "uiautomator" as const, description: "" };
    const screen = (...nodes: DescribeNode[]) =>
      record({ ...read, nodes, printed: printed(...nodes) })?.lines;

    it("shows a changed element as the tree prints it", () => {
      const empty = el("TextField", "Email", 0.1, { hint: "Email", clickable: true });
      const box = el("CheckBox", "Remember", 0.3, { checkable: true });
      screen(empty, box);
      const filled = el("TextField", "me@x.io", 0.1, { hint: "Email", clickable: true });
      const ticked = el("CheckBox", "Remember", 0.3, { checked: true });
      const refs = new Map([[filled, "e1"]]);
      expect(
        record({ ...read, nodes: [filled, ticked], refs, printed: printed(filled, ticked) })?.lines
      ).toEqual([
        '~ [e1] TextField "me@x.io" hint="Email" [clickable] @(0.5,0.125) (was "Email" no ref)',
        '~ CheckBox "Remember" [checked] (0,0.3,1,0.05) (was no value or state)',
      ]);
    });

    it("places a look-alike that changed or went", () => {
      const qty = (y: number, value: string) => el("StaticText", "Qty", y, { value });
      screen(qty(0.2, "1"), qty(0.4, "1"), el("StaticText", "Milk", 0.6));
      expect(screen(qty(0.2, "1"), qty(0.4, "2"))).toEqual([
        '~ StaticText "Qty" value="2" @(0.5,0.425) (was value="1")',
        '- StaticText "Milk" @(0.5,0.625)',
      ]);
    });

    it("shows a difference in place, and sends the caller to describe for the keyboard", () => {
      const go = el("Button", "Continue", 0.8, { hint: "Next step" });
      screen(go);
      const hintless = el("Button", "Continue", 0.81);
      const keyboard = { x: 0, y: 0.67, width: 1, height: 0.25 };
      expect(
        record({ ...read, nodes: [hintless], printed: printed(hintless), keyboard })?.lines
      ).toEqual([
        '~ Button "Continue" @(0.5,0.835) (was Button "Continue" hint="Next step" @(0.5,0.825))',
        "… other details changed; call describe for them",
      ]);
    });
  });

  it("names the ref an element gained", () => {
    const label = el("AXStaticText", "Continue", 0.4);
    recordScreenChanges("d", [label], undefined, "ax-service");
    expect(recordScreenChanges("d", [label], new Map([[label, "e3"]]), "ax-service")).toEqual([
      '~ [e3] AXStaticText "Continue" (was no ref)',
    ]);
  });

  it("keeps removals in view when it caps a large change", () => {
    recordScreenChanges(
      "d",
      [el("AXButton", "Close", 0.9), el("AXStaticText", "Dialog", 0.8)],
      undefined,
      "ax-service"
    );
    const many = Array.from({ length: 30 }, (_, i) => el("AXStaticText", `Row ${i}`, i / 30));
    const lines = recordScreenChanges("d", many, undefined, "ax-service")!;
    expect(lines).toHaveLength(12);
    expect(lines.slice(9)).toEqual([
      '- AXButton "Close"',
      '- AXStaticText "Dialog"',
      "… 21 more changes; call describe for the tree",
    ]);
  });

  it("caps a large change", () => {
    recordScreenChanges("d", [], undefined, "ax-service");
    const many = Array.from({ length: 30 }, (_, i) => el("AXStaticText", `Row ${i}`, i / 30));
    const lines = recordScreenChanges("d", many, undefined, "ax-service")!;
    expect(lines).toHaveLength(12);
    expect(lines[11]).toBe("… 19 more changes; call describe for the tree");
  });
});
