import { describe, it, expect } from "vitest";
import {
  adaptAXElement,
  adaptAXDescribeToDescribeResult,
} from "../src/tools/describe/platforms/ios/ios-ax-adapter";
import { formatDescribeTree } from "../src/tools/describe/format-tree";
import type { AXDescribeResponse } from "../src/blueprints/ax-service";
import { nativeTreeToUi } from "../src/utils/ui-orientation";
import switchRows from "./fixtures/ios-switch-rows.json";

describe("describe ax-service adapter", () => {
  it("maps button trait to AXButton role", () => {
    const node = adaptAXElement({
      label: "Allow Once",
      frame: { x: 0.1, y: 0.5, width: 0.3, height: 0.05 },
      traits: ["button"],
    });
    expect(node?.role).toBe("AXButton");
  });

  it("maps header trait to AXHeading role", () => {
    const node = adaptAXElement({
      label: "General",
      frame: { x: 0.05, y: 0.3, width: 0.9, height: 0.04 },
      traits: ["header"],
    });
    expect(node?.role).toBe("AXHeading");
  });

  it("maps staticText trait to AXStaticText role", () => {
    const node = adaptAXElement({
      label: "Hello",
      frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.03 },
      traits: ["staticText"],
    });
    expect(node?.role).toBe("AXStaticText");
  });

  it("maps a text input to AXTextField, focused only while editing", () => {
    const idle = adaptAXElement({
      value: "Email",
      frame: { x: 0.05, y: 0.2, width: 0.9, height: 0.04 },
      traits: ["textEntry"],
    });
    const editing = adaptAXElement({
      value: "Password",
      frame: { x: 0.05, y: 0.25, width: 0.9, height: 0.04 },
      traits: ["textEntry", "isEditing"],
    });
    expect(idle?.role).toBe("AXTextField");
    expect(idle?.focused).toBeUndefined();
    expect(editing?.role).toBe("AXTextField");
    expect(editing?.focused).toBe(true);
  });

  it("maps notEnabled to disabled and selected to selected, absent otherwise", () => {
    const frame = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
    expect(adaptAXElement({ frame, traits: ["button", "notEnabled"] })).toMatchObject({
      disabled: true,
    });
    expect(adaptAXElement({ frame, traits: ["button", "selected"] })).toMatchObject({
      selected: true,
    });
    const plain = adaptAXElement({ frame, traits: ["button"] });
    expect(plain).not.toHaveProperty("disabled");
    expect(plain).not.toHaveProperty("selected");
  });

  it("prints the disabled and selected states on the element's line", () => {
    const root = adaptAXDescribeToDescribeResult({
      alertVisible: false,
      elements: [
        {
          label: "Pay",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          traits: ["button", "notEnabled", "selected"],
        },
      ],
    });
    expect(formatDescribeTree(root, { source: "ax-service" })).toContain(
      'AXButton "Pay" [selected,disabled]'
    );
  });

  it("carries the VoiceOver hint onto the element's line", () => {
    const root = adaptAXDescribeToDescribeResult({
      alertVisible: false,
      elements: [
        {
          label: "Merge",
          hint: "Combines both accounts",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          traits: ["button"],
        },
      ],
    });
    expect(root.children[0]?.hint).toBe("Combines both accounts");
    expect(formatDescribeTree(root, { source: "ax-service" })).toContain(
      'AXButton "Merge" hint="Combines both accounts"'
    );
  });

  it("carries the hint of an element with no label, value or id", () => {
    const root = adaptAXDescribeToDescribeResult({
      alertVisible: false,
      elements: [
        {
          hint: "Opens the menu",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          traits: [],
        },
      ],
    });
    expect(formatDescribeTree(root, { source: "ax-service" })).toContain(
      'AXGroup hint="Opens the menu"'
    );
  });

  it("prints no hint for a daemon that does not send the field", () => {
    const root = adaptAXDescribeToDescribeResult({
      alertVisible: false,
      elements: [
        {
          label: "Merge",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          traits: ["button"],
        },
      ],
    });
    expect(root.children[0]?.hint).toBeUndefined();
    expect(formatDescribeTree(root, { source: "ax-service" })).not.toContain("hint=");
  });

  it("defaults to AXGroup for empty traits", () => {
    const node = adaptAXElement({
      label: "Container",
      frame: { x: 0.0, y: 0.0, width: 1.0, height: 1.0 },
      traits: [],
    });
    expect(node?.role).toBe("AXGroup");
  });

  it("defaults to AXGroup when traits is undefined", () => {
    const node = adaptAXElement({
      label: "Container",
      frame: { x: 0.0, y: 0.0, width: 1.0, height: 1.0 },
    });
    expect(node?.role).toBe("AXGroup");
  });

  it("clamps frames that extend beyond [0,1]", () => {
    const node = adaptAXElement({
      label: "Overflow",
      frame: { x: -0.1, y: 0.95, width: 1.2, height: 0.2 },
      traits: ["button"],
    });
    expect(node?.frame).toEqual({
      x: 0,
      y: 0.95,
      width: 1,
      height: 0.05,
    });
  });

  it("drops elements with zero-size frames after clamping", () => {
    const node = adaptAXElement({
      label: "Offscreen",
      frame: { x: 1.5, y: 1.5, width: 0.1, height: 0.1 },
      traits: ["button"],
    });
    expect(node).toBeNull();
  });

  it("drops elements without a frame", () => {
    const node = adaptAXElement({
      label: "No frame",
      traits: ["button"],
    });
    expect(node).toBeNull();
  });

  it("preserves label and value", () => {
    const node = adaptAXElement({
      label: "Search",
      value: "query text",
      frame: { x: 0.05, y: 0.1, width: 0.9, height: 0.04 },
      traits: ["searchField"],
    });
    expect(node?.label).toBe("Search");
    expect(node?.value).toBe("query text");
    expect(node?.role).toBe("AXTextField");
  });

  it("produces nodes without a label (label is optional)", () => {
    const node = adaptAXElement({
      frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      traits: ["image"],
    });
    expect(node).not.toBeNull();
    expect(node?.role).toBe("AXImage");
    expect(node?.label).toBeUndefined();
  });

  it("wraps elements in a root AXGroup", () => {
    const response: AXDescribeResponse = {
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "General",
          frame: { x: 0.045, y: 0.337, width: 0.909, height: 0.046 },
          traits: ["button", "staticText"],
        },
        {
          label: "Search",
          frame: { x: 0.045, y: 0.16, width: 0.909, height: 0.038 },
          value: "Search",
        },
      ],
    };

    const root = adaptAXDescribeToDescribeResult(response);
    expect(root.role).toBe("AXGroup");
    expect(root.frame).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(root.children).toHaveLength(2);
    expect(root.children[0]?.label).toBe("General");
    expect(root.children[1]?.label).toBe("Search");
  });

  it("produces an empty root for an empty elements array", () => {
    const response: AXDescribeResponse = {
      alertVisible: false,
      elements: [],
    };

    const root = adaptAXDescribeToDescribeResult(response);
    expect(root.role).toBe("AXGroup");
    expect(root.children).toHaveLength(0);
  });

  it("handles an alertVisible response with dialog elements", () => {
    const response: AXDescribeResponse = {
      alertVisible: true,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "Allow Once",
          frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.05 },
          traits: ["button"],
        },
        {
          label: "Don\u2019t Allow",
          frame: { x: 0.1, y: 0.56, width: 0.8, height: 0.05 },
          traits: ["button"],
        },
      ],
    };

    const root = adaptAXDescribeToDescribeResult(response);
    expect(root.children).toHaveLength(2);
    expect(root.children[0]?.role).toBe("AXButton");
    expect(root.children[0]?.label).toBe("Allow Once");
    expect(root.children[1]?.label).toBe("Don\u2019t Allow");
  });

  it("filters out elements with no visible area", () => {
    const response: AXDescribeResponse = {
      alertVisible: false,
      elements: [
        {
          label: "Visible",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          traits: ["button"],
        },
        {
          label: "Zero width",
          frame: { x: 0.5, y: 0.5, width: 0, height: 0.1 },
          traits: ["button"],
        },
        {
          label: "No frame",
          traits: ["staticText"],
        },
      ],
    };

    const root = adaptAXDescribeToDescribeResult(response);
    expect(root.children).toHaveLength(1);
    expect(root.children[0]?.label).toBe("Visible");
  });

  it("keeps UIKit scroll bar indicators in the DescribeNode tree while omitting them from formatted output", () => {
    const frame = { x: 0.91, y: 0.12, width: 0.08, height: 0.7 };
    const root = adaptAXDescribeToDescribeResult({
      alertVisible: false,
      elements: [
        {
          label: "Vertical scroll bar, 4 pages",
          value: "0%",
          frame,
          traits: ["adjustable"],
        },
        {
          label: "Horizontal scroll bar, 1 page",
          value: "34%",
          frame,
          traits: ["adjustable"],
        },
      ],
    });
    // Preserved in the AST so screens whose only accessible elements are scroll
    // indicators stay non-empty for describeIos / await-ui-element / await-screen-idle.
    expect(root.children).toHaveLength(2);
    const rendered = formatDescribeTree(root, { source: "ax-service" });
    expect(rendered).not.toContain("scroll bar");
  });

  it("preserves real adjustable controls and scroll bars with an explicit identifier in formatted output", () => {
    const frame = { x: 0.1, y: 0.5, width: 0.8, height: 0.05 };
    const root = adaptAXDescribeToDescribeResult({
      alertVisible: false,
      elements: [
        {
          label: "Text Size",
          value: "50%",
          frame,
          traits: ["adjustable"],
        },
        {
          label: "Section index",
          frame,
          traits: ["adjustable"],
        },
        {
          label: "Vertical scroll bar, 2 pages",
          value: "0%",
          identifier: "customScrollBar",
          frame,
          traits: ["adjustable"],
        },
      ],
    });
    const rendered = formatDescribeTree(root, { source: "ax-service" });
    expect(rendered).toContain('AXAdjustable "Text Size"');
    expect(rendered).toContain('AXAdjustable "Section index"');
    expect(rendered).toContain('id="customScrollBar"');
  });

  describe("a switch row whose element spans its label and its switch", () => {
    const reads = switchRows as unknown as Record<string, AXDescribeResponse>;
    const rows = (read: AXDescribeResponse) =>
      adaptAXDescribeToDescribeResult(read).children.filter(
        (n) => n.value === "0" || n.value === "1"
      );
    // Where the switch is drawn, from the tree read of the same screens: 63 pt wide,
    // at the trailing edge in English and at the leading edge in Arabic.
    const drawn = { ltr: [0.7587, 0.9154], rtl: [0.0896, 0.2463] };

    for (const [name, dir] of [
      ["settingsCameraLtr", "ltr"],
      ["settingsCameraRtl", "rtl"],
      ["settingsDisplayLtr", "ltr"],
      ["settingsDisplayRtl", "rtl"],
      ["calendarEventLtr", "ltr"],
      ["calendarEventRtl", "rtl"],
    ] as const) {
      it(`points at the switch and keeps the frame: ${name}`, () => {
        const read = reads[name]!;
        const nodes = rows(read).filter((n) => n.frame.y + n.frame.height < 1);
        expect(nodes.length).toBeGreaterThan(0);
        for (const node of nodes) {
          const raw = read.elements.find(
            (e) => e.identifier === node.identifier && e.value
          )!.frame!;
          for (const k of ["x", "y", "width", "height"] as const) {
            expect(node.frame[k]).toBeCloseTo(raw[k], 9);
          }
          const [from, to] = drawn[dir];
          expect(node.tapPoint!.x).toBeGreaterThan(from!);
          expect(node.tapPoint!.x).toBeLessThan(to!);
          expect(node.tapPoint!.y).toBeCloseTo(raw.y + raw.height / 2, 9);
        }
      });
    }

    it("gives no point to a row that the screen edge cuts", () => {
      const smartInvert = rows(reads.settingsDisplayLtr!).find(
        (n) => n.identifier === "SMART_INVERT"
      )!;
      expect(smartInvert).not.toHaveProperty("tapPoint");
    });

    it("gives a wide custom toggle no point and keeps its frame", () => {
      // Safari: a <div role="switch"> across the page and a labeled checkbox.
      const read = reads.safariAriaSwitch!;
      for (const node of rows(read)) {
        const raw = read.elements.find((e) => e.label === node.label)!.frame!;
        expect(node.frame.width).toBeCloseTo(raw.width, 9);
        expect(node).not.toHaveProperty("tapPoint");
      }
    });

    it("prints the tap point after the frame", () => {
      const root = adaptAXDescribeToDescribeResult(reads.settingsCameraLtr!);
      expect(formatDescribeTree(root, { source: "ax-service" })).toContain(
        'AXButton "Grid" value="0" id="CameraGridSwitch" (0.09,0.746,0.821,0.032) tap=(0.832,0.762)'
      );
    });

    it("finds the switch side of a landscape UI and turns the point with the frame", () => {
      // The English Grid row, as a landscapeRight UI with an 874 pt wide screen reports it
      // in the native space: native (x, y, w, h) = (1 - y - h, x, h, w) of the UI frame.
      const ui = (f: { x: number; y: number; width: number; height: number }) => ({
        x: 1 - f.y - f.height,
        y: f.x,
        width: f.height,
        height: f.width,
      });
      const portrait = reads.settingsCameraLtr!;
      const elements = portrait.elements
        .filter((e) => e.identifier === "CameraGridSwitch")
        .map((e) => ({ ...e, frame: ui(e.frame!) }));
      const root = adaptAXDescribeToDescribeResult({
        ...portrait,
        interfaceOrientation: "landscapeRight",
        elements,
      });
      const node = root.children.find((n) => n.value === "0")!;
      const turned = nativeTreeToUi(node, "landscapeRight");
      const row = elements[0]!.frame;
      // In the UI: the trailing edge less half a switch, at the row's middle.
      expect(turned.tapPoint!.x).toBeCloseTo(row.y + row.height - 31.5 / 874, 9);
      expect(turned.tapPoint!.y).toBeCloseTo(1 - row.x - row.width / 2, 9);
    });
  });
});
