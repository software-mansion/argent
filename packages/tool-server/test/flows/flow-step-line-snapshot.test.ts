import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { getFailureSignal, type Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// A `snapshot:` step line writes its baseline, but only once the step is
// saved. The tree is served directly and the screenshot tool paints a PNG of
// one color, so the real differ compares the captures.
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

import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { __resetRecordingsForTesting, parseFlow } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";
import { ArtifactStore } from "../../src/artifacts";

useAutoAdvancingClock();

const DEVICE = "emulator-5554";
const FULL = { x: 0, y: 0, width: 1, height: 1 };
const W = 40;
const H = 80;
const KEY = `home__android-${W}x${H}`;

let tmpDir: string;
let shotDir: string;
/** The color the next screenshot paints. */
let color: number;
let shots: number;
let calls: Array<{ tool: string; args: Record<string, unknown> }>;
/** Runs inside the screenshot tool, before it answers. */
let duringShot: (() => Promise<void> | void) | undefined;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "View", children: [], ...partial };
}

const HEADER = n({
  role: "StaticText",
  label: "Header",
  identifier: "header",
  frame: { x: 0, y: 0.5, width: 1, height: 0.25 },
});

function serve(children: DescribeNode[]): void {
  currentTree = () => n({ role: "Screen", frame: FULL, children: structuredClone(children) });
}

async function paint(file: string): Promise<void> {
  const png = new PNG({ width: W, height: H });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = color;
    png.data[i + 1] = 0;
    png.data[i + 2] = 0;
    png.data[i + 3] = 255;
  }
  await fs.writeFile(file, PNG.sync.write(png));
}

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      calls.push({ tool: id, args });
      if (id === "screenshot") {
        const file = path.join(shotDir, `shot-${++shots}.png`);
        await paint(file);
        await duringShot?.();
        return { image: { hostPath: file } };
      }
      if (id === "e2e-execute") return { ok: true };
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    resolveService: vi.fn(async () => ({ isReady: () => true })),
  } as unknown as Registry;
}

function ctx(extra: Record<string, unknown> = {}) {
  return { artifacts: new ArtifactStore(), ...extra };
}

async function start(name: string, executionPrerequisite = "on the home screen"): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    { udid: DEVICE, name, project_root: tmpDir, executionPrerequisite }
  );
}

function addStep(name: string, step: string, extra: Record<string, unknown> = {}) {
  return createFlowAddStepTool(registry()).execute(
    {},
    { name, project_root: tmpDir, udid: DEVICE, step },
    ctx(extra)
  );
}

function e2eDir(): string {
  return path.join(tmpDir, ".argent", "e2e");
}

function baselinePath(test: string, key = KEY): string {
  return path.join(e2eDir(), "__baselines__", test, `${key}.png`);
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  );
}

/** The red channel of the stored baseline: the color the capture had. */
async function storedColor(file: string): Promise<number> {
  return PNG.sync.read(await fs.readFile(file)).data[0]!;
}

async function savedSteps(name: string) {
  return parseFlow(await fs.readFile(path.join(e2eDir(), `${name}.yaml`), "utf8")).steps;
}

beforeEach(async () => {
  tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flow-step-line-snapshot-")));
  shotDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-step-line-shots-"));
  color = 10;
  shots = 0;
  calls = [];
  duringShot = undefined;
  serve([HEADER]);
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.rm(shotDir, { recursive: true, force: true });
});

describe("a snapshot step line", () => {
  it("writes its baseline when the step is saved, and a replay compares with it", async () => {
    // No prerequisite: the replay runs the test, not a notice.
    await start("tour", "");

    const result = await addStep("tour", "snapshot: home");

    expect(result).toMatchObject({
      message:
        `Recorded step 1. Baseline written: ${KEY}.png. ` +
        "Examine the image before you commit it.",
      recorded: "1. snapshot: home",
      baselines: [{ path: baselinePath("tour"), replaced: false }],
    });
    expect(await storedColor(baselinePath("tour"))).toBe(10);
    expect(await savedSteps("tour")).toEqual([{ kind: "snapshot", name: "home" }]);

    await flowFinishRecordingTool.execute({}, { name: "tour", project_root: tmpDir });
    const replay = (await createRunFlowTool(registry()).execute(
      {},
      { name: "tour", project_root: tmpDir, device: DEVICE },
      ctx()
    )) as FlowRunResult;
    expect(replay.ok).toBe(true);
    expect(replay.steps[0]).toMatchObject({
      status: "pass",
      reason: expect.stringMatching(/^diff/),
    });
  });

  it("writes a cropOn baseline under its crop key", async () => {
    await start("crop");

    const result = await addStep("crop", "snapshot: { name: home, cropOn: { id: header } }");

    const written = result.baselines?.[0]?.path ?? "";
    expect(path.basename(written)).toMatch(new RegExp(`^${KEY}-crop-[0-9a-f]{8}\\.png$`));
    expect(PNG.sync.read(await fs.readFile(written))).toMatchObject({ width: W, height: H / 4 });
  });

  it("says that it updated a baseline an older take wrote", async () => {
    await fs.mkdir(path.dirname(baselinePath("again")), { recursive: true });
    color = 200;
    await paint(baselinePath("again"));
    color = 10;
    await start("again");

    const result = await addStep("again", "snapshot: home");

    expect(result.message).toBe(
      `Recorded step 1. Baseline updated: ${KEY}.png. Examine the image before you commit it.`
    );
    expect(result.baselines).toEqual([{ path: baselinePath("again"), replaced: true }]);
    expect(await storedColor(baselinePath("again"))).toBe(10);
  });

  it("writes no baseline when the step fails", async () => {
    await start("miss");

    const result = await addStep("miss", "snapshot: { name: home, cropOn: { id: gone } }");

    expect(result.message).toMatch(/^Not recorded: .*gone/);
    expect(result).not.toHaveProperty("baselines");
    expect(await exists(path.join(e2eDir(), "__baselines__"))).toBe(false);
    expect(await savedSteps("miss")).toEqual([]);
  });

  it("writes no baseline when a later step of the line fails after the capture", async () => {
    await fs.mkdir(e2eDir(), { recursive: true });
    await fs.writeFile(
      path.join(e2eDir(), "then-miss.yaml"),
      "version: 3\nexecutionPrerequisite: on the home screen\nsteps:\n  - snapshot: home\n" +
        "  - assert: { visible: { text: Gone } }\n",
      "utf8"
    );
    await start("late");

    const result = await addStep("late", "run: then-miss.yaml");

    expect(result.message).toMatch(/^Not recorded: .*Gone/);
    // The snapshot captured, and the failure took a screenshot of its own.
    expect(calls.filter((c) => c.tool === "screenshot")).toHaveLength(2);
    expect(await exists(path.join(e2eDir(), "__baselines__"))).toBe(false);
  });

  it("writes no baseline when the call is cancelled", async () => {
    await start("cancel");
    const controller = new AbortController();
    duringShot = () => controller.abort();

    const result = await addStep("cancel", "snapshot: home", { signal: controller.signal });

    expect(result.message).toBe(
      "Not recorded: the call was cancelled. The e2e test file did not change."
    );
    expect(await exists(baselinePath("cancel"))).toBe(false);
    expect(await savedSteps("cancel")).toEqual([]);
  });

  it("writes no baseline when the passed step cannot be saved", async () => {
    await start("broken");
    // A hand edit while the step runs: the append cannot parse the file.
    duringShot = () => fs.writeFile(path.join(e2eDir(), "broken.yaml"), "steps: [", "utf8");

    const err = await addStep("broken", "snapshot: home").then(
      () => undefined,
      (e: unknown) => e as Error
    );

    expect(err?.message).toMatch(/^The step ran and passed, but it was not recorded\./);
    expect(getFailureSignal(err)).not.toBeNull();
    expect(await exists(baselinePath("broken"))).toBe(false);
  });

  it("compares a second take of the same key with the first, and keeps the first image", async () => {
    await start("twice");
    await addStep("twice", "snapshot: home");

    const same = await addStep("twice", "snapshot: home");
    color = 200;
    const changed = await addStep("twice", "snapshot: home");

    expect(same.message).toBe("Recorded step 2.");
    expect(same).not.toHaveProperty("baselines");
    expect(changed.message).toMatch(
      /^Not recorded: diff \d+\.\d\d% > 0\.5% \(home__android-40x80\.png\)\. An earlier step of this recording took this snapshot, so this one compares with that image\. To keep both images, give this snapshot another name\. The e2e test file did not change\.$/
    );
    expect(await storedColor(baselinePath("twice"))).toBe(10);
    expect(await savedSteps("twice")).toHaveLength(2);
  });

  it("writes a key again after a step line that wrote it failed", async () => {
    await start("retry");
    duringShot = () => fs.writeFile(path.join(e2eDir(), "retry.yaml"), "steps: [", "utf8");
    await addStep("retry", "snapshot: home").catch(() => undefined);
    // Back to a file the append can read.
    await fs.writeFile(path.join(e2eDir(), "retry.yaml"), "version: 3\nsteps: []\n", "utf8");
    duringShot = undefined;
    color = 200;

    const result = await addStep("retry", "snapshot: home");

    expect(result.message).toMatch(/Baseline written: /);
    expect(await storedColor(baselinePath("retry"))).toBe(200);
  });

  it("compares the second of two equal snapshots in one step line with the first capture", async () => {
    await fs.mkdir(e2eDir(), { recursive: true });
    await fs.writeFile(
      path.join(e2eDir(), "two.yaml"),
      "version: 3\nexecutionPrerequisite: on the home screen\nsteps:\n  - snapshot: home\n  - snapshot: home\n",
      "utf8"
    );
    await start("same-line");

    const equal = await addStep("same-line", "run: two.yaml");
    expect(equal.message).toBe(
      `Recorded step 1. Baseline written: ${KEY}.png. Examine the image before you commit it.`
    );

    await start("moved-line");
    // The second capture differs from the held first one, which is not on disk.
    shots = 0;
    duringShot = () => {
      if (shots === 1) color = 200;
    };
    const moved = await addStep("moved-line", "run: two.yaml");
    expect(moved.message).toMatch(/^Not recorded: .*diff \d+\.\d\d% > 0\.5%/);
    expect(await exists(baselinePath("moved-line"))).toBe(false);
  });

  it("leaves a replay without updateBaselines comparing", async () => {
    await fs.mkdir(e2eDir(), { recursive: true });
    await fs.writeFile(
      path.join(e2eDir(), "replayed.yaml"),
      "version: 3\nsteps:\n  - snapshot: home\n",
      "utf8"
    );
    const compared = (await createRunFlowTool(registry()).execute(
      {},
      { name: "replayed", project_root: tmpDir, device: DEVICE },
      ctx()
    )) as FlowRunResult;
    expect(compared.steps[0]).toMatchObject({
      status: "fail",
      reason: expect.stringMatching(/^no baseline for "home"/),
    });
    expect(await exists(baselinePath("replayed"))).toBe(false);
  });

  it("writes the baseline of a snapshot in a when: block", async () => {
    await start("branch");

    const result = await addStep(
      "branch",
      "when: { platform: android }\nsteps:\n  - snapshot: home"
    );

    expect(result.message).toMatch(
      new RegExp(`^Recorded step 1\\. Baseline written: ${KEY}\\.png\\.`)
    );
    expect(await exists(baselinePath("branch"))).toBe(true);
  });

  it("names the file when a directory stands at the baseline path", async () => {
    await fs.mkdir(baselinePath("dir"), { recursive: true });
    await start("dir");

    const result = await addStep("dir", "snapshot: home");

    expect(result.message).toContain(`Not recorded: ${baselinePath("dir")}`);
  });

  it("lists every baseline that one step line wrote", async () => {
    await fs.mkdir(e2eDir(), { recursive: true });
    await fs.writeFile(
      path.join(e2eDir(), "both.yaml"),
      "version: 3\nexecutionPrerequisite: on the home screen\nsteps:\n  - snapshot: home\n" +
        "  - snapshot: { name: home, cropOn: { id: header } }\n",
      "utf8"
    );
    await start("both-line");

    const result = await addStep("both-line", "run: both.yaml");

    expect(result.message).toMatch(
      new RegExp(
        `^Recorded step 1\\. Baselines written: ${KEY}\\.png, ${KEY}-crop-[0-9a-f]{8}\\.png\\. ` +
          "Examine the images before you commit them\\.$"
      )
    );
    expect(result.baselines).toHaveLength(2);
  });

  it("says which baseline it could not write after the save", async () => {
    // A file where the baseline directory must go.
    await fs.mkdir(path.join(e2eDir(), "__baselines__"), { recursive: true });
    await fs.writeFile(path.join(e2eDir(), "__baselines__", "blocked"), "", "utf8");
    await start("blocked");

    const result = await addStep("blocked", "snapshot: home");

    expect(result.message).toMatch(
      new RegExp(
        `^Recorded step 1\\. Baseline not written: ${KEY}\\.png \\(.+\\)\\. ` +
          "The step is saved, so a replay fails on it until the file exists\\. .*send the " +
          "snapshot step again.*updateBaselines"
      )
    );
    expect(result).not.toHaveProperty("baselines");
    // The saved step took the key, but no file has it: the next take writes it.
    await fs.rm(path.join(e2eDir(), "__baselines__", "blocked"));
    expect((await addStep("blocked", "snapshot: home")).message).toMatch(/Baseline written:/);
  });

  it("says to send a shutdown snapshot again with shutdown: true", async () => {
    await fs.mkdir(path.join(e2eDir(), "__baselines__"), { recursive: true });
    await fs.writeFile(path.join(e2eDir(), "__baselines__", "blocked"), "", "utf8");
    await start("blocked");

    const result = await createFlowAddStepTool(registry()).execute(
      {},
      {
        name: "blocked",
        project_root: tmpDir,
        udid: DEVICE,
        step: "snapshot: home",
        shutdown: true,
      },
      ctx({})
    );

    expect(result.message).toMatch(/^Recorded shutdown step 1\. Baseline not written: /);
    expect(result.message).toContain("send the snapshot step again with shutdown: true, ");
  });

  it("compares a snapshot in the deferred shutdown of a recorded fragment", async () => {
    await fs.mkdir(e2eDir(), { recursive: true });
    await fs.writeFile(
      path.join(e2eDir(), "with-cleanup.yaml"),
      "version: 3\nexecutionPrerequisite: on the home screen\nsteps:\n  - echo: hi\n" +
        "shutdown:\n  - snapshot: cleanup\n",
      "utf8"
    );
    await start("deferred");

    await addStep("deferred", "run: with-cleanup.yaml");
    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "deferred", project_root: tmpDir },
      ctx()
    );

    expect(JSON.stringify(finished)).toContain('no baseline for \\"cleanup\\"');
    expect(await exists(path.join(e2eDir(), "__baselines__"))).toBe(false);
  });

  it("does not make a nested e2e-execute update its own baselines", async () => {
    await start("nested");

    await addStep("nested", "tool: e2e-execute\nargs: { name: other }");

    const nested = calls.find((c) => c.tool === "e2e-execute");
    expect(nested?.args).not.toHaveProperty("updateBaselines");
  });

  it("writes the baseline beside the real file of a linked recording file", async () => {
    const realDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "flow-step-line-real-"))
    );
    try {
      await fs.mkdir(path.join(tmpDir, ".argent"), { recursive: true });
      await fs.symlink(realDir, e2eDir());
      await start("real");

      const result = await addStep("real", "snapshot: home");

      const beside = path.join(realDir, "__baselines__", "real", `${KEY}.png`);
      expect(result.baselines).toEqual([{ path: beside, replaced: false }]);
      expect(await exists(beside)).toBe(true);
    } finally {
      await fs.rm(realDir, { recursive: true, force: true });
    }
  });

  it("is refused over a link from a client that sends no baselines, before anything runs", async () => {
    await start("link");

    const err = await addStep("link", "snapshot: home", { linked: true }).then(
      () => undefined,
      (e: unknown) => e as Error
    );

    expect(err?.message).toContain(
      "This tool-server runs snapshot: steps for a client that sends their baselines with the call."
    );
    expect(calls.filter((c) => c.tool === "screenshot")).toEqual([]);
  });
});
