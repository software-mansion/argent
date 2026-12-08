import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../src/tools/describe/contract";

// Step lines recorded on a Mac app: the runner's capability gate, the macos-apps
// flag, and the taps it runs. The runner's tree is served directly.
let currentTreeData: () => DescribeTreeData;
vi.mock("../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => currentTreeData()),
}));

import { createFlowAddStepTool, directiveCommandHint } from "../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../src/tools/flows/flow-start-recording";
import { __resetRecordingsForTesting, parseFlow } from "../src/tools/flows/flow-utils";
import { nativeFindViewsTool } from "../src/tools/native-devtools/native-find-views";
import { nativeFullHierarchyTool } from "../src/tools/native-devtools/native-full-hierarchy";
import { nativeViewAtPointTool } from "../src/tools/native-devtools/native-view-at-point";
import { nativeUserInteractableViewAtPointTool } from "../src/tools/native-devtools/native-user-interactable-view-at-point";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { useAutoAdvancingClock } from "./helpers/auto-clock";

useAutoAdvancingClock();

const macosApps = useMacosAppsFlag();

const MAC = "macos-app-com.argent.probe";
const BUNDLE = "com.argent.probe";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXGroup", children: [], ...partial };
}

function serve(children: DescribeNode[], source: DescribeTreeData["source"]): void {
  currentTreeData = () => ({ tree: n({ role: "Screen", frame: FULL, children }), source });
}

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "gesture-tap") return { tapped: true };
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn((id: string) => ({
      inputSchema: { properties: { udid: {} } },
      // Not on a Mac, as gesture-swipe declares.
      ...(id === "gesture-swipe" ? { capability: { apple: { simulator: true } } } : {}),
    })),
  } as unknown as Registry;
}

async function start(name: string, executionPrerequisite = "on the form"): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    { udid: MAC, name, project_root: tmpDir, executionPrerequisite }
  );
}

async function stepLine(name: string, step: string, reg = registry()) {
  return createFlowAddStepTool(reg).execute({}, { name, project_root: tmpDir, step, udid: MAC });
}

async function recordedSteps(name: string) {
  const yaml = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${name}.yaml`), "utf8");
  return parseFlow(yaml).steps;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "macos-flows-recording-"));
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("a tool a Mac app does not support, sent as a step line", () => {
  it("is refused with the tool's capability message before it runs, and not recorded", async () => {
    serve([], "macos-devtools");
    await start("swipe");
    const reg = registry();

    const result = await stepLine(
      "swipe",
      "{ tool: gesture-swipe, args: { fromX: 0.5, fromY: 0.7, toX: 0.5, toY: 0.3 } }",
      reg
    );

    expect(result.message).toMatch(
      /^Not recorded: .*a Mac app takes mouse input: use gesture-drag/
    );
    expect(result.message).toContain("The e2e test file did not change.");
    expect(result.recorded).toBeUndefined();
    // Only the runner's failure screenshot reaches the device.
    expect(vi.mocked(reg.invokeTool).mock.calls.map(([id]) => id)).toEqual(["screenshot"]);
    expect(await recordedSteps("swipe")).toEqual([]);
  });

  describe("on a Mac Catalyst app", () => {
    beforeEach(async () => {
      // As boot-device records a Mac Catalyst app in ~/.argent/macos-apps.json.
      const file = path.join(os.homedir(), ".argent", "macos-apps.json");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify([{ bundleId: BUNDLE, catalyst: true }]));
    });

    it.each([
      nativeFindViewsTool,
      nativeFullHierarchyTool,
      nativeViewAtPointTool,
      nativeUserInteractableViewAtPointTool,
    ])("refuses $id before it runs", async (tool) => {
      serve([], "macos-devtools");
      await start("native");
      // The tool's own capability, which leaves out Mac Catalyst apps.
      const reg = {
        ...registry(),
        getTool: vi.fn(() => ({
          inputSchema: { properties: { udid: {} } },
          capability: tool.capability,
        })),
      } as unknown as Registry;

      const result = await stepLine(
        "native",
        `{ tool: ${tool.id}, args: { bundleId: ${BUNDLE} } }`,
        reg
      );

      expect(result.message).toContain(
        `Tool '${tool.id}' is not supported on macos catalyst (a Mac Catalyst app's UIKit views ` +
          "are not in its AppKit view tree: use describe"
      );
      expect(result.message).toContain("The e2e test file did not change.");
      expect(result.recorded).toBeUndefined();
      expect(vi.mocked(reg.invokeTool).mock.calls.map(([id]) => id)).toEqual(["screenshot"]);
      expect(await recordedSteps("native")).toEqual([]);
    });
  });
});

describe("a step line run on a Mac app", () => {
  const CHECK = n({
    role: "AXCheckBox",
    label: "Agree",
    identifier: "appkit.button",
    frame: { x: 0.2, y: 0.4, width: 0.2, height: 0.1 },
  });

  it("taps the element by its id and names it in the answer", async () => {
    serve([CHECK], "macos-devtools");
    await start("line");
    const reg = registry();

    const result = await stepLine("line", "tap: { id: appkit.button }", reg);

    expect(result.message).toBe("Recorded step 1.");
    expect(result.resolved).toEqual([
      { selector: 'id="appkit.button"', matched: expect.stringMatching(/^AXCheckBox "Agree"/) },
    ]);
    expect(reg.invokeTool).toHaveBeenCalledWith(
      "gesture-tap",
      expect.objectContaining({ udid: MAC, x: expect.closeTo(0.3, 9), y: expect.closeTo(0.45, 9) })
    );
    expect(await recordedSteps("line")).toEqual([
      { kind: "tap", selector: { identifier: "appkit.button" } },
    ]);
  });

  it("keeps the right button", async () => {
    serve([CHECK], "macos-devtools");
    await start("right");
    const reg = registry();

    await stepLine("right", "tap: { on: { id: appkit.button }, button: right }", reg);

    expect(reg.invokeTool).toHaveBeenCalledWith(
      "gesture-tap",
      expect.objectContaining({ button: "right" })
    );
    expect(await recordedSteps("right")).toEqual([
      { kind: "tap", selector: { identifier: "appkit.button" }, button: "right" },
    ]);
  });

  it("refuses a Mac app while the macos-apps flag is off, and runs nothing", async () => {
    serve([CHECK], "macos-devtools");
    await start("off");
    macosApps.off();
    const reg = registry();

    await expect(stepLine("off", "tap: { id: appkit.button }", reg)).rejects.toThrow(
      "the macos-apps flag is off"
    );
    expect(reg.invokeTool).not.toHaveBeenCalled();
    expect(await recordedSteps("off")).toEqual([]);
  });
});

it("names macOS beside chromium in the directive hints for the pointer tools", () => {
  expect(directiveCommandHint("swipe")).toContain("`gesture-drag` on chromium and macOS");
  expect(directiveCommandHint("scroll-to")).toContain("`gesture-scroll` on chromium and macOS");
});
