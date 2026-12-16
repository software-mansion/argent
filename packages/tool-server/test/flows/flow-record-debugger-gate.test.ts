import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { __resetRecordingsForTesting, parseFlow } from "../../src/tools/flows/flow-utils";

/**
 * debugger-status / debugger-log-registry RESOLVE a not_connected result, and
 * the runner scores it a failure (flow-debugger-gate.test.ts), so a step line
 * that runs one saves nothing.
 */

const FLOW = "dbg-rec";
const DEVICE = "emulator-5554";
const NOT_CONNECTED = {
  status: "not_connected",
  connected: false,
  port: 8081,
  reason: "no_app_connected",
  detail: "Metro at port 8081 has no CDP targets.",
  guidance: "Launch the app.",
};

let tmpDir: string;

function addStep(result: unknown, tool: string) {
  const registry = {
    invokeTool: vi.fn(async () => result),
    // The debugger and status tools only read.
    getTool: vi.fn(() => ({ inputSchema: { properties: {} }, readOnly: true })),
  } as unknown as Registry;
  return createFlowAddStepTool(registry).execute(
    {},
    {
      name: FLOW,
      project_root: tmpDir,
      udid: DEVICE,
      step: `{ tool: ${tool}, args: { device_id: dev } }`,
      tree: false,
    }
  );
}

async function recordedSteps() {
  const content = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${FLOW}.yaml`), "utf8");
  return parseFlow(content).steps;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-record-dbg-gate-"));
  __resetRecordingsForTesting();
  await flowStartRecordingTool.execute(
    {},
    { udid: DEVICE, name: FLOW, project_root: tmpDir, executionPrerequisite: "" }
  );
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("a step line on a not_connected debugger result", () => {
  it.each(["debugger-status", "debugger-log-registry"])(
    "fails %s and records nothing",
    async (tool) => {
      const result = await addStep(NOT_CONNECTED, tool);
      expect(result).not.toHaveProperty("recorded");
      expect(result.message).toBe(
        "Not recorded: debugger not connected (no_app_connected): Metro at port 8081 has no CDP targets. — Launch the app. The e2e test file did not change."
      );
      expect(await recordedSteps()).toEqual([]);
    }
  );

  it("records a connected debugger-status", async () => {
    const result = await addStep({ status: "connected", connected: true }, "debugger-status");
    expect(result.message).toBe("Recorded step 1.");
    expect(await recordedSteps()).toEqual([
      expect.objectContaining({ kind: "tool", name: "debugger-status" }),
    ]);
  });

  // Keyed on the tool id as well as the shape.
  it("records a non-debugger tool that answers status not_connected", async () => {
    const result = await addStep(NOT_CONNECTED, "native-devtools-status");
    expect(result.message).toBe("Recorded step 1.");
    expect(await recordedSteps()).toEqual([
      expect.objectContaining({ kind: "tool", name: "native-devtools-status" }),
    ]);
  });
});
