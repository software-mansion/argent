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
    assignElementRefs(UDID, show(button("Save", 0.1)));
    show(button("Cancel", 0.1), button("Save", 0.5));

    await tool.execute(services, { udid: UDID, ref: "e1" });

    expect(sent.map((c) => [c.type, c.x, c.y])).toEqual([
      ["Down", 0.5, 0.55],
      ["Up", 0.5, 0.55],
    ]);
  });

  it("fails without a touch when the element of a ref is gone", async () => {
    assignElementRefs(UDID, show(button("Save", 0.1)));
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
