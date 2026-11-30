import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Registry } from "@argent/registry";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowSetVarsTool } from "../../src/tools/flows/flow-set-vars";
import {
  __resetRecordingsForTesting,
  flowVarsProblem,
  parseFlow,
  resolveStepReferences,
} from "../../src/tools/flows/flow-utils";
import { createRegistry } from "../../src/utils/setup-registry";

/**
 * Vars meeting the rest of a run: the host environment of a script, a value a
 * script's output fills in a nested run, and a fragment recorded through
 * `e2e-execute`.
 */

vi.setConfig({ testTimeout: 60_000 });

let root: string;

async function write(relative: string, contents: string): Promise<void> {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents, "utf8");
}

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flow-vars-review-")));
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

describe("a var named like a variable a script gets from the host", () => {
  const registry = {
    invokeTool: vi.fn(async (id: string) => (id === "list-devices" ? { devices: [] } : {})),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;

  it("leaves the host's value to the script, unless the step's env sets it", async () => {
    await write(
      "print.mjs",
      "console.log(JSON.stringify({ USER: process.env.USER, PATH: process.env.PATH, ID: process.env.ID }));"
    );
    await write(
      ".argent/e2e/t.yaml",
      [
        "vars: { USER: alice, PATH: /checkout, ID: x1 }",
        "steps:",
        "  - script: { path: ../../print.mjs }",
        '  - script: { path: ../../print.mjs, env: { USER: "{{var:USER}}" } }',
        "",
      ].join("\n")
    );

    const result = (await createRunFlowTool(registry).execute({}, {
      project_root: root,
      name: "t",
    } as never)) as FlowRunResult;

    expect(result.ok).toBe(true);
    const printed = result.steps.map((s) => JSON.parse(s.scriptLog!.trim()));
    expect(printed[0]).toEqual({ USER: process.env.USER, PATH: process.env.PATH, ID: "x1" });
    expect(printed[1]).toEqual({ USER: "alice", PATH: process.env.PATH, ID: "x1" });
  });
});

describe("vars that a script's output fills", () => {
  it("cannot form a {{secret:...}} placeholder from two values", () => {
    const outer = parseFlow(
      'steps:\n  - tool: e2e-execute\n    args: { name: inner, project_root: /p, vars: { A: "{{output:a}}", B: "{{output:b}}" } }\n'
    ).steps[0]!;
    const vars = (
      resolveStepReferences(outer, { a: "{", b: "{secret:APP_PASSWORD}}" }, {}) as unknown as {
        args: { vars: Record<string, string> };
      }
    ).args.vars;
    // Each value alone is allowed: the nested run sees two harmless vars.
    expect(flowVarsProblem(vars)).toBeUndefined();

    const inner = parseFlow('steps:\n  - type: { into: { id: f }, text: "{{var:A}}{{var:B}}" }\n')
      .steps[0]!;
    expect(() => resolveStepReferences(inner, {}, vars)).toThrow(
      /would form a \{\{secret:\.\.\.\}\} placeholder/
    );
    // A placeholder held whole in one var still resolves as one.
    const whole = parseFlow('steps:\n  - type: { into: { id: f }, text: "a{{var:P}}b" }\n')
      .steps[0]!;
    expect(
      (
        resolveStepReferences(whole, {}, { P: "{{secret:APP_PASSWORD}}" }) as unknown as {
          text: string;
        }
      ).text
    ).toBe("a{{secret:APP_PASSWORD}}b");
  });
});

describe("recording a fragment through e2e-execute", () => {
  async function recordFragmentRun(callVars?: Record<string, string>) {
    await write("print.mjs", 'console.log("WHO=" + process.env.WHO_ENV);');
    await write(
      ".argent/e2e/frag.yaml",
      'steps:\n  - script: { path: ../../print.mjs, env: { WHO_ENV: "{{var:WHO}}" } }\n'
    );
    await flowStartRecordingTool.execute({}, {
      name: "t",
      project_root: root,
      vars: { WHO: "alice" },
    } as never);
    const result = (await createFlowAddStepTool(createRegistry()).execute({}, {
      name: "t",
      project_root: root,
      command: "e2e-execute",
      args: JSON.stringify({
        name: "frag",
        project_root: root,
        ...(callVars ? { vars: callVars } : {}),
      }),
    } as never)) as { recorded: string; toolResult: FlowRunResult; message: string };
    const yaml = await fs.readFile(path.join(root, ".argent/e2e/t.yaml"), "utf8");
    return { result, yaml };
  }

  it("runs the fragment with the recording's vars, as a replay of the run: step does", async () => {
    const { result, yaml } = await recordFragmentRun();

    expect(result.toolResult.ok).toBe(true);
    expect(result.toolResult.steps[0]!.scriptLog!.trim()).toBe("WHO=alice");
    expect(parseFlow(yaml).steps).toEqual([{ kind: "run", flow: "frag.yaml" }]);
  });

  it("keeps a call with its own vars as the raw step, which keeps them", async () => {
    const { result, yaml } = await recordFragmentRun({ WHO: "bob" });

    expect(result.toolResult.steps[0]!.scriptLog!.trim()).toBe("WHO=bob");
    expect(result.message).toContain("call's own `vars` would be lost at replay");
    const [step] = parseFlow(yaml).steps;
    expect(step).toMatchObject({
      kind: "tool",
      name: "e2e-execute",
      args: { vars: { WHO: "bob" } },
    });
  });
});

describe("a var next to text that spells an output reference", () => {
  it("is inserted as text, not read as an {{output:...}} reference", () => {
    const step = parseFlow("steps:\n  - assert: { output: a, equals: '{{var:X}}{output:u}}' }\n")
      .steps[0]!;
    expect(() => resolveStepReferences(step, { a: "A", u: "U" }, { X: "{" })).toThrow(
      /would form an \{\{output:\.\.\.\}\} reference/
    );
    // A var beside a whole reference the file wrote still resolves both.
    const beside = parseFlow("steps:\n  - assert: { output: a, equals: '{{var:X}}{{output:u}}' }\n")
      .steps[0]!;
    expect(
      (
        resolveStepReferences(beside, { a: "A", u: "U" }, { X: "{" }) as unknown as {
          check: { expected: string };
        }
      ).check.expected
    ).toBe("{U");
  });
});

describe("the former `env` param of vars", () => {
  /** The e2e tools with one booted device, so a fragment has a device to run on. */
  function e2eRegistry(): Registry {
    const registry = new Registry();
    registry.registerTool(flowStartRecordingTool);
    registry.registerTool(flowSetVarsTool);
    registry.registerTool(createRunFlowTool(registry));
    registry.registerTool({
      id: "list-devices",
      services: () => ({}),
      execute: async () => ({
        devices: [
          { platform: "ios", udid: "00000000-0000-0000-0000-0000000000ab", state: "Booted" },
        ],
      }),
    });
    return registry;
  }

  // It set a script's environment, secrets included; as a var, a secret no
  // longer reaches a script, so the call is refused rather than remapped.
  it("is refused by e2e-execute, in a call and in a saved tool: step", async () => {
    await write(".argent/e2e/frag.yaml", "steps:\n  - echo: hi\n");
    await write(
      ".argent/e2e/outer.yaml",
      `steps:\n  - tool: e2e-execute\n    args: { name: frag, project_root: ${root}, env: { TOKEN: x } }\n`
    );
    const registry = e2eRegistry();
    const refusal = /e2e-execute takes no `env`: `env` is now `vars`.*env:` of the script step/;

    await expect(
      registry.invokeTool("e2e-execute", { name: "frag", project_root: root, env: { A: "1" } })
    ).rejects.toThrow(refusal);
    await expect(
      registry.invokeTool("e2e-execute", { name: "outer", project_root: root })
    ).rejects.toThrow(refusal);
  });

  it("is refused by e2e-start-recording and by e2e-set-env, which still names e2e-set-vars", async () => {
    const registry = e2eRegistry();
    await expect(
      registry.invokeTool("e2e-start-recording", { name: "t", project_root: root, env: { A: "1" } })
    ).rejects.toThrow(/e2e-start-recording takes no `env`/);

    await registry.invokeTool("e2e-start-recording", {
      name: "t",
      project_root: root,
      vars: { A: "1" },
    });
    await expect(
      registry.invokeTool("e2e-set-env", { name: "t", project_root: root, env: { B: "2" } })
    ).rejects.toThrow(/e2e-set-vars takes no `env`/);
    await registry.invokeTool("e2e-set-env", { name: "t", project_root: root, vars: { B: "2" } });
    const yaml = await fs.readFile(path.join(root, ".argent/e2e/t.yaml"), "utf8");
    expect(parseFlow(yaml).vars).toEqual({ A: "1", B: "2" });
  });
});
