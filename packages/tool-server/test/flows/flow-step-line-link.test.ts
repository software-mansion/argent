import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import type { Registry, ToolDefinition } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// A step line over a link: the argent client sends the files the step reads
// (its own collector, from its source), this server's file boundary
// materializes them, and the client writes what the result returns. The tree
// is served directly and the screenshot tool paints a PNG of one color.
let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
  })),
}));
// Settle on the tree: two pixel captures would take two screenshots.
vi.mock("../../src/tools/flows/flow-pixels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-pixels")>()),
  settlesOnPixels: vi.fn(async () => false),
}));

import { resolveFileInputs } from "../../src/file-inputs";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import {
  __resetRecordingsForTesting,
  getRecordingSession,
  parseFlow,
} from "../../src/tools/flows/flow-utils";
import { HostProjectAccess } from "../../src/tools/flows/project-access";
import { useAutoAdvancingClock } from "../helpers/auto-clock";
import { ArtifactStore } from "../../src/artifacts";

useAutoAdvancingClock();

const DEVICE = "emulator-5554";
const FULL = { x: 0, y: 0, width: 1, height: 1 };
const W = 40;
const H = 80;
const KEY = `home__android-${W}x${H}`;

let real: string;
let projectRoot: string;
let shotDir: string;
/** The color the next screenshot paints. */
let color: number;
let shots: number;
let calls: string[];
/** Runs at the next tap, once. */
let onTap: (() => unknown) | undefined;

const LOCK: DescribeNode = {
  role: "StaticText",
  label: "Lock screen",
  frame: { x: 0.1, y: 0.4, width: 0.5, height: 0.05 },
  children: [],
};

async function paint(file: string): Promise<void> {
  const png = new PNG({ width: W, height: H });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = color;
    png.data[i + 3] = 255;
  }
  await fs.writeFile(file, PNG.sync.write(png));
}

function registry(): Registry {
  const reg = {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>, opts: object) => {
      calls.push(id);
      // A nested run, with the files and the stack the step hands it.
      if (id === "e2e-execute") {
        return createRunFlowTool(reg).execute({}, args as never, {
          artifacts: new ArtifactStore(),
          ...opts,
        });
      }
      if (id === "screenshot") {
        const file = path.join(shotDir, `shot-${++shots}.png`);
        await paint(file);
        return { image: { hostPath: file } };
      }
      if (id === "gesture-tap") {
        const hook = onTap;
        onTap = undefined;
        await hook?.();
        return { tapped: true };
      }
      if (id === "list-devices") {
        return { devices: [{ platform: "android", serial: DEVICE, state: "device" }] };
      }
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn((id: string) =>
      id === "e2e-execute" ? createRunFlowTool(reg) : { inputSchema: { properties: { udid: {} } } }
    ),
    resolveService: vi.fn(async () => ({ isReady: () => true })),
  } as unknown as Registry;
  return reg;
}

interface ClientModules {
  prepareFileInputs(specs: unknown, args: unknown, opts: object): Promise<unknown>;
  applyClientFileDirectives(
    data: unknown,
    opts: { allowedDirs: string[] }
  ): Promise<{ result: unknown; written: string[] }>;
  collectStepMembers: unknown;
  collectFlowMembers: unknown;
}

/** The argent client's own file code, from its source. */
async function clientModules(): Promise<ClientModules> {
  const dir = path.resolve(__dirname, "../../../argent-tools-client/src");
  const inputs = await import(path.join(dir, "file-inputs.ts"));
  const files = await import(path.join(dir, "flow-files.ts"));
  return {
    ...inputs,
    collectStepMembers: files.collectStepMembers,
    collectFlowMembers: files.collectFlowMembers,
  } as ClientModules;
}

/**
 * A call as the argent client makes it over a link: the files the call reads
 * go with it (`send` false: a client older than this tool-server, which sends
 * an empty list for a step line), and the client writes the files the result
 * returns.
 */
async function linked<T>(
  tool: ToolDefinition<any, T>,
  args: Record<string, unknown>,
  send = true,
  signal?: AbortSignal
): Promise<{ result: T; written: string[] }> {
  const client = await clientModules();
  const baselineDirs: string[] = [];
  const wire = await client.prepareFileInputs(tool.fileInputs ?? [], args, {
    includeContent: true,
    collectStepMembers: send ? client.collectStepMembers : async () => [],
    collectMembers: client.collectFlowMembers,
    baselineDirs,
  });
  const boundary = await resolveFileInputs(tool, wire);
  try {
    const result = await tool.execute({}, boundary.args, {
      artifacts: new ArtifactStore(),
      linked: true,
      ...(signal ? { signal } : {}),
      ...(boundary.fileInputs ? { fileInputs: boundary.fileInputs } : {}),
    } as never);
    const applied = await client.applyClientFileDirectives(result, { allowedDirs: baselineDirs });
    return { result: applied.result as T, written: applied.written };
  } finally {
    await boundary.cleanup();
  }
}

const e2eDir = () => path.join(real, ".argent", "e2e");
const baselinePath = (test: string) => path.join(e2eDir(), "__baselines__", test, `${KEY}.png`);

async function write(name: string, text: string): Promise<void> {
  await fs.mkdir(e2eDir(), { recursive: true });
  await fs.writeFile(path.join(e2eDir(), name), text);
}

async function start(name: string): Promise<void> {
  await linked(flowStartRecordingTool, { udid: DEVICE, name, project_root: projectRoot });
}

function addStep(name: string, step: string, send = true, signal?: AbortSignal) {
  return linked(
    createFlowAddStepTool(registry()),
    {
      name,
      project_root: projectRoot,
      udid: DEVICE,
      step,
    },
    send,
    signal
  );
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as Error
  );

async function savedSteps(name: string) {
  return parseFlow(await fs.readFile(path.join(e2eDir(), `${name}.yaml`), "utf8")).steps;
}

beforeEach(async () => {
  real = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flow-step-line-link-")));
  projectRoot = real;
  shotDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-step-line-link-shots-"));
  color = 10;
  shots = 0;
  calls = [];
  onTap = undefined;
  currentTree = () => ({ role: "Screen", frame: FULL, children: [structuredClone(LOCK)] });
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(real, { recursive: true, force: true });
  await fs.rm(shotDir, { recursive: true, force: true });
});

describe("a step line over a link", () => {
  it("runs a run: step from the files the client sent, never from this host", async () => {
    await start("rec");
    await write("login.yaml", "version: 3\nsteps:\n  - run: tap.yaml\n");
    await write("tap.yaml", "version: 3\nsteps:\n  - tap: { text: Lock screen }\n");
    const hostReads = vi.spyOn(HostProjectAccess.prototype, "resolveFlowFile");

    const { result } = await addStep("rec", "run: login.yaml");

    expect(result.message).toBe("Recorded step 1.");
    expect(calls).toEqual(["gesture-tap"]);
    expect(hostReads).not.toHaveBeenCalled();
    expect(await savedSteps("rec")).toEqual([{ kind: "run", flow: "login.yaml" }]);
  });

  it("finds a run: target beside the real recording under a symlinked project folder", async () => {
    const link = path.join(os.tmpdir(), `flow-step-line-link-${process.pid}-${Date.now()}`);
    await fs.symlink(real, link);
    try {
      projectRoot = link;
      // The recording's key canonicalizes on this host, which sees the folder.
      await fs.mkdir(e2eDir(), { recursive: true });
      await start("rec");
      await write("login.yaml", "version: 3\nsteps:\n  - tap: { text: Lock screen }\n");

      const { result } = await addStep("rec", "run: login.yaml");

      expect(result.message).toBe("Recorded step 1.");
      expect(calls).toEqual(["gesture-tap"]);
    } finally {
      await fs.rm(link, { force: true });
    }
  });

  it("runs a nested e2e-execute by name from the files the client sent", async () => {
    await start("rec");
    await write("login.yaml", "version: 3\nsteps:\n  - tap: { text: Lock screen }\n");
    const hostReads = vi.spyOn(HostProjectAccess.prototype, "resolveFlowFile");

    const { result } = await addStep(
      "rec",
      `{ tool: e2e-execute, args: { name: login, project_root: ${projectRoot}, device: ${DEVICE} } }`
    );

    expect(result.message).toBe("Recorded step 1.");
    expect(calls.filter((id) => id !== "list-devices")).toEqual(["e2e-execute", "gesture-tap"]);
    expect(hostReads).not.toHaveBeenCalled();
  });

  it("returns the baseline of a snapshot for the client to write", async () => {
    await start("rec");

    const { result, written } = await addStep("rec", "snapshot: home");

    expect(result.message).toBe(
      `Recorded step 1. Baseline written: ${KEY}.png. Examine the image before you commit it.`
    );
    expect(result.baselines).toEqual([{ path: baselinePath("rec"), replaced: false }]);
    expect(result.baselineWrites).toEqual([baselinePath("rec")]);
    expect(written).toContain(baselinePath("rec"));
    expect(PNG.sync.read(await fs.readFile(baselinePath("rec"))).data[0]).toBe(10);
  });

  it("saves no snapshot step whose baseline the client cannot write", async () => {
    await start("rec");
    await fs.mkdir(path.dirname(baselinePath("rec")), { recursive: true });
    await fs.symlink(path.join(real, "gone.png"), baselinePath("rec"));

    const { result, written } = await addStep("rec", "snapshot: home");

    expect(result.message).toMatch(/^Not recorded: .*symbolic link to a missing file/);
    expect(result).not.toHaveProperty("baselineWrites");
    expect(written).toEqual([]);
    expect(await savedSteps("rec")).toEqual([]);
  });

  it("compares a snapshot taken again in the recording with the first image", async () => {
    await start("rec");
    await addStep("rec", "snapshot: home");

    const same = await addStep("rec", "snapshot: home");
    color = 200;
    const changed = await addStep("rec", "snapshot: home");

    expect(same.result.message).toBe("Recorded step 2.");
    expect(same.written).toEqual([path.join(e2eDir(), "rec.yaml")]);
    expect(changed.result.message).toMatch(/^Not recorded: .*diff/);
    expect(changed.result).not.toHaveProperty("baselineWrites");
    expect(await savedSteps("rec")).toHaveLength(2);
  });

  it("writes no baseline for a step that failed", async () => {
    await start("rec");
    await write(
      "frag.yaml",
      "version: 3\nsteps:\n  - snapshot: home\n  - tap: { text: Missing }\n"
    );

    const { result, written } = await addStep("rec", "run: frag.yaml");

    expect(result.message).toMatch(/^Not recorded: /);
    expect(result).not.toHaveProperty("baselineWrites");
    expect(written).toEqual([]);
    expect(await fs.readdir(e2eDir())).not.toContain("__baselines__");
  });

  it("runs a fragment's shutdown: in the same call and says so", async () => {
    await start("rec");
    await write(
      "frag.yaml",
      "version: 3\nsteps:\n  - echo: hi\nshutdown:\n  - tap: { text: Lock screen }\n"
    );

    const { result } = await addStep("rec", "run: frag.yaml");

    expect(result.message).toBe(
      "Recorded step 1. The shutdown: of the fragment ran at the end of this call (it passed), " +
        "because over a link its files came with this call only. A replay runs it at the end " +
        "of the e2e test."
    );
    expect(calls).toEqual(["gesture-tap"]);
    expect((await getRecordingSession(projectRoot, "rec"))?.deferredShutdown).toBeUndefined();
  });

  it("runs a fragment's shutdown: once in the call when the step passed but its save failed", async () => {
    await start("rec");
    await write(
      "frag.yaml",
      "version: 3\nsteps:\n  - tap: { text: Lock screen }\nshutdown:\n  - tap: { text: Lock screen }\n"
    );
    // The recording ends while the step runs, so the save fails.
    onTap = () => linked(flowFinishRecordingTool, { name: "rec", project_root: projectRoot });

    const err = await failure(addStep("rec", "run: frag.yaml"));

    expect(err?.message).toMatch(/^The step ran and passed, but it was not recorded\. /);
    expect(err?.message).toContain(
      "No step was recorded, so the shutdown: of the fragment ran now (it passed)"
    );
    expect(calls).toEqual(["gesture-tap", "gesture-tap"]);
  });

  it("says when a cancel stopped the fragment's shutdown: at the end of the call", async () => {
    await start("rec");
    await write(
      "frag.yaml",
      "version: 3\nsteps:\n  - echo: hi\n" +
        "shutdown:\n  - tap: { text: Lock screen }\n  - tap: { text: Lock screen }\n"
    );
    const cancel = new AbortController();
    onTap = () => cancel.abort();

    const { result } = await addStep("rec", "run: frag.yaml", true, cancel.signal);

    expect(result.message).toBe(
      "Recorded step 1. The call was cancelled while the shutdown: of the fragment ran, so a " +
        "part of it may not have run. Undo what the fragment changed with direct tool calls, " +
        "not e2e-add-step. A replay runs it at the end of the e2e test."
    );
    expect(calls).toEqual(["gesture-tap"]);
  });

  it("refuses a script: step before anything runs", async () => {
    await start("rec");

    const err = await addStep("rec", "script: { path: ../scripts/x.mjs }").then(
      () => undefined,
      (e: unknown) => e as Error
    );

    expect(err?.message).toMatch(
      /^This step is not self-contained, and it arrived over a link\. .*\n {2}- step 1: script: \{ path: \.\.\/scripts\/x\.mjs \}/
    );
    expect(err?.message).toMatch(
      /\nRecord the e2e test on the computer that runs the tool-server, /
    );
    expect(calls).toEqual([]);
    expect(await savedSteps("rec")).toEqual([]);
  });

  it.each([
    ["run: login.yaml", "run: steps for a client that sends their fragments with the call."],
    ["snapshot: home", "snapshot: steps for a client that sends their baselines with the call."],
  ])(
    "refuses %s from an older client that sends no files, before anything runs",
    async (step, reason) => {
      await start("rec");
      await write("login.yaml", "version: 3\nsteps:\n  - tap: { text: Lock screen }\n");

      const err = await addStep("rec", step, false).then(
        () => undefined,
        (e: unknown) => e as Error
      );

      expect(err?.message).toContain(
        "\nRecord the e2e test on the computer that runs the tool-server, with no link and no " +
          `ARGENT_TOOLS_URL, so that the tool-server reads the files in place. This tool-server ` +
          `runs ${reason} Update the argent CLI or MCP adapter on the client.`
      );
      expect(err?.message).not.toContain("e2e_test_path");
      expect(calls).toEqual([]);
      expect(await savedSteps("rec")).toEqual([]);
    }
  );

  it("records an e2e test that replays with and without the link", async () => {
    await start("rec");
    await write("login.yaml", "version: 3\nsteps:\n  - tap: { text: Lock screen }\n");
    await addStep("rec", "run: login.yaml");
    await addStep("rec", "snapshot: home");
    await linked(flowFinishRecordingTool, { name: "rec", project_root: projectRoot });

    const run = createRunFlowTool(registry());
    const args = { name: "rec", project_root: projectRoot, device: DEVICE };
    const local = (await run.execute({}, args, {
      artifacts: new ArtifactStore(),
    })) as FlowRunResult;
    const remote = (await linked(run, args)).result as FlowRunResult;

    for (const replay of [local, remote]) {
      expect(replay.ok).toBe(true);
      expect(replay.steps.map((s) => [s.kind, s.status])).toEqual([
        ["run", "pass"],
        ["tap", "pass"],
        ["snapshot", "pass"],
      ]);
      expect(replay.steps.at(-1)?.reason).toMatch(/^diff 0\.00%/);
    }
  });
});
