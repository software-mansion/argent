import { describe, it, expect } from "vitest";
import {
  adaptNativeDescribeElementToDescribeNode,
  adaptNativeDescribeToDescribeResult,
  mapNativeTraitsToDescribeRole,
  NATIVE_DESCRIBE_ROLES,
} from "../src/tools/describe/platforms/ios/ios-native-adapter";
import { formatDescribeTree } from "../src/tools/describe/format-tree";
import type { NativeDescribeScreenResult } from "../src/tools/native-devtools/native-describe-contract";

describe("describe native adapter", () => {
  it("maps native traits to public describe roles", () => {
    expect(mapNativeTraitsToDescribeRole(["header"])).toBe("AXHeading");
    expect(mapNativeTraitsToDescribeRole(["button"])).toBe("AXButton");
    // UIKit gives a switch both traits; XCTest calls it a Switch.
    expect(mapNativeTraitsToDescribeRole(["toggleButton"])).toBe("AXSwitch");
    expect(mapNativeTraitsToDescribeRole(["button", "toggleButton"])).toBe("AXSwitch");
    expect(mapNativeTraitsToDescribeRole(["staticText"])).toBe("AXStaticText");
    expect(mapNativeTraitsToDescribeRole(["textEntry"])).toBe("AXTextField");
    expect(mapNativeTraitsToDescribeRole(["searchField", "textEntry"])).toBe("AXTextField");
    expect(mapNativeTraitsToDescribeRole([])).toBe("AXGroup");
  });

  it("lists every role the trait mapping returns", () => {
    // Flows call a selector role outside this list stale on an iOS simulator.
    const traits = [
      "header",
      "toggleButton",
      "button",
      "searchField",
      "textEntry",
      "link",
      "image",
    ];
    const more = ["staticText", "tabBar", "adjustable", "selected", "keyboardKey"];
    const all = [...traits, ...more];
    const seen = new Set<string>();
    for (let mask = 0; mask < 1 << all.length; mask++) {
      seen.add(mapNativeTraitsToDescribeRole(all.filter((_, i) => mask & (1 << i))));
    }
    expect([...seen].sort()).toEqual([...NATIVE_DESCRIBE_ROLES].sort());
  });

  it("converts a native element into a leaf describe node", () => {
    const node = adaptNativeDescribeElementToDescribeNode({
      frame: { x: 16, y: 80, width: 100, height: 44 },
      tapPoint: { x: 66, y: 102 },
      normalizedFrame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      normalizedTapPoint: { x: 0.25, y: 0.25 },
      traits: ["button"],
      label: "Continue",
      identifier: "continue-button",
    });

    expect(node).toEqual({
      role: "AXButton",
      frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      children: [],
      label: "Continue",
      identifier: "continue-button",
      value: undefined,
    });
  });

  it("maps notEnabled to disabled and selected to selected, absent otherwise", () => {
    const element = {
      frame: { x: 16, y: 80, width: 100, height: 44 },
      tapPoint: { x: 66, y: 102 },
      normalizedFrame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      normalizedTapPoint: { x: 0.25, y: 0.25 },
    };
    expect(
      adaptNativeDescribeElementToDescribeNode({ ...element, traits: ["button", "notEnabled"] })
    ).toMatchObject({ disabled: true });
    expect(
      adaptNativeDescribeElementToDescribeNode({ ...element, traits: ["button", "selected"] })
    ).toMatchObject({ selected: true });
    const plain = adaptNativeDescribeElementToDescribeNode({ ...element, traits: ["button"] });
    expect(plain).not.toHaveProperty("disabled");
    expect(plain).not.toHaveProperty("selected");
  });

  it("prints the disabled and selected states on the element's line", () => {
    const root = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [
        {
          frame: { x: 16, y: 80, width: 100, height: 44 },
          tapPoint: { x: 66, y: 102 },
          normalizedFrame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          normalizedTapPoint: { x: 0.25, y: 0.25 },
          traits: ["button", "notEnabled", "selected"],
          label: "Pay",
        },
      ],
    } satisfies NativeDescribeScreenResult);
    expect(formatDescribeTree(root, { source: "native-devtools" })).toContain(
      'AXButton "Pay" [selected,disabled]'
    );
  });

  it("carries the VoiceOver hint onto the element's line, and no hint when there is none", () => {
    const element = {
      frame: { x: 16, y: 80, width: 100, height: 44 },
      tapPoint: { x: 66, y: 102 },
      normalizedFrame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
      normalizedTapPoint: { x: 0.25, y: 0.25 },
      traits: ["button"],
    };
    const root = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [{ ...element, label: "Merge", hint: "Combines both accounts" }],
    } satisfies NativeDescribeScreenResult);
    expect(formatDescribeTree(root, { source: "native-devtools" })).toContain(
      'AXButton "Merge" hint="Combines both accounts"'
    );

    const noHint = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [{ ...element, label: "Merge" }],
    } satisfies NativeDescribeScreenResult);
    expect(formatDescribeTree(noHint, { source: "native-devtools" })).not.toContain("hint=");
  });

  it("carries the hint of an element with no label, value or id", () => {
    const root = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [
        {
          frame: { x: 16, y: 80, width: 100, height: 44 },
          tapPoint: { x: 66, y: 102 },
          normalizedFrame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          normalizedTapPoint: { x: 0.25, y: 0.25 },
          traits: [],
          hint: "Opens the menu",
        },
      ],
    } satisfies NativeDescribeScreenResult);
    expect(formatDescribeTree(root, { source: "native-devtools" })).toContain(
      'AXGroup hint="Opens the menu"'
    );
  });

  it("clamps partially off-screen normalized frames into the public [0,1] contract", () => {
    const node = adaptNativeDescribeElementToDescribeNode({
      frame: { x: -10, y: 800, width: 420, height: 100 },
      tapPoint: { x: 200, y: 850 },
      normalizedFrame: { x: -0.1, y: 0.95, width: 1.2, height: 0.2 },
      normalizedTapPoint: { x: 0.5, y: 1.02 },
      traits: ["button"],
    });

    expect(node?.frame).toEqual({
      x: 0,
      y: 0.95,
      width: 1,
      height: 0.05,
    });
  });

  it("prints the bounds of an element the screen edge cuts", () => {
    const element = {
      frame: { x: 16, y: 780, width: 358, height: 50 },
      tapPoint: { x: 195, y: 805 },
      normalizedTapPoint: { x: 0.5, y: 0.954 },
      traits: ["button"],
    };
    const root = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [
        {
          ...element,
          label: "On screen",
          normalizedFrame: { x: 0.04, y: 0.9, width: 0.92, height: 0.06 },
        },
        {
          ...element,
          label: "Cut",
          normalizedFrame: { x: 0.04, y: 0.96, width: 0.92, height: 0.06 },
        },
      ],
    } satisfies NativeDescribeScreenResult);
    const out = formatDescribeTree(root, { source: "native-devtools" });
    expect(out).toContain('AXButton "On screen" @(0.5,0.93)');
    expect(out).toContain('AXButton "Cut" (0.04,0.96,0.92,0.04)');
  });

  it("drops elements that have no visible normalized area after clamping", () => {
    const node = adaptNativeDescribeElementToDescribeNode({
      frame: { x: 0, y: 0, width: 10, height: 10 },
      tapPoint: { x: 5, y: 5 },
      normalizedFrame: { x: 1.2, y: 1.1, width: 0.2, height: 0.2 },
      normalizedTapPoint: { x: 1.25, y: 1.2 },
      traits: ["button"],
    });

    expect(node).toBeNull();
  });

  it("wraps native elements in the old recursive describe root shape", () => {
    const result = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [
        {
          frame: { x: 16, y: 80, width: 100, height: 44 },
          tapPoint: { x: 66, y: 102 },
          normalizedFrame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          normalizedTapPoint: { x: 0.25, y: 0.25 },
          traits: ["button"],
          label: "Continue",
        },
      ],
    } satisfies NativeDescribeScreenResult);

    expect(result.role).toBe("AXGroup");
    expect(result.frame).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(result.children).toHaveLength(1);
    expect(result.children[0]?.role).toBe("AXButton");
    expect(result.children[0]?.children).toEqual([]);
  });

  it("omits iOS scroll bar indicators when formatting native-devtools trees while keeping real sliders", () => {
    const base = {
      frame: { x: 0, y: 0, width: 10, height: 100 },
      tapPoint: { x: 5, y: 50 },
      normalizedFrame: { x: 0.95, y: 0.1, width: 0.02, height: 0.5 },
      normalizedTapPoint: { x: 0.96, y: 0.35 },
      traits: ["adjustable"],
    };
    const root = adaptNativeDescribeToDescribeResult({
      screenFrame: { x: 0, y: 0, width: 390, height: 844 },
      elements: [
        { ...base, label: "Vertical scroll bar, 4 pages", value: "0%" },
        { ...base, label: "Horizontal scroll bar, 1 page", value: "0%" },
        { ...base, label: "Brightness", value: "50%" },
      ],
    } satisfies NativeDescribeScreenResult);

    // Preserved in DescribeNode.children so empty-tree checks still see a non-empty screen.
    expect(root.children).toHaveLength(3);

    const rendered = formatDescribeTree(root, { source: "native-devtools" });
    expect(rendered).not.toContain("scroll bar");
    expect(rendered).toContain('AXAdjustable "Brightness" value="50%"');
  });
});
