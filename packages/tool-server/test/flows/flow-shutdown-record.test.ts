import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CLIENT_FILE_MARKER, type Registry } from "@argent/registry";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createFlowAddScriptTool } from "../../src/tools/flows/flow-add-script";
import { createFlowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import {
  __resetRecordingsForTesting,
  parseFlow,
  serializeFlow,
} from "../../src/tools/flows/flow-utils";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";

// The registry runs only the guard check of a `when` tag.
const flowAddScriptTool = createFlowAddScriptTool({} as never);
const flowInsertEchoTool = createFlowInsertEchoTool({} as never);

/** The recorders' `shutdown` param: the step goes to `shutdown:` and still runs now. */

vi.setConfig({ testTimeout: 30_000 });

const DEVICE = "emulator-5554";
let root: string;
const e2e = (file: string) => path.join(root, ".argent", "e2e", file);
const onDisk = async () => parseFlow(await fs.readFile(e2e("t.yaml"), "utf8"));

function mockRegistry(result: unknown = { ok: true }) {
  const invokeTool = vi.fn(async () => result);
  return {
    registry: { invokeTool, getTool: vi.fn(() => ({})) } as unknown as Registry,
    invokeTool,
  };
}

const echo = (message: string, shutdown?: boolean) =>
  flowInsertEchoTool.execute(
    {},
    { name: "t", project_root: root, message, ...(shutdown ? { shutdown } : {}) }
  );

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flow-shutdown-rec-")));
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

describe("recording into shutdown:", () => {
  it("appends each kind to shutdown:, counts that list, and the finish lists it", async () => {
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(root, "scripts", "down.mjs"),
      "globalThis.output = { cleaned: true };\n"
    );
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });
    await echo("main");
    const down = await echo("cleaning up", true);
    expect(down).toMatchObject({ stepCount: 1, message: expect.stringMatching(/^Shutdown echo/) });

    const script = await flowAddScriptTool.execute(
      {},
      { name: "t", project_root: root, path: "../../scripts/down.mjs", shutdown: true }
    );
    expect(script).toMatchObject({
      status: "pass",
      stepCount: 2,
      recorded: "shutdown 2. script: ../../scripts/down.mjs",
    });

    const { registry, invokeTool } = mockRegistry();
    const tool = await createFlowAddStepTool(registry).execute(
      {},
      {
        name: "t",
        project_root: root,
        udid: DEVICE,
        step: "{ tool: stop-metro, args: { port: 8081 } }",
        tree: false,
        shutdown: true,
      }
    );
    // It ran now, as any recorded step does.
    expect(invokeTool.mock.calls[0]?.slice(0, 2)).toEqual(["stop-metro", { port: 8081 }]);
    expect(tool).toMatchObject({ stepCount: 3, recorded: expect.stringMatching(/^shutdown 3\. /) });
    await echo("after", false);

    expect(await onDisk()).toEqual({
      executionPrerequisite: "",
      steps: [
        { kind: "echo", message: "main" },
        { kind: "echo", message: "after" },
      ],
      shutdown: [
        { kind: "echo", message: "cleaning up" },
        { kind: "script", path: "../../scripts/down.mjs" },
        { kind: "tool", name: "stop-metro", args: { port: 8081 } },
      ],
    });

    const finished = await flowFinishRecordingTool.execute({}, { name: "t", project_root: root });
    expect(finished.message).toContain("(2 steps with 0 checks, 3 shutdown steps)");
    expect(finished.steps).toBe(2);
    expect(finished.shutdownSteps).toBe(3);
    expect(finished.summary.slice(2)).toEqual([
      "shutdown 1. echo: cleaning up",
      "shutdown 2. script: ../../scripts/down.mjs",
      expect.stringMatching(/^shutdown 3\. tool: stop-metro/),
    ]);
  });

  it("counts the shutdown steps a restart discards", async () => {
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });
    await echo("main");
    await echo("down", true);

    const restarted = await flowStartRecordingTool.execute(
      {},
      { udid: DEVICE, name: "t", project_root: root }
    );

    expect(restarted).toMatchObject({ discardedSteps: 2 });
  });

  it("carries shutdown: in a linked recording's file directive", async () => {
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root }, {
      linked: true,
    } as never);
    const out = await flowInsertEchoTool.execute(
      {},
      { name: "t", project_root: root, message: "down", shutdown: true },
      { linked: true } as never
    );

    const directive = out.savedTo as { [CLIENT_FILE_MARKER]: true; content: string };
    expect(parseFlow(directive.content).shutdown).toEqual([{ kind: "echo", message: "down" }]);
    expect(out.stepCount).toBe(1);
  });

  it("keeps what a shutdown script returns out of the later steps, as a replay does", async () => {
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(root, "scripts", "down.mjs"),
      'globalThis.output = { ...output, token: "from-shutdown" };\n'
    );
    await fs.writeFile(
      path.join(root, "scripts", "main.mjs"),
      'if (output.token) throw new Error("saw " + output.token);\nglobalThis.output = { ...output, main: 1 };\n'
    );
    await fs.writeFile(
      path.join(root, "scripts", "down2.mjs"),
      'if (output.token !== "from-shutdown") throw new Error("lost token");\n'
    );
    const add = (file: string, shutdown?: boolean) =>
      flowAddScriptTool.execute(
        {},
        {
          name: "t",
          project_root: root,
          path: `../../scripts/${file}`,
          ...(shutdown ? { shutdown } : {}),
        }
      );
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });

    expect((await add("down.mjs", true)).status).toBe("pass");
    expect((await add("main.mjs")).status).toBe("pass");
    // A later shutdown step still sees what the earlier one returned.
    expect((await add("down2.mjs", true)).status).toBe("pass");
  });

  it("does not claim a different order for a run: recorded into shutdown:", async () => {
    // Recorded into shutdown:, the fragment's own shutdown runs in the call,
    // right after its steps, as a replay runs it.
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(root, "scripts", "mark.mjs"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(path.join(root, "log"))}, process.env.WHAT + "\\n");\n`
    );
    await fs.mkdir(e2e(""), { recursive: true });
    await fs.writeFile(
      e2e("frag.yaml"),
      "steps:\n  - script: { path: ../../scripts/mark.mjs, env: { WHAT: frag } }\n" +
        "shutdown:\n  - script: { path: ../../scripts/mark.mjs, env: { WHAT: down } }\n"
    );
    const { registry } = mockRegistry();
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });

    const out = await createFlowAddStepTool(registry).execute(
      {},
      {
        name: "t",
        project_root: root,
        udid: DEVICE,
        step: "run: frag.yaml",
        shutdown: true,
        tree: false,
      }
    );

    expect(out.message).toBe("Recorded shutdown step 1.");
    expect(await fs.readFile(path.join(root, "log"), "utf8")).toBe("frag\ndown\n");
    expect((await onDisk()).shutdown).toEqual([{ kind: "run", flow: "frag.yaml" }]);
    // Nothing was kept for a later call.
    expect(
      (await flowFinishRecordingTool.execute({}, { name: "t", project_root: root }))
        .fragmentShutdown
    ).toBeUndefined();
  });

  it("keeps a recorded run: fragment's shutdown output away from the later steps", async () => {
    // The fragment's shutdown writes what only the recording's shutdown steps
    // may see: a replay runs it before them.
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(path.join(root, "scripts", "up.mjs"), "output.user = 'u1';\n");
    await fs.writeFile(path.join(root, "scripts", "down.mjs"), "output.cleaned = 'yes';\n");
    await fs.mkdir(e2e(""), { recursive: true });
    await fs.writeFile(
      e2e("frag.yaml"),
      "steps:\n  - script: { path: ../../scripts/up.mjs }\n" +
        "shutdown:\n  - script: { path: ../../scripts/down.mjs }\n"
    );
    await fs.writeFile(
      path.join(root, "scripts", "check.mjs"),
      'if (output.user !== "u1") throw new Error("no user");\nif (output.cleaned !== process.env.WANT) throw new Error("cleaned=" + output.cleaned);\n'
    );
    const { registry } = mockRegistry();
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });
    const run = await createFlowAddStepTool(registry).execute(
      {},
      { name: "t", project_root: root, udid: DEVICE, step: "run: frag.yaml", tree: false }
    );
    expect(run.message).toBe("Recorded step 1.");
    const check = (want: string | undefined, shutdown?: boolean) =>
      flowAddScriptTool.execute(
        {},
        {
          name: "t",
          project_root: root,
          path: "../../scripts/check.mjs",
          env: want === undefined ? {} : { WANT: want },
          ...(shutdown ? { shutdown } : {}),
        }
      );

    expect((await check(undefined)).status).toBe("pass");
    // A later shutdown step sees the steps' document, and what the fragment's
    // shutdown wrote.
    expect((await check("yes", true)).status).toBe("pass");
  });

  it("leaves a shared document as the steps left it, and the rest in shutdownDoc", async () => {
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(path.join(root, "scripts", "up.mjs"), "output.user = 'u1';\n");
    await fs.writeFile(path.join(root, "scripts", "down.mjs"), "output.cleaned = true;\n");
    await fs.mkdir(e2e(""), { recursive: true });
    await fs.writeFile(
      e2e("t.yaml"),
      serializeFlow({
        executionPrerequisite: "",
        steps: [{ kind: "script", path: "../../scripts/up.mjs" }],
        shutdown: [{ kind: "script", path: "../../scripts/down.mjs" }],
      })
    );
    const { registry } = mockRegistry();
    const shared: { doc: Record<string, unknown>; shutdownDoc?: Record<string, unknown> } = {
      doc: {},
    };

    const result = await createRunFlowTool(registry).execute(
      {},
      { name: "t", project_root: root },
      { flowOutput: shared } as never
    );

    expect((result as FlowRunResult).steps.map((s) => s.reason ?? s.status)).toEqual([
      "pass",
      "pass",
    ]);
    expect(shared.doc).toEqual({ user: "u1" });
    expect(shared.shutdownDoc).toEqual({ user: "u1", cleaned: true });
  });

  it("gives a shutdown step the output of a step recorded after a fragment's run:", async () => {
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(path.join(root, "scripts", "clean.mjs"), "output.cleaned = true;\n");
    await fs.mkdir(e2e(""), { recursive: true });
    await fs.writeFile(
      e2e("frag.yaml"),
      "steps:\n  - echo: frag\nshutdown:\n  - script: { path: ../../scripts/clean.mjs }\n"
    );
    await fs.writeFile(path.join(root, "scripts", "token.mjs"), "output.token = 'abc';\n");
    await fs.writeFile(
      path.join(root, "scripts", "need.mjs"),
      "if (output.token !== 'abc') throw new Error('no token');\n" +
        "if (output.cleaned !== true) throw new Error('no cleaned');\n"
    );
    const { registry } = mockRegistry();
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });
    await createFlowAddStepTool(registry).execute(
      {},
      { name: "t", project_root: root, udid: DEVICE, step: "run: frag.yaml", tree: false }
    );
    const add = (file: string, shutdown?: boolean) =>
      flowAddScriptTool.execute(
        {},
        {
          name: "t",
          project_root: root,
          path: `../../scripts/${file}`,
          ...(shutdown ? { shutdown } : {}),
        }
      );

    expect((await add("token.mjs")).status).toBe("pass");
    expect((await add("need.mjs", true)).status).toBe("pass");
  });

  it("gives a shutdown step the output of a step recorded after an earlier shutdown script", async () => {
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    const scripts: Record<string, string> = {
      "mk1.mjs": "output.user1 = 'u1';\n",
      "rm1.mjs":
        "if (output.user1 !== 'u1') throw new Error('no user1');\ndelete output.user1;\noutput.gone1 = true;\n",
      "mk2.mjs": "output.user2 = 'u2';\n",
      "rm2.mjs":
        "if (output.user2 !== 'u2' || !output.gone1 || 'user1' in output) throw new Error(JSON.stringify(output));\n",
      "main.mjs":
        "if ('gone1' in output || output.user1 !== 'u1') throw new Error(JSON.stringify(output));\n",
    };
    for (const [file, body] of Object.entries(scripts)) {
      await fs.writeFile(path.join(root, "scripts", file), body);
    }
    await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });
    const add = (file: string, shutdown?: boolean) =>
      flowAddScriptTool.execute(
        {},
        {
          name: "t",
          project_root: root,
          path: `../../scripts/${file}`,
          ...(shutdown ? { shutdown } : {}),
        }
      );

    expect((await add("mk1.mjs")).status).toBe("pass");
    expect((await add("rm1.mjs", true)).status).toBe("pass");
    expect((await add("mk2.mjs")).status).toBe("pass");
    // The steps still see user1, and not what the shutdown script did.
    expect((await add("main.mjs")).status).toBe("pass");
    expect((await add("rm2.mjs", true)).status).toBe("pass");
  });

  describe("keeps what a shutdown script changed in the document it ran against", () => {
    const record = async (scripts: Record<string, string>) => {
      await fs.mkdir(path.join(root, "scripts"), { recursive: true });
      for (const [file, body] of Object.entries(scripts)) {
        await fs.writeFile(path.join(root, "scripts", file), body);
      }
      await flowStartRecordingTool.execute({}, { udid: DEVICE, name: "t", project_root: root });
      return (file: string, shutdown?: boolean) =>
        flowAddScriptTool.execute(
          {},
          {
            name: "t",
            project_root: root,
            path: `../../scripts/${file}`,
            ...(shutdown ? { shutdown } : {}),
          }
        );
    };

    it("while a steps call moves the document", async () => {
      const add = await record({
        "mk.mjs": "output.a = 1;\n",
        "slow.mjs": "await new Promise((r) => setTimeout(r, 1500));\noutput.b = 1;\n",
        "set2.mjs": "output.a = 2;\n",
        "check.mjs":
          "if (output.a !== 2 || output.b !== 1) throw new Error(JSON.stringify(output));\n",
      });

      expect((await add("mk.mjs")).status).toBe("pass");
      const slow = add("slow.mjs", true);
      await new Promise((r) => setTimeout(r, 500));
      expect((await add("set2.mjs")).status).toBe("pass");
      expect((await slow).status).toBe("pass");
      expect((await add("check.mjs", true)).status).toBe("pass");
    });

    it("when it removes a key named like an Object.prototype member", async () => {
      const add = await record({
        "mk.mjs": "output.constructor = 'x';\n",
        "rm.mjs": "delete output.constructor;\n",
        "check.mjs":
          "if (Object.hasOwn(output, 'constructor')) throw new Error(JSON.stringify(output));\n",
      });

      expect((await add("mk.mjs")).status).toBe("pass");
      expect((await add("rm.mjs", true)).status).toBe("pass");
      expect((await add("check.mjs", true)).status).toBe("pass");
    });
  });
});
