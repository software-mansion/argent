import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

interface TouchCmd {
  type: "Down" | "Up";
  x: number;
  y: number;
}
const sent: TouchCmd[] = [];
vi.mock("../../src/utils/simulator-client", () => ({
  sendCommand: async (_api: unknown, cmd: TouchCmd) => {
    sent.push(cmd);
    return {};
  },
}));

let screen: DescribeTreeData;
vi.mock("../../src/tools/describe/platforms/android", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  describeAndroid: async () => screen,
}));

import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { layoutDescribeTree, layoutNodes } from "../../src/tools/describe/format-tree";
import { createGestureTapTool } from "../../src/tools/gesture-tap";
import { assignElementRefs, resetElementRefs } from "../../src/utils/element-refs";

const UDID = "emulator-5554";
const services = { simulatorServer: {} } as never;
const tool = createGestureTapTool({} as Registry);

function button(label: string, y: number): DescribeNode {
  return {
    role: "Button",
    label,
    clickable: true,
    frame: { x: 0.2, y, width: 0.6, height: 0.1 },
    children: [],
  };
}

function show(...children: DescribeNode[]): DescribeNode[] {
  screen = {
    source: "uiautomator",
    tree: { role: "Screen", frame: { x: 0, y: 0, width: 1, height: 1 }, children },
  };
  return children;
}

async function errorCode(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run;
  } catch (err) {
    return getFailureSignal(err)?.error_code;
  }
  return undefined;
}

beforeEach(() => {
  sent.length = 0;
  resetElementRefs();
});

describe("gesture-tap element targets", () => {
  it("taps a ref where a fresh read shows its element", async () => {
    assignElementRefs(UDID, show(button("Save", 0.1)), "uiautomator");
    show(button("Cancel", 0.1), button("Save", 0.5));

    await tool.execute(services, { udid: UDID, ref: "e1" });

    expect(sent.map((c) => [c.type, c.x, c.y])).toEqual([
      ["Down", 0.5, 0.55],
      ["Up", 0.5, 0.55],
    ]);
  });

  it("fails without a touch when the element of a ref is gone", async () => {
    assignElementRefs(UDID, show(button("Save", 0.1)), "uiautomator");
    show(button("Cancel", 0.1));

    expect(await errorCode(tool.execute(services, { udid: UDID, ref: "e1" }))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
    expect(sent).toEqual([]);
  });

  it("taps the match of a selector, and fails when nothing matches", async () => {
    show(button("Cancel", 0.1), button("Save", 0.3));

    await tool.execute(services, { udid: UDID, selector: { text: "save" } });
    expect(sent[0]).toMatchObject({ type: "Down", x: 0.5, y: 0.35 });

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Delete" } }))
    ).toBe(FAILURE_CODES.ELEMENT_SELECTOR_NO_MATCH);
  });

  it("fails without a touch when several elements match the selector", async () => {
    show(button("Delete", 0.1), button("Delete", 0.3));

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Delete" } }))
    ).toBe(FAILURE_CODES.ELEMENT_SELECTOR_AMBIGUOUS);
    expect(sent).toEqual([]);
  });

  it("refuses a wide switch row with no point on its switch, but taps a clickable one", async () => {
    const row = (clickable: boolean): DescribeNode => ({
      role: "Switch",
      label: "Notify",
      checkable: true,
      clickable,
      frame: { x: 0.05, y: 0.2, width: 0.9, height: 0.05 },
      children: [],
    });
    assignElementRefs(UDID, show(row(false)), "uiautomator");

    expect(await errorCode(tool.execute(services, { udid: UDID, ref: "e1" }))).toBe(
      FAILURE_CODES.ELEMENT_SWITCH_NO_POINT
    );
    expect(sent).toEqual([]);

    show(row(true));
    await tool.execute(services, { udid: UDID, selector: { text: "Notify" } });
    expect(sent[0]).toMatchObject({ type: "Down", x: 0.5, y: 0.225 });
  });

  it("refuses a selector that names the text inside a switch row with no point on its switch", async () => {
    show({
      role: "AXSwitch",
      label: "Notify",
      frame: { x: 0.05, y: 0.2, width: 0.9, height: 0.05 },
      children: [
        {
          role: "AXStaticText",
          label: "Notify",
          frame: { x: 0.08, y: 0.21, width: 0.2, height: 0.03 },
          children: [],
        },
      ],
    });

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Notify" } }))
    ).toBe(FAILURE_CODES.ELEMENT_SWITCH_NO_POINT);
    expect(sent).toEqual([]);
  });

  it("refuses a selector that names one line of a switch row's label, even beside a link", async () => {
    const line = (label: string, y: number): DescribeNode => ({
      role: "AXStaticText",
      label,
      frame: { x: 0.08, y, width: 0.3, height: 0.02 },
      children: [],
    });
    show(
      {
        role: "AXSwitch",
        label: "Dark mode, Use dark colors",
        frame: { x: 0.04, y: 0.321, width: 0.92, height: 0.042 },
        children: [],
      },
      line("Dark mode", 0.322),
      line("Use dark colors", 0.342),
      { ...button("Learn more", 0.322), frame: { x: 0.5, y: 0.322, width: 0.2, height: 0.02 } }
    );

    for (const text of ["Dark mode", "Use dark colors"]) {
      expect(await errorCode(tool.execute(services, { udid: UDID, selector: { text } }))).toBe(
        FAILURE_CODES.ELEMENT_SWITCH_NO_POINT
      );
    }
    expect(sent).toEqual([]);

    await tool.execute(services, { udid: UDID, selector: { text: "Learn more" } });
    expect(sent[0]).toMatchObject({
      type: "Down",
      x: expect.closeTo(0.6),
      y: expect.closeTo(0.332),
    });
  });

  it("taps the switch inside a physical iPhone's toggle row, by ref or by its label's text", async () => {
    const row: DescribeNode = {
      role: "AXAdjustable",
      label: "Dark mode, Use dark colors",
      value: "0",
      frame: { x: 0.043, y: 0.215, width: 0.915, height: 0.045 },
      children: [
        {
          role: "AXStaticText",
          label: "Dark mode",
          frame: { x: 0.043, y: 0.215, width: 0.222, height: 0.025 },
          children: [],
        },
        {
          role: "AXAdjustable",
          value: "0",
          frame: { x: 0.795, y: 0.22, width: 0.168, height: 0.034 },
          children: [],
        },
      ],
    };
    show(row);
    const items = layoutDescribeTree(screen.tree, { source: "xcuitest-runner" });
    assignElementRefs(UDID, layoutNodes(items), "xcuitest-runner");

    await tool.execute(services, { udid: UDID, ref: "e1" });
    await tool.execute(services, { udid: UDID, selector: { text: "Dark mode" } });
    expect(sent.filter((c) => c.type === "Down").map((c) => [c.x, c.y])).toEqual([
      [expect.closeTo(0.879), expect.closeTo(0.237)],
      [expect.closeTo(0.879), expect.closeTo(0.237)],
    ]);
  });

  it("taps a button whose icon and text match the selector", async () => {
    const part = (role: string, x: number): DescribeNode => ({
      role,
      label: "Favorite",
      frame: { x, y: 0.41, width: 0.1, height: 0.03 },
      children: [],
    });
    show(
      {
        role: "AXButton",
        label: "Favorite",
        frame: { x: 0.3, y: 0.4, width: 0.4, height: 0.05 },
        children: [],
      },
      part("AXImage", 0.32),
      part("AXStaticText", 0.45)
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Favorite" } });
    expect(sent[0]).toMatchObject({ type: "Down", x: 0.5, y: expect.closeTo(0.425) });
  });

  it("taps text inside a clickable card whose label differs from it, not the card", async () => {
    const text = (label: string, y: number): DescribeNode => ({
      role: "TextView",
      label,
      frame: { x: 0.1, y, width: 0.4, height: 0.04 },
      children: [],
    });
    show({
      role: "View",
      label: "Order 123 / Cancel order / Track package",
      clickable: true,
      frame: { x: 0, y: 0.1, width: 1, height: 0.4 },
      children: [
        text("Order 123", 0.12),
        button("Cancel order", 0.25),
        text("Track package", 0.42),
      ],
    });

    await tool.execute(services, { udid: UDID, selector: { text: "Track package" } });
    expect(sent[0]).toMatchObject({
      type: "Down",
      x: expect.closeTo(0.3),
      y: expect.closeTo(0.44),
    });
  });

  it("taps a heading inside a focused web view titled like it, not the web view", async () => {
    show({
      role: "WebView",
      label: "Settings",
      focused: true,
      frame: { x: 0, y: 0.1, width: 1, height: 0.9 },
      children: [
        {
          role: "StaticText",
          label: "Settings",
          frame: { x: 0.1, y: 0.15, width: 0.4, height: 0.05 },
          children: [],
        },
      ],
    });

    await tool.execute(services, { udid: UDID, selector: { text: "Settings" } });
    expect(sent[0]).toMatchObject({ x: expect.closeTo(0.3), y: expect.closeTo(0.175) });
  });

  it("taps the one control among matches that also show as text", async () => {
    show(
      {
        role: "TextView",
        label: "Home",
        frame: { x: 0.1, y: 0.02, width: 0.3, height: 0.05 },
        children: [],
      },
      button("Home", 0.9)
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Home" } });
    expect(sent[0]).toMatchObject({ type: "Down", x: 0.5, y: expect.closeTo(0.95) });
  });

  it("refuses an element under the iOS software keyboard, but taps its submit key", async () => {
    const key = (label: string, x: number, y: number, identifier?: string): DescribeNode => ({
      role: identifier ? "AXButton" : "AXGroup",
      label,
      ...(identifier ? { identifier } : {}),
      frame: { x, y, width: 0.095, height: 0.06 },
      children: [],
    });
    const rows = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "Save",
            frame: { x: 0.1, y: 0.7, width: 0.8, height: 0.05 },
            children: [],
          },
          ...rows.flatMap((row, r) =>
            [...row].map((l, c) => key(l, 0.01 + c * 0.098, 0.675 + r * 0.062))
          ),
          key("shift", 0.01, 0.8, "shift"),
          key("space", 0.25, 0.86, "space"),
          key("delete", 0.86, 0.8, "delete"),
          key("Return", 0.76, 0.86, "Return"),
        ],
      },
    };

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Save" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
    expect(sent).toEqual([]);

    await tool.execute(services, { udid: UDID, selector: { identifier: "Return" } });
    expect(sent[0]).toMatchObject({ type: "Down" });
  });

  it("refuses an app button under the keyboard that carries a key's identifier", async () => {
    const key = (label: string, x: number, y: number, identifier?: string): DescribeNode => ({
      role: identifier ? "AXButton" : "AXGroup",
      label,
      ...(identifier ? { identifier } : {}),
      frame: { x, y, width: 0.095, height: 0.06 },
      children: [],
    });
    const rows = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "Continue",
            identifier: "continue",
            frame: { x: 0.1, y: 0.7, width: 0.8, height: 0.05 },
            children: [],
          },
          ...rows.flatMap((row, r) =>
            [...row].map((l, c) => key(l, 0.01 + c * 0.098, 0.675 + r * 0.062))
          ),
          key("shift", 0.01, 0.8, "shift"),
          key("space", 0.25, 0.86, "space"),
          key("delete", 0.86, 0.8, "delete"),
          key("Return", 0.76, 0.86, "Return"),
        ],
      },
    };

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { identifier: "continue" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
    expect(sent).toEqual([]);
  });

  it("refuses an app button that an iOS 27 read lists among the keyboard's keys", async () => {
    const key = (label: string, x: number, y: number, identifier?: string): DescribeNode => ({
      role: identifier ? "AXButton" : "AXGroup",
      label,
      ...(identifier ? { identifier } : {}),
      frame: { x, y, width: 0.098, height: 0.083 },
      children: [],
    });
    const rows = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          ...rows.flatMap((row, r) =>
            [...row].map((l, c) => key(l, 0.01 + c * 0.098, 0.627 + r * 0.082))
          ),
          {
            role: "AXButton",
            label: "Continue",
            identifier: "continue",
            frame: { x: 0.31, y: 0.807, width: 0.199, height: 0.051 },
            children: [],
          },
          key("shift", 0.01, 0.791, "shift"),
          key("space", 0.305, 0.875, "space"),
          key("delete", 0.88, 0.791, "delete"),
          key("Return", 0.78, 0.875, "Return"),
        ],
      },
    };

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Continue" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
    expect(sent).toEqual([]);

    await tool.execute(services, { udid: UDID, selector: { identifier: "Return" } });
    expect(sent[0]).toMatchObject({ type: "Down" });
  });

  it("refuses a button under the iOS number pad, but taps its keys", async () => {
    const key = (label: string, i: number): DescribeNode => ({
      role: "AXButton",
      label,
      frame: {
        x: 0.01 + (i % 3) * 0.33,
        y: 0.7 + Math.floor(i / 3) * 0.07,
        width: 0.32,
        height: 0.065,
      },
      children: [],
    });
    const digits = ["1", "2 ABC", "3 DEF", "4 GHI", "5 JKL", "6 MNO", "7 PQRS", "8 TUV", "9 WXYZ"];
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "Pay now",
            frame: { x: 0.1, y: 0.8, width: 0.8, height: 0.05 },
            children: [],
          },
          ...digits.map(key),
          key("0", 10),
          { ...key("delete", 11), identifier: "delete" },
        ],
      },
    };

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Pay now" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
    expect(sent).toEqual([]);

    await tool.execute(services, { udid: UDID, selector: { text: "5 JKL" } });
    expect(sent[0]).toMatchObject({ type: "Down" });
  });

  it("refuses a button under the phone pad of an iOS 26 simulator", async () => {
    const labels = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "Shift", "0", "Delete"];
    const key = (label: string, i: number): DescribeNode => ({
      role: "AXGroup",
      label,
      frame: {
        x: 0.004 + (i % 3) * 0.331,
        y: 0.675 + Math.floor(i / 3) * 0.062,
        width: 0.331,
        height: 0.062,
      },
      children: [],
    });
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "Pay now",
            frame: { x: 0.391, y: 0.847, width: 0.217, height: 0.039 },
            children: [],
          },
          ...labels.map(key),
        ],
      },
    };

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Pay now" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
    expect(sent).toEqual([]);
  });

  it("refuses a button under the phone pad of a physical iPhone", async () => {
    const labels = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "Shift", "0", "Delete"];
    const key = (label: string, i: number): DescribeNode => ({
      role: "Key",
      label,
      frame: {
        x: 0.012 + (i % 3) * 0.329,
        y: 0.647 + Math.floor(i / 3) * 0.069,
        width: 0.329,
        height: 0.069,
      },
      children: [],
    });
    screen = {
      source: "xcuitest-runner",
      tree: {
        role: "Application",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "Pay now",
            frame: { x: 0.384, y: 0.836, width: 0.233, height: 0.042 },
            children: [],
          },
          {
            role: "Other",
            identifier: "UIKeyboardLayoutStar Preview",
            frame: { x: 0, y: 0.638, width: 1, height: 0.291 },
            children: labels.map(key),
          },
        ],
      },
    };

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Pay now" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
    expect(sent).toEqual([]);
  });

  it("taps a button of an app's own PIN pad", async () => {
    const labels = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "Face ID", "0", "Delete"];
    const key = (label: string, i: number): DescribeNode => ({
      role: "AXButton",
      label,
      frame: {
        x: 0.05 + (i % 3) * 0.3,
        y: 0.55 + Math.floor(i / 3) * 0.1,
        width: 0.28,
        height: 0.08,
      },
      children: [],
    });
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: labels.map(key),
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Face ID" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.89) });
  });

  it("taps a tab whose label says more than a heading with the selector's text", async () => {
    show(
      {
        role: "Heading",
        label: "Search",
        frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
        children: [],
      },
      {
        ...button("Search, tab, 2 of 3", 0.9),
        frame: { x: 0.33, y: 0.9, width: 0.33, height: 0.1 },
      }
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Search" } });
    expect(sent[0]).toMatchObject({
      type: "Down",
      x: expect.closeTo(0.495),
      y: expect.closeTo(0.95),
    });
  });

  it("taps the result that shows a search field's text, not the field", async () => {
    screen = {
      source: "cdp-dom",
      tree: {
        role: "RootWebArea",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "input",
            label: "Search cities",
            value: "Paris",
            focused: true,
            frame: { x: 0.1, y: 0.05, width: 0.8, height: 0.05 },
            children: [],
          },
          {
            role: "button",
            value: "Paris, France",
            clickable: true,
            frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Paris" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.225) });
  });

  it("taps an iOS field by the placeholder it shows as its value", async () => {
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXTextField",
            value: "Email",
            frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Email" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.325) });
  });

  it("taps an iOS field by its placeholder over text that only contains it", async () => {
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXTextField",
            value: "Search",
            frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
            children: [],
          },
          {
            role: "AXStaticText",
            label: "Recent searches",
            frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Search" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.125) });
  });

  it("taps an Android result over a field without focus that holds its text", async () => {
    screen = {
      source: "uiautomator",
      tree: {
        role: "Screen",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "TextField",
            value: "Paris",
            clickable: true,
            frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
            children: [],
          },
          {
            role: "StaticText",
            label: "Paris, France",
            clickable: true,
            frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Paris" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.425) });
  });

  it("taps an iOS result over a field that kept the same text after a submit", async () => {
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXSearchField",
            value: "Paris",
            frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
            children: [],
          },
          {
            role: "AXButton",
            label: "Paris",
            frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Paris" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.425) });
  });

  it("keeps to the selector's role when a field shows its text as a placeholder", async () => {
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXTextField",
            value: "Search",
            frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
            children: [],
          },
          {
            role: "AXButton",
            label: "Search results",
            frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Search", role: "Button" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.425) });
  });

  it("taps an iOS search result that shows the text a field holds", async () => {
    screen = {
      source: "ax-service",
      tree: {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXTextField",
            value: "Paris",
            focused: true,
            frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
            children: [],
          },
          {
            role: "AXStaticText",
            label: "Paris",
            frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Paris" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.425) });
  });

  it("taps the text that matches, not a control elsewhere whose label only contains it", async () => {
    screen = {
      source: "cdp-dom",
      tree: {
        role: "RootWebArea",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "columnheader",
            label: "Price",
            frame: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 },
            children: [],
          },
          {
            role: "button",
            label: "Price alerts",
            clickable: true,
            frame: { x: 0.6, y: 0.8, width: 0.3, height: 0.05 },
            children: [],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Price" } });
    expect(sent[0]).toMatchObject({ type: "Down", y: expect.closeTo(0.225) });
  });

  it("taps a link through the button that fills it", async () => {
    screen = {
      source: "cdp-dom",
      tree: {
        role: "RootWebArea",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "link",
            label: "Docs",
            clickable: true,
            frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
            children: [
              {
                role: "button",
                label: "Open",
                clickable: true,
                frame: { x: 0.102, y: 0.202, width: 0.296, height: 0.046 },
                children: [],
              },
            ],
          },
        ],
      },
    };

    await tool.execute(services, { udid: UDID, selector: { text: "Docs" } });
    expect(sent[0]).toMatchObject({
      type: "Down",
      x: expect.closeTo(0.25),
      y: expect.closeTo(0.225),
    });
  });

  it("takes exactly one target", async () => {
    show(button("Save", 0.1));

    expect(await errorCode(tool.execute(services, { udid: UDID, x: 0.5, y: 0.5, ref: "e1" }))).toBe(
      FAILURE_CODES.TOOL_INPUT_INVALID
    );
    expect(await errorCode(tool.execute(services, { udid: UDID, x: 0.5 }))).toBe(
      FAILURE_CODES.TOOL_INPUT_INVALID
    );
    expect(await errorCode(tool.execute(services, { udid: UDID }))).toBe(
      FAILURE_CODES.TOOL_INPUT_INVALID
    );
    expect(sent).toEqual([]);
  });
});
