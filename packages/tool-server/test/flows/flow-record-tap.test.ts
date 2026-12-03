import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// The recorder must read the SAME tree source the runner resolves selectors
// against at replay (fetchFlowTree), not the trimmed agent-facing describe
// tree — mock it directly so each test controls exactly what capture sees.
let currentTreeData: () => DescribeTreeData;
vi.mock("../../src/tools/flows/flow-tree", async (orig) => ({
  ...(await orig<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => currentTreeData()),
}));

import { fetchFlowTree } from "../../src/tools/flows/flow-tree";
import type { AXTreeNode } from "../../src/blueprints/ax-service";
import { adaptAxTree } from "../../src/tools/ui-tree/ios";
import { adaptIosUiTreeForFlows } from "../../src/tools/flows/flow-ios-tree";
import { selectorToFrame, stampKeyboardCovers, type Selector } from "../../src/utils/ui-tree-match";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { summarizeStep } from "../../src/tools/flows/flow-step-definitions";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import {
  __resetRecordingsForTesting,
  parseFlow,
  serializeFlow,
} from "../../src/tools/flows/flow-utils";

const DEVICE = "00000000-0000-0000-0000-0000000000AB"; // iOS UDID shape
const ANDROID = "emulator-5554";
// The real wrapped shape the Android tree source raises: the registry's service
// tag inside the tree source's own prefix, around the reason the author needs.
const HELPER_UNAVAILABLE =
  "the argent android helper is unavailable: [AndroidDevtools:emulator-5554] the argent android " +
  "helper could not start on emulator-5554 even after reinstalling it: am instrument exited " +
  "before becoming ready: INSTRUMENTATION_STATUS: Error=Unable to find instrumentation info for: " +
  "ComponentInfo{com.argent.androiddevtools/.SnapshotInstrumentation}";
const FLOW = "rec";
const PREREQ = "App on home screen";

let tmpDir: string;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

function screen(children: DescribeNode[]): DescribeNode {
  return n({ role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children });
}

// Every tree source stamps the keyboard's covers, as the real ones do.
function setTree(children: DescribeNode[], source: DescribeTreeData["source"] = "ax-service") {
  currentTreeData = () => {
    const tree = screen(children);
    stampKeyboardCovers(tree);
    return { tree, source };
  };
}

function mockRegistry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "gesture-tap") return { tapped: true };
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function recordTapOn(udid: string, point: { x: number; y: number }) {
  const tool = createFlowAddStepTool(mockRegistry());
  return tool.execute(
    {},
    {
      name: FLOW,
      project_root: tmpDir,
      command: "gesture-tap",
      args: JSON.stringify({ udid, ...point }),
    }
  );
}

async function recordTap(point: { x: number; y: number }) {
  return recordTapOn(DEVICE, point);
}

async function recordedSteps() {
  const content = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${FLOW}.yaml`), "utf8");
  return parseFlow(content).steps;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-record-tap-"));
  __resetRecordingsForTesting();
  await flowStartRecordingTool.execute(
    {},
    { name: FLOW, project_root: tmpDir, executionPrerequisite: PREREQ }
  );
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// The tree source needs the launched bundle id to measure and explain a read it
// could not take; without one it raises auto-targeting's stock "Launch or
// restart the app first". The recorder is where that lands hardest: it relaunches
// the app AFTER this tool-server bound its listener, so the first tap reads
// during the connect window — the states whose measured message says NOT to
// restart the app. The runner threads the id from its `launch:` step; here the
// equivalent is the `launch` the recorder just captured.
describe("flow-add-step tap capture targets the recorded launch", () => {
  const BUNDLE = "com.example.app";
  // A leading `launch` and an executionPrerequisite are mutually exclusive, so
  // this block records into a standalone flow of its own rather than the fragment the
  // outer setup opens.
  const E2E_FLOW = "rec-e2e";

  beforeEach(async () => {
    await flowStartRecordingTool.execute(
      {},
      { name: E2E_FLOW, project_root: tmpDir, executionPrerequisite: "" }
    );
  });

  function registryWithRestart(): Registry {
    return {
      invokeTool: vi.fn(async (id: string) => {
        if (id === "gesture-tap") return { tapped: true };
        if (id === "restart-app") return { restarted: true };
        throw new Error(`Tool "${id}" not found`);
      }),
      getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    } as unknown as Registry;
  }

  async function recordRestart(): Promise<void> {
    await createFlowAddStepTool(registryWithRestart()).execute(
      {},
      {
        name: E2E_FLOW,
        project_root: tmpDir,
        command: "restart-app",
        args: JSON.stringify({ udid: DEVICE, bundleId: BUNDLE }),
      }
    );
  }

  it("passes the recorded launch's app to the tree read", async () => {
    setTree([]);
    await recordRestart();
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowAddStepTool(registryWithRestart()).execute(
      {},
      {
        name: E2E_FLOW,
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: DEVICE, x: 0.5, y: 0.5 }),
      }
    );

    expect(vi.mocked(fetchFlowTree).mock.calls[0]![2]).toEqual({ bundleId: BUNDLE, pinned: false });
  });

  it("waits for the relaunched app before reading the tree for the tap after the launch", async () => {
    // On a hosted simulator `restart-app` returns while the accessibility tree
    // still lists no app, so a tap sent at once read an empty tree and kept
    // coordinates, and the tap itself landed on no app.
    const order: string[] = [];
    let axReads = 0;
    const registry = {
      invokeTool: vi.fn(async (id: string) => {
        order.push(id);
        if (id === "gesture-tap") return { tapped: true };
        if (id === "restart-app") return { restarted: true };
        throw new Error(`Tool "${id}" not found`);
      }),
      getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
      resolveService: vi.fn(async () => ({
        degraded: false,
        tree: async () => {
          axReads += 1;
          order.push(`ax-read-${axReads}`);
          const up = axReads >= 2;
          return {
            alertVisible: false,
            nodes: up ? [{ index: 0, label: "App", bundleId: BUNDLE }] : [],
            truncated: false,
            ...(up ? { foregroundApp: BUNDLE } : {}),
            interfaceOrientation: "portrait",
            treeVersion: 3,
          };
        },
      })),
    } as unknown as Registry;
    await createFlowAddStepTool(registry).execute(
      {},
      {
        name: E2E_FLOW,
        project_root: tmpDir,
        command: "restart-app",
        args: JSON.stringify({ udid: DEVICE, bundleId: BUNDLE }),
      }
    );
    const bump = n({ label: "Bump", frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.08 } });
    let flowReads = 0;
    currentTreeData = () => {
      flowReads += 1;
      if (flowReads === 1) throw new Error("the accessibility tree is empty");
      return { tree: screen([bump]), source: "ax-service" };
    };

    const result = await createFlowAddStepTool(registry).execute(
      {},
      {
        name: E2E_FLOW,
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: DEVICE, x: 0.5, y: 0.24 }),
      }
    );

    expect(result.message).not.toContain("—");
    const yaml = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${E2E_FLOW}.yaml`), "utf8");
    expect(parseFlow(yaml).steps[1]).toEqual({
      kind: "tap",
      selector: { text: "Bump" },
    });
    expect(order).toEqual(["restart-app", "ax-read-1", "ax-read-2", "gesture-tap"]);
  });

  it("passes a shutdown tap the app a shutdown launch started", async () => {
    setTree([]);
    await recordRestart();
    const add = (command: string, args: object) =>
      createFlowAddStepTool(registryWithRestart()).execute(
        {},
        {
          name: E2E_FLOW,
          project_root: tmpDir,
          command,
          args: JSON.stringify(args),
          shutdown: true,
        }
      );
    await add("restart-app", { udid: DEVICE, bundleId: "com.example.cleanup" });
    vi.mocked(fetchFlowTree).mockClear();

    await add("gesture-tap", { udid: DEVICE, x: 0.5, y: 0.5 });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]![2]).toMatchObject({
      bundleId: "com.example.cleanup",
    });
  });

  it("drops a shutdown wait verdict when a passing wait takes its number after a hand edit", async () => {
    setTree([
      n({ role: "AXStaticText", label: "Bye", frame: { x: 0.2, y: 0.2, width: 0.3, height: 0.1 } }),
    ]);
    let pass = false;
    const registry = {
      invokeTool: vi.fn(async () =>
        pass
          ? { success: true, elapsed: 10 }
          : { success: false, elapsed: 1500, note: "no element matched" }
      ),
      getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    } as unknown as Registry;
    const wait = () =>
      createFlowAddStepTool(registry).execute(
        {},
        {
          name: E2E_FLOW,
          project_root: tmpDir,
          command: "await-ui-element",
          args: JSON.stringify({ udid: DEVICE, condition: "visible", selector: { text: "Bye" } }),
          shutdown: true,
        }
      );
    await wait();
    const file = path.join(tmpDir, ".argent", "e2e", `${E2E_FLOW}.yaml`);
    const flow = parseFlow(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, serializeFlow({ ...flow, shutdown: undefined }));
    pass = true;
    expect((await wait()).message).not.toMatch(/warning|never held/i);

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: E2E_FLOW, project_root: tmpDir }
    );

    expect(finished.summary.some((line) => line.includes("warning:"))).toBe(false);
    expect(finished.message).toMatch(/1 warning raised during this recording is NOT in `summary`/);
  });

  it("passes nothing when the recording has captured no launch", async () => {
    setTree([]);
    vi.mocked(fetchFlowTree).mockClear();

    await recordTap({ x: 0.5, y: 0.5 });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]![2]).toBeUndefined();
  });
});

describe("flow-add-step tap selector capture", () => {
  it("captures an identifier selector from the flow tree", async () => {
    setTree([
      n({
        identifier: "add-to-cart",
        label: "Add to cart",
        frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 },
      }),
    ]);

    const result = await recordTap({ x: 0.5, y: 0.52 });

    expect(result.message).not.toContain("—");
    expect(await recordedSteps()).toEqual([
      { kind: "tap", selector: { identifier: "add-to-cart" } },
    ]);
  });

  it("reports the captured selector in the `recorded` line, in the file's spelling", async () => {
    // The coordinates the caller passed are NOT what gets stored, and the
    // recorder no longer returns the YAML per step — so `recorded` is the only
    // thing telling the author their tap became a portable selector. It must
    // also use the FILE's spelling: capture produces `identifier`, which
    // selectorToYaml maps to `id` on the way to disk, so a line quoting
    // `identifier` would not match the YAML the author goes on to hand-edit.
    setTree([
      n({
        identifier: "add-to-cart",
        label: "Add to cart",
        frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 },
      }),
    ]);

    const result = await recordTap({ x: 0.5, y: 0.52 });

    expect(result.recorded).toBe('1. tap: {"id":"add-to-cart"}');
    expect(result.recorded).toBe(summarizeStep((await recordedSteps())[0], 1));
    expect(result.stepCount).toBe(1);
  });

  it("reports the coordinate fallback in the `recorded` line", async () => {
    // The other half of the same signal: when no stable selector is derivable
    // the step stays a coordinate tap, and `recorded` has to say so — that is
    // how the author knows the brittle form was kept, alongside the warning.
    setTree([]);

    const result = await recordTap({ x: 0.5, y: 0.52 });

    expect(result.recorded).toBe("1. tap: (0.5, 0.52)");
    expect(result.recorded).toBe(summarizeStep((await recordedSteps())[0], 1));
  });

  it("captures a strict text selector when the node has no identifier", async () => {
    setTree([n({ label: "Add to cart", frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 } })]);

    await recordTap({ x: 0.5, y: 0.52 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Add to cart" } }]);
  });

  it("records a text selector for a labelled control that also exposes a value", async () => {
    // The label+value join ("Volume 50%") exists on no single node — matchNode
    // compares a text selector against label and value individually — so the
    // derived selector must use the label alone instead of degrading to
    // coordinates.
    setTree([
      n({ label: "Volume", value: "50%", frame: { x: 0.2, y: 0.4, width: 0.6, height: 0.08 } }),
    ]);

    const result = await recordTap({ x: 0.5, y: 0.44 });

    expect(result.message).not.toContain("—");
    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Volume" } }]);
  });

  // The simulator tree as the runner reads it: the real adapters over a raw
  // accessibility tree, so the text a field holds is marked as the adapter marks it.
  function setSimulatorFields(...fields: Array<Partial<AXTreeNode>>) {
    const nodes: AXTreeNode[] = [
      { index: 0, label: "App", bundleId: "com.example.app" },
      { index: 1, parentIndex: 0, elementType: 26, frame: { x: 0, y: 0, width: 1, height: 1 } },
      ...fields.map((field, i) => ({
        index: i + 2,
        parentIndex: 1,
        traits: ["textEntry"],
        elementType: 49,
        frame: { x: 0.1, y: 0.125 + i * 0.125, width: 0.8, height: 0.055 },
        ...field,
      })),
    ];
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree({
        alertVisible: false,
        nodes,
        truncated: false,
        foregroundApp: "com.example.app",
        interfaceOrientation: "portrait",
        treeVersion: 3,
      })
    );
    currentTreeData = () => ({ tree, source: "ax-service" });
  }

  it("does not record the text an iOS simulator text field holds as its selector", async () => {
    // What a field holds is what a step typed into it: no name for the field,
    // and the value of a `{{secret:…}}` placeholder when the step typed one.
    setSimulatorFields({ value: "tok-REVIEW-4242" });

    const result = await recordTap({ x: 0.5, y: 0.15 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { role: "AXTextField" } }]);
    expect(JSON.stringify(result)).not.toContain("tok-REVIEW-4242");
    const yaml = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${FLOW}.yaml`), "utf8");
    expect(yaml).not.toContain("tok-REVIEW-4242");
  });

  it("still records the text a text field holds on a tree that is not the simulator's", async () => {
    // The same node from the runner of a physical iPhone or from a Mac app:
    // only the simulator tree gained this text, so only there is it left out.
    const filled = n({
      role: "AXTextField",
      value: "linda",
      frame: { x: 0.1, y: 0.125, width: 0.8, height: 0.055 },
    });
    for (const source of ["xcuitest-runner", "macos-devtools"] as const) {
      setTree([filled], source);
      await recordTap({ x: 0.5, y: 0.15 });
    }

    const tap = { kind: "tap", selector: { text: "linda" } };
    expect(await recordedSteps()).toEqual([tap, tap]);
  });

  it("records an iOS simulator text field that holds text by its label", async () => {
    setSimulatorFields({ label: "Token", value: "tok-REVIEW-4242" });

    await recordTap({ x: 0.5, y: 0.15 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Token" } }]);
  });

  it("keeps coordinates when only the text in them tells two simulator text fields apart", async () => {
    setSimulatorFields({ value: "first" }, { value: "second" });

    const result = await recordTap({ x: 0.5, y: 0.28 });

    // The role matches both fields, and no scope names one: a field's text is
    // no anchor either.
    expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.5, y: 0.28 }]);
    expect(result.message).toContain("also matches other elements on this screen");
    expect(JSON.stringify(result)).not.toContain("second");
  });

  it("carries a recorded clickCount into the tap step's times", async () => {
    // A recorded double-tap must not silently replay as a single tap.
    setTree([n({ label: "Photo", frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 } })]);

    const tool = createFlowAddStepTool(mockRegistry());
    await tool.execute(
      {},
      {
        name: FLOW,
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: DEVICE, x: 0.5, y: 0.52, clickCount: 2 }),
      }
    );

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Photo" }, times: 2 }]);
  });

  it("keeps coordinates when nothing on screen singles out a repeated label", async () => {
    // Two "Add" labels in two rows, with no container or unique neighbour to
    // scope by: replay could land on either, so coordinates are kept.
    setTree([
      n({ label: "Add", frame: { x: 0.1, y: 0.1, width: 0.1, height: 0.03 } }),
      n({ label: "Add", frame: { x: 0.1, y: 0.5, width: 0.3, height: 0.05 } }),
    ]);

    const result = await recordTap({ x: 0.2, y: 0.52 });

    expect(result.message).toContain(
      'selector text="Add" also matches other elements on this screen and no ' +
        "`within`/`next` scope singles out the tapped one; kept coordinates (brittle)"
    );
    expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.2, y: 0.52 }]);
  });

  it("scopes a repeated label within the row that holds it", async () => {
    setTree([
      n({ identifier: "row-1", frame: { x: 0, y: 0.1, width: 1, height: 0.1 } }),
      n({ role: "AXButton", label: "Add", frame: { x: 0.7, y: 0.12, width: 0.2, height: 0.05 } }),
      n({ identifier: "row-2", frame: { x: 0, y: 0.3, width: 1, height: 0.1 } }),
      n({ role: "AXButton", label: "Add", frame: { x: 0.7, y: 0.32, width: 0.2, height: 0.05 } }),
    ]);

    const result = await recordTap({ x: 0.8, y: 0.34 });

    expect(result.message).not.toContain("—");
    expect(await recordedSteps()).toEqual([
      { kind: "tap", selector: { text: "Add", within: { identifier: "row-2" } } },
    ]);
  });

  it("anchors a repeated label next to the nearest unique element before it", async () => {
    setTree([
      n({ label: "Wi-Fi", frame: { x: 0.05, y: 0.12, width: 0.3, height: 0.05 } }),
      n({ role: "AXButton", label: "On", frame: { x: 0.8, y: 0.12, width: 0.15, height: 0.05 } }),
      n({ label: "Bluetooth", frame: { x: 0.05, y: 0.22, width: 0.3, height: 0.05 } }),
      n({ role: "AXButton", label: "On", frame: { x: 0.8, y: 0.22, width: 0.15, height: 0.05 } }),
    ]);

    const result = await recordTap({ x: 0.85, y: 0.24 });

    expect(result.message).not.toContain("—");
    expect(await recordedSteps()).toEqual([
      { kind: "tap", selector: { text: "On", next: { text: "Bluetooth" } } },
    ]);
  });

  it("records a Settings switch by role within its row, and replays it after the flip", async () => {
    // Settings > General > Keyboards on iOS 27, as the accessibility service
    // serves it. The switch has no label and no id: its value is its state.
    const settings = (haptic: boolean) => {
      const nodes: AXTreeNode[] = [
        { index: 0, label: "Settings", bundleId: "com.apple.Preferences" },
        { index: 1, parentIndex: 0, elementType: 26, frame: { x: 0, y: 0, width: 1, height: 1 } },
      ];
      const row = (id: string, title: string, on: boolean, y: number) => {
        const i = nodes.length;
        const value = on ? "1" : "0";
        const band = (x: number, width: number) => ({ x, y: y + 0.014, width, height: 0.032 });
        nodes.push(
          {
            index: i,
            parentIndex: 1,
            identifier: id,
            elementType: 75,
            frame: { x: 0.05, y, width: 0.9, height: 0.061 },
          },
          {
            index: i + 1,
            parentIndex: i,
            label: title,
            value,
            identifier: id,
            traits: ["button", "staticText", "toggleButton"],
            elementType: 40,
            frame: band(0.09, 0.821),
          },
          {
            index: i + 2,
            parentIndex: i + 1,
            label: title,
            identifier: id,
            traits: ["button", "staticText"],
            elementType: 9,
            frame: band(0.09, 0.321),
          },
          {
            index: i + 3,
            parentIndex: i + 1,
            value,
            traits: ["button", "toggleButton"],
            elementType: 40,
            frame: band(0.759, 0.157),
          }
        );
      };
      row("KeyboardAllowPaddle", "Character Preview", true, 0.415);
      row("KeyboardVisceral", "Haptic Feedback", haptic, 0.476);
      nodes.push({
        index: nodes.length,
        parentIndex: 1,
        label: "Vertical scroll bar, 3 pages",
        value: "0%",
        traits: ["adjustable"],
        elementType: 0,
        frame: { x: 0.918, y: 0.133, width: 0.075, height: 0.796 },
      });
      return adaptIosUiTreeForFlows(
        adaptAxTree({
          alertVisible: false,
          nodes,
          truncated: false,
          foregroundApp: "com.apple.Preferences",
          interfaceOrientation: "portrait",
          treeVersion: 3,
        })
      );
    };
    currentTreeData = () => ({ tree: settings(false), source: "ax-service" });

    const result = await recordTap({ x: 0.8375, y: 0.506 });

    const selector: Selector = { role: "AXSwitch", within: { identifier: "KeyboardVisceral" } };
    expect(result.message).not.toContain("—");
    expect(await recordedSteps()).toEqual([{ kind: "tap", selector }]);
    // With the switch on, the selector still taps the same switch.
    expect(selectorToFrame(settings(true), selector)).toEqual({
      x: 0.759,
      y: 0.476 + 0.014,
      width: 0.157,
      height: 0.032,
    });
  });

  it("flags a role-only selector rather than recording the downgrade silently", async () => {
    // The raised iOS flow tree depth cap now keeps unlabeled icons. One is the
    // smallest frame under the tap, so `nodeAtPoint` picks it and
    // `deriveSelector` falls back to its role. Replay then depends on that icon
    // ranking first for the role.
    setTree([
      n({
        identifier: "product-card",
        frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
        children: [n({ role: "AXImage", frame: { x: 0.48, y: 0.48, width: 0.04, height: 0.04 } })],
      }),
    ]);

    const result = await recordTap({ x: 0.5, y: 0.5 });

    expect(result.message).toContain("matches by role alone");
    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { role: "AXImage" } }]);
  });

  // `roleOnlySelectorWarning` withholds the warning under separate guards for an
  // identifier and for visible text, so both need a case. Each node also carries
  // a role, so the withholding follows from the stable field, not a missing role.
  it.each([
    {
      carries: "an id",
      node: { identifier: "add-to-cart" },
      selector: { identifier: "add-to-cart" },
    },
    { carries: "text", node: { label: "Add to cart" }, selector: { text: "Add to cart" } },
  ])("does not flag a selector that carries $carries", async ({ node, selector }) => {
    setTree([
      n({ ...node, role: "AXButton", frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 } }),
    ]);

    const result = await recordTap({ x: 0.5, y: 0.52 });

    // Assert the step too. A coordinate fallback also carries no role-only
    // warning, so the negative check alone proves nothing.
    expect(await recordedSteps()).toEqual([{ kind: "tap", selector }]);
    expect(result.message).not.toContain("matches by role alone");
  });

  it("adds no fallback-source caveat on iOS, whose flows read the ax-service tree only", async () => {
    setTree([n({ label: "Settings", frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 } })]);

    const result = await recordTap({ x: 0.5, y: 0.52 });

    expect(result.message).not.toContain("fallback");
    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Settings" } }]);
  });

  it("says replay cannot read a Chrome tab's web content taken over DevTools", async () => {
    setTree(
      [n({ label: "Buy", frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.06 } })],
      "android-devtools+cdp"
    );

    const result = await recordTapOn(ANDROID, { x: 0.5, y: 0.52 });

    expect(result.message).toContain("web content came from Chrome DevTools");
    expect(result.message).not.toContain("android-devtools unavailable");
  });

  it("reports both caveats when a role-only selector comes off Android's fallback tree", async () => {
    // The two warnings are independent and can fire on one capture. A
    // fallback-source read is the most likely to return an unlabeled node. Other
    // tests cover the role-only warning alone, so only this test holds the pair.
    setTree(
      [
        n({
          identifier: "product-card",
          frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
          children: [
            n({ role: "AXImage", frame: { x: 0.48, y: 0.48, width: 0.04, height: 0.04 } }),
          ],
        }),
      ],
      "uiautomator"
    );

    const result = await recordTapOn(ANDROID, { x: 0.5, y: 0.5 });

    expect(result.message).toContain("matches by role alone");
    expect(result.message).toContain(
      "selector captured from the fallback uiautomator tree (android-devtools unavailable)"
    );
    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { role: "AXImage" } }]);
  });

  it("keeps coordinates with a warning when the tree fetch fails", async () => {
    currentTreeData = () => {
      throw new Error("devtools gone");
    };

    const result = await recordTap({ x: 0.5, y: 0.52 });

    expect(result.message).toContain("selector capture failed");
    expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.5, y: 0.52 }]);
  });

  // The reason, and nothing wrapped around it: neither the service tag nor the
  // tree source's prefix tells the author anything the reason does not, and
  // every tap of a tree-less recording repeats whatever is said here.
  it("warns with the bare helper reason on an android tap", async () => {
    currentTreeData = () => {
      throw new Error(HELPER_UNAVAILABLE);
    };

    const result = await recordTapOn(ANDROID, { x: 0.5, y: 0.52 });

    // The tag and the tree-source prefix are gone; the device's own reason is not.
    expect(result.message).toContain(
      "selector capture failed (the argent android helper could not start on emulator-5554"
    );
    expect(result.message).toContain("Error=Unable to find instrumentation info");
    expect(result.message).toContain("); kept coordinates");
    expect(result.message).not.toContain("[AndroidDevtools:");
    expect(result.message).not.toContain("helper is unavailable");
    expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.5, y: 0.52 }]);
  });

  describe("under a sheet", () => {
    // The row's centre (0.5, 0.62) is under the sheet, which covers it there.
    // The list holding the row is its sibling in the flat runner tree.
    const SHEET = 'AXOther "Share"';
    const tree = () => [
      n({ identifier: "list", frame: { x: 0, y: 0.1, width: 1, height: 0.8 } }),
      n({ label: "Row 3", frame: { x: 0, y: 0.52, width: 1, height: 0.2 }, coveredBy: SHEET }),
      n({
        label: "Star",
        frame: { x: 0.8, y: 0.6, width: 0.05, height: 0.05 },
        coveredBy: SHEET,
      }),
      n({ label: "Share", frame: { x: 0, y: 0.6, width: 1, height: 0.4 } }),
      n({
        role: "AXButton",
        label: "Done",
        frame: { x: 0.75, y: 0.62, width: 0.25, height: 0.1 },
      }),
    ];

    it("records the sheet's button over a smaller covered element", async () => {
      setTree(tree());

      await recordTap({ x: 0.82, y: 0.63 });

      expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Done" } }]);
    });

    it("keeps coordinates for a tap on the part of a covered element that shows", async () => {
      setTree(tree());

      const result = await recordTap({ x: 0.5, y: 0.55 });

      expect(result.message).toContain(
        `${SHEET} covers the centre of text="Row 3", where replay taps; kept coordinates (brittle)`
      );
      expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.5, y: 0.55 }]);
    });
  });

  it.each([
    [
      "not-connected",
      "is not connected",
      "relaunch the app with `restart-app`, which connects the library, and record the tap again",
    ],
    ["no-answer", "did not answer in time", "record the tap again once the app is idle"],
    [
      "too-old",
      "is too old",
      "update argent, relaunch the app with `restart-app`, and record the tap again",
    ],
  ] as const)(
    "keeps coordinates when the read had no answer from the app's library (%s)",
    async (cause, state, fix) => {
      // The tapped Like button is inside the row, and only the library adds it:
      // a selector would replay a tap on the row.
      const row = n({
        role: "AXButton",
        label: "Post by Dan",
        frame: { x: 0, y: 0.4, width: 1, height: 0.2 },
      });
      currentTreeData = () => ({
        tree: screen([row]),
        source: "ax-service",
        hitCheckMissing: { cause, bundleId: "com.example.app" },
      });

      const result = await recordTap({ x: 0.2, y: 0.55 });

      expect(result.message).toContain(
        `the Argent library in com.example.app ${state}, so the tree may lack the control that was tapped inside text="Post by Dan"; kept coordinates (brittle). For a selector, ${fix}`
      );
      expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.2, y: 0.55 }]);
    }
  );

  it("does not persist a raw point that replay would reject", async () => {
    setTree([]);

    await expect(recordTap({ x: 1.5, y: 0.52 })).rejects.toThrow(/normalized 0–1 fractions/i);
    expect(await recordedSteps()).toEqual([]);
  });
});

describe("flow-add-step tap capture on the on-screen keyboard", () => {
  const key = (label: string, x: number, y: number) =>
    n({ role: "AXButton", label, keyboard: true, frame: { x, y, width: 0.1, height: 0.06 } });

  it("records the app's Done by its text while a key also says done", async () => {
    const done = { x: 0.7, y: 0.05, width: 0.28, height: 0.06 };
    setTree([n({ role: "AXButton", label: "Done", frame: done }), key("done", 0.8, 0.9)]);

    await recordTap({ x: 0.84, y: 0.08 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Done" } }]);
  });

  it("does not record a key by a text that an app element behind it shares", async () => {
    // Replay would take the app's Delete, under the key.
    const behind = { x: 0.75, y: 0.88, width: 0.2, height: 0.1 };
    setTree([n({ role: "AXButton", label: "Delete", frame: behind }), key("Delete", 0.8, 0.9)]);

    await recordTap({ x: 0.85, y: 0.93 });

    expect(await recordedSteps()).toEqual([
      { kind: "tap", selector: { text: "Delete", within: { text: "Delete" } } },
    ]);
  });

  it("records the tapped key, not a smaller app element behind it", async () => {
    setTree([
      n({ role: "AXImage", label: "Star", frame: { x: 0.03, y: 0.73, width: 0.02, height: 0.02 } }),
      key("Q", 0, 0.72),
      key("W", 0.1, 0.72),
    ]);

    await recordTap({ x: 0.04, y: 0.74 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "Q" } }]);
  });

  it("keeps coordinates for a tap between keys, whose container centres on another key", async () => {
    const container = { x: 0, y: 0.7, width: 1, height: 0.3 };
    setTree([
      n({ identifier: "UIKeyboardLayoutStar Preview", keyboard: true, frame: container }),
      key("A", 0.05, 0.75),
      key("G", 0.45, 0.82),
    ]);

    const result = await recordTap({ x: 0.02, y: 0.77 });

    expect(result.message).toContain("the tap is between elements of the on-screen keyboard");
    expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.02, y: 0.77 }]);
  });

  it("records a key tapped beside the label it holds", async () => {
    // The label is nested in the key, not beside it: replay on the centre presses the key.
    setTree([
      n({
        identifier: "key-a",
        keyboard: true,
        frame: { x: 0.1, y: 0.8, width: 0.1, height: 0.06 },
      }),
      n({
        role: "AXStaticText",
        label: "a",
        keyboard: true,
        frame: { x: 0.13, y: 0.81, width: 0.04, height: 0.04 },
      }),
      key("s", 0.2, 0.8),
    ]);

    await recordTap({ x: 0.11, y: 0.83 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { identifier: "key-a" } }]);
  });

  it("keeps coordinates for a tap above the keys on an element they cover the centre of", async () => {
    setTree([
      n({ label: "Messages", frame: { x: 0, y: 0.6, width: 0.16, height: 0.3 } }),
      key("Q", 0, 0.72),
      key("W", 0.1, 0.72),
    ]);

    const result = await recordTap({ x: 0.08, y: 0.65 });

    expect(result.message).toContain("the on-screen keyboard covers the centre of");
    expect(await recordedSteps()).toEqual([{ kind: "tap", x: 0.08, y: 0.65 }]);
  });

  it("records a suggestion whose frame holds the dividers at its edges", async () => {
    // Side by side, but the centre of the suggestion is the suggestion.
    const divider = (x: number) =>
      n({ role: "AXImage", keyboard: true, frame: { x, y: 0.62, width: 0.003, height: 0.03 } });
    setTree([key("found", 0.35, 0.61), divider(0.35), divider(0.447), key("Q", 0, 0.72)]);

    await recordTap({ x: 0.4, y: 0.64 });

    expect(await recordedSteps()).toEqual([{ kind: "tap", selector: { text: "found" } }]);
  });
});
