import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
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
} from "../../src/tools/flows/flow-utils";
import { ArtifactStore } from "../../src/artifacts";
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
  await flowStartRecordingTool.execute({}, { name, project_root: tmpDir, executionPrerequisite });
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

  it("saves a when: whose guard is not met, with the guard's entry and no match", async () => {
    serve([LOCK]);
    await start("unmet");

    const result = await addStep(
      "unmet",
      "{ when: { visible: { text: Allow } }, steps: [ { tap: { text: Allow } } ] }"
    );

    expect(result.message).toBe("Recorded step 1.");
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

  it("refuses a version 1 e2e test file", async () => {
    serve([LOCK]);
    await start("old");
    (await getRecordingSession(tmpDir, "old"))!.flow = parseFlow(
      "version: 1\nexecutionPrerequisite: on the home screen\nsteps: []\n"
    );

    const refused = await failure(addStep("old", "tap: { text: Lock screen }"));

    expect(refused.message).toContain("Step lines record version 2 e2e tests only.");
    expect(calls).toEqual([]);
  });

  it("refuses a step that the e2e test file would refuse, before the step runs", async () => {
    serve([LOCK]);
    await start("prereq");

    const refused = await failure(addStep("prereq", "launch: com.android.settings"));

    expect(refused.code).toBe(FAILURE_CODES.FLOW_E2E_HAS_PREREQUISITE);
    expect(calls).toEqual([]);
  });

  it.each([
    [{ command: "gesture-tap" }, "not the two"],
    [{ udid: undefined }, "A step needs `udid`"],
    [{ args: "{}" }, "`args` and `delayMs` are only for `command`"],
  ])("checks the input rules first: %j", async (extra, text) => {
    serve([LOCK]);
    await start("input");

    const refused = await failure(
      createFlowAddStepTool(registry()).execute(
        {},
        {
          name: "input",
          project_root: tmpDir,
          udid: DEVICE,
          step: "tap: { text: Lock screen }",
          ...extra,
        }
      )
    );

    expect(refused.code).toBe(FAILURE_CODES.TOOL_INPUT_INVALID);
    expect(refused.message).toContain(text);
    expect(calls).toEqual([]);
  });

  it("binds the recording to the device of its first step line", async () => {
    serve([LOCK]);
    await start("bound");
    await addStep("bound", "tap: { text: Lock screen }");

    const refused = await failure(addStep("bound", "tap: { text: Lock screen }", { udid: OTHER }));

    expect(refused.message).toContain(`This recording runs on ${DEVICE}.`);
    expect(calls.filter((c) => c.tool === "gesture-tap")).toHaveLength(1);
  });

  it("leaves the recording unbound when its first step line saves nothing", async () => {
    serve([LOCK]);
    await start("unbound");
    await addStep("unbound", "tap: { text: Nope }");

    const result = await addStep("unbound", "tap: { text: Lock screen }", { udid: OTHER });

    expect(result.message).toBe("Recorded step 1.");
  });

  it("lets a Chromium launch that failed be sent again", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "chr", project_root: tmpDir });
    const CHR = "chromium-cdp-9222";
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
    "version: 2\nsteps:\n  - tap: { text: Missing }\nshutdown:\n  - tap: { text: Lock screen }\n";
  const PASS =
    "version: 2\nsteps:\n  - tap: { text: Lock screen }\nshutdown:\n  - tap: { text: Lock screen }\n";

  async function fragment(name: string, yaml: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath(name)), { recursive: true });
    await fs.writeFile(filePath(name), yaml);
  }

  it("lists only the selectors of the step, not those of the fragment shutdown run after a failure", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "frag-fail", project_root: tmpDir });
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
    await flowStartRecordingTool.execute({}, { name: "race", project_root: tmpDir });
    await fragment(
      "echo",
      "version: 2\nsteps:\n  - echo: hi\nshutdown:\n  - tap: { text: Lock screen }\n"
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
      pinned: true,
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
    await flowStartRecordingTool.execute({}, { name: "mirror", project_root: tmpDir });
    await fragment(
      "relaunch",
      "version: 2\nsteps:\n  - echo: hi\nshutdown:\n  - launch: com.example.b\n"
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
      pinned: true,
    });
  });

  it("runs the fragment shutdown at finish on the app the later step lines pinned", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "frag-pin", project_root: tmpDir });
    await fragment("pass", PASS);
    await addStep("frag-pin", "run: pass.yaml");
    await addStep("frag-pin", "launch: com.android.settings");
    vi.mocked(fetchFlowTree).mockClear();

    await flowFinishRecordingTool.execute({}, { name: "frag-pin", project_root: tmpDir });

    expect(vi.mocked(fetchFlowTree).mock.calls.at(-1)?.[2]).toEqual({
      bundleId: "com.android.settings",
      pinned: true,
    });
  });
});

describe("e2e-tree during a recording", () => {
  it("reads with the app a step-line launch pinned", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "pinned", project_root: tmpDir });
    await addStep("pinned", "launch: com.android.settings");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.android.settings",
      pinned: true,
    });
  });

  it("reads with the app a recorded launch-app tool call pinned, before any step line ran", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "tool-pin", project_root: tmpDir });
    await createFlowAddStepTool(registry()).execute(
      {},
      {
        name: "tool-pin",
        project_root: tmpDir,
        command: "launch-app",
        args: JSON.stringify({ udid: DEVICE, bundleId: "com.android.settings" }),
      }
    );
    await addStep("tool-pin", "tap: { text: Lock screen }");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toEqual({
      bundleId: "com.android.settings",
      pinned: true,
    });
  });

  it("reads unpinned after a recorded launch-app whose app is a reference", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "var-pin", project_root: tmpDir });
    await flowSetVarsTool.execute({}, {
      name: "var-pin",
      project_root: tmpDir,
      vars: { APP: "com.android.settings" },
    } as never);
    await createFlowAddStepTool(registry()).execute(
      {},
      {
        name: "var-pin",
        project_root: tmpDir,
        command: "launch-app",
        args: JSON.stringify({ udid: DEVICE, bundleId: "{{var:APP}}" }),
      }
    );
    await addStep("var-pin", "tap: { text: Lock screen }");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: DEVICE });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toBeUndefined();
  });

  it("reads unpinned on a device with no recording", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "pinned", project_root: tmpDir });
    await addStep("pinned", "launch: com.android.settings");
    vi.mocked(fetchFlowTree).mockClear();

    await createFlowTreeTool(registry()).execute({}, { udid: OTHER });

    expect(vi.mocked(fetchFlowTree).mock.calls[0]?.[2]).toBeUndefined();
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
    await flowStartRecordingTool.execute({}, { name: "drain", project_root: tmpDir });
    await fs.writeFile(
      filePath("frag"),
      "version: 2\nsteps:\n  - echo: hi\nshutdown:\n  - tap: { text: Lock screen }\n"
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

  it("leaves the recording unbound when its first step line cannot be saved", async () => {
    serve([LOCK]);
    await start("unsaved");
    const locked = registry(() => fs.chmod(filePath("unsaved"), 0o000));

    await failure(addStep("unsaved", "tap: { text: Lock screen }", {}, locked));
    await fs.chmod(filePath("unsaved"), 0o644);
    const result = await addStep("unsaved", "tap: { text: Lock screen }", { udid: OTHER });

    expect(result.message).toBe("Recorded step 1.");
  });

  it("lets a Chromium launch that could not be saved be sent again", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "chr-unsaved", project_root: tmpDir });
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
    await flowStartRecordingTool.execute({}, { name: "snap", project_root: tmpDir });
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
    // No baseline: the snapshot fails, and is not saved.
    expect((await line("snapshot: home")).message).toContain("no baseline");
    cancel = new AbortController();
    expect((await line("launch: { chromium: ./a }")).message).toContain("cancelled");
    cancel = undefined;
    await line("launch: { chromium: ./b }");

    const again = await line("snapshot: home");

    expect(again.message).toContain("no baseline");
    expect(again.message).not.toContain("different app");
  });

  it("checks a queued fragment shutdown's snapshot against the app a later launch attached", async () => {
    serve([LOCK]);
    await flowStartRecordingTool.execute({}, { name: "frag-snap", project_root: tmpDir });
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
      "version: 2\nsteps:\n  - snapshot: home\nshutdown:\n  - snapshot: home\n"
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
    expect((await line("run: snapfrag.yaml")).message).toBe("Recorded step 1.");
    expect((await line("launch: { chromium: ./a }")).message).toBe("Recorded step 2.");

    const result = await line("echo: end", true);

    expect(result.fragmentShutdown?.steps).toMatchObject([{ status: "pass" }]);
  });
});
