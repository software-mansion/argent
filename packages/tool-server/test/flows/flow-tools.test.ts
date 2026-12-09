import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolContext } from "@argent/registry";
import {
  ArtifactStore,
  FAILURE_CODES,
  getFailureSignal,
  Registry,
  zodObjectToJsonSchema,
} from "@argent/registry";

import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { flowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { summarizeStep } from "../../src/tools/flows/flow-step-definitions";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import {
  createRunFlowTool,
  resolveFlowSource,
  type FlowRunResult,
  type FlowPrerequisiteNotice,
} from "../../src/tools/flows/flow-run";
import { flowReadPrerequisiteTool } from "../../src/tools/flows/flow-read-prerequisite";
import {
  __resetRecordingsForTesting,
  flowsDirFor,
  getRecordingSession,
  parseFlow,
  serializeFlow,
  type FlowStep,
} from "../../src/tools/flows/flow-utils";

// An Apple TV simulator: a start checks `requires.runtimeKind` against its device.
const { TV_UDID } = vi.hoisted(() => ({ TV_UDID: "00000000-0000-0000-0000-0000000000ef" }));
vi.mock("../../src/utils/ios-devices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/ios-devices")>();
  return {
    ...actual,
    getSimulatorRuntimeKind: vi.fn(async (udid: string) =>
      udid === TV_UDID ? "tv" : actual.getSimulatorRuntimeKind(udid)
    ),
  };
});

/**
 * The flow as PERSISTED. The recorder deliberately no longer returns the whole
 * growing YAML per step (it was the single largest consumer of a session's
 * context), so the file on disk is the assertion surface.
 */
async function onDisk(name: string, root = tmpDir): Promise<string> {
  return fs.readFile(path.join(root, ".argent", "e2e", `${name}.yaml`), "utf8");
}

// ── Helpers ──────────────────────────────────────────────────────────

function assertFlowRunResult(
  r: FlowRunResult | FlowPrerequisiteNotice
): asserts r is FlowRunResult {
  if (!("steps" in r)) {
    throw new Error(`expected FlowRunResult, got prerequisite notice: ${r.notice}`);
  }
}

let tmpDir: string;
// A second project root. Recordings are keyed by <project_root>/<name>, so it
// is what the cross-project cases address: same flow name, different project.
let otherDir: string;

function createMockRegistry(
  tools: Record<
    string,
    { result: unknown; outputHint?: string; throws?: boolean; inputSchema?: unknown }
  > = {}
) {
  return {
    invokeTool: vi.fn(async (id: string) => {
      const entry = tools[id];
      if (!entry) throw new Error(`Tool "${id}" not found`);
      if (entry.throws) throw new Error(`Tool "${id}" failed`);
      return entry.result;
    }),
    getTool: vi.fn((id: string) => {
      const entry = tools[id];
      if (!entry) return undefined;
      return { outputHint: entry.outputHint, inputSchema: entry.inputSchema };
    }),
  } as unknown as Registry;
}

async function readFlowFile(name: string, projectRoot: string = tmpDir): Promise<string> {
  return fs.readFile(path.join(projectRoot, ".argent", "e2e", `${name}.yaml`), "utf8");
}

const PREREQ = "App on home screen";

// An iOS-shaped id, so a step line resolves its device without listing devices.
const UDID = "00000000-0000-0000-0000-0000000000ab";
// A second device, for a recording live beside one on UDID: a live recording
// holds its device.
const OTHER_UDID = "00000000-0000-0000-0000-0000000000cd";

/** The params of a step line: `step` is one e2e test step as YAML. */
function stepLine(name: string, step: string, projectRoot: string = tmpDir) {
  return { name, project_root: projectRoot, udid: UDID, step, tree: false };
}

// ── Setup / teardown ─────────────────────────────────────────────────

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-test-"));
  otherDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-test-other-"));
  __resetRecordingsForTesting();
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.rm(otherDir, { recursive: true, force: true });
});

// ── flow-start-recording ─────────────────────────────────────────────

describe("flow-start-recording", () => {
  it("creates the .argent/e2e dir and a .yaml file with header", async () => {
    const result = await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "test-flow", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    expect(result.message).toContain("test-flow");

    const content = await readFlowFile("test-flow");
    expect(content).toBe(`version: 2\nsteps: []\nexecutionPrerequisite: ${PREREQ}\n`);
  });

  it("opens a recording addressable by name + project_root", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "my-flow", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await flowInsertEchoTool.execute(
      {},
      { name: "my-flow", project_root: tmpDir, message: "test" }
    );
    expect(result.message).toContain("my-flow");
  });

  it("writes the requires block it is given and keeps it through appended steps", async () => {
    await flowStartRecordingTool.execute(
      {},
      {
        udid: TV_UDID,
        name: "tv-flow",
        project_root: tmpDir,
        requires: { platform: "ios", runtimeKind: "tv" },
      }
    );
    await flowInsertEchoTool.execute({}, { name: "tv-flow", project_root: tmpDir, message: "hi" });

    const flow = parseFlow(await readFlowFile("tv-flow"));
    expect(flow.requires).toEqual({ platform: ["ios"], runtimeKind: "tv" });
    expect(flow.steps).toEqual([{ kind: "echo", message: "hi" }]);
  });

  it("rejects an empty requires block", async () => {
    await expect(
      flowStartRecordingTool.execute(
        {},
        { udid: UDID, name: "empty", project_root: tmpDir, requires: {} }
      )
    ).rejects.toThrow(/must declare at least one of platform, runtimeKind/);
  });

  it("overwrites an existing flow file", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "overwrite", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "overwrite", project_root: tmpDir, message: "line1" }
    );

    // Start again with same name — should reset
    await flowStartRecordingTool.execute(
      {},
      {
        udid: UDID,
        name: "overwrite",
        project_root: tmpDir,
        executionPrerequisite: "Different prereq",
      }
    );
    const content = await readFlowFile("overwrite");
    const flow = parseFlow(content);
    expect(flow.steps).toEqual([]);
    expect(flow.executionPrerequisite).toBe("Different prereq");
  });

  it("returns the YAML as e2eTestFile and as the deprecated flowFile, at start and at finish", async () => {
    const started = await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "yaml-fields", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const atStart = await readFlowFile("yaml-fields");
    expect(started.e2eTestFile).toBe(atStart);
    expect(started.flowFile).toBe(atStart);

    await flowInsertEchoTool.execute(
      {},
      { name: "yaml-fields", project_root: tmpDir, message: "hello" }
    );
    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "yaml-fields", project_root: tmpDir }
    );
    const atFinish = await readFlowFile("yaml-fields");
    expect(atFinish).toContain("hello");
    expect(finished.e2eTestFile).toBe(atFinish);
    expect(finished.flowFile).toBe(atFinish);
  });

  it("rejects a relative project_root", async () => {
    await expect(
      flowStartRecordingTool.execute(
        {},
        {
          udid: UDID,
          name: "relative",
          project_root: "./not-absolute",
          executionPrerequisite: PREREQ,
        }
      )
    ).rejects.toThrow("project_root must be an absolute path");
  });
});

// ── flow-start-recording edge cases ──────────────────────────────────

describe("flow-start-recording edge cases", () => {
  it("starting a differently-named flow leaves the earlier recording live", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "first-flow", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await flowStartRecordingTool.execute(
      {},
      {
        udid: OTHER_UDID,
        name: "second-flow",
        project_root: tmpDir,
        executionPrerequisite: "Different",
      }
    );

    // A second recording abandons nothing, so there is no switch to report.
    expect(result.message).toContain("second-flow");
    expect(result.message).not.toContain("first-flow");
    expect(result.restarted).toBeUndefined();
    expect(result.discardedSteps).toBeUndefined();

    // Both recordings still take steps, each addressed by its own name.
    const secondEcho = await flowInsertEchoTool.execute(
      {},
      { name: "second-flow", project_root: tmpDir, message: "goes to second" }
    );
    expect(secondEcho.message).toContain("second-flow");
    const firstEcho = await flowInsertEchoTool.execute(
      {},
      { name: "first-flow", project_root: tmpDir, message: "goes to first" }
    );
    expect(firstEcho.message).toContain("first-flow");

    // …and each file ends up holding only its own steps.
    expect(parseFlow(await readFlowFile("first-flow")).steps).toEqual([
      { kind: "echo", message: "goes to first" },
    ]);
    expect(parseFlow(await readFlowFile("second-flow")).steps).toEqual([
      { kind: "echo", message: "goes to second" },
    ]);
  });

  it("keeps same-named recordings in different projects independent", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "shared-name", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await flowStartRecordingTool.execute(
      {},
      {
        udid: OTHER_UDID,
        name: "shared-name",
        project_root: otherDir,
        executionPrerequisite: PREREQ,
      }
    );

    // Same name, other project — a different key, so nothing was restarted.
    expect(result.restarted).toBeUndefined();
    expect(result.discardedSteps).toBeUndefined();

    await flowInsertEchoTool.execute(
      {},
      { name: "shared-name", project_root: tmpDir, message: "in first project" }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "shared-name", project_root: otherDir, message: "in second project" }
    );

    expect(parseFlow(await readFlowFile("shared-name")).steps).toEqual([
      { kind: "echo", message: "in first project" },
    ]);
    expect(parseFlow(await readFlowFile("shared-name", otherDir)).steps).toEqual([
      { kind: "echo", message: "in second project" },
    ]);
  });

  it("restarting the same flow reports the discarded steps and resets the file", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "same-flow", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "same-flow", project_root: tmpDir, message: "will be reset" }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "same-flow", project_root: tmpDir, message: "also reset" }
    );

    const result = await flowStartRecordingTool.execute(
      {},
      {
        udid: UDID,
        name: "same-flow",
        project_root: tmpDir,
        executionPrerequisite: "Updated prereq",
      }
    );

    expect(result.restarted).toBe(true);
    expect(result.discardedSteps).toBe(2);
    expect(result.message).toContain("same-flow");

    // The earlier take is gone from the file too, prerequisite included.
    const reset = await readFlowFile("same-flow");
    expect(result.e2eTestFile).toBe(reset);
    expect(result.flowFile).toBe(reset);
    const flow = parseFlow(reset);
    expect(flow.steps).toEqual([]);
    expect(flow.executionPrerequisite).toBe("Updated prereq");

    // The restarted recording is the live one, and it starts from empty.
    const echo = await flowInsertEchoTool.execute(
      {},
      { name: "same-flow", project_root: tmpDir, message: "new take" }
    );
    expect(echo.stepCount).toBe(1);
    expect(parseFlow(await onDisk("same-flow")).steps).toEqual([
      { kind: "echo", message: "new take" },
    ]);
  });

  it("does not report a restart when the flow was not already recording", async () => {
    const result = await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "fresh-start", project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    expect(result.restarted).toBeUndefined();
    expect(result.discardedSteps).toBeUndefined();
  });
});

// ── flow-add-echo ────────────────────────────────────────────────────

describe("flow-add-echo", () => {
  it("appends an echo entry to the flow file", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "echo-test", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await flowInsertEchoTool.execute(
      {},
      { name: "echo-test", project_root: tmpDir, message: "Hello world" }
    );

    expect(result.message).toContain("echo-test");
    // The whole growing YAML is deliberately no longer echoed per step; the
    // file on disk is the assertion surface, and `flowFile` must be gone.
    expect(result).not.toHaveProperty("flowFile");
    // …and unlike flow-add-step, no `recorded` either. The asymmetry is
    // deliberate: an echo step is entirely the `message` the caller just
    // passed, so a rendered line would only quote their own input back, while
    // a recorded step can be REWRITTEN on the way in (a coordinate tap into a
    // selector, a restart-app into a launch) and needs a line saying what
    // actually landed. Asserted so the pair can't silently drift together.
    expect(result).not.toHaveProperty("recorded");
    // With `flowFile` gone, `savedTo` is the only field naming the destination,
    // so it has to be the real path — returning a bogus one used to pass the
    // whole suite. Pinned here and on flow-add-step, the two callers of
    // appendStepToFlow's host branch.
    expect(result.savedTo).toBe(path.join(flowsDirFor(tmpDir), "echo-test.yaml"));
    const flow = parseFlow(await onDisk("echo-test"));
    expect(flow.steps).toEqual([{ kind: "echo", message: "Hello world" }]);
  });

  it("appends multiple echo entries", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "multi-echo", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const first = await flowInsertEchoTool.execute(
      {},
      { name: "multi-echo", project_root: tmpDir, message: "First" }
    );
    const second = await flowInsertEchoTool.execute(
      {},
      { name: "multi-echo", project_root: tmpDir, message: "Second" }
    );

    // stepCount reflects the running total, not a constant — it is the only
    // per-step size signal now that the growing YAML is no longer returned.
    expect(first.stepCount).toBe(1);
    expect(second.stepCount).toBe(2);

    const flow = parseFlow(await onDisk("multi-echo"));
    expect(flow.steps).toEqual([
      { kind: "echo", message: "First" },
      { kind: "echo", message: "Second" },
    ]);
  });

  it("throws when that flow has no recording in progress", async () => {
    await expect(
      flowInsertEchoTool.execute(
        {},
        { name: "not-recording", project_root: tmpDir, message: "oops" }
      )
    ).rejects.toThrow("No active recording");
  });

  it("throws when the recording is open under a different project root", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "wrong-root", project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    // Right name, wrong project — a different key, so no recording is found.
    const err = await flowInsertEchoTool
      .execute({}, { name: "wrong-root", project_root: otherDir, message: "oops" })
      .catch((e: unknown) => e as Error);

    expect(err.message).toContain("No active recording");
    // The error names the key that was asked for, and counts — without naming —
    // the recordings live under other roots, so a wrong project_root is
    // recognizable without disclosing another project's flows.
    expect(err.message).toContain(`No active recording for e2e test "wrong-root" in ${otherDir}`);
    expect(err.message).toContain("Active recordings: none in this project (plus 1 in other");
    expect(err.message).not.toContain(tmpDir);
  });
});

describe("a step the recorder refuses", () => {
  it("leaves the flow file exactly as it was, and the recording usable", async () => {
    await flowStartRecordingTool.execute({}, { udid: UDID, name: "poison", project_root: tmpDir });
    await flowInsertEchoTool.execute({}, { name: "poison", project_root: tmpDir, message: "one" });

    const err = await flowInsertEchoTool
      .execute({}, { name: "poison", project_root: tmpDir, message: "created {{output:user[0]}}" })
      .catch((e: unknown) => e as Error);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("takes no {{output:...}} or {{var:...}} reference");
    expect(parseFlow(await onDisk("poison")).steps).toEqual([{ kind: "echo", message: "one" }]);

    await flowInsertEchoTool.execute({}, { name: "poison", project_root: tmpDir, message: "two" });
    const finished = await flowFinishRecordingTool.execute({}, {
      name: "poison",
      project_root: tmpDir,
    } as never);
    expect(finished.steps).toBe(2);
  });

  it("keeps a client-mode recording just as clean", async () => {
    const clientRoot = path.join(os.tmpdir(), "not-on-this-host", "agent-project");
    const ctx = {
      artifacts: new ArtifactStore(),
      fileInputs: {
        project_root: { clientPath: clientRoot, presentOnHost: false, viaUpload: false },
      },
    } as unknown as ToolContext;
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "poison", project_root: clientRoot },
      ctx
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "poison", project_root: clientRoot, message: "one" }
    );

    const err = await flowInsertEchoTool
      .execute({}, { name: "poison", project_root: clientRoot, message: "{{output:user[0]}}" })
      .catch((e: unknown) => e as Error);

    expect((err as Error).message).toContain("takes no {{output:...}} or {{var:...}} reference");
    const session = await getRecordingSession(clientRoot, "poison");
    expect(session?.flow.steps).toEqual([{ kind: "echo", message: "one" }]);
  });

  it("refuses a malformed reference before the call runs", async () => {
    const registry = createMockRegistry({ keyboard: { result: { typed: "…", keys: 15 } } });
    const tool = createFlowAddStepTool(registry);
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "not-run", project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    const err = await tool
      .execute({}, stepLine("not-run", '{ tool: keyboard, args: { text: "{{output:code[0]}}" } }'))
      .catch((e: unknown) => e as Error);
    expect((err as Error).message).toContain("Nothing ran");
    expect((err as Error).message).toContain('has an invalid reference "{{output:code[0]}}"');

    // No recorded script returned `code`, so the reference has no value.
    const unset = await tool.execute(
      {},
      stepLine("not-run", '{ tool: keyboard, args: { text: "{{output:code}}" } }')
    );
    expect(unset.message).toMatch(/^Not recorded: \{\{output:code\}\} has no value/);
    expect(unset).not.toHaveProperty("recorded");
    expect(registry.invokeTool).not.toHaveBeenCalled();
    expect(parseFlow(await onDisk("not-run")).steps).toEqual([]);
  });

  it("runs the call with what the recorded scripts returned and keeps the reference", async () => {
    const registry = createMockRegistry({ keyboard: { result: { typed: "…", keys: 4 } } });
    const tool = createFlowAddStepTool(registry);
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "resolved", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    (await getRecordingSession(tmpDir, "resolved"))!.output = { otp: { code: 1234 } };

    await tool.execute(
      {},
      stepLine(
        "resolved",
        '{ tool: keyboard, args: { text: "{{output:otp.code}}", delayMs: "{{output:otp.code}}" } }'
      )
    );

    // A whole-value reference keeps its JSON type, as the runner gives it.
    expect(registry.invokeTool).toHaveBeenCalledWith("keyboard", { text: 1234, delayMs: 1234 });
    expect(parseFlow(await onDisk("resolved")).steps).toEqual([
      {
        kind: "tool",
        name: "keyboard",
        args: { text: "{{output:otp.code}}", delayMs: "{{output:otp.code}}" },
      },
    ]);
  });

  // A host-mode append re-parses the file, so the same guard also judges the
  // steps already in it — and a mid-recording hand edit is how one of those
  // comes to hold a reference the recorder never accepted.
  it("does not blame the just-run call for a reference an earlier step already held", async () => {
    const registry = createMockRegistry({ keyboard: { result: { typed: "…", keys: 15 } } });
    const tool = createFlowAddStepTool(registry);
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "hand-edited", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await fs.writeFile(
      path.join(flowsDirFor(tmpDir), "hand-edited.yaml"),
      `executionPrerequisite: ${PREREQ}\nsteps:\n  - echo: "created {{output:user[0]}}"\n`
    );

    const err = await tool
      .execute({}, stepLine("hand-edited", "{ tool: keyboard, args: { text: hi } }"))
      .catch((e: unknown) => e as Error);

    const message = (err as Error).message;
    expect(registry.invokeTool).toHaveBeenCalledWith("keyboard", { text: "hi" });
    // The step ran, so that half stands — but the field the scan refused is the
    // hand-edited step's, and the message has to say so.
    expect(message).toContain("The step ran and passed, but it was not recorded.");
    expect(message).toContain("Step 1 (`echo`)");
    expect(message).not.toContain("Step 2");
  });

  // The other half of that claim: the tool's description tells an agent a
  // failure ran the call unless it landed in one of the checks that precede the
  // dispatch, and this is the check an agent meets most often. A dispatch moved
  // above it would make the description advise cleanup for an action that never
  // happened.
  it("rejects a call for a recording that was never started without dispatching it", async () => {
    const registry = createMockRegistry({ keyboard: { result: { typed: "…", keys: 15 } } });
    const tool = createFlowAddStepTool(registry);

    const err = await tool
      .execute({}, stepLine("never-started", "{ tool: keyboard, args: { text: hi } }"))
      .catch((e: unknown) => e as Error);

    expect(getFailureSignal(err as Error)?.error_code).toBe(FAILURE_CODES.FLOW_NO_ACTIVE_RECORDING);
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("leaves the refusals it did not introduce worded as they were", async () => {
    const registry = createMockRegistry({ "restart-app": { result: { restarted: true } } });
    const tool = createFlowAddStepTool(registry);
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "prereq", project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    const err = await tool
      .execute({}, stepLine("prereq", "launch: com.acme.notes"))
      .catch((e: unknown) => e as Error);

    // The file would refuse the launch, so the app does not restart first.
    expect(registry.invokeTool).not.toHaveBeenCalled();
    expect((err as Error).message).toContain("must not declare executionPrerequisite");
    expect((err as Error).message).not.toContain("ran and passed");
    expect(getFailureSignal(err as Error)?.error_code).toBe(
      FAILURE_CODES.FLOW_E2E_HAS_PREREQUISITE
    );
  });
});

// ── flow-add-step ────────────────────────────────────────────────────

describe("flow-add-step", () => {
  it("executes the tool and records on success", async () => {
    const registry = createMockRegistry({
      tap: { result: { tapped: true } },
    });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "step-test", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await tool.execute(
      {},
      stepLine("step-test", "{ tool: tap, args: { x: 0.5, y: 0.3 } }")
    );

    expect(result.toolResult).toEqual({ tapped: true });
    // The growing YAML is no longer returned per step; `flowFile` must be gone
    // from the add-step result too (the breaking change this PR pins).
    expect(result).not.toHaveProperty("flowFile");
    const flow = parseFlow(await onDisk("step-test"));
    expect(flow.steps).toEqual([{ kind: "tool", name: "tap", args: { x: 0.5, y: 0.3 } }]);
    expect(registry.invokeTool).toHaveBeenCalledWith("tap", {
      x: 0.5,
      y: 0.3,
    });
  });

  it("returns the appended step as the `recorded` line, carrying delayMs", async () => {
    const registry = createMockRegistry({ tap: { result: { tapped: true } } });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "recorded-line", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await tool.execute(
      {},
      stepLine("recorded-line", "{ tool: tap, args: { x: 0.5, y: 0.3 }, delayMs: 50 }")
    );

    // `recorded` is the author's only per-step view of the file now that the
    // whole YAML is no longer echoed, and it must spell the step exactly the
    // way flow-finish-recording's summary does — including the pre-step sleep.
    expect(result.stepCount).toBe(1);
    expect(result.recorded).toBe('1. tool: tap {"x":0.5,"y":0.3} (after 50ms)');
    expect(result.recorded).toBe(
      summarizeStep(parseFlow(await onDisk("recorded-line")).steps[0], 1)
    );
    // In host mode `savedTo` is the path the YAML actually landed at, and with
    // `flowFile` gone it is the only field naming it. See the add-echo case.
    expect(result.savedTo).toBe(path.join(flowsDirFor(tmpDir), "recorded-line.yaml"));
  });

  it("reports stepCount as a running total, numbering each recorded line with it", async () => {
    // Only flow-add-echo's running total was pinned; add-step's was asserted
    // only at the value 1, so hardcoding `stepCount: 1` in its return passed
    // the whole suite. stepCount is the recorder's only per-step size signal
    // now that the growing YAML is gone, and it doubles as the line number
    // `recorded` is rendered with — so drift here misnumbers both surfaces.
    const registry = createMockRegistry({ tap: { result: { tapped: true } } });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "running-total", project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    const counts: (number | undefined)[] = [];
    for (const y of [0.1, 0.2, 0.3]) {
      const result = await tool.execute(
        {},
        stepLine("running-total", `{ tool: tap, args: { x: 0.5, y: ${y} } }`)
      );
      counts.push(result.stepCount);
      // The number `recorded` opens with IS the reported count, so the author
      // cannot be shown "3." while being told the flow holds one step.
      expect(result.recorded?.startsWith(`${result.stepCount}. `)).toBe(true);
    }

    expect(counts).toEqual([1, 2, 3]);
    // …and the total tracks the file, not just itself.
    expect(parseFlow(await onDisk("running-total")).steps).toHaveLength(3);
  });

  it("finish-recording's summary carries the same delay/times spellings as `recorded`", async () => {
    // The per-step `recorded` lines are unit-covered above; this pins the OTHER
    // summarizeStep consumer — finish-recording's `summary` array — so the two
    // surfaces can't drift. It must render the pre-step delay and the tap count
    // exactly as the recorder echoed them per step.
    const registry = createMockRegistry({
      "screenshot": { result: { ok: true } },
      "gesture-tap": { result: { tapped: true } },
    });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "summary-labels", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const delayed = await tool.execute(
      {},
      stepLine("summary-labels", "{ tool: screenshot, args: {}, delayMs: 25 }")
    );
    const doubled = await tool.execute(
      {},
      stepLine("summary-labels", "tap: { on: { x: 0.5, y: 0.3 }, times: 2 }")
    );

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "summary-labels", project_root: tmpDir }
    );

    expect(finished.summary).toEqual([
      "1. tool: screenshot {} (after 25ms)",
      "2. tap: (0.5, 0.3) ×2",
    ]);
    // The finished summary and each step's `recorded` line are the same
    // spelling.
    expect(finished.summary).toEqual([delayed.recorded, doubled.recorded]);
  });

  it("finish-recording adds no warning to a recorded wait", async () => {
    const registry = createMockRegistry({
      "await-ui-element": { result: { success: true, elapsed: 5 } },
    });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "wait-summary", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const waited = await tool.execute(
      {},
      stepLine(
        "wait-summary",
        "{ tool: await-ui-element, args: { condition: visible, selector: { text: Welcome } } }"
      )
    );
    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "wait-summary", project_root: tmpDir }
    );

    expect(waited.recorded).toBeDefined();
    expect(finished.summary).toEqual([waited.recorded]);
    expect(finished.message).toBe(
      `Finished recording "wait-summary" e2e test (1 steps). Released ${UDID}`
    );
  });

  it("propagates the request's telemetry attribution to the recorded sub-tool", async () => {
    const registry = createMockRegistry({ tap: { result: { ok: true } } });
    const tool = createFlowAddStepTool(registry);
    const release = vi.fn();
    const recordChildInvocation = vi.fn((_id: string, _args?: unknown) => release);
    const ctx = { artifacts: {}, recordChildInvocation } as unknown as ToolContext;

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "tele-step", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await tool.execute({}, stepLine("tele-step", "{ tool: tap, args: { x: 0.5 } }"), ctx);

    expect(recordChildInvocation).toHaveBeenCalledOnce();
    const childId = recordChildInvocation.mock.calls[0]![0];
    // The sub-tool's own args reach the recorder so it can derive the platform.
    expect(recordChildInvocation).toHaveBeenCalledWith(childId, { x: 0.5 });
    expect(registry.invokeTool).toHaveBeenCalledWith(
      "tap",
      { x: 0.5 },
      expect.objectContaining({ toolInvocationId: childId, recordChildInvocation })
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("does not record when tool fails", async () => {
    const registry = createMockRegistry({
      tap: { result: null, throws: true },
    });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "fail-test", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await tool.execute({}, stepLine("fail-test", "{ tool: tap, args: { x: 0.5 } }"));

    expect(result.message).toMatch(/^Not recorded: .*Tool "tap" failed/);
    expect(result).not.toHaveProperty("recorded");
    const content = await readFlowFile("fail-test");
    const flow = parseFlow(content);
    expect(flow.steps).toEqual([]);
  });

  it("handles omitted args", async () => {
    const registry = createMockRegistry({
      screenshot: { result: { url: "http://..." } },
    });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "no-args", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await tool.execute({}, stepLine("no-args", "tool: screenshot"));

    const content = await readFlowFile("no-args");
    const flow = parseFlow(content);
    expect(flow.steps).toEqual([{ kind: "tool", name: "screenshot", args: {} }]);
    expect(registry.invokeTool).toHaveBeenCalledWith("screenshot", {});
  });

  it("throws when that flow has no recording in progress", async () => {
    const registry = createMockRegistry({
      tap: { result: { ok: true } },
    });
    const tool = createFlowAddStepTool(registry);

    await expect(
      tool.execute({}, stepLine("not-recording", "{ tool: tap, args: { x: 0.5 } }"))
    ).rejects.toThrow("No active recording");
    // The step must not run either — the recording is resolved first.
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("rejects a leading launch recorded into a prerequisite-bearing recording", async () => {
    const registry = createMockRegistry({
      "restart-app": { result: { restarted: true } },
    });
    const tool = createFlowAddStepTool(registry);

    // A prerequisite documents a fragment; a leading launch would make it e2e —
    // contradictory, so the append must fail and record nothing.
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "contradiction", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await expect(
      tool.execute({}, stepLine("contradiction", "launch: com.acme.app"))
    ).rejects.toThrow(/must not declare executionPrerequisite/i);

    expect(registry.invokeTool).not.toHaveBeenCalled();
    const flow = parseFlow(await readFlowFile("contradiction"));
    expect(flow.steps).toEqual([]);
  });

  it("runs and records a tool step that names an e2e_test_path, without a link", async () => {
    const registry = new Registry();
    registry.registerTool(flowReadPrerequisiteTool as never);
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "prereq-path", project_root: tmpDir }
    );
    const target = path.join(tmpDir, "elsewhere.yaml");
    await fs.writeFile(target, "executionPrerequisite: Signed in\nsteps:\n  - echo: hi\n", "utf8");

    const result = await tool.execute(
      {},
      stepLine(
        "prereq-path",
        `{ tool: e2e-read-prerequisite, args: { e2e_test_path: "${target}", project_root: "${tmpDir}" } }`
      )
    );

    expect(result.toolResult).toEqual({
      e2eTest: "elsewhere",
      flow: "elsewhere",
      executionPrerequisite: "Signed in",
    });
    expect(parseFlow(await onDisk("prereq-path")).steps).toEqual([
      {
        kind: "tool",
        name: "e2e-read-prerequisite",
        args: { e2e_test_path: target, project_root: tmpDir },
      },
    ]);
  });

  it("keeps the devices list when recording a scoped teardown, so the YAML stays scoped", async () => {
    // `devices` is a scope, not a target: with it stripped, a correctly scoped
    // teardown recorded as a bare `- tool: stop-all-simulator-servers`, which
    // IS the machine-wide sweep — so hand-running the step from the YAML (the
    // create-flow skill's manual-execution strategy) reaped every device on the
    // machine. Replay rebinds the scope to the run device regardless, so
    // keeping it costs portability nothing.
    const registry = createMockRegistry({
      "stop-all-simulator-servers": {
        result: { stopped: 1 },
        inputSchema: { properties: { devices: {} } },
      },
    });
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "teardown-test", project_root: tmpDir }
    );
    await tool.execute(
      {},
      stepLine(
        "teardown-test",
        `{ tool: stop-all-simulator-servers, args: { devices: [${UDID}] } }`
      )
    );

    // Ran live scoped to the recording's device…
    expect(registry.invokeTool).toHaveBeenCalledWith("stop-all-simulator-servers", {
      devices: [UDID],
    });
    // …and the recorded step still reads as the scoped teardown it was.
    expect(parseFlow(await onDisk("teardown-test")).steps).toEqual([
      {
        kind: "tool",
        name: "stop-all-simulator-servers",
        args: { devices: [UDID] },
      },
    ]);
  });

  it("does not record a step whose tool is not registered in the registry", async () => {
    const registry = createMockRegistry({}); // no tools registered
    const tool = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "missing-tool", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await tool.execute(
      {},
      stepLine("missing-tool", "{ tool: nonexistent-tool, args: {} }")
    );

    expect(result.message).toMatch(/^Not recorded: .*Tool "nonexistent-tool" not found/);
    // Flow file should remain unchanged
    const content = await readFlowFile("missing-tool");
    const flow = parseFlow(content);
    expect(flow.steps).toEqual([]);
  });
});

// ── flow-finish-recording ────────────────────────────────────────────

describe("flow-finish-recording", () => {
  it("returns summary with prerequisite and clears that recording", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "finish-test", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "finish-test", project_root: tmpDir, message: "Step 1" }
    );

    const result = await flowFinishRecordingTool.execute(
      {},
      { name: "finish-test", project_root: tmpDir }
    );

    expect(result.message).toContain("finish-test");
    expect(result.executionPrerequisite).toBe(PREREQ);
    expect(result.steps).toBe(1);
    expect(result.summary).toEqual(["1. echo: Step 1"]);

    // The recording is gone — no more steps can be added to it.
    await expect(
      flowInsertEchoTool.execute(
        {},
        { name: "finish-test", project_root: tmpDir, message: "after finish" }
      )
    ).rejects.toThrow("No active recording");
  });

  it("leaves other recordings in progress untouched", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "finish-one", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowStartRecordingTool.execute(
      {},
      {
        udid: OTHER_UDID,
        name: "keep-going",
        project_root: tmpDir,
        executionPrerequisite: PREREQ,
      }
    );

    await flowFinishRecordingTool.execute({}, { name: "finish-one", project_root: tmpDir });

    const result = await flowInsertEchoTool.execute(
      {},
      { name: "keep-going", project_root: tmpDir, message: "still open" }
    );
    expect(result.message).toContain("keep-going");
    expect(parseFlow(await readFlowFile("keep-going")).steps).toEqual([
      { kind: "echo", message: "still open" },
    ]);
  });

  it("throws when that flow has no recording in progress", async () => {
    await expect(
      flowFinishRecordingTool.execute({}, { name: "not-recording", project_root: tmpDir })
    ).rejects.toThrow("No active recording");
  });

  it("handles empty flow", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "empty", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await flowFinishRecordingTool.execute(
      {},
      { name: "empty", project_root: tmpDir }
    );

    expect(result.steps).toBe(0);
    expect(result.summary).toEqual([]);
  });

  it("calling finish twice throws on the second call", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "double-finish", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowFinishRecordingTool.execute({}, { name: "double-finish", project_root: tmpDir });

    // Second call should fail — the recording was cleared
    await expect(
      flowFinishRecordingTool.execute({}, { name: "double-finish", project_root: tmpDir })
    ).rejects.toThrow("No active recording");
  });

  it("returns the file path so the agent knows where it was written", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "path-check", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const result = await flowFinishRecordingTool.execute(
      {},
      { name: "path-check", project_root: tmpDir }
    );

    expect(result.path).toContain(path.join(".argent", "e2e"));
    expect(result.path).toContain("path-check.yaml");
  });

  it("summary includes both echo and tool steps", async () => {
    const registry = createMockRegistry({
      tap: { result: { ok: true } },
    });
    const addStep = createFlowAddStepTool(registry);

    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "summary-test", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "summary-test", project_root: tmpDir, message: "Before tap" }
    );
    await addStep.execute({}, stepLine("summary-test", "{ tool: tap, args: { x: 0.5 } }"));

    const result = await flowFinishRecordingTool.execute(
      {},
      { name: "summary-test", project_root: tmpDir }
    );
    expect(result.summary).toEqual(["1. echo: Before tap", '2. tool: tap {"x":0.5}']);
  });

  // `idle` has no recorder command — it is written by hand into the YAML,
  // which the finish re-reads. Without a case here it fell through to the
  // `tool:` default and the summary described the step as a tool call.
  it("summarizes a hand-written idle step as the wait it is", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "idle-summary", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "idle-summary.yaml"),
      `executionPrerequisite: ${JSON.stringify(PREREQ)}\nsteps:\n  - await: { idle: true }\n`,
      "utf8"
    );

    const result = await flowFinishRecordingTool.execute(
      {},
      { name: "idle-summary", project_root: tmpDir }
    );

    expect(result.summary).toEqual(["1. await: screen idle"]);
  });

  it("uses file-facing target labels in gesture summaries", async () => {
    const name = "gesture-target-summary";
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name, project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", `${name}.yaml`),
      serializeFlow({
        executionPrerequisite: PREREQ,
        steps: [
          {
            kind: "tap",
            selector: { text: "Tap me" },
          },
          {
            kind: "long-press",
            x: 0.25,
            y: 0.75,
          },
          {
            kind: "swipe",
            from: { selector: { text: "Card", loose: true } },
            direction: "left",
          },
          {
            kind: "swipe",
            from: { x: 0.1, y: 0.2 },
            to: { selector: { identifier: "destination" } },
          },
        ],
      })
    );

    const result = await flowFinishRecordingTool.execute({}, { name, project_root: tmpDir });

    expect(result.summary).toEqual([
      '1. tap: {"text":"Tap me"}',
      "2. long-press: (0.25, 0.75)",
      '3. swipe: left from "Card"',
      '4. swipe: to {"id":"destination"} from (0.1, 0.2)',
    ]);
  });

  it("renders swipe options and by-deltas so distinct gestures stay distinguishable", async () => {
    const name = "swipe-options-summary";
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name, project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    // Raw YAML on purpose: `momentum: true` is normalized to absent by the
    // parser, so step 2 IS a plain `swipe: left` and must render without noise.
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", `${name}.yaml`),
      [
        `executionPrerequisite: ${PREREQ}`,
        "steps:",
        "  - swipe: { direction: left, momentum: false }",
        "  - swipe: { direction: left, momentum: true }",
        "  - swipe: { direction: left, duration: 800 }",
        "  - swipe: { by: { x: -0.31 } }",
        "  - swipe: { direction: left, momentum: false, duration: 800 }",
        "",
      ].join("\n")
    );

    const result = await flowFinishRecordingTool.execute({}, { name, project_root: tmpDir });

    // `by` spelled exactly as the run report's stepTarget spells it.
    expect(result.summary).toEqual([
      "1. swipe: left (momentum-free)",
      "2. swipe: left",
      "3. swipe: left (800ms)",
      "4. swipe: by x=-0.31",
      "5. swipe: left (momentum-free, 800ms)",
    ]);
  });

  it("distinguishes contains, equals, and regex text comparisons in the summary", async () => {
    const name = "text-comparison-summary";
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name, project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", `${name}.yaml`),
      serializeFlow({
        executionPrerequisite: PREREQ,
        steps: [
          {
            kind: "await",
            condition: "text",
            selector: { identifier: "status" },
            expectedText: 'Ready "now"\nnext',
            textMatch: "contains",
          },
          {
            kind: "assert",
            condition: "text",
            selector: { identifier: "status" },
            expectedText: "Ready",
            textMatch: "equals",
          },
          {
            kind: "assert",
            condition: "text",
            selector: { identifier: "total" },
            expectedText: "^Total: \\$\\d+\\.\\d{2}$",
            textMatch: "matches",
          },
          {
            kind: "assert",
            condition: "text",
            selector: { identifier: "legacy-status" },
            expectedText: "Still running",
          },
        ],
      })
    );

    const result = await flowFinishRecordingTool.execute({}, { name, project_root: tmpDir });

    expect(result.summary).toEqual([
      '1. await: text {"id":"status"} contains "Ready \\"now\\"\\nnext"',
      '2. assert: text {"id":"status"} == "Ready"',
      '3. assert: text {"id":"total"} matches /^Total: \\$\\d+\\.\\d{2}$/',
      '4. assert: text {"id":"legacy-status"} contains "Still running"',
    ]);
  });

  it("renders when text guards with the same comparator spelling as await/assert", async () => {
    const name = "when-text-guard-summary";
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name, project_root: tmpDir, executionPrerequisite: PREREQ }
    );

    const guarded: FlowStep[] = [{ kind: "echo", message: "guarded" }];
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", `${name}.yaml`),
      serializeFlow({
        executionPrerequisite: PREREQ,
        steps: [
          {
            kind: "when",
            condition: {
              kind: "ui",
              condition: "text",
              selector: { identifier: "status" },
              expectedText: 'Ready "now"\nnext',
              textMatch: "contains",
            },
            steps: guarded,
          },
          {
            kind: "when",
            condition: {
              kind: "ui",
              condition: "text",
              selector: { identifier: "status" },
              expectedText: "Ready",
              textMatch: "equals",
            },
            steps: guarded,
          },
          {
            kind: "when",
            condition: {
              kind: "ui",
              condition: "text",
              selector: { identifier: "total" },
              expectedText: "^Total: \\$\\d+\\.\\d{2}$",
              textMatch: "matches",
            },
            steps: [...guarded, { kind: "echo", message: "and again" }],
          },
        ],
      })
    );

    const result = await flowFinishRecordingTool.execute({}, { name, project_root: tmpDir });

    expect(result.summary).toEqual([
      '1. when: text {"id":"status"} contains "Ready \\"now\\"\\nnext" (1 step)',
      '2. when: text {"id":"status"} == "Ready" (1 step)',
      '3. when: text {"id":"total"} matches /^Total: \\$\\d+\\.\\d{2}$/ (2 steps)',
    ]);
  });
});

// ── flow-execute ─────────────────────────────────────────────────────

describe("flow-execute", () => {
  // An iOS-shaped id so resolveDevice classifies it without listing devices,
  // and the runner never shells out to a real status bar (no `expect` steps).
  const DEVICE = "00000000-0000-0000-0000-0000000000ab";

  it("executes all steps in order", async () => {
    const registry = createMockRegistry({
      tap: { result: { tapped: true } },
      screenshot: {
        result: { url: "http://img", path: "/tmp/img.png" },
        outputHint: "image",
      },
    });
    const addStep = createFlowAddStepTool(registry);
    const runFlow = createRunFlowTool(registry);

    // Build a flow
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "run-test", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    await flowInsertEchoTool.execute(
      {},
      { name: "run-test", project_root: tmpDir, message: "Tap button" }
    );
    await addStep.execute({}, stepLine("run-test", "{ tool: tap, args: { x: 0.5 } }"));
    await flowInsertEchoTool.execute(
      {},
      { name: "run-test", project_root: tmpDir, message: "Take screenshot" }
    );
    await addStep.execute({}, stepLine("run-test", "{ tool: screenshot, args: {} }"));
    await flowFinishRecordingTool.execute({}, { name: "run-test", project_root: tmpDir });

    // Reset mock call counts
    vi.mocked(registry.invokeTool).mockClear();

    // Run the flow
    const result = await runFlow.execute(
      {},
      { name: "run-test", project_root: tmpDir, prerequisiteAcknowledged: true, device: DEVICE }
    );
    assertFlowRunResult(result);

    expect(result.flow).toBe("run-test");
    expect(result.executionPrerequisite).toBe(PREREQ);
    expect(result.ok).toBe(true);
    expect(result.steps).toHaveLength(4);

    // Echoes
    expect(result.steps[0]).toMatchObject({ kind: "echo", status: "pass", message: "Tap button" });
    expect(result.steps[2]).toMatchObject({
      kind: "echo",
      status: "pass",
      message: "Take screenshot",
    });

    // Tool calls
    expect(result.steps[1]).toMatchObject({
      kind: "tool",
      status: "pass",
      tool: "tap",
      result: { tapped: true },
      args: { x: 0.5 },
    });
    expect(result.steps[3]).toMatchObject({
      kind: "tool",
      status: "pass",
      tool: "screenshot",
      result: { url: "http://img", path: "/tmp/img.png" },
      outputHint: "image",
      args: {},
    });

    expect(registry.invokeTool).toHaveBeenCalledTimes(2);
  });

  it("propagates the request's telemetry attribution to each tool step", async () => {
    const registry = createMockRegistry({
      tap: { result: { ok: true } },
      swipe: { result: { ok: true } },
    });
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "tele-run.yaml"),
      serializeFlow({
        executionPrerequisite: "",
        steps: [
          { kind: "tool", name: "tap", args: { x: 0.5 } },
          { kind: "echo", message: "between" },
          { kind: "tool", name: "swipe", args: { direction: "up" } },
        ],
      })
    );

    const release = vi.fn();
    const recordChildInvocation = vi.fn((_id: string, _args?: unknown) => release);
    const ctx = { artifacts: {}, recordChildInvocation } as unknown as ToolContext;

    await runFlow.execute({}, { name: "tele-run", project_root: tmpDir, device: DEVICE }, ctx);

    // Only the two tool steps dispatch; the echo step records nothing.
    expect(recordChildInvocation).toHaveBeenCalledTimes(2);
    const ids = recordChildInvocation.mock.calls.map((c) => c[0]);
    expect(new Set(ids).size).toBe(2);
    // Each step's own args reach the recorder so per-step platform can be derived.
    expect(recordChildInvocation).toHaveBeenNthCalledWith(1, ids[0], { x: 0.5 });
    expect(recordChildInvocation).toHaveBeenNthCalledWith(2, ids[1], { direction: "up" });
    expect(registry.invokeTool).toHaveBeenNthCalledWith(
      1,
      "tap",
      { x: 0.5 },
      expect.objectContaining({ toolInvocationId: ids[0], recordChildInvocation })
    );
    expect(registry.invokeTool).toHaveBeenNthCalledWith(
      2,
      "swipe",
      { direction: "up" },
      expect.objectContaining({ toolInvocationId: ids[1], recordChildInvocation })
    );
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("stops on first error", async () => {
    const registry = createMockRegistry({
      tap: { result: null, throws: true },
    });
    const runFlow = createRunFlowTool(registry);

    // Manually write a flow file in YAML format
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [
        { kind: "tool", name: "tap", args: { x: 0.5 } },
        { kind: "echo", message: "Should not reach" },
      ],
    });
    await fs.writeFile(path.join(dir, "error-test.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "error-test", project_root: tmpDir, device: DEVICE }
    );
    assertFlowRunResult(result);

    // tap errors (recorded), the trailing echo is skipped.
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]).toMatchObject({
      kind: "tool",
      status: "error",
      tool: "tap",
      reason: expect.stringContaining("failed"),
    });
    expect(result.steps[1]).toMatchObject({ kind: "echo", status: "skip" });
    expect(result.ok).toBe(false);
  });

  it("throws when flow file does not exist", async () => {
    const registry = createMockRegistry({});
    const runFlow = createRunFlowTool(registry);

    await expect(
      runFlow.execute({}, { name: "nonexistent", project_root: tmpDir })
    ).rejects.toThrow();
  });

  it("carries outputHint from tool definition", async () => {
    const registry = createMockRegistry({
      screenshot: {
        result: { url: "http://img" },
        outputHint: "image",
      },
    });
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "Ready",
      steps: [{ kind: "tool", name: "screenshot", args: { udid: "A" } }],
    });
    await fs.writeFile(path.join(dir, "hint-test.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "hint-test", project_root: tmpDir, prerequisiteAcknowledged: true, device: DEVICE }
    );
    assertFlowRunResult(result);

    expect(result.steps[0]).toMatchObject({
      kind: "tool",
      outputHint: "image",
    });
  });

  it("returns executionPrerequisite from the flow file", async () => {
    const registry = createMockRegistry({});
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "App freshly reloaded",
      steps: [{ kind: "echo", message: "Start" }],
    });
    await fs.writeFile(path.join(dir, "prereq-test.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "prereq-test", project_root: tmpDir, prerequisiteAcknowledged: true, device: DEVICE }
    );

    expect(result.executionPrerequisite).toBe("App freshly reloaded");
  });

  it("spells the control characters of the executionPrerequisite it returns", async () => {
    const runFlow = createRunFlowTool(createMockRegistry({}));
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "prereq-forged.yaml"),
      serializeFlow({
        executionPrerequisite: "logged in\nPASS\r\u001b[1A\u009b",
        steps: [{ kind: "echo", message: "Start" }],
      })
    );

    const result = await runFlow.execute(
      {},
      {
        name: "prereq-forged",
        project_root: tmpDir,
        prerequisiteAcknowledged: true,
        device: DEVICE,
      }
    );

    expect(result.executionPrerequisite).toBe("logged in\\nPASS\\r\\u001b[1A\\u009b");
  });

  it("returns a notice when prerequisite exists but is not acknowledged", async () => {
    const registry = createMockRegistry({});
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "Device unlocked",
      steps: [{ kind: "echo", message: "Hello" }],
    });
    await fs.writeFile(path.join(dir, "gated.yaml"), content);

    const result = await runFlow.execute({}, { name: "gated", project_root: tmpDir });

    expect(result).toMatchObject({
      e2eTest: "gated",
      flow: "gated",
      notice: expect.stringContaining("prerequisite"),
      executionPrerequisite: "Device unlocked",
    });
    // Should NOT have a steps array — it's a notice, not a run result
    expect(result).not.toHaveProperty("steps");
    // Nor any device work: this answer stands in for e2e-read-prerequisite,
    // which is hidden from MCP.
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("runs normally when prerequisite exists and is acknowledged", async () => {
    const registry = createMockRegistry({
      tap: { result: { ok: true } },
    });
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "Device unlocked",
      steps: [{ kind: "tool", name: "tap", args: { x: 0.5 } }],
    });
    await fs.writeFile(path.join(dir, "ack-test.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "ack-test", project_root: tmpDir, prerequisiteAcknowledged: true, device: DEVICE }
    );

    expect(result).toHaveProperty("steps");
    expect((result as { steps: unknown[] }).steps).toHaveLength(1);
    expect(registry.invokeTool).toHaveBeenCalledTimes(1);
  });

  it("runs normally when prerequisite is empty and not acknowledged", async () => {
    const registry = createMockRegistry({
      tap: { result: { ok: true } },
    });
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [{ kind: "tool", name: "tap", args: { x: 0.5 } }],
    });
    await fs.writeFile(path.join(dir, "no-gate.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "no-gate", project_root: tmpDir, device: DEVICE }
    );

    expect(result).toHaveProperty("steps");
    expect((result as { steps: unknown[] }).steps).toHaveLength(1);
    expect(registry.invokeTool).toHaveBeenCalledTimes(1);
  });

  it("returns notice when prerequisiteAcknowledged is explicitly false", async () => {
    const registry = createMockRegistry({});
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "App on settings page",
      steps: [{ kind: "echo", message: "Hello" }],
    });
    await fs.writeFile(path.join(dir, "explicit-false.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "explicit-false", project_root: tmpDir, prerequisiteAcknowledged: false }
    );

    expect(result).toMatchObject({
      flow: "explicit-false",
      notice: expect.stringContaining("prerequisite"),
      executionPrerequisite: "App on settings page",
    });
    expect(result).not.toHaveProperty("steps");
  });

  it("executes an empty flow (zero steps) successfully", async () => {
    const registry = createMockRegistry({});
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [],
    });
    await fs.writeFile(path.join(dir, "empty-flow.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "empty-flow", project_root: tmpDir, device: DEVICE }
    );

    expect(result).toHaveProperty("steps");
    expect((result as { steps: unknown[] }).steps).toEqual([]);
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("executes a flow with only echo steps (no registry calls)", async () => {
    const registry = createMockRegistry({});
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [
        { kind: "echo", message: "First" },
        { kind: "echo", message: "Second" },
        { kind: "echo", message: "Third" },
      ],
    });
    await fs.writeFile(path.join(dir, "echo-only.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "echo-only", project_root: tmpDir, device: DEVICE }
    );

    expect(result).toHaveProperty("steps");
    const steps = (result as { steps: { kind: string; status: string; message?: string }[] }).steps;
    expect(steps).toHaveLength(3);
    expect(steps.map((s) => ({ kind: s.kind, status: s.status, message: s.message }))).toEqual([
      { kind: "echo", status: "pass", message: "First" },
      { kind: "echo", status: "pass", message: "Second" },
      { kind: "echo", status: "pass", message: "Third" },
    ]);
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("error mid-flow reports preceding successful steps", async () => {
    const registry = createMockRegistry({
      tap: { result: { tapped: true } },
      swipe: { result: null, throws: true },
    });
    const runFlow = createRunFlowTool(registry);

    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [
        { kind: "echo", message: "Start" },
        { kind: "tool", name: "tap", args: { x: 0.5 } },
        { kind: "tool", name: "swipe", args: { direction: "up" } },
        { kind: "echo", message: "Should not reach" },
      ],
    });
    await fs.writeFile(path.join(dir, "mid-error.yaml"), content);

    const result = await runFlow.execute(
      {},
      { name: "mid-error", project_root: tmpDir, device: DEVICE }
    );

    expect(result).toHaveProperty("steps");
    const steps = (result as { steps: { kind: string }[] }).steps;
    // echo, tap success, swipe error — then the trailing echo is skipped.
    expect(steps).toHaveLength(4);
    expect(steps[0]).toMatchObject({ kind: "echo", status: "pass", message: "Start" });
    expect(steps[1]).toMatchObject({
      kind: "tool",
      status: "pass",
      tool: "tap",
      result: { tapped: true },
    });
    expect(steps[2]).toMatchObject({
      kind: "tool",
      status: "error",
      tool: "swipe",
      reason: expect.stringContaining("failed"),
    });
    expect(steps[3]).toMatchObject({ kind: "echo", status: "skip" });
  });

  it("sleeps the step's delayMs before executing it", async () => {
    const registry = createMockRegistry({ tap: { result: { tapped: true } } });
    const runFlow = createRunFlowTool(registry);
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    // Small delay: the step's configured delayMs is honored before the tool
    // runs. The magnitude is irrelevant to the regression guard — without the
    // delay this completes in ~0ms, so a 25ms wait still proves the behavior
    // while keeping the test off a real ~300ms sleep.
    const delayMs = 25;
    await fs.writeFile(
      path.join(dir, "pre-delay.yaml"),
      serializeFlow({
        executionPrerequisite: "",
        steps: [{ kind: "tool", name: "tap", args: { x: 0.5 }, delayMs }],
      })
    );
    const start = Date.now();
    await runFlow.execute({}, { name: "pre-delay", project_root: tmpDir, device: DEVICE });
    expect(Date.now() - start).toBeGreaterThanOrEqual(delayMs - 5);
  });

  it("does not interfere with active recording state", async () => {
    const registry = createMockRegistry({
      tap: { result: { ok: true } },
    });
    const runFlow = createRunFlowTool(registry);
    const addStep = createFlowAddStepTool(registry);

    // A flow to run in the recording's own project AND one in another project —
    // replay must be inert for the recording either way, and a replay under a
    // different project_root is exactly what a second agent's run looks like.
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [{ kind: "tool", name: "tap", args: { x: 0.1 } }],
    });
    for (const root of [tmpDir, otherDir]) {
      const dir = path.join(root, ".argent", "flows");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "side-effect.yaml"), content);
    }

    // Start recording a different flow
    await flowStartRecordingTool.execute(
      {},
      { udid: UDID, name: "recording", project_root: tmpDir, executionPrerequisite: PREREQ }
    );
    const before = await getRecordingSession(tmpDir, "recording");
    expect(before).toBeDefined();

    // Execute saved flows — neither should affect the active recording
    await runFlow.execute({}, { name: "side-effect", project_root: tmpDir, device: DEVICE });
    await runFlow.execute({}, { name: "side-effect", project_root: otherDir, device: DEVICE });

    // The recording still points at the flow it was opened for, in its own
    // project — a replay elsewhere must not rebind name/root/file.
    const after = await getRecordingSession(tmpDir, "recording");
    expect(after).toBe(before);
    expect(after).toMatchObject({
      name: "recording",
      projectRoot: tmpDir,
      filePath: path.join(tmpDir, ".argent", "e2e", "recording.yaml"),
    });

    // We should still be able to add steps to the recording…
    const result = await flowInsertEchoTool.execute(
      {},
      { name: "recording", project_root: tmpDir, message: "still recording" }
    );
    expect(result.message).toContain("recording");
    await addStep.execute({}, stepLine("recording", "{ tool: tap, args: { x: 0.9 } }"));

    // …and they land in the original flow's file, not the replayed project's.
    expect(parseFlow(await readFlowFile("recording")).steps).toEqual([
      { kind: "echo", message: "still recording" },
      { kind: "tool", name: "tap", args: { x: 0.9 } },
    ]);
    await expect(readFlowFile("recording", otherDir)).rejects.toThrow();
  });
});

// ── saved-flow name spelling ─────────────────────────────────────────

/**
 * The `name` branch has to hold the same on-disk-spelling invariant the
 * e2e_test_path branch holds: a case-insensitive filesystem (APFS, NTFS) opens
 * snap.yaml for "Snap", and the name — not the file — is what keys the report
 * and __baselines__/, so the run would seed baselines in a directory no entry
 * carries and fail on the first case-sensitive checkout. Every case here reads
 * the directory LISTING, which returns stored bytes on every platform, so they
 * decide identically on case-sensitive (Linux CI) and case-insensitive
 * filesystems.
 */
describe("saved-flow name spelling", () => {
  const DEVICE = "00000000-0000-0000-0000-0000000000ab";

  async function writeFlowFile(basename: string): Promise<string> {
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, basename);
    await fs.writeFile(
      filePath,
      serializeFlow({ executionPrerequisite: "", steps: [{ kind: "echo", message: "hi" }] }),
      "utf8"
    );
    return filePath;
  }

  it("rejects a name the filesystem would case-fold, handing back the on-disk name", async () => {
    await writeFlowFile("snap.yaml");

    const err = await resolveFlowSource({ name: "Snap", project_root: tmpDir }).then(
      () => null,
      (e: unknown) => e as Error
    );

    // The refusal must name the phantom spelling, the real directory entry,
    // and the stake — then hand back a name, not an e2e_test_path: the caller
    // passed a name and may have no filesystem to spell a path against.
    expect(err?.message).toContain('Invalid e2e test name "Snap"');
    expect(err?.message).toContain('matched it case-insensitively to "snap.yaml"');
    expect(err?.message).toContain("__baselines__");
    expect(err?.message).toContain('Pass name "snap".');
    expect(err?.message).not.toContain("e2e_test_path");
  });

  it("suggests a rename when the on-disk flow's extension case is unaddressable", async () => {
    // upper.YAML is reachable by no name at all — this branch always builds
    // "<name>.yaml" — and `argent flow list` omits it, so the only honest
    // recovery is the rename.
    await writeFlowFile("upper.YAML");

    const err = await resolveFlowSource({ name: "upper", project_root: tmpDir }).then(
      () => null,
      (e: unknown) => e as Error
    );

    expect(err?.message).toContain('matched it case-insensitively to "upper.YAML"');
    expect(err?.message).toContain(
      'Rename "upper.YAML" to "upper.yaml" to run it — e2e test files must be lowercase .yaml.'
    );
    expect(err?.message).not.toContain("Pass name");
  });

  it("accepts the exact on-disk spelling, mixed case included", async () => {
    // Byte-for-byte is the contract — not lowercasing: a flow really saved as
    // MixedCase.yaml runs under exactly that name.
    const filePath = await writeFlowFile("MixedCase.yaml");

    await expect(resolveFlowSource({ name: "MixedCase", project_root: tmpDir })).resolves.toEqual({
      filePath,
      flowName: "MixedCase",
      viaUpload: false,
    });
  });

  it("leaves a name that matches nothing as an ordinary missing flow", async () => {
    // No entry case-folds to "nonexistent.yaml", so this is not a spelling
    // problem at all: resolution succeeds and the read reports the absence,
    // exactly as before this gate existed.
    await writeFlowFile("other.yaml");
    const registry = createMockRegistry({});

    await expect(resolveFlowSource({ name: "nonexistent", project_root: tmpDir })).resolves.toEqual(
      {
        filePath: path.join(tmpDir, ".argent", "e2e", "nonexistent.yaml"),
        flowName: "nonexistent",
        viaUpload: false,
      }
    );

    const err = await createRunFlowTool(registry)
      .execute({}, { name: "nonexistent", project_root: tmpDir, device: DEVICE })
      .then(
        () => null,
        (e: unknown) => e as Error
      );
    expect(err?.message).toContain("ENOENT");
    expect(err?.message).not.toContain("case-insensitively");
  });

  it("skips the check when the flows directory's listing is unavailable", async () => {
    // An execute-only flows directory refuses the listing while still opening
    // the file (here: no .argent/e2e at all). An unreadable listing vouches
    // for nothing, so it must refuse nothing — the later read reports absence.
    await expect(resolveFlowSource({ name: "unlisted", project_root: tmpDir })).resolves.toEqual({
      filePath: path.join(tmpDir, ".argent", "e2e", "unlisted.yaml"),
      flowName: "unlisted",
      viaUpload: false,
    });
  });

  it("trusts a boundary-materialized upload over the local flows directory", async () => {
    // A remote client's upload lands in a temp dir this server itself named
    // from `name`, so listing it could only agree with itself; the listing that
    // could disagree is the client's, on a host this process cannot read. The
    // co-located snap.yaml below is what THIS host happens to hold at the same
    // path — checking against it would reject a legitimate remote run.
    await writeFlowFile("snap.yaml");
    const uploaded = path.join(os.tmpdir(), "argent-file-input-abc", "Snap.yaml");

    await expect(
      resolveFlowSource(
        { name: "Snap", project_root: tmpDir, e2e_test_file: uploaded },
        {
          clientPath: path.join(tmpDir, ".argent", "flows", "Snap.yaml"),
          presentOnHost: false,
          viaUpload: true,
        }
      )
    ).resolves.toEqual({ filePath: uploaded, flowName: "Snap", viaUpload: true });
  });

  it("flow-execute refuses the mis-cased name before running any step", async () => {
    const registry = createMockRegistry({ tap: { result: { tapped: true } } });
    await writeFlowFile("checkout.yaml");

    await expect(
      createRunFlowTool(registry).execute(
        {},
        { name: "Checkout", project_root: tmpDir, device: DEVICE }
      )
    ).rejects.toThrow('Pass name "checkout".');
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("flow-read-prerequisite refuses the same name flow-execute would", async () => {
    // Both tools resolve through resolveFlowSource, so the pre-flight cannot
    // answer for a spelling the run itself refuses.
    await writeFlowFile("checkout.yaml");

    await expect(
      flowReadPrerequisiteTool.execute({}, { name: "Checkout", project_root: tmpDir })
    ).rejects.toThrow('Invalid e2e test name "Checkout"');
  });
});

// ── flow-read-prerequisite ───────────────────────────────────────────

describe("flow-read-prerequisite", () => {
  it("reads the prerequisite from a saved flow", async () => {
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "App on home screen",
      steps: [{ kind: "echo", message: "Step 1" }],
    });
    await fs.writeFile(path.join(dir, "read-test.yaml"), content);

    const result = await flowReadPrerequisiteTool.execute(
      {},
      { name: "read-test", project_root: tmpDir }
    );

    expect(result.e2eTest).toBe("read-test");
    expect(result.flow).toBe("read-test");
    expect(result.executionPrerequisite).toBe("App on home screen");
  });

  it("returns empty string when flow has no prerequisite", async () => {
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const content = serializeFlow({
      executionPrerequisite: "",
      steps: [{ kind: "echo", message: "Hello" }],
    });
    await fs.writeFile(path.join(dir, "empty-prereq.yaml"), content);

    const result = await flowReadPrerequisiteTool.execute(
      {},
      { name: "empty-prereq", project_root: tmpDir }
    );

    expect(result.flow).toBe("empty-prereq");
    expect(result.executionPrerequisite).toBe("");
  });

  it("throws when the flow file does not exist", async () => {
    await expect(
      flowReadPrerequisiteTool.execute({}, { name: "nonexistent", project_root: tmpDir })
    ).rejects.toThrow();
  });

  it("advertises exactly one of name and e2e_test_path as the flow source", () => {
    // The pre-flight must offer the same source contract as the run it
    // precedes — a schema still requiring `name` would leave e2e_test_path flows
    // unaddressable and silently answer for a saved flow of the same stem.
    const schema = zodObjectToJsonSchema(flowReadPrerequisiteTool.zodSchema!);
    expect(schema).toMatchObject({
      type: "object",
      properties: {
        name: { type: "string" },
        e2e_test_path: { type: "string" },
      },
    });
    // Neither source may be `required`: the exactly-one rule cannot be a
    // top-level oneOf (tool-input-schema-contract.test.ts), so the zod
    // superRefine enforces it and the description states it.
    expect(schema.required as string[]).not.toContain("name");
    expect(schema.required as string[]).not.toContain("e2e_test_path");
    expect(flowReadPrerequisiteTool.description).toMatch(/one and only one/i);
  });

  it("reads a boundary-verified e2e_test_path's prerequisite, not the saved flow of the same stem", async () => {
    // Two flows share the stem "gate": the saved copy under .argent/flows and
    // an explicit file elsewhere. The e2e_test_path call must answer with the
    // explicit file's contract and the basename-derived name — exactly what
    // flow-execute would run for the same params — never the saved copy's.
    const savedDir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(savedDir, { recursive: true });
    await fs.writeFile(
      path.join(savedDir, "gate.yaml"),
      serializeFlow({ executionPrerequisite: "SAVED-COPY: HOME screen", steps: [] })
    );
    const elsewhere = path.join(tmpDir, "elsewhere");
    await fs.mkdir(elsewhere, { recursive: true });
    const explicitPath = path.join(elsewhere, "gate.yaml");
    await fs.writeFile(
      explicitPath,
      serializeFlow({ executionPrerequisite: "SHARED-COPY: DETAIL screen", steps: [] })
    );

    const result = await flowReadPrerequisiteTool.execute(
      {},
      { project_root: tmpDir, e2e_test_path: explicitPath },
      {
        artifacts: new ArtifactStore(),
        fileInputs: {
          e2e_test_path: {
            clientPath: explicitPath,
            presentOnHost: true,
            viaUpload: false,
            statVerified: true,
          },
        },
      }
    );

    expect(result.flow).toBe("gate");
    expect(result.executionPrerequisite).toBe("SHARED-COPY: DETAIL screen");
  });

  it("rejects a raw e2e_test_path that skipped the boundary even when the file exists", async () => {
    // Same gate as flow-execute: without boundary evidence an explicit path
    // must not be read — otherwise this tool would hand out prerequisites for
    // arbitrary server files the run tool itself refuses to touch.
    const rawPath = path.join(tmpDir, "raw.yaml");
    await fs.writeFile(rawPath, serializeFlow({ executionPrerequisite: "raw", steps: [] }));

    await expect(
      flowReadPrerequisiteTool.execute({}, { project_root: tmpDir, e2e_test_path: rawPath })
    ).rejects.toThrow("e2e_test_path file-input boundary");
  });

  it("rejects a presence-only e2e_test_path without the client-stat match", async () => {
    // presentOnHost alone is satisfiable by a hand-crafted stat-less wrapper;
    // the read must require the same statVerified evidence flow-execute does,
    // not a weaker copy of the gate.
    const presentPath = path.join(tmpDir, "present.yaml");
    await fs.writeFile(presentPath, serializeFlow({ executionPrerequisite: "p", steps: [] }));

    await expect(
      flowReadPrerequisiteTool.execute(
        {},
        { project_root: tmpDir, e2e_test_path: presentPath },
        {
          artifacts: new ArtifactStore(),
          fileInputs: {
            e2e_test_path: { clientPath: presentPath, presentOnHost: true, viaUpload: false },
          },
        }
      )
    ).rejects.toThrow("e2e_test_path file-input boundary");
  });

  it("rejects direct callers that provide both flow sources", async () => {
    // Direct execute() bypasses zod, so resolveFlowSource's own exactly-one
    // copy must refuse before either file is consulted.
    await expect(
      flowReadPrerequisiteTool.execute(
        {},
        { name: "gate", project_root: tmpDir, e2e_test_path: path.join(tmpDir, "gate.yaml") }
      )
    ).rejects.toThrow("exactly one e2e test source");
  });

  it("rejects direct callers that provide NEITHER flow source", async () => {
    await expect(flowReadPrerequisiteTool.execute({}, { project_root: tmpDir })).rejects.toThrow(
      "exactly one e2e test source"
    );
  });
});

describe("the e2e-add-step schema the CLI tests hand-copy", () => {
  // Three CLI test files encode this schema as a fixture — `run-help.test.ts`,
  // `flag-parser.test.ts` and `run-flow-add-step-payload.test.ts` — because
  // `@argent/cli` does not depend on the tool-server and so cannot derive it.
  // That makes drift silent in the direction that matters: relaxing the real
  // schema here (making `project_root` optional, reviving `args`) leaves all
  // three green while the CLI's `--args` handling and help output are decided
  // by a schema nothing resembles any more.
  //
  // So the guard lives on this side, where the schema is. If this fails,
  // update those three fixtures in the same change.
  const CLI_FIXTURE_PROPERTIES = ["name", "project_root", "step", "udid", "tree", "shutdown"];
  const CLI_FIXTURE_RETIRED = ["command", "args", "delayMs"];
  const CLI_FIXTURE_REQUIRED = ["name", "project_root"];

  it("still declares exactly the properties and required keys those fixtures encode", () => {
    const schema = zodObjectToJsonSchema(
      createFlowAddStepTool({} as unknown as Registry).zodSchema!
    ) as { properties: Record<string, { not?: object }>; required?: string[] };

    expect(Object.keys(schema.properties).sort()).toEqual(
      [...CLI_FIXTURE_PROPERTIES, ...CLI_FIXTURE_RETIRED].sort()
    );
    expect([...(schema.required ?? [])].sort()).toEqual([...CLI_FIXTURE_REQUIRED].sort());
    // The retired shape the CLI and the MCP adapter match: an empty `not`.
    for (const key of CLI_FIXTURE_RETIRED) expect(schema.properties[key]?.not).toEqual({});
    expect(schema).not.toHaveProperty("additionalProperties");
  });
});

// ── summarizeStep rendering ──────────────────────────────────────────
//
// summarizeStep is the single spelling shared by the recorder's per-step
// `recorded` line and flow-finish-recording's `summary`. `times` (tap),
// `duration` (long-press) and `delayMs` (tool) change what replays, so a
// summary that drops them misdescribes the file. flow-step-definitions.test.ts
// pins one case per kind; these add the `delayMs` shapes that reach the
// renderer only through a parse — `soon`, `.nan`, `"2000"` are not numbers and
// `-5` is negative. (`0` is not one of them: a step line can carry it and
// `serializeFlow` writes it back out; it is here because it is the falsy number
// the runner's own gate turns on.)
describe("summarizeStep rendering", () => {
  it("renders a tap's times count", () => {
    // A recorded selector spells the id key `identifier`; selectorToYaml maps it
    // to the file's `id` spelling, so the rendered line reads {"id":…}.
    expect(summarizeStep({ kind: "tap", selector: { identifier: "b" }, times: 2 }, 1)).toBe(
      '1. tap: {"id":"b"} ×2'
    );
    expect(summarizeStep({ kind: "tap", x: 0.5, y: 0.3 }, 1)).toBe("1. tap: (0.5, 0.3)");
  });

  it("renders the count it was given, across the range the file can carry", () => {
    // Every other assertion that renders a count uses `times: 2`, so replacing
    // `×${step.times}` with a constant `×2` left the whole suite green. The rest
    // of the range is reachable: gesture-tap takes clickCount up to 10, a
    // `tap:` step takes it as `times`, and parseTapTimes admits 2..10. Under
    // that mutation a recorded triple-tap renders `×2` on the `recorded` line —
    // the author's only per-step view of what was appended.
    expect(summarizeStep({ kind: "tap", selector: { identifier: "b" }, times: 3 }, 1)).toBe(
      '1. tap: {"id":"b"} ×3'
    );
    expect(summarizeStep({ kind: "tap", x: 0.5, y: 0.3, times: 10 }, 1)).toBe(
      "1. tap: (0.5, 0.3) ×10"
    );
  });

  it("never renders ×1 — the file can't carry times: 1", () => {
    // parseTapTimes normalizes `times: 1` to absent, so a valid flow file never
    // spells a single tap with a count. summarizeStep renders the file's
    // spelling, so a stray in-memory `times: 1` must read as a plain tap, not ×1.
    expect(summarizeStep({ kind: "tap", x: 0.5, y: 0.3, times: 1 }, 1)).toBe("1. tap: (0.5, 0.3)");
    expect(summarizeStep({ kind: "tap", selector: { identifier: "b" }, times: 1 }, 1)).toBe(
      '1. tap: {"id":"b"}'
    );
  });

  it("renders a multi-field selector independently of its key order", () => {
    // A step's `recorded` line renders the in-memory selector, whose key order
    // comes from the source object; the finish summary renders the one from
    // `parseSelector`, whose key order comes from the zod schema. The two must
    // read the same.
    const a = summarizeStep({ kind: "tap", selector: { identifier: "b", text: "Go" } }, 1);
    const b = summarizeStep({ kind: "tap", selector: { text: "Go", identifier: "b" } }, 1);
    expect(a).toBe(b);
    expect(a).toBe('1. tap: {"id":"b","text":"Go"}');
  });

  it("renders a long-press hold duration", () => {
    expect(
      summarizeStep({ kind: "long-press", selector: { text: "Row" }, duration: 1200 }, 3)
    ).toBe('3. long-press: {"text":"Row"} for 1200ms');
    expect(summarizeStep({ kind: "long-press", x: 0.4, y: 0.5 }, 3)).toBe(
      "3. long-press: (0.4, 0.5)"
    );
  });

  it("renders a launch step's app, per-platform map included", () => {
    // `launch` and `run` are the two kinds the recorder builds besides tap and
    // tool, so both reach the author through `recorded` — yet mutating either
    // arm to a constant used to fail nothing. A per-platform launch map is not
    // recorder-reachable (the rewrite only maps a plain bundleId), but it is
    // the arm's other branch and finish-recording renders it.
    expect(summarizeStep({ kind: "launch", app: "com.acme.app" }, 1)).toBe(
      "1. launch: com.acme.app"
    );
    expect(
      summarizeStep({ kind: "launch", app: { ios: "com.acme.app", android: "com.acme" } }, 2)
    ).toBe('2. launch: {"ios":"com.acme.app","android":"com.acme"}');
  });

  it("renders a run step's target as the file spells it", () => {
    // The as-written YAML path, not a resolved absolute one — the summary
    // quotes the file so a reader can find the line they are being told about.
    expect(summarizeStep({ kind: "run", flow: "login.yaml" }, 1)).toBe("1. run: login.yaml");
    expect(summarizeStep({ kind: "run", flow: "../shared/login.yaml" }, 5)).toBe(
      "5. run: ../shared/login.yaml"
    );
  });

  it("renders a tool step's pre-step delay", () => {
    expect(
      summarizeStep({ kind: "tool", name: "screenshot", args: { scale: 0.2 }, delayMs: 500 }, 4)
    ).toBe('4. tool: screenshot {"scale":0.2} (after 500ms)');
    expect(summarizeStep({ kind: "tool", name: "screenshot", args: {} }, 4)).toBe(
      "4. tool: screenshot {}"
    );
  });

  // `fromYamlStep` copies `delayMs` across without checking its type and
  // `validateFlow` does not check it either, so a hand-edited non-number
  // survives a parse and reaches the renderer. The line must describe what the
  // RUNNER does with such a value — it gates on truthiness and hands the raw
  // value to setTimeout — not what `typeof` says about it, since the two
  // disagree in both directions.
  const toolStepWithDelay = (yamlDelay: string) =>
    parseFlow(
      `executionPrerequisite: ""\nsteps:\n  - tool: screenshot\n    args: {}\n    delayMs: ${yamlDelay}\n`
    ).steps[0];

  it("renders no delay for a hand-edited delayMs the runner will not sleep", () => {
    // `soon` coerces to NaN, which setTimeout floors to an immediate tick.
    expect(summarizeStep(toolStepWithDelay("soon"), 4)).toBe("4. tool: screenshot {}");
    // `.nan` IS a number, so a `typeof` check announced `(after NaNms)` — but
    // it is falsy, so the runner's gate skips the sleep entirely.
    expect(summarizeStep(toolStepWithDelay(".nan"), 4)).toBe("4. tool: screenshot {}");
    // Same tick, same silence: neither reaches setTimeout's 1ms floor.
    expect(summarizeStep(toolStepWithDelay("0"), 4)).toBe("4. tool: screenshot {}");
    expect(summarizeStep(toolStepWithDelay("-5"), 4)).toBe("4. tool: screenshot {}");
  });

  it("renders the delay a quoted number really sleeps", () => {
    // A quoted numeric is an ordinary slip in the post-finish hand edit, and it is
    // not inert: the runner's gate is truthiness, and setTimeout coerces the
    // string, so this waits two real seconds on every replay. A `typeof` check
    // rendered nothing at all for it.
    expect(summarizeStep(toolStepWithDelay('"2000"'), 4)).toBe(
      "4. tool: screenshot {} (after 2000ms)"
    );
  });
});
