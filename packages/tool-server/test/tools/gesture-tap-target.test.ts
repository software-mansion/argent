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
    assignElementRefs(UDID, show(row), "xcuitest-runner");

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

  it("taps the part of an element that a view drawn over it leaves free", async () => {
    const row: DescribeNode = {
      role: "LinearLayout",
      label: "Display",
      clickable: true,
      frame: { x: 0.026, y: 0.929, width: 0.948, height: 0.068 },
      children: [],
    };
    const searchBar: DescribeNode = {
      role: "LinearLayout",
      label: "Search",
      clickable: true,
      frame: { x: 0.182, y: 0.908, width: 0.635, height: 0.062 },
      children: [],
    };
    assignElementRefs(UDID, show(row, searchBar), "uiautomator");

    await tool.execute(services, { udid: UDID, ref: "e1" });
    expect(sent[0]).toMatchObject({
      type: "Down",
      x: expect.closeTo(0.5),
      y: expect.closeTo(0.9835),
    });

    sent.length = 0;
    show(row, { ...searchBar, frame: { x: 0, y: 0.9, width: 1, height: 0.1 } });
    expect(await errorCode(tool.execute(services, { udid: UDID, ref: "e1" }))).toBe(
      FAILURE_CODES.ELEMENT_COVERED
    );
    expect(sent).toEqual([]);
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
