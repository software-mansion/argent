/**
 * `e2e-execute` refuses to replay a test whose recording is still open: the
 * finish runs the deferred fragment cleanup, releases the device, and reports
 * the summary, and a replay of the open file would skip all of it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  ArtifactStore,
  FAILURE_CODES,
  getFailureSignal,
  Registry,
  type ToolContext,
  type ToolDefinition,
} from "@argent/registry";

import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import { createCheckFlowTool } from "../../src/tools/flows/flow-check";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import {
  __resetRecordingsForTesting,
  getRecordingSession,
  recordingOfFile,
} from "../../src/tools/flows/flow-utils";

const DEVICE = "chromium-cdp-9222";
const OTHER_DEVICE = "chromium-cdp-9333";

let root: string;

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "open-rec-replay-")));
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

const file = (name: string) => path.join(root, ".argent", "e2e", `${name}.yaml`);

function registry(): Registry {
  const reg = new Registry();
  reg.registerTool(createRunFlowTool(reg));
  reg.registerTool(createFlowAddStepTool(reg));
  reg.registerTool({
    id: "list-devices",
    description: "",
    zodSchema: z.object({}),
    services: () => ({}),
    execute: async () => ({ devices: [] }),
  });
  return reg;
}

type Run = ToolDefinition<Record<string, unknown>, Record<string, unknown>>;
const runTool = (reg: Registry) => reg.getTool("e2e-execute") as unknown as Run;

function start(name: string, udid = DEVICE) {
  return flowStartRecordingTool.execute({}, { name, project_root: root, udid });
}

function addStep(reg: Registry, name: string, step: string, udid = DEVICE) {
  const tool = reg.getTool("e2e-add-step") as unknown as ToolDefinition<
    Record<string, unknown>,
    { message: string; recorded?: string }
  >;
  return tool.execute({}, { name, project_root: root, udid, step, tree: false });
}

function finish(name: string) {
  return flowFinishRecordingTool.execute({}, { name, project_root: root });
}

function runByName(reg: Registry, name: string) {
  return runTool(reg).execute({}, { name, project_root: root, device: DEVICE });
}

function runByPath(reg: Registry, filePath: string) {
  const ctx: ToolContext = {
    artifacts: new ArtifactStore(),
    fileInputs: {
      e2e_test_path: {
        clientPath: filePath,
        presentOnHost: true,
        viaUpload: false,
        statVerified: true,
      },
    },
  };
  return runTool(reg).execute(
    {},
    { e2e_test_path: filePath, project_root: root, device: DEVICE },
    ctx
  );
}

async function recordFourSteps(reg: Registry, name: string) {
  await start(name);
  for (const step of ["echo: one", "wait: 1", "echo: two", "wait: 1"]) {
    await addStep(reg, name, step);
  }
}

describe("e2e-execute on a test whose recording is open", () => {
  it("refuses a run by name, runs nothing, and leaves the recording open", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");
    const before = await fs.readFile(file("login"), "utf8");

    const err = await runByName(reg, "login").then(
      () => undefined,
      (e: unknown) => e
    );
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.FLOW_RECORDING_OPEN,
      error_kind: "validation",
    });
    expect(String(err)).toContain("e2e-finish-recording");

    const session = await getRecordingSession(root, "login");
    expect(session?.flow.steps).toHaveLength(4);
    expect(session?.binding?.device.id).toBe(DEVICE);
    expect(await fs.readFile(file("login"), "utf8")).toBe(before);
  });

  it("refuses a run by e2e_test_path of the same file", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");

    const err = await runByPath(reg, file("login")).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
  });

  it("refuses a run of an upload of the recorded file, the way argent e2e run sends it", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");
    const uploaded = path.join(root, "upload.yaml");
    await fs.copyFile(file("login"), uploaded);

    const err = await runTool(reg)
      .execute(
        {},
        { e2e_test_path: uploaded, project_root: root, device: DEVICE },
        {
          artifacts: new ArtifactStore(),
          fileInputs: {
            e2e_test_path: {
              clientPath: file("login"),
              canonical: file("login"),
              presentOnHost: false,
              viaUpload: true,
            },
          },
        }
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
  });

  it("refuses a run before its first step: a script step leaves no trace", async () => {
    const reg = registry();
    await start("login");
    const marker = path.join(root, "ran");
    await fs.mkdir(path.join(root, "scripts"));
    await fs.writeFile(
      path.join(root, "scripts", "mark.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`
    );
    // A hand edit while the recording is open.
    await fs.writeFile(
      file("login"),
      "version: 3\nsteps:\n  - script: { path: ../../scripts/mark.mjs }\n"
    );

    const err = await runByName(reg, "login").then(
      () => undefined,
      (e: unknown) => e
    );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
    await expect(fs.access(marker)).rejects.toThrow();

    await finish("login");
    expect(await runByName(reg, "login")).toMatchObject({ ok: true });
    await fs.access(marker);
  });

  it("refuses before the executionPrerequisite notice of the test", async () => {
    const reg = registry();
    await start("login");
    await fs.writeFile(
      file("login"),
      "version: 3\nexecutionPrerequisite: logged out\nsteps:\n  - echo: one\n"
    );

    const err = await runByName(reg, "login").then(
      () => undefined,
      (e: unknown) => e
    );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
  });

  it("reports the open recording from e2e-check", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");
    const check = createCheckFlowTool(reg);

    const open = await check.execute({}, { name: "login", project_root: root });
    expect(open.problems).toEqual([
      expect.objectContaining({ code: FAILURE_CODES.FLOW_RECORDING_OPEN }),
    ]);

    // A hand edit that breaks the file still reports the open recording first.
    await fs.writeFile(file("login"), "version: 3\nsteps:\n  - frobnicate: true\n");
    const broken = await check.execute({}, { name: "login", project_root: root });
    expect(broken.problems[0]).toMatchObject({ code: FAILURE_CODES.FLOW_RECORDING_OPEN });
    expect(broken.problems.length).toBeGreaterThan(1);

    await fs.writeFile(file("login"), "version: 3\nsteps:\n  - echo: one\n");
    await finish("login");
    expect((await check.execute({}, { name: "login", project_root: root })).problems).toEqual([]);
  });

  it("refuses an upload whose client spelling has a symlink, by the client's canonical path", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");
    const alias = path.join(root, "alias-root");
    await fs.symlink(root, alias);
    const uploaded = path.join(root, "upload.yaml");
    await fs.copyFile(file("login"), uploaded);

    const err = await runTool(reg)
      .execute(
        {},
        { e2e_test_path: uploaded, project_root: root, device: DEVICE },
        {
          artifacts: new ArtifactStore(),
          fileInputs: {
            e2e_test_path: {
              clientPath: path.join(alias, ".argent", "e2e", "login.yaml"),
              canonical: file("login"),
              presentOnHost: false,
              viaUpload: true,
            },
          },
        }
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
  });

  it("refuses a run by a symlinked path to the recorded file", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");
    const link = path.join(root, "alias.yaml");
    await fs.symlink(file("login"), link);

    const err = await runByPath(reg, link).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
  });

  it("runs the test once the recording is finished", async () => {
    const reg = registry();
    await recordFourSteps(reg, "login");
    await finish("login");

    const result = await runByName(reg, "login");
    expect(result).toMatchObject({ ok: true });
  });

  it("runs another test while a recording of a different file holds the same device", async () => {
    const reg = registry();
    await fs.mkdir(path.dirname(file("other")), { recursive: true });
    await fs.writeFile(file("other"), "version: 3\nsteps:\n  - echo: other\n");
    await recordFourSteps(reg, "login");

    const result = await runByName(reg, "other");
    expect(result).toMatchObject({ ok: true });
    expect((await getRecordingSession(root, "login"))?.binding?.device.id).toBe(DEVICE);
  });

  it("refuses a run over a link of a test whose recording the client persists", async () => {
    const reg = registry();
    // A project root this host does not have: the recording lives in memory.
    // Spelled through a symlink, so the key resolves it and only the session's
    // filePath matches the client's spelling.
    await fs.mkdir(path.join(root, "real"));
    await fs.symlink(path.join(root, "real"), path.join(root, "alias"));
    const clientRoot = path.join(root, "alias", "not-on-this-host", "project");
    const clientFile = path.join(clientRoot, ".argent", "e2e", "remote.yaml");
    await flowStartRecordingTool.execute(
      {},
      { name: "remote", project_root: clientRoot, udid: DEVICE },
      {
        artifacts: new ArtifactStore(),
        fileInputs: {
          project_root: { clientPath: clientRoot, presentOnHost: false, viaUpload: false },
        },
      }
    );
    // The temp copy the boundary materialized from the client's upload.
    const uploaded = path.join(root, "upload.yaml");
    await fs.writeFile(uploaded, "version: 3\nsteps:\n  - echo: uploaded\n");

    const err = await runTool(reg)
      .execute(
        {},
        { name: "remote", project_root: clientRoot, e2e_test_file: uploaded, device: DEVICE },
        {
          artifacts: new ArtifactStore(),
          fileInputs: {
            e2e_test_file: { clientPath: clientFile, presentOnHost: false, viaUpload: true },
          },
        }
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);
    expect(String(err)).toContain(`project_root "${clientRoot}"`);
  });

  it("refuses, and lets the refusal's remedy finish, a linked recording whose root was spelled through a symlink", async () => {
    const reg = registry();
    const real = path.join(root, "real");
    await fs.mkdir(real);
    const spelled = path.join(root, "spelled");
    await fs.symlink(real, spelled);
    // No .argent/e2e yet: the key must already be the real path the client's
    // file will have, or the run and the finish below miss the session.
    const started = await flowStartRecordingTool.execute(
      {},
      { name: "linked", project_root: spelled, udid: DEVICE },
      { artifacts: new ArtifactStore(), linked: true }
    );
    const saved = (started as { savedTo?: { path: string; content: string } }).savedTo;
    expect(saved?.path).toBe(path.join(spelled, ".argent", "e2e", "linked.yaml"));
    // The client writes the file on the same filesystem.
    await fs.mkdir(path.dirname(saved!.path), { recursive: true });
    await fs.writeFile(saved!.path, saved!.content);
    const realFile = path.join(real, ".argent", "e2e", "linked.yaml");
    const uploaded = path.join(root, "upload.yaml");
    await fs.copyFile(realFile, uploaded);

    const err = await runTool(reg)
      .execute(
        {},
        { e2e_test_path: uploaded, project_root: real, device: DEVICE },
        {
          artifacts: new ArtifactStore(),
          fileInputs: {
            e2e_test_path: {
              clientPath: realFile,
              canonical: realFile,
              presentOnHost: false,
              viaUpload: true,
            },
          },
        }
      )
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_RECORDING_OPEN);

    // The refusal's remedy works: the recording is found by the same spelling.
    await flowFinishRecordingTool.execute(
      {},
      { name: "linked", project_root: spelled },
      { artifacts: new ArtifactStore(), linked: true }
    );
    expect(recordingOfFile([realFile])).toBeUndefined();
  });

  it("runs a nested e2e-execute in a step line, also of a test whose recording is open", async () => {
    const reg = registry();
    await start("inner", OTHER_DEVICE);
    await addStep(reg, "inner", "echo: inner", OTHER_DEVICE);
    await start("outer");

    const added = await addStep(
      reg,
      "outer",
      `{ tool: e2e-execute, args: { name: inner, project_root: ${root} } }`
    );
    expect(added.recorded).toBeDefined();
  });
});
