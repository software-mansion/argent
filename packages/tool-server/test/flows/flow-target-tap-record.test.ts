import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

const { fetchFlowTreeMock } = vi.hoisted(() => ({
  fetchFlowTreeMock: vi.fn(),
}));

vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: fetchFlowTreeMock,
}));

import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { __resetRecordingsForTesting } from "../../src/tools/flows/flow-utils";

function leaf(partial: Partial<DescribeNode> & { role: string }): DescribeNode {
  return {
    frame: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 },
    children: [],
    ...partial,
  };
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-target-tap-"));
  __resetRecordingsForTesting();
  fetchFlowTreeMock.mockReset();
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function readFlow(name: string): Promise<string> {
  return fs.readFile(path.join(tmpDir, ".argent", "e2e", `${name}.yaml`), "utf8");
}

function makeRegistry(tapResult: unknown): Registry {
  return {
    invokeTool: vi.fn(async () => tapResult),
    getTool: vi.fn(() => ({ outputHint: undefined })),
  } as unknown as Registry;
}

describe("e2e-add-step with gesture-tap { target }", () => {
  const CHROMIUM_UDID = "chromium-cdp-9222";

  it("rewrites to tap: <selector> when the replay matcher hits the exact same enabled element, and warns on role-only", async () => {
    await flowStartRecordingTool.execute(
      {},
      { name: "verified", project_root: tmpDir, executionPrerequisite: "Page loaded" }
    );
    const treeData: DescribeTreeData = {
      source: "cdp-dom",
      tree: {
        role: "document",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "button",
            label: "Save",
            clickable: true,
            frame: { x: 0.4, y: 0.5, width: 0.2, height: 0.06 },
          }),
          leaf({
            role: "switch",
            clickable: true,
            frame: { x: 0.7, y: 0.2, width: 0.1, height: 0.04 },
          }),
        ],
      },
    };
    fetchFlowTreeMock.mockResolvedValue(treeData);

    const addSave = createFlowAddStepTool(
      makeRegistry({ tapped: true, resolved: { x: 0.5, y: 0.53, role: "button", label: "Save" } })
    );
    const saveRes = await addSave.execute(
      {},
      {
        name: "verified",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: CHROMIUM_UDID, target: { text: "Save" } }),
      }
    );
    expect(saveRes.message).not.toMatch(/fallback|warning|kept raw/i);

    const addRoleOnly = createFlowAddStepTool(
      makeRegistry({ tapped: true, resolved: { x: 0.75, y: 0.22, role: "switch" } })
    );
    const roleRes = await addRoleOnly.execute(
      {},
      {
        name: "verified",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: CHROMIUM_UDID, target: { role: "switch" } }),
      }
    );
    expect(roleRes.message).toMatch(/role/i);

    const yaml = await readFlow("verified");
    expect(yaml).toContain("tap:\n      text: Save");
    expect(yaml).toContain("tap:\n      role: switch");
  });

  it("keeps raw gesture-tap { target } with a warning when the replay matcher hits a different or disabled element", async () => {
    await flowStartRecordingTool.execute(
      {},
      { name: "mismatch", project_root: tmpDir, executionPrerequisite: "Page loaded" }
    );
    const treeData: DescribeTreeData = {
      source: "cdp-dom",
      tree: {
        role: "document",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          // Smaller non-interactive span wins the replay matcher's smallest-frame ranking.
          leaf({
            role: "span",
            value: "New",
            frame: { x: 0.05, y: 0.05, width: 0.04, height: 0.02 },
          }),
          leaf({
            role: "button",
            label: "New",
            clickable: true,
            frame: { x: 0.2, y: 0.4, width: 0.2, height: 0.06 },
          }),
        ],
      },
    };
    fetchFlowTreeMock.mockResolvedValue(treeData);

    const addStep = createFlowAddStepTool(
      makeRegistry({ tapped: true, resolved: { x: 0.3, y: 0.43, role: "button", label: "New" } })
    );
    const res = await addStep.execute(
      {},
      {
        name: "mismatch",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: CHROMIUM_UDID, target: { text: "New" } }),
      }
    );
    expect(res.message).toMatch(/kept raw gesture-tap target step/i);
    const yaml = await readFlow("mismatch");
    expect(yaml).toContain("tool: gesture-tap");
    expect(yaml).toContain("text: New");
  });

  it("keeps raw gesture-tap { target } when index is set or when the platform has no flow tree", async () => {
    await flowStartRecordingTool.execute(
      {},
      { name: "raw-fallback", project_root: tmpDir, executionPrerequisite: "Page loaded" }
    );
    fetchFlowTreeMock.mockRejectedValue(new Error("HarmonyOS has no flow tree"));

    const addIndexed = createFlowAddStepTool(
      makeRegistry({ tapped: true, resolved: { x: 0.5, y: 0.5, role: "button", label: "Buy" } })
    );
    const indexedRes = await addIndexed.execute(
      {},
      {
        name: "raw-fallback",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: CHROMIUM_UDID, target: { text: "Buy", index: 1 } }),
      }
    );
    expect(indexedRes.message).toMatch(/target uses index/i);
    expect(fetchFlowTreeMock).not.toHaveBeenCalled();

    const noTreeRes = await addIndexed.execute(
      {},
      {
        name: "raw-fallback",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: CHROMIUM_UDID, target: { text: "Buy" } }),
      }
    );
    expect(noTreeRes.message).toMatch(/replay tree unavailable/i);

    const yaml = await readFlow("raw-fallback");
    expect(yaml).toContain("tool: gesture-tap");
    expect(yaml).toContain("index: 1");
  });
});
