import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";

vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async () => ({
    tree: { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] },
    source: "native-devtools" as const,
  })),
}));

// The launch gate waits for the launched app in front.
vi.mock("../../src/tools/flows/flow-ios-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-ios-tree")>()),
  readIosSimulatorUiTree: vi.fn(async () => ({
    schemaVersion: 1,
    source: "ax-service",
    roots: [],
    truncated: false,
    foregroundApp: "com.example.app",
    unsupportedFields: [],
    degraded: false,
  })),
}));

import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { __resetRecordingsForTesting, parseFlow } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

/**
 * The native-devtools precheck RESOLVES its block instead of throwing, so a
 * call that terminated and launched nothing returns a value. The runner scores
 * that result a failure (flow-native-devtools-gate.test.ts), so a step line
 * saves no `launch:` for an app that never started.
 */

const DEVICE = "00000000-0000-0000-0000-0000000000AB";
const FLOW = "nd-rec";
const BUNDLE = "com.example.app";

let tmpDir: string;

function registryReturning(result: unknown, readOnly = false): Registry {
  return {
    invokeTool: vi.fn(async () => result),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } }, readOnly })),
  } as unknown as Registry;
}

function addStep(registry: Registry, step: string) {
  return createFlowAddStepTool(registry).execute(
    {},
    { name: FLOW, project_root: tmpDir, udid: DEVICE, step }
  );
}

async function recordedSteps() {
  const content = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${FLOW}.yaml`), "utf8");
  return parseFlow(content).steps;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-record-nd-gate-"));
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

describe("a step line on a blocked native-devtools precheck", () => {
  it.each([
    ["restart_required", "the app must be restarted through argent for native devtools to attach"],
    ["service_stale", "Restarting the app cannot change that — restart the tool-server."],
    ["connect_pending", "It launched moments ago and is still connecting."],
    ["init_failed", "Native devtools failed to initialize for this udid after 3 attempts."],
  ])("fails a launch blocked on %s and records nothing", async (status, message) => {
    const result = await addStep(registryReturning({ status, message }), `launch: ${BUNDLE}`);

    // The message is the only field carrying the remedy — for service_stale it
    // is the only thing saying NOT to restart the app.
    expect(result).not.toHaveProperty("recorded");
    expect(result.message).toContain(`restart-app did not start ${BUNDLE}: ${message}`);
    expect(result.message).toContain("The e2e test file did not change.");
    expect(await recordedSteps()).toEqual([]);
  });

  // The `tool:` spelling reaches the six feature tools a `launch:` never covers.
  it("fails a raw native-full-hierarchy step and records nothing", async () => {
    const result = await addStep(
      registryReturning({ status: "restart_required", message: "restart it" }, true),
      `{ tool: native-full-hierarchy, args: { bundleId: ${BUNDLE} } }`
    );

    expect(result).not.toHaveProperty("recorded");
    expect(result.message).toContain("native-full-hierarchy did not run (restart_required)");
    expect(await recordedSteps()).toEqual([]);
  });

  it("records a launch step when the precheck let restart-app through", async () => {
    const result = await addStep(registryReturning({ restarted: true }), `launch: ${BUNDLE}`);

    expect(result.message).toBe("Recorded step 1.");
    expect(await recordedSteps()).toEqual([{ kind: "launch", app: BUNDLE }]);
  });

  // Keyed on the tool id as well as the shape: an unrelated tool answering
  // {status} must still record.
  it("records a gesture-tap that answers with one of the block statuses", async () => {
    const result = await addStep(
      registryReturning({ status: "connect_pending" }),
      "{ tool: gesture-tap, args: { x: 0.5, y: 0.5 } }"
    );

    expect(result.message).toBe("Recorded step 1.");
    expect(await recordedSteps()).toEqual([
      { kind: "tool", name: "gesture-tap", args: { x: 0.5, y: 0.5 } },
    ]);
  });
});
