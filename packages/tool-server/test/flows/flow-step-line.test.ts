import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import {
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  Registry,
  ToolExecutionError,
} from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// A step line (`e2e-add-step { step }`) runs one YAML step with the runner and
// saves it only when it passes. The runner's tree is served directly.
let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
  })),
}));

import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { flowSetVarsTool } from "../../src/tools/flows/flow-set-vars";
import { createFlowTreeTool } from "../../src/tools/flows/flow-tree-tool";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { fetchFlowTree } from "../../src/tools/flows/flow-tree";
import {
  __resetRecordingsForTesting,
  getRecordingSession,
  parseFlow,
  runDeferredShutdown,
} from "../../src/tools/flows/flow-utils";
import { restoreLaunch, type RecordingRunState } from "../../src/tools/flows/flow-run";
import { ArtifactStore } from "../../src/artifacts";
import { InvalidToolInputError } from "../../src/utils/capability";
import { unsupportedOnApksim } from "../../src/utils/apksim";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const DEVICE = "emulator-5554";
const OTHER = "emulator-5556";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;
let calls: Array<{ tool: string; args: Record<string, unknown> }>;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "View", children: [], ...partial };
}

function serve(children: DescribeNode[]): void {
  currentTree = () => n({ role: "Screen", frame: FULL, children: structuredClone(children) });
}

const LOCK = n({
  role: "StaticText",
  label: "Lock screen",
  identifier: "android:id/title",
  frame: { x: 0.1, y: 0.4, width: 0.5, height: 0.05 },
});

function registry(onTap?: () => Promise<void>): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      calls.push({ tool: id, args });
      if (id === "gesture-tap") {
        await onTap?.();
        return { tapped: true };
      }
      if (id === "restart-app") return { restarted: true };
      if (id === "launch-app") return { launched: true };
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    resolveService: vi.fn(async () => ({ isReady: () => true })),
  } as unknown as Registry;
}

async function start(name: string, executionPrerequisite = "on the home screen"): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    { udid: DEVICE, name, project_root: tmpDir, executionPrerequisite }
  );
}

function addStep(
  name: string,
  step: string,
  extra: { udid?: string; tree?: boolean; shutdown?: boolean } = {},
  reg = registry()
) {
  return createFlowAddStepTool(reg).execute(
    {},
    { name, project_root: tmpDir, udid: DEVICE, step, ...extra }
  );
}

function filePath(name: string): string {
  return path.join(tmpDir, ".argent", "e2e", `${name}.yaml`);
}

async function savedSteps(name: string) {
  return parseFlow(await fs.readFile(filePath(name), "utf8")).steps;
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    return { message: (err as Error).message, code: getFailureSignal(err)?.error_code };
  }
  throw new Error("expected the call to fail");
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-step-line-"));
  calls = [];
  __resetRecordingsForTesting();
  vi.mocked(fetchFlowTree).mockClear();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("a step line", () => {
  it("does a passed tap and saves the step, with the element its selector matched", async () => {
    serve([LOCK]);
    await start("tour");

    const result = await addStep("tour", "tap: { text: Lock screen }");

    expect(result).toMatchObject({
      message: "Recorded step 1.",
      recorded: '1. tap: {"text":"Lock screen"}',
      stepCount: 1,
      savedTo: filePath("tour"),
      resolved: [
        {
          selector: 'text="Lock screen"',
          matched: 'StaticText "Lock screen" id=android:id/title  (0.1,0.4,0.5,0.05)',
        },
      ],
    });
    expect(calls.filter((c) => c.tool === "gesture-tap")).toEqual([
      { tool: "gesture-tap", args: { udid: DEVICE, x: 0.35, y: expect.closeTo(0.425, 9) } },
    ]);
    expect(await savedSteps("tour")).toEqual([{ kind: "tap", selector: { text: "Lock screen" } }]);
  });

  it("saves nothing when the step fails, and gives the runner's reason", async () => {
    serve([LOCK]);
    await start("miss");
    const before = await fs.readFile(filePath("miss"), "utf8");

    const result = await addStep("miss", "tap: { text: Wi-Fi }");

    expect(result.message).toMatch(/^Not recorded: .*Wi-Fi/);
    expect(result).not.toHaveProperty("recorded");
    expect(result).not.toHaveProperty("savedTo");
    expect(result).toMatchObject({ resolved: [{ selector: 'text="Wi-Fi"' }] });
    expect(result.resolved?.[0]).not.toHaveProperty("matched");
    expect(calls.filter((c) => c.tool === "gesture-tap")).toEqual([]);
    expect(await fs.readFile(filePath("miss"), "utf8")).toBe(before);
  });

  it("gives one resolved entry for each selector of a when: guard and its tap", async () => {
    serve([LOCK]);
    await start("guard");

    const result = await addStep(
      "guard",
      ["when: { visible: { text: Lock screen } }", "steps:", "  - tap: { text: Lock screen }"].join(
        "\n"
      )
    );

    expect(result.message).toBe("Recorded step 1.");
    expect(result.resolved).toEqual([
      expect.objectContaining({ selector: 'text="Lock screen"', matched: expect.any(String) }),
      expect.objectContaining({ selector: 'text="Lock screen"', matched: expect.any(String) }),
    ]);
  });

  it("does not save a when: whose guard is not met, and gives the guard's entry and no match", async () => {
    serve([LOCK]);
    await start("unmet");

    const result = await addStep(
      "unmet",
      "{ when: { visible: { text: Allow } }, steps: [ { tap: { text: Allow } } ] }"
    );

    expect(result.message).toMatch(/^Not recorded: the guard visible text="Allow" /);
    expect(result.resolved).toEqual([{ selector: 'text="Allow"' }]);
    expect(calls.filter((c) => c.tool === "gesture-tap")).toEqual([]);
  });

  it("takes a list of one step, a loose step and a multi-line block, and leaves out comments", async () => {
    serve([LOCK]);
    await start("shapes");

    await addStep("shapes", "- tap: { text: Lock screen }");
    await addStep("shapes", "tap: Lock screen # the row");
    await addStep("shapes", "tap:\n  on: { text: Lock screen }\n  times: 2");

    expect(await savedSteps("shapes")).toEqual([
      { kind: "tap", selector: { text: "Lock screen" } },
      { kind: "tap", selector: { text: "Lock screen", loose: true } },
      { kind: "tap", selector: { text: "Lock screen" }, times: 2 },
    ]);
    expect(await fs.readFile(filePath("shapes"), "utf8")).not.toContain("the row");
  });

  it.each([
    ["two steps", "- wait: 1\n- wait: 2", "Send one step. The text holds 2 steps."],
    ["a YAML error", "tap: { text: [", "the step is not valid YAML"],
    ["an unknown key", "tap: { idd: x }", "idd"],
  ])("refuses %s before anything runs", async (_case, step, text) => {
    serve([LOCK]);
    await start("bad");

    const refused = await failure(addStep("bad", step));

    expect(refused.code).toBe(FAILURE_CODES.FLOW_FILE_INVALID);
    expect(refused.message).toContain(text);
    expect(calls).toEqual([]);
  });

  it.each([[1], [2]])("refuses a version %i e2e test file", async (version) => {
    serve([LOCK]);
    await start("old");
    (await getRecordingSession(tmpDir, "old"))!.flow = parseFlow(
      `version: ${version}\nexecutionPrerequisite: on the home screen\nsteps: []\n`
    );

    const refused = await failure(addStep("old", "tap: { text: Lock screen }"));

    expect(refused.message).toContain("Step lines record version 3 e2e tests only.");
    expect(calls).toEqual([]);
  });

  it("refuses a step that the e2e test file would refuse, before the step runs", async () => {
    serve([LOCK]);
    await start("prereq");

    const refused = await failure(addStep("prereq", "launch: com.android.settings"));

    expect(refused.code).toBe(FAILURE_CODES.FLOW_E2E_HAS_PREREQUISITE);
    expect(calls).toEqual([]);
  });

  it("binds the recording to the device it started on", async () => {
    serve([LOCK]);
    await start("bound");
    await addStep("bound", "tap: { text: Lock screen }");

    const refused = await failure(addStep("bound", "tap: { text: Lock screen }", { udid: OTHER }));

    expect(refused.message).toContain(`This recording runs on ${DEVICE}.`);
    expect(calls.filter((c) => c.tool === "gesture-tap")).toHaveLength(1);
  });

  it("keeps the recording bound to its start device when its first step line saves nothing", async () => {
    serve([LOCK]);
    await start("unbound");
    await addStep("unbound", "tap: { text: Nope }");

    const refused = await failure(
      addStep("unbound", "tap: { text: Lock screen }", { udid: OTHER })
    );
    const result = await addStep("unbound", "tap: { text: Lock screen }");

    expect(refused.message).toContain(`This recording runs on ${DEVICE}.`);
    expect(calls.filter((c) => c.tool === "gesture-tap")).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ udid: DEVICE }) }),
    ]);
    expect(result.message).toBe("Recorded step 1.");
  });

  it("lets a Chromium launch that failed be sent again", async () => {
    serve([LOCK]);
    const CHR = "chromium-cdp-9222";
    await flowStartRecordingTool.execute({}, { udid: CHR, name: "chr", project_root: tmpDir });
    await addStep("chr", "echo: before the launch", { udid: CHR });
    await addStep("chr", "launch: { chromium: ./app }", { udid: CHR });
    const attaching = registry();
    vi.mocked(attaching.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: async () => {},
    }));

    const result = await addStep("chr", "launch: { chromium: ./app }", { udid: CHR }, attaching);

    expect(result.message).toBe("Recorded step 2.");
  });

  it("runs two step lines of one recording one after the other", async () => {
    serve([LOCK]);
    await start("serial");
    const events: string[] = [];
    let tap = 0;
    const reg = registry(async () => {
      const id = ++tap;
      events.push(`start ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      events.push(`end ${id}`);
    });

    const results = await Promise.all([
      addStep("serial", "tap: { text: Lock screen }", {}, reg),
      addStep("serial", "tap: { text: Lock screen }", {}, reg),
    ]);

    expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(results.map((r) => r.stepCount).sort()).toEqual([1, 2]);
  });

  it("returns the tree after a step that passed, unless asked not to", async () => {
    serve([LOCK]);
    await start("tree");

    const result = await addStep("tree", "tap: { text: Lock screen }");
    const without = await addStep("tree", "tap: { text: Lock screen }", { tree: false });

    expect(result.tree).toContain('StaticText "Lock screen" id=android:id/title');
    expect(without).not.toHaveProperty("tree");
  });

  it("returns the tree after a step that failed only when asked", async () => {
    serve([LOCK]);
    await start("failed-tree");

    const result = await addStep("failed-tree", "tap: { text: Wi-Fi }");
    const asked = await addStep("failed-tree", "tap: { text: Wi-Fi }", { tree: true });

    expect(result).not.toHaveProperty("tree");
    expect(asked.tree).toContain('StaticText "Lock screen" id=android:id/title');
  });

  it("returns no tree for a step that types a secret", async () => {
    serve([LOCK]);
    await start("secret");

    const result = await addStep("secret", "echo: '{{secret:PIN}}'", { tree: true });

    expect(result.message).toBe("Recorded step 1. No tree: the step types a secret.");
    expect(result).not.toHaveProperty("tree");
  });

  it("records a step into the shutdown: block", async () => {
    serve([LOCK]);
    await start("cleanup");

    const result = await addStep("cleanup", "tap: { text: Lock screen }", { shutdown: true });

    expect(result).toMatchObject({ message: "Recorded shutdown step 1.", stepCount: 1 });
    const flow = parseFlow(await fs.readFile(filePath("cleanup"), "utf8"));
    expect(flow.steps).toEqual([]);
    expect(flow.shutdown).toEqual([{ kind: "tap", selector: { text: "Lock screen" } }]);
  });

  it("answers a tool: step with what the tool answered", async () => {
    serve([LOCK]);
    await start("tool");

    const result = await addStep(
      "tool",
      "tool: restart-app\nargs: { bundleId: com.android.settings }"
    );

    expect(result).toMatchObject({ message: "Recorded step 1.", toolResult: { restarted: true } });
  });

  it("refuses a step that runs a recording tool", async () => {
    serve([LOCK]);
    await start("nested");

    const refused = await failure(addStep("nested", "tool: e2e-start-recording"));

    expect(refused.message).toContain("e2e-start-recording is a recording tool");
    expect(calls).toEqual([]);
  });
});

describe("a step line that runs a fragment", () => {
  const MISS =
    "version: 3\nsteps:\n  - tap: { text: Missing }\nshutdown:\n  - tap: { text: Lock screen }\n";
  const PASS =
    "version: 3\nsteps:\n  - tap: { text: Lock screen }\nshutdown:\n  - tap: { text: Lock screen }\n";

  async function fragment(name: string, yaml: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath(name)), { recursive: true });
    await fs.writeFile(filePath(name), yaml);
  }

  it("lists only the selectors of the step, not those of the fragment shutdown run after a failure", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "frag-fail", project_root: tmpDir }
    );
    await fragment("miss", MISS);

    const result = await addStep("frag-fail", "run: miss.yaml");

    expect(result.message).toContain("the shutdown: of the fragment ran now");
    expect(result.resolved).toEqual([{ selector: 'text="Missing"' }]);
  });

  it("keeps the pin of a step line that ran while a fragment shutdown ran", async () => {
    let gate: Promise<void> | undefined;
    let open!: () => void;
    let entered!: () => void;
    const inTap = new Promise<void>((resolve) => (entered = resolve));
    const reg = registry(async () => {
      if (!gate) return;
      entered();
      await gate;
    });
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "race", project_root: tmpDir });
    await fragment(
      "echo",
      "version: 3\nsteps:\n  - echo: hi\nshutdown:\n  - tap: { text: Lock screen }\n"
    );
    await addStep("race", "run: echo.yaml", {}, reg);
    gate = new Promise<void>((resolve) => (open = resolve));
    const cleanup = addStep("race", "echo: last", { shutdown: true }, reg);
    await inTap;
    gate = undefined;
    await addStep("race", "launch: com.android.settings", {}, reg);
    open();
    await cleanup;
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.android.settings",
    });
  });

  it("keeps the pin of a fragment shutdown that ran while a step line ran", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let entered!: () => void;
    let relaunched!: () => void;
    const inTap = new Promise<void>((resolve) => (entered = resolve));
    const onB = new Promise<void>((resolve) => (relaunched = resolve));
    // No tap before the one held here.
    const reg = registry(async () => {
      entered();
      await gate;
    });
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      const answer = await invoke(id, args);
      if (args.bundleId === "com.example.b") relaunched();
      return answer;
    }) as Registry["invokeTool"];
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "mirror", project_root: tmpDir }
    );
    await fragment(
      "relaunch",
      "version: 3\nsteps:\n  - echo: hi\nshutdown:\n  - launch: com.example.b\n"
    );
    await addStep("mirror", "launch: com.android.settings", {}, reg);
    await addStep("mirror", "run: relaunch.yaml", {}, reg);
    const tap = addStep("mirror", "tap: { text: Lock screen }", {}, reg);
    await inTap;
    const cleanup = addStep("mirror", "echo: last", { shutdown: true }, reg);
    await onB;
    // The fragment shutdown wrote its pin back before the tap line ends.
    const session = await getRecordingSession(tmpDir, "mirror");
    for (
      let i = 0;
      i < 200 && session?.runner?.state.treeTarget?.bundleId !== "com.example.b";
      i++
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(session?.runner?.state.treeTarget?.bundleId).toBe("com.example.b");
    open();
    await Promise.all([tap, cleanup]);
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.example.b",
    });
  });

  it("runs the fragment shutdown at finish on the app the later step lines pinned", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "frag-pin", project_root: tmpDir }
    );
    await fragment("pass", PASS);
    await addStep("frag-pin", "run: pass.yaml");
    await addStep("frag-pin", "launch: com.android.settings");
    vi.mocked(fetchFlowTree).mockClear();

    await flowFinishRecordingTool.execute({}, { name: "frag-pin", project_root: tmpDir });

    expect(vi.mocked(fetchFlowTree).mock.calls.at(-1)?.[2]).toEqual({
      bundleId: "com.android.settings",
    });
  });
});

describe("e2e-tree during a recording", () => {
  it("reads with the app a step-line launch pinned", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "pinned", project_root: tmpDir }
    );
    await addStep("pinned", "launch: com.android.settings");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.android.settings",
    });
  });

  it("reads with the app a launch-app tool step line pinned", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "tool-pin", project_root: tmpDir }
    );
    await addStep("tool-pin", "{ tool: launch-app, args: { bundleId: com.android.settings } }");
    await addStep("tool-pin", "tap: { text: Lock screen }");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.android.settings",
    });
  });

  it("reads unpinned on a device with no recording", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "pinned", project_root: tmpDir }
    );
    await addStep("pinned", "launch: com.android.settings");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: OTHER });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toBeUndefined();
  });
});

describe("a step line that fails", () => {
  // A list whose rows move up by one row at each swipe; the target is never in it.
  function scrollingList(rows: number): () => DescribeNode {
    let swipes = 0;
    currentTree = () =>
      n({
        role: "Screen",
        frame: FULL,
        children: [
          n({
            role: "ScrollView",
            identifier: "list",
            frame: { x: 0, y: 0.1, width: 1, height: 0.8 },
            children: Array.from({ length: rows }, (_, i) =>
              n({
                role: "StaticText",
                label: `Row ${i + swipes}`,
                frame: { x: 0, y: 0.1 + i * 0.1, width: 1, height: 0.1 },
              })
            ),
          }),
        ],
      });
    return () => {
      swipes++;
      return currentTree();
    };
  }

  function swipingRegistry(
    okSwipes: number,
    error = "No scrollable view at the point (0.5, 0.5)"
  ): Registry {
    const reg = registry();
    const invoke = reg.invokeTool;
    let sent = 0;
    const swiped = scrollingList(8);
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id !== "gesture-swipe") return invoke(id, args);
      calls.push({ tool: id, args });
      if (sent >= okSwipes) throw new Error(error);
      sent++;
      swiped();
      return { swiped: true };
    }) as Registry["invokeTool"];
    return reg;
  }

  it("changes neither the file nor the session, and returns no tree", async () => {
    serve([LOCK]);
    await start("same");
    await addStep("same", "tap: { text: Lock screen }");
    const session = (await getRecordingSession(tmpDir, "same"))!;
    const before = await fs.readFile(filePath("same"), "utf8");

    const result = await addStep("same", "await: { visible: { text: Welcome }, timeout: 2000 }");

    expect(result.message).toMatch(
      /^Not recorded: .*Welcome.*\. The e2e test file did not change\.$/
    );
    expect(result).not.toHaveProperty("tree");
    expect(result).not.toHaveProperty("stepCount");
    expect(await fs.readFile(filePath("same"), "utf8")).toBe(before);
    expect(session.flow.steps).toHaveLength(1);
  });

  it("returns no savedTo in client mode", async () => {
    serve([LOCK]);
    const root = path.join(os.tmpdir(), "not-on-this-host", "project");
    const ctx = {
      artifacts: new ArtifactStore(),
      fileInputs: { project_root: { clientPath: root, presentOnHost: false, viaUpload: false } },
    };
    await flowStartRecordingTool.execute(
      {},
      {
        udid: DEVICE,
        name: "remote",
        project_root: root,
        executionPrerequisite: "on the home screen",
      },
      ctx
    );
    const tool = createFlowAddStepTool(registry());
    const params = { name: "remote", project_root: root, udid: DEVICE };

    const failed = await tool.execute({}, { ...params, step: "tap: { text: Wi-Fi }" }, ctx);
    const passed = await tool.execute({}, { ...params, step: "tap: { text: Lock screen }" }, ctx);

    expect(failed.message).toMatch(/^Not recorded:/);
    expect(failed).not.toHaveProperty("savedTo");
    expect(passed).toMatchObject({ stepCount: 1, savedTo: expect.anything() });
  });

  it("says how many times a scroll-to scrolled before it failed, and returns the tree", async () => {
    await start("scroll");
    const before = await fs.readFile(filePath("scroll"), "utf8");

    const result = await addStep(
      "scroll",
      "scroll-to: { target: { text: Nowhere }, within: { id: list } }",
      {},
      swipingRegistry(3)
    );

    expect(result.message).toContain("The e2e test file did not change.");
    expect(result.message).toContain(
      "The step scrolled 3 times before it failed, and the e2e test file does not have this change. The tree shows the screen now."
    );
    expect(result.tree).toContain("ScrollView id=list");
    expect(await fs.readFile(filePath("scroll"), "utf8")).toBe(before);
  });

  it("says how many times a scroll-to scrolled before a swipe threw", async () => {
    await start("reset");

    const result = await addStep(
      "reset",
      "scroll-to: { target: { text: Nowhere }, within: { id: list } }",
      {},
      swipingRegistry(3, "simulator-server connection reset")
    );

    expect(result.message).toMatch(/^Not recorded: simulator-server connection reset\. /);
    expect(result.message).toContain("The step scrolled 3 times before it failed");
    expect(result.tree).toContain("ScrollView id=list");
  });

  it("says that a type: step may have typed when the keyboard failed", async () => {
    serve([
      n({
        role: "TextField",
        identifier: "pin",
        frame: { x: 0.1, y: 0.4, width: 0.5, height: 0.05 },
      }),
    ]);
    await start("typing");

    // The fake registry has no keyboard tool, so the call throws after the focus tap.
    const result = await addStep("typing", "type: { into: { id: pin }, text: '1234' }");

    expect(calls.map((c) => c.tool)).toContain("gesture-tap");
    expect(result.message).toContain("The step may have typed a part of its text before it failed");
    expect(result.tree).toContain("id=pin");
  });

  it("gives no note and no tree for a scroll-to that failed before its first scroll", async () => {
    await start("still");

    const result = await addStep(
      "still",
      "scroll-to: { target: { text: Nowhere }, within: { id: list } }",
      {},
      swipingRegistry(0)
    );

    expect(result.message).toMatch(/^Not recorded: nothing scrolls/);
    expect(result.message).not.toContain("before it failed");
    expect(result).not.toHaveProperty("tree");
  });

  it("says that a launch may have stopped the app when restart-app failed", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "relaunch", project_root: tmpDir }
    );
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "restart-app") throw new Error("the app did not start");
      return invoke(id, args);
    }) as Registry["invokeTool"];

    const result = await addStep("relaunch", "launch: com.android.settings", {}, reg);

    expect(result.message).toContain(
      "The step may have stopped com.android.settings before it failed"
    );
    expect(result.tree).toContain('"Lock screen"');
  });

  // Shaped as restart-app raises them before it stops anything: same class,
  // code, and stage. flow-launch-refusal.test.ts checks the real errors.
  it.each([
    [
      "refused its input",
      () =>
        new InvalidToolInputError(
          "com.example.other does not declare the URL scheme 'acme', so a link with it would " +
            "not open the app. ... The app was not stopped.",
          { failure_stage: "ios_launch_url_scheme_undeclared" }
        ),
    ],
    ["refused a url on apksim", () => unsupportedOnApksim("launching with `url`")],
    [
      "could not read the app container",
      () =>
        new FailureError(
          "Could not read the URL schemes of com.example.other on SIM, so the URL was not opened.",
          {
            error_code: FAILURE_CODES.IOS_RESTART_LAUNCH_FAILED,
            failure_stage: "ios_launch_url_app_container",
            failure_area: "tool_server",
            error_kind: "subprocess",
          }
        ),
    ],
    [
      "could not approve the scheme",
      () =>
        new FailureError(
          "Could not approve the URL scheme 'acme' for com.example.other on SIM, so the URL was " +
            "not opened.",
          {
            error_code: FAILURE_CODES.IOS_RESTART_LAUNCH_FAILED,
            failure_stage: "ios_launch_url_scheme_approval",
            failure_area: "tool_server",
            error_kind: "subprocess",
          }
        ),
    ],
    [
      "found no activity for the url before the stop",
      () =>
        new FailureError(
          "com.example.other has no activity that accepts the URL. Check the intent filter in " +
            "its manifest (action VIEW, category DEFAULT, and the URL's scheme and host). " +
            "The app was not stopped.",
          {
            error_code: FAILURE_CODES.ANDROID_RESTART_FAILED,
            failure_stage: "android_restart_url_not_taken",
            failure_area: "tool_server",
            error_kind: "subprocess",
          }
        ),
    ],
    [
      "found the app for the url not installed",
      () =>
        new FailureError(
          "Could not open the URL in com.example.other. It is not installed on emulator-5554: " +
            "install it with `reinstall-app`.",
          {
            error_code: FAILURE_CODES.ANDROID_RESTART_FAILED,
            failure_stage: "android_launch_url_not_installed",
            failure_area: "tool_server",
            error_kind: "not_found",
          }
        ),
    ],
  ])("keeps the pin and says nothing was stopped when restart-app %s", async (_n, refusal) => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "refused", project_root: tmpDir }
    );
    await addStep("refused", "launch: com.android.settings");
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      // As the registry throws it: the tool's error is the cause.
      if (id === "restart-app") {
        const err = refusal();
        throw new ToolExecutionError(id, err.message, { cause: err });
      }
      return invoke(id, args);
    }) as Registry["invokeTool"];

    const result = await addStep(
      "refused",
      'launch: { android: { app: com.example.other, url: "acme://x" } }',
      {},
      reg
    );
    vi.mocked(fetchFlowTree).mockClear();
    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(result.message).toMatch(/^Not recorded: restart-app failed: /);
    expect(result.message).not.toContain("may have stopped");
    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.android.settings",
    });
  });

  it("says the step may have stopped the app when the url found no activity after the stop", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "unresolved", project_root: tmpDir }
    );
    await addStep("unresolved", "launch: com.android.settings");
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "restart-app") {
        const err = new FailureError(
          "com.example.other has no activity that accepts the URL. Check the intent filter in " +
            "its manifest (action VIEW, category DEFAULT, and the URL's scheme and host): " +
            "Error: Activity not started, unable to resolve Intent",
          {
            error_code: FAILURE_CODES.ANDROID_RESTART_FAILED,
            failure_stage: "android_launch_url_unresolved",
            failure_area: "tool_server",
            error_kind: "subprocess",
          }
        );
        throw new ToolExecutionError(id, err.message, { cause: err });
      }
      return invoke(id, args);
    }) as Registry["invokeTool"];

    const result = await addStep(
      "unresolved",
      'launch: { android: { app: com.example.other, url: "acme://x" } }',
      {},
      reg
    );

    expect(result.message).toContain("may have stopped com.example.other");
  });

  it("says that a script ran when it failed", async () => {
    serve([LOCK]);
    await start("script");
    await fs.writeFile(path.join(tmpDir, "fail.mjs"), 'throw new Error("boom");\n');

    const result = await addStep("script", "script: { path: ../../fail.mjs }");

    expect(result.message).toMatch(/^Not recorded: /);
    expect(result.message).toContain("The step ran its script before it failed");
    expect(result.tree).toContain('"Lock screen"');
  });

  it("saves a file-panel stub with the panel kind that it armed", async () => {
    await start("panel");
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "file-panel") return { armed: true, mode: "answer", panelKind: "save" };
      return invoke(id, args);
    }) as Registry["invokeTool"];

    await addStep(
      "panel",
      "{ tool: file-panel, args: { action: stub, path: /tmp/out.txt } }",
      {},
      reg
    );
    await flowSetVarsTool.execute(
      {},
      { name: "panel", project_root: tmpDir, vars: { ACT: "stub" } }
    );
    await addStep(
      "panel",
      "{ tool: file-panel, args: { action: '{{var:ACT}}', path: /tmp/b.txt } }",
      {},
      reg
    );

    // The replay finds the file that the answer wrote and would arm an open panel.
    expect(await savedSteps("panel")).toEqual([
      {
        kind: "tool",
        name: "file-panel",
        args: { action: "stub", path: "/tmp/out.txt", panelKind: "save" },
      },
      {
        kind: "tool",
        name: "file-panel",
        args: { action: "{{var:ACT}}", path: "/tmp/b.txt", panelKind: "save" },
      },
    ]);
  });

  it("says that a tool: step ran its tool when the tool failed", async () => {
    serve([LOCK]);
    await start("tool-fail");
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "gesture-swipe") throw new Error("the swipe was cut short");
      return invoke(id, args);
    }) as Registry["invokeTool"];

    const result = await addStep(
      "tool-fail",
      "{ tool: gesture-swipe, args: { fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2 } }",
      {},
      reg
    );

    expect(result.message).toContain("The step ran the tool gesture-swipe before it failed");
    expect(result.tree).toBeDefined();
  });

  it("says that a when: ran a part of its steps", async () => {
    serve([LOCK]);
    await start("part");

    const result = await addStep(
      "part",
      [
        "when: { visible: { text: Lock screen } }",
        "steps:",
        "  - tap: { text: Lock screen }",
        "  - await: { visible: { text: Welcome }, timeout: 1000 }",
      ].join("\n")
    );

    expect(result.message).toContain("The step ran a part of its steps before it failed");
    expect(result.tree).toContain('"Lock screen"');
    expect(await savedSteps("part")).toEqual([]);
  });

  it("gives no note for a when: whose steps before the failed one only read the screen", async () => {
    serve([LOCK]);
    await start("reads");

    const result = await addStep(
      "reads",
      [
        "when: { visible: { text: Lock screen } }",
        "steps:",
        "  - assert: { visible: { text: Lock screen } }",
        "  - echo: hi",
        "  - tap: { text: Wi-Fi }",
      ].join("\n")
    );

    expect(result.message).toMatch(/^Not recorded: /);
    expect(result.message).not.toContain("before it failed");
    expect(result).not.toHaveProperty("tree");
  });

  it("gives the note and no tree for a step that typed a secret", async () => {
    serve([LOCK]);
    await start("pin");

    const result = await addStep(
      "pin",
      [
        "when: { visible: { text: Lock screen } }",
        "steps:",
        "  - tap: { text: Lock screen }",
        "  - echo: '{{secret:PIN}}'",
        "  - await: { visible: { text: Welcome }, timeout: 1000 }",
      ].join("\n")
    );

    expect(result.message).toContain("The step ran a part of its steps before it failed");
    expect(result.message).not.toContain("The tree shows the screen now.");
    expect(result.message).toContain("No tree: the step types a secret.");
    expect(result).not.toHaveProperty("tree");
  });

  it("says that a cancelled call was not recorded", async () => {
    serve([LOCK]);
    await start("cancel");
    const controller = new AbortController();

    const result = await createFlowAddStepTool(registry(async () => controller.abort())).execute(
      {},
      { name: "cancel", project_root: tmpDir, udid: DEVICE, step: "tap: { text: Lock screen }" },
      { artifacts: new ArtifactStore(), signal: controller.signal }
    );

    expect(result.message).toBe(
      "Not recorded: the call was cancelled. The e2e test file did not change."
    );
    expect(await savedSteps("cancel")).toEqual([]);
  });

  it("says to send the step again where a replay says to run the e2e test again", async () => {
    await start("boot");
    vi.mocked(fetchFlowTree).mockRejectedValue(
      new Error(
        "the accessibility tree of emulator-5554 could not be read: down. Boot the simulator " +
          "with `boot-device` (`force: true` when it is already booted), then run the e2e test again."
      )
    );
    try {
      const result = await addStep("boot", "tap: { text: Lock screen }");

      expect(result.message).toContain("then send the step again");
      expect(result.message).not.toContain("run the e2e test again");
    } finally {
      vi.mocked(fetchFlowTree).mockImplementation(async () => ({
        tree: currentTree(),
        source: "android-devtools",
      }));
    }
  });

  it("leaves quoted text in a reason as it is", async () => {
    serve([LOCK]);
    await start("quoted");

    const quoted = await addStep("quoted", 'tap: { text: "Run the e2e test again" }');
    const regex = await addStep("quoted", 'tap: { text: { matches: "Run the e2e test again" } }');

    expect(quoted.message).toContain('text="Run the e2e test again"');
    expect(regex.message).toContain("text=/Run the e2e test again/");
  });

  it("says that a step which passed but could not be saved ran", async () => {
    serve([LOCK]);
    await start("ended");
    const reg = registry(async () => {
      await flowFinishRecordingTool.execute({}, { name: "ended", project_root: tmpDir });
    });

    const refused = await failure(addStep("ended", "tap: { text: Lock screen }", {}, reg));

    expect(refused.message).toMatch(/^The step ran and passed, but it was not recorded\. /);
  });
});

describe("the removed command form", () => {
  beforeEach(async () => {
    serve([LOCK]);
    await start("old");
  });

  /** A call through the registry, which parses it with the tool's schema first. */
  async function invoke(params: Record<string, unknown>) {
    const reg = new Registry();
    reg.registerTool(createFlowAddStepTool(reg));
    const spy = vi.spyOn(reg, "invokeTool");
    const refused = await failure(
      reg.invokeTool("e2e-add-step", { name: "old", project_root: tmpDir, ...params })
    );
    expect(refused.code).toBe(FAILURE_CODES.TOOL_INPUT_INVALID);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await savedSteps("old")).toEqual([]);
    return refused.message;
  }

  it("refuses a call with `command`, `args` and `delayMs` and runs nothing", async () => {
    const message = await invoke({
      udid: DEVICE,
      command: "gesture-tap",
      args: JSON.stringify({ udid: DEVICE, x: 0.5, y: 0.82 }),
      delayMs: 500,
    });

    expect(message).toBe(
      '[Tool:e2e-add-step] Invalid params for tool "e2e-add-step": `step` is required ' +
        "(string) and was not provided; `command`: The `command` form is removed. " +
        "Send one step as YAML in `step`, for example `tap: { id: save }`. Get ids " +
        "and texts from e2e-tree. A point tap `tap: { x, y }` is the last choice; `args`: " +
        "Removed with `command`. Put the arguments in the `step` YAML; `delayMs`: Removed. For " +
        "a pause, send a `wait: <ms>` step before this one. You sent: `name`, `project_root`, " +
        "`udid`, `command`, `args`, `delayMs`."
    );
  });

  it("refuses a `command` that is not a string", async () => {
    expect(await invoke({ command: 42 })).toContain("`command`: The `command` form is removed.");
  });

  it("refuses it after step lines too", async () => {
    await addStep("old", "tap: { text: Lock screen }");
    const reg = new Registry();
    reg.registerTool(createFlowAddStepTool(reg));

    const refused = await failure(
      reg.invokeTool("e2e-add-step", {
        name: "old",
        project_root: tmpDir,
        step: "tap: { text: Lock screen }",
        udid: DEVICE,
        delayMs: 0,
      })
    );

    expect(refused.message).toContain("`delayMs`: Removed.");
    expect(await savedSteps("old")).toHaveLength(1);
  });
});

describe("a step line with what can go wrong around its run", () => {
  it("keeps a trailing space on the last line of a multi-line text", async () => {
    serve([LOCK]);
    await start("space");

    await addStep("space", 'echo: "first\\nlast "');

    expect(await savedSteps("space")).toEqual([{ kind: "echo", message: "first\nlast " }]);
  });

  it("checks the file with the steps saved by a step line that ran just before", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let entered!: () => void;
    const inTap = new Promise<void>((resolve) => (entered = resolve));
    const reg = registry(async () => {
      entered();
      await gate;
    });
    serve([LOCK]);
    await start("order");

    const tap = addStep("order", "tap: { text: Lock screen }", {}, reg);
    await inTap;
    // Not the first step once the tap is saved, so the prerequisite allows it.
    const launch = addStep("order", "launch: com.android.settings", {}, reg);
    open();

    expect((await tap).stepCount).toBe(1);
    expect(await launch).toMatchObject({ message: "Recorded step 2." });
  });

  it("refuses a shutdown step line before the queued fragment shutdown runs", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "drain", project_root: tmpDir, udid: DEVICE });
    await fs.writeFile(
      filePath("frag"),
      "version: 3\nsteps:\n  - echo: hi\nshutdown:\n  - tap: { text: Lock screen }\n"
    );
    await addStep("drain", "run: frag.yaml");

    const refused = await failure(
      addStep("drain", "tool: e2e-finish-recording", { shutdown: true })
    );
    const other = await failure(addStep("drain", "echo: last", { shutdown: true, udid: OTHER }));

    expect(refused.message).toContain("e2e-finish-recording is a recording tool");
    expect(other.message).toContain(`This recording runs on ${DEVICE}.`);
    expect(calls.filter((c) => c.tool === "gesture-tap")).toEqual([]);
    const result = await addStep("drain", "echo: last", { shutdown: true });
    expect(result.message).toContain("Recorded shutdown step 1.");
    expect(calls.filter((c) => c.tool === "gesture-tap")).toHaveLength(1);
  });

  it("keeps the start's device when its first step line cannot be saved", async () => {
    serve([LOCK]);
    await start("unsaved");
    const locked = registry(() => fs.chmod(filePath("unsaved"), 0o000));

    await failure(addStep("unsaved", "tap: { text: Lock screen }", {}, locked));
    await fs.chmod(filePath("unsaved"), 0o644);
    const other = await failure(addStep("unsaved", "tap: { text: Lock screen }", { udid: OTHER }));
    const result = await addStep("unsaved", "tap: { text: Lock screen }");

    expect(other.message).toContain(`This recording runs on ${DEVICE}.`);
    expect(result.message).toBe("Recorded step 1.");
  });

  it("lets a Chromium launch that could not be saved be sent again", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "chr-unsaved", project_root: tmpDir, udid: "chromium-cdp-9222" }
    );
    const CHR = "chromium-cdp-9222";
    await addStep("chr-unsaved", "echo: before the launch", { udid: CHR });
    let lock = true;
    const attaching = registry();
    vi.mocked(attaching.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: async () => {
        if (lock) await fs.chmod(filePath("chr-unsaved"), 0o000);
      },
    }));

    await failure(addStep("chr-unsaved", "launch: { chromium: ./app }", { udid: CHR }, attaching));
    await fs.chmod(filePath("chr-unsaved"), 0o644);
    lock = false;
    const result = await addStep(
      "chr-unsaved",
      "launch: { chromium: ./app }",
      { udid: CHR },
      attaching
    );

    expect(result.message).toBe("Recorded step 2.");
  });

  it("names the shown match of a visible check, not a hidden one before it", async () => {
    const go = (y: number, hidden?: true) =>
      n({ role: "Button", label: "Go", frame: { x: 0.1, y, width: 0.3, height: 0.05 }, hidden });
    serve([go(0.1, true), go(0.6)]);
    await start("shown");

    const result = await addStep("shown", "assert: { visible: { text: Go } }");

    expect(result.resolved).toEqual([
      { selector: 'text="Go"', matched: 'Button "Go"  (0.1,0.6,0.3,0.05)' },
    ]);
  });

  it("names the element a text check read", async () => {
    // An Android row that took its title's text gives way to the title.
    serve([
      n({
        role: "Cell",
        label: "Total 5",
        borrowedLabel: true,
        frame: { x: 0, y: 0.3, width: 1, height: 0.2 },
        children: [
          n({
            role: "StaticText",
            label: "Total 5",
            frame: { x: 0.1, y: 0.35, width: 0.5, height: 0.05 },
          }),
        ],
      }),
    ]);
    await start("text-check");

    const result = await addStep(
      "text-check",
      "assert: { text: { in: { text: Total }, equals: Total 5 } }"
    );

    expect(result.resolved).toEqual([
      { selector: 'text="Total"', matched: 'StaticText "Total 5"  (0.1,0.35,0.5,0.05)' },
    ]);
  });

  it("keeps no snapshot of a step that failed for the app check of a later one", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "snap", project_root: tmpDir, udid: "chromium-cdp-9222" }
    );
    const CHR = "chromium-cdp-9222";
    // A 600x372 PNG header: the snapshot key reads only the size.
    const png = Buffer.alloc(25);
    png.writeUInt32BE(600, 16);
    png.writeUInt32BE(372, 20);
    const shot = path.join(tmpDir, "shot.png");
    await fs.writeFile(shot, png);
    let cancel: AbortController | undefined;
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) =>
      id === "screenshot" ? { image: { hostPath: shot } } : invoke(id, args)
    ) as Registry["invokeTool"];
    vi.mocked(reg.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: async () => cancel?.abort(),
    }));
    const line = (step: string) => {
      const ctx = { artifacts: new ArtifactStore(), signal: cancel?.signal };
      return createFlowAddStepTool(reg).execute(
        {},
        { name: "snap", project_root: tmpDir, udid: CHR, step },
        ctx as never
      );
    };
    await line("echo: start");
    await fs.writeFile(
      filePath("snapfail"),
      "version: 3\nsteps:\n  - snapshot: home\n  - assert: { visible: { text: Gone } }\n"
    );
    // The snapshot is taken, the step fails after it, and it is not saved.
    expect((await line("run: snapfail.yaml")).message).toMatch(/^Not recorded: .*Gone/);
    cancel = new AbortController();
    expect((await line("launch: { chromium: ./a }")).message).toContain("cancelled");
    cancel = undefined;
    await line("launch: { chromium: ./b }");

    const again = await line("snapshot: home");

    expect(again.message).toContain("Baseline written: home__chromium-600x372.png");
    expect(again.message).not.toContain("different app");
  });

  it.each([
    ["the attached instance", []],
    ["the app a later saved attach named", ["launch: { chromium: ./b }"]],
  ])("keeps the saved snapshots on %s after a cancelled attach", async (_, later) => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "attach", project_root: tmpDir, udid: "chromium-cdp-9222" }
    );
    const CHR = "chromium-cdp-9222";
    const png = new PNG({ width: 8, height: 8 });
    png.data.fill(200);
    const shot = path.join(tmpDir, "shot.png");
    await fs.writeFile(shot, PNG.sync.write(png));
    let cancel: AbortController | undefined;
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) =>
      id === "screenshot" ? { image: { hostPath: shot } } : invoke(id, args)
    ) as Registry["invokeTool"];
    vi.mocked(reg.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: async () => cancel?.abort(),
    }));
    const line = (step: string) => {
      const ctx = { artifacts: new ArtifactStore(), signal: cancel?.signal };
      return createFlowAddStepTool(reg).execute(
        {},
        { name: "attach", project_root: tmpDir, udid: CHR, step },
        ctx as never
      );
    };
    expect((await line("snapshot: home")).message).toMatch(/^Recorded step 1\. Baseline written/);
    cancel = new AbortController();
    // The attach names the instance's app before the cancel, and the step is not saved.
    expect((await line("launch: { chromium: ./a }")).message).toContain("cancelled");
    cancel = undefined;
    for (const step of later) expect((await line(step)).message).toBe("Recorded step 2.");

    const again = await line("snapshot: home");

    // As in a replay of the saved file: the snapshot compares.
    expect(again.message).toBe(`Recorded step ${2 + later.length}.`);
  });

  it("keeps the saved snapshots on the attached instance after an attach that was not saved", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "unsaved", project_root: tmpDir, udid: "chromium-cdp-9222" }
    );
    const CHR = "chromium-cdp-9222";
    const png = new PNG({ width: 8, height: 8 });
    png.data.fill(200);
    const shot = path.join(tmpDir, "shot.png");
    await fs.writeFile(shot, PNG.sync.write(png));
    let edit: (() => Promise<void>) | undefined;
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) =>
      id === "screenshot" ? { image: { hostPath: shot } } : invoke(id, args)
    ) as Registry["invokeTool"];
    vi.mocked(reg.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: async () => edit?.(),
    }));
    const line = (step: string) =>
      createFlowAddStepTool(reg).execute(
        {},
        { name: "unsaved", project_root: tmpDir, udid: CHR, step },
        { artifacts: new ArtifactStore() } as never
      );
    await line("snapshot: home");
    const saved = await fs.readFile(filePath("unsaved"), "utf8");
    // A hand edit while the attach runs: the step passes, and the append fails.
    edit = () => fs.writeFile(filePath("unsaved"), "steps: [", "utf8");
    await expect(line("launch: { chromium: ./a }")).rejects.toThrow(/not recorded/);
    edit = undefined;
    await fs.writeFile(filePath("unsaved"), saved, "utf8");

    const again = await line("snapshot: home");

    expect(again.message).toBe("Recorded step 2.");
  });

  it.each([
    ["a step whose append failed", "snapshot: other", true],
    ["an attach whose append failed", "launch: { chromium: ./a }", true],
    ["a step that failed", "run: snapfail.yaml", false],
  ])("keeps the attach of a fragment shutdown drained during %s", async (_, step, breakAppend) => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "drained", project_root: tmpDir, udid: "chromium-cdp-9222" }
    );
    const CHR = "chromium-cdp-9222";
    const png = new PNG({ width: 8, height: 8 });
    png.data.fill(200);
    const shot = path.join(tmpDir, "shot.png");
    await fs.writeFile(shot, PNG.sync.write(png));
    await fs.writeFile(
      filePath("pfrag"),
      "version: 3\nsteps:\n  - echo: x\nshutdown:\n  - launch: { chromium: ./b }\n"
    );
    await fs.writeFile(
      filePath("snapfail"),
      "version: 3\nsteps:\n  - snapshot: home\n  - assert: { visible: { text: Gone } }\n"
    );
    let during: (() => Promise<void>) | undefined;
    const drainNow = async () => {
      const run = during;
      during = undefined;
      await run?.();
    };
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id !== "screenshot") return invoke(id, args);
      await drainNow();
      return { image: { hostPath: shot } };
    }) as Registry["invokeTool"];
    vi.mocked(reg.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: drainNow,
    }));
    const line = (text: string) =>
      createFlowAddStepTool(reg).execute(
        {},
        { name: "drained", project_root: tmpDir, udid: CHR, step: text },
        { artifacts: new ArtifactStore() } as never
      );
    await line("snapshot: home");
    await line("run: pfrag.yaml");
    const session = (await getRecordingSession(tmpDir, "drained"))!;
    const saved = await fs.readFile(filePath("drained"), "utf8");
    during = async () => {
      // A finish or a shutdown: true call drains the queue, attaching ./b.
      await runDeferredShutdown(session, { artifacts: new ArtifactStore() } as never);
      // A hand edit then breaks the append of the running step.
      if (breakAppend) await fs.writeFile(filePath("drained"), "steps: [", "utf8");
    };
    if (breakAppend) await expect(line(step)).rejects.toThrow(/not recorded/);
    else expect((await line(step)).message).toMatch(/^Not recorded: .*Gone/);
    await fs.writeFile(filePath("drained"), saved, "utf8");

    const again = await line("snapshot: home");

    expect(again.message).toBe("Recorded step 3.");
  });

  it.each([
    // The step launched nothing; a `shutdown: true` drain attached ./b before the append failed.
    ["while a failed append waited", { chromiumLaunched: false, attachedAppPath: undefined }],
    // A `shutdown: true` drain began before the step attached ./a and wrote back ./b after it.
    [
      "across the write-back of a step that attached",
      { chromiumLaunched: true, attachedAppPath: "/app/a" },
    ],
  ])("keeps the attach of a fragment shutdown drained %s", (_case, left) => {
    const run = { chromiumLaunched: true, attachedAppPath: "/app/b" } as RecordingRunState;

    restoreLaunch(run, { chromiumLaunched: false, attachedAppPath: undefined }, left);

    expect(run).toEqual({ chromiumLaunched: true, attachedAppPath: "/app/b" });
  });

  it("checks a queued fragment shutdown's snapshot against the app a later launch attached", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "frag-snap", project_root: tmpDir, udid: "chromium-cdp-9222" }
    );
    const CHR = "chromium-cdp-9222";
    const png = new PNG({ width: 8, height: 8 });
    png.data.fill(200);
    const bytes = PNG.sync.write(png);
    const shot = path.join(tmpDir, "shot.png");
    await fs.writeFile(shot, bytes);
    for (const test of ["frag-snap", "snapfrag"]) {
      const dir = path.join(tmpDir, ".argent", "e2e", "__baselines__", test);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "home__chromium-8x8.png"), bytes);
    }
    await fs.writeFile(
      filePath("snapfrag"),
      "version: 3\nsteps:\n  - snapshot: home\nshutdown:\n  - snapshot: home\n"
    );
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) =>
      id === "screenshot" ? { image: { hostPath: shot } } : invoke(id, args)
    ) as Registry["invokeTool"];
    vi.mocked(reg.resolveService).mockImplementation(async () => ({
      isReady: () => true,
      refreshViewport: async () => {},
    }));
    const line = (step: string, shutdown?: true) =>
      createFlowAddStepTool(reg).execute(
        {},
        {
          name: "frag-snap",
          project_root: tmpDir,
          udid: CHR,
          step,
          ...(shutdown ? { shutdown } : {}),
        },
        { artifacts: new ArtifactStore() } as never
      );
    expect((await line("run: snapfrag.yaml")).message).toMatch(
      /^Recorded step 1\. Baseline updated/
    );
    expect((await line("launch: { chromium: ./a }")).message).toBe("Recorded step 2.");

    const result = await line("echo: end", true);

    expect(result.fragmentShutdown?.steps).toMatchObject([{ status: "pass" }]);
  });
});

describe("what a step line says about a step that ran nothing or more", () => {
  /** The fake registry, with these tools answering, and `getTool` from `known`. */
  function withTools(
    tools: Record<string, (args: Record<string, unknown>) => unknown>,
    known: (id: string) => object | undefined = () => ({
      inputSchema: { properties: { udid: {} } },
    })
  ): Registry {
    const reg = registry();
    const invoke = reg.invokeTool;
    reg.invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (Object.hasOwn(tools, id)) {
        calls.push({ tool: id, args });
        return tools[id]!(args);
      }
      return invoke(id, args);
    }) as Registry["invokeTool"];
    reg.getTool = vi.fn(known) as unknown as Registry["getTool"];
    return reg;
  }

  it("returns what system-settings answered, with the map that restores the device", async () => {
    serve([LOCK]);
    await start("settings");
    const reg = withTools({
      "system-settings": () => ({
        settings: { appearance: { value: "dark", previous: "light", applies: "live" } },
        restore: { appearance: "light" },
        notes: [],
      }),
    });

    const result = await addStep("settings", "system-settings: { appearance: dark }", {}, reg);

    expect(result).toMatchObject({
      stepCount: 1,
      toolResult: { restore: { appearance: "light" } },
    });
  });

  it("returns what an unmet network wait answered, with its near misses", async () => {
    serve([LOCK]);
    await start("network");
    const reg = withTools({
      "await-network-request": () => ({
        success: false,
        cause: "unmet",
        nearMisses: [{ url: "https://api.example.com/v2/login" }],
      }),
    });

    const result = await addStep(
      "network",
      "{ tool: await-network-request, args: { url: /v1/login } }",
      {},
      reg
    );

    expect(result.message).toMatch(/^Not recorded: /);
    expect(result).toMatchObject({
      toolResult: { nearMisses: [{ url: "https://api.example.com/v2/login" }] },
    });
    expect(result).not.toHaveProperty("stepCount");
  });

  it("keeps the app that a launch pinned when the next launch was blocked before it ran", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "blocked", project_root: tmpDir, udid: DEVICE }
    );
    await addStep("blocked", "launch: com.android.settings");
    const reg = withTools({
      "restart-app": () => ({ status: "init_failed", message: "the library did not start" }),
    });

    const result = await addStep("blocked", "launch: com.example.other", {}, reg);
    const raw = await addStep(
      "blocked",
      "{ tool: restart-app, args: { bundleId: com.example.other } }",
      {},
      reg
    );

    expect(result.message).toMatch(/^Not recorded: /);
    expect(raw.message).toMatch(/^Not recorded: /);
    expect((await getRecordingSession(tmpDir, "blocked"))!.runner!.state.treeTarget).toEqual({
      bundleId: "com.android.settings",
    });
  });

  it("does not start the app in the run state for a raw launch that was blocked", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute(
      {},
      { name: "unstarted", project_root: tmpDir, udid: DEVICE }
    );
    await addStep("unstarted", "echo: hi");
    expect((await getRecordingSession(tmpDir, "unstarted"))!.runner!.state.appStarted).toBe(false);
    const reg = withTools({
      "launch-app": () => ({ status: "init_failed", message: "the library did not start" }),
    });

    await addStep(
      "unstarted",
      "{ tool: launch-app, args: { bundleId: com.example.app } }",
      {},
      reg
    );

    expect((await getRecordingSession(tmpDir, "unstarted"))!.runner!.state.appStarted).toBe(false);
  });

  it.each([
    [
      "a tool that does not exist",
      {},
      (id: string) => (id === "no-such-tool" ? undefined : { inputSchema: {} }),
      "{ tool: no-such-tool }",
    ],
    [
      "a tool that refused its input",
      {
        "gesture-swipe": () => {
          throw new InvalidToolInputError("fromX must be between 0 and 1");
        },
      },
      undefined,
      "{ tool: gesture-swipe, args: { fromX: 2, fromY: 0.5, toX: 0.5, toY: 0.5 } }",
    ],
    [
      "a launch that a precheck blocked",
      { "launch-app": () => ({ status: "init_failed", message: "the library did not start" }) },
      undefined,
      "{ tool: launch-app, args: { bundleId: com.example.app } }",
    ],
  ])("says nothing ran for %s", async (_what, tools, known, step) => {
    serve([LOCK]);
    await start("nothing");

    const result = await addStep("nothing", step, {}, withTools(tools, known));

    expect(result.message).toMatch(/^Not recorded: /);
    expect(result.message).not.toContain("before it failed");
    expect(result).not.toHaveProperty("tree");
  });

  it("says that a shutdown run: ran a part of its steps after the failed one", async () => {
    serve([LOCK]);
    await start("cleanup");
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "frag.yaml"),
      [
        "version: 3",
        "executionPrerequisite: on the home screen",
        "steps:",
        "  - await: { visible: { text: Welcome }, timeout: 500 }",
        "shutdown:",
        "  - tap: { text: Lock screen }",
        "",
      ].join("\n")
    );

    const result = await addStep("cleanup", "run: frag.yaml", { shutdown: true });

    expect(calls.map((c) => c.tool)).toContain("gesture-tap");
    expect(result.message).toMatch(/^Not recorded: /);
    expect(result.message).toContain("The step ran a part of its steps after it failed");
  });

  it("saves the panel kind of a file-panel stub inside a when: block", async () => {
    await start("panel-when");
    const reg = withTools({
      "file-panel": () => ({ armed: true, mode: "answer", panelKind: "save" }),
    });

    await addStep(
      "panel-when",
      [
        "when: { platform: android }",
        "steps:",
        "  - { tool: file-panel, args: { action: stub, path: /tmp/out.txt } }",
      ].join("\n"),
      {},
      reg
    );

    expect(await savedSteps("panel-when")).toMatchObject([
      {
        kind: "when",
        steps: [
          { kind: "tool", args: { action: "stub", path: "/tmp/out.txt", panelKind: "save" } },
        ],
      },
    ]);
  });

  it("leaves the stubs of a when: block with a run: inside as sent", async () => {
    await start("panel-run");
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "frag.yaml"),
      [
        "version: 3",
        "executionPrerequisite: on the home screen",
        "steps:",
        "  - { tool: file-panel, args: { action: stub, path: /tmp/b.txt, panelKind: open } }",
        "",
      ].join("\n")
    );
    const reg = withTools({
      "file-panel": () => ({ armed: true, mode: "stub", panelKind: "open" }),
    });

    await addStep(
      "panel-run",
      [
        "when: { platform: android }",
        "steps:",
        "  - when: { platform: ios }",
        "    steps:",
        "      - { tool: file-panel, args: { action: stub, path: /tmp/a.txt } }",
        "  - run: frag.yaml",
      ].join("\n"),
      {},
      reg
    );

    const saved = JSON.stringify(await savedSteps("panel-run"));
    expect(saved).toContain("/tmp/a.txt");
    expect(saved).not.toContain("panelKind");
  });
});
