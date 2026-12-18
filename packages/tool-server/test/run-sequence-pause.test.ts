import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import type { DescribeTreeData } from "../src/tools/describe/contract";

const pauses = vi.fn<(ms: number) => void>();

vi.mock("../src/utils/timing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/timing")>();
  return {
    ...actual,
    sleepOrAbort: async (ms: number) => {
      pauses(ms);
      return true;
    },
  };
});

const stillScreen: DescribeTreeData = {
  source: "ax-service",
  tree: {
    role: "Application",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [
      {
        role: "Button",
        label: "Done",
        frame: { x: 0, y: 0.9, width: 1, height: 0.1 },
        children: [],
      },
    ],
  },
};

const readTree = vi.fn(async () => stillScreen);

vi.mock("../src/tools/describe/platforms/ios", () => ({ describeIos: () => readTree() }));

import { createRunSequenceTool } from "../src/tools/run-sequence";
import { DEFAULT_INTER_STEP_DELAY_MS } from "../src/utils/timing";

const IOS_SIMULATOR = "11111111-1111-1111-1111-111111111111";

const registry = {
  getTool: vi.fn(() => undefined),
  invokeTool: vi.fn(async () => ({ success: true })),
} as unknown as Registry;

const type = { tool: "keyboard", args: { text: "hi" } };
const swipe = { tool: "gesture-swipe", args: { fromX: 0.5 } };
const tap = { tool: "gesture-tap", args: { x: 0.5, y: 0.9 } };
const tapElsewhere = { tool: "gesture-tap", args: { x: 0.5, y: 0.5 } };

async function run(steps: object[], settle?: boolean): Promise<void> {
  const tool = createRunSequenceTool(registry);
  await tool.execute({}, {
    udid: IOS_SIMULATOR,
    steps,
    ...(settle === undefined ? {} : { settle }),
  } as never);
}

beforeEach(() => {
  pauses.mockReset();
  readTree.mockImplementation(async () => stillScreen);
});

describe("run-sequence default pause", () => {
  it("does not pause after a keyboard step or the last step", async () => {
    await run([type, type, swipe], false);

    expect(pauses).not.toHaveBeenCalled();
  });

  it("pauses after a step with no settle that is not typing", async () => {
    await run([swipe, type], false);

    expect(pauses.mock.calls).toEqual([[DEFAULT_INTER_STEP_DELAY_MS]]);
  });

  it("does not pause after a step that settled", async () => {
    await run([tap, tapElsewhere]);

    expect(pauses.mock.calls.map(([ms]) => ms)).not.toContain(DEFAULT_INTER_STEP_DELAY_MS);
  });

  it("keeps the default pause when the settle cannot read the tree", async () => {
    readTree.mockRejectedValue(new Error("helper unavailable"));

    await run([tap, type]);

    expect(pauses.mock.calls).toEqual([[DEFAULT_INTER_STEP_DELAY_MS]]);
  });

  it("keeps an explicit delayMs", async () => {
    await run([{ ...type, delayMs: 250 }, swipe], false);

    expect(pauses.mock.calls).toEqual([[250]]);
  });
});
