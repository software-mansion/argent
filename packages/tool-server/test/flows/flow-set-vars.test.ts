import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  ArtifactStore,
  CLIENT_FILE_MARKER,
  type Registry,
  type ToolContext,
} from "@argent/registry";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { flowSetVarsTool } from "../../src/tools/flows/flow-set-vars";
import { createFlowAddScriptTool } from "../../src/tools/flows/flow-add-script";
import { createFlowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { __resetRecordingsForTesting, parseFlow } from "../../src/tools/flows/flow-utils";
import { createRegistry } from "../../src/utils/setup-registry";

// The registry runs only the guard check of a `when` tag.
const flowAddScriptTool = createFlowAddScriptTool({} as never);
const flowInsertEchoTool = createFlowInsertEchoTool({} as never);

/**
 * The recording side of vars: `e2e-set-vars` edits the test's top-level
 * `vars:`, `e2e-start-recording` seeds it, and `e2e-add-script` runs its script
 * with them and records the step's own `env`.
 */

vi.setConfig({ testTimeout: 30_000 });

const SECRET = "sk-live-9f8e7d6c5b4a3210";
let root: string;

async function write(relative: string, contents: string): Promise<void> {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents, "utf8");
}

const flowFile = (name: string) => path.join(root, ".argent", "e2e", `${name}.yaml`);

async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", { value: real, configurable: true });
  }
}

const onWin32 = <T>(run: () => Promise<T>) => onPlatform("win32", run);

async function onDisk(name: string) {
  return parseFlow(await fs.readFile(path.join(root, ".argent", "e2e", `${name}.yaml`), "utf8"));
}

const setVars = (name: string, vars: Record<string, string | null>, ctx?: ToolContext) =>
  flowSetVarsTool.execute({}, { name, project_root: root, vars }, ctx);

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flow-set-vars-")));
  await write(".argent/secrets.env", `API_KEY=${SECRET}\n`);
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

describe("e2e-set-vars", () => {
  it("merges names into the file's vars:, removes a null one, and drops an empty map", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root }
    );
    await flowInsertEchoTool.execute({}, { name: "t", project_root: root, message: "hi" });

    const first = await setVars("t", { A: "1", KEY: "{{secret:API_KEY}}" });
    expect(first.vars).toEqual({ A: "1", KEY: "{{secret:API_KEY}}" });
    const second = await setVars("t", { A: null, B: "2" });
    expect(second.vars).toEqual({ KEY: "{{secret:API_KEY}}", B: "2" });
    expect((await onDisk("t")).vars).toEqual({ KEY: "{{secret:API_KEY}}", B: "2" });
    expect(await fs.readFile(flowFile("t"), "utf8")).toMatch(/^vars:/m);
    // The steps recorded so far stay.
    expect((await onDisk("t")).steps).toEqual([{ kind: "echo", message: "hi" }]);

    await setVars("t", { KEY: null, B: null });
    expect((await onDisk("t")).vars).toBeUndefined();
  });

  it.each([
    ["an invalid name", { "1X": "a" }, /invalid name/],
    ["a missing secret", { K: "{{secret:NOT_DEFINED_ANYWHERE_42}}" }, /NOT_DEFINED_ANYWHERE_42/],
    ["a reference in a value", { K: "{{var:OTHER}}" }, /only literal text and \{\{secret:NAME\}\}/],
    ["an output reference in a value", { K: "{{output:id}}" }, /not another reference/],
  ])("refuses %s and leaves the file as it was", async (_label, vars, message) => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { KEEP: "x" } }
    );
    await expect(setVars("t", vars)).rejects.toThrow(message);
    expect((await onDisk("t")).vars).toEqual({ KEEP: "x" });
  });

  it("on Windows, edits and removes a var under any casing of its name", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { Team: "blue", Keep: "k" } }
    );

    const updated = await onWin32(() => setVars("t", { TEAM: "red" }));
    expect(updated.vars).toEqual({ TEAM: "red", Keep: "k" });
    expect((await onDisk("t")).vars).toEqual({ TEAM: "red", Keep: "k" });

    const removed = await onWin32(() => setVars("t", { team: null }));
    expect(removed.vars).toEqual({ Keep: "k" });
    expect((await onDisk("t")).vars).toEqual({ Keep: "k" });
  });

  it("elsewhere, keeps names that differ only in case apart", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { Team: "blue" } }
    );

    const onLinux = <T>(run: () => Promise<T>) => onPlatform("linux", run);
    expect((await onLinux(() => setVars("t", { TEAM: "red" }))).vars).toEqual({
      Team: "blue",
      TEAM: "red",
    });
    expect((await onLinux(() => setVars("t", { team: null }))).vars).toEqual({
      Team: "blue",
      TEAM: "red",
    });
    expect((await onDisk("t")).vars).toEqual({ Team: "blue", TEAM: "red" });
  });

  it("removes a name spelled like an Object.prototype member", async () => {
    await flowStartRecordingTool.execute(
      {},
      {
        udid: "emulator-5554",
        name: "t",
        project_root: root,
        vars: { toString: "x", valueOf: "y" },
      }
    );
    expect((await setVars("t", { toString: null, valueOf: null })).vars).toEqual({});
  });

  it("refuses __proto__ through the registry, whose schema would otherwise drop it", async () => {
    const registry = createRegistry();
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { KEEP: "x" } }
    );
    await write("scripts/noop.mjs", "");
    // JSON.parse keeps __proto__ as an own key, the way a request body arrives.
    const env = JSON.parse('{"__proto__": "x", "A": "1"}') as Record<string, string>;

    await expect(
      registry.invokeTool("e2e-set-vars", { name: "t", project_root: root, vars: env })
    ).rejects.toThrow(/vars cannot set __proto__/);
    await expect(
      registry.invokeTool("e2e-add-script", {
        name: "t",
        project_root: root,
        path: "../../scripts/noop.mjs",
        env,
      })
    ).rejects.toThrow(/__proto__/);
    await expect(
      registry.invokeTool("e2e-start-recording", {
        udid: "emulator-5554",
        name: "t",
        project_root: root,
        vars: env,
      })
    ).rejects.toThrow(/__proto__/);
    expect((await onDisk("t")).vars).toEqual({ KEEP: "x" });
    expect((await onDisk("t")).steps).toEqual([]);
  });

  it("refuses a test with no recording in progress", async () => {
    await expect(setVars("never-started", { A: "1" })).rejects.toThrow(/recording/i);
  });

  it("returns the updated YAML to a client that keeps the file", async () => {
    const clientRoot = path.join(os.tmpdir(), "definitely-not-on-this-host", "env-project");
    const ctx: ToolContext = {
      artifacts: new ArtifactStore(),
      fileInputs: {
        project_root: { clientPath: clientRoot, presentOnHost: false, viaUpload: false },
      },
    };
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "remote", project_root: clientRoot },
      ctx
    );

    const result = await flowSetVarsTool.execute(
      {},
      { name: "remote", project_root: clientRoot, vars: { A: "1" } },
      ctx
    );

    expect(result.savedTo).toMatchObject({ [CLIENT_FILE_MARKER]: true });
    expect(parseFlow((result.savedTo as { content: string }).content).vars).toEqual({ A: "1" });
    await expect(fs.stat(clientRoot)).rejects.toThrow();
  });
});

describe("e2e-start-recording with vars", () => {
  it("writes the vars: it is given, and a restart without them drops them", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { A: "1" } }
    );
    expect((await onDisk("t")).vars).toEqual({ A: "1" });

    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root }
    );
    expect((await onDisk("t")).vars).toBeUndefined();
  });

  it("refuses a relative project_root before it looks up a secret", async () => {
    await expect(
      flowStartRecordingTool.execute(
        {},
        {
          udid: "emulator-5554",
          name: "t",
          project_root: ".",
          vars: { K: "{{secret:NOT_DEFINED_ANYWHERE_42}}" },
        }
      )
    ).rejects.toThrow(/project_root must be an absolute path/);
  });
});

describe("e2e-add-script with env", () => {
  it("runs the script with the file's vars: under its own env, records only its own", async () => {
    await write(
      "scripts/print.mjs",
      [
        `console.log(JSON.stringify({ A: process.env.A, B: process.env.B }));`,
        `console.log("key " + process.env.KEY);`,
        `globalThis.output = { key: process.env.KEY };`,
      ].join("\n")
    );
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { A: "file", B: "file" } }
    );

    const result = await flowAddScriptTool.execute(
      {},
      {
        name: "t",
        project_root: root,
        path: "../../scripts/print.mjs",
        env: { B: "step", KEY: "{{secret:API_KEY}}" },
      }
    );

    expect(result.status).toBe("pass");
    expect(result.log).toContain('{"A":"file","B":"step"}');
    expect(`${result.log}${result.outputJson}`).not.toContain(SECRET);
    expect(result.log).toContain("key {{secret:API_KEY}}");
    expect((await onDisk("t")).steps).toEqual([
      {
        kind: "script",
        path: "../../scripts/print.mjs",
        env: { B: "step", KEY: "{{secret:API_KEY}}" },
      },
    ]);
  });

  it("resolves {{var:...}} in its env over the test's vars, and its own env beats a same-named var", async () => {
    await write(
      "scripts/print.mjs",
      `console.log(JSON.stringify({ X: process.env.X, MODE: process.env.MODE, V: process.env.V }));`
    );
    await flowStartRecordingTool.execute(
      {},
      {
        udid: "emulator-5554",
        name: "t",
        project_root: root,
        vars: { V: "from-vars", MODE: "var" },
      }
    );

    const result = await flowAddScriptTool.execute(
      {},
      {
        name: "t",
        project_root: root,
        path: "../../scripts/print.mjs",
        env: { X: "got {{var:V}}", MODE: "step" },
      }
    );

    expect(result.status).toBe("pass");
    expect(JSON.parse(result.log!.trim())).toEqual({
      X: "got from-vars",
      MODE: "step",
      V: "from-vars",
    });
    // The step keeps the reference, not the value it resolved to.
    expect((await onDisk("t")).steps).toEqual([
      {
        kind: "script",
        path: "../../scripts/print.mjs",
        env: { X: "got {{var:V}}", MODE: "step" },
      },
    ]);
  });

  it("gives a script a var that holds a secret only through its own env", async () => {
    await write(
      "scripts/print.mjs",
      `console.log(JSON.stringify({ KEY: process.env.KEY ?? null, MINE: process.env.MINE ?? null }));`
    );
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { KEY: "{{secret:API_KEY}}" } }
    );

    const result = await flowAddScriptTool.execute(
      {},
      {
        name: "t",
        project_root: root,
        path: "../../scripts/print.mjs",
        env: { MINE: "{{var:KEY}}" },
      }
    );

    expect(result.status).toBe("pass");
    expect(result.log).not.toContain(SECRET);
    expect(JSON.parse(result.log!.trim())).toEqual({ KEY: null, MINE: "{{secret:API_KEY}}" });
  });

  it("redacts a secret the script used as a property name of its output", async () => {
    await write(
      "scripts/keyed.mjs",
      `globalThis.output = { [process.env.KEY]: true, [process.env.KEY + "-x"]: [1] };`
    );
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root }
    );

    const result = await flowAddScriptTool.execute(
      {},
      {
        name: "t",
        project_root: root,
        path: "../../scripts/keyed.mjs",
        env: { KEY: "{{secret:API_KEY}}" },
      }
    );

    expect(result.status).toBe("pass");
    expect(result.outputJson).toBeDefined();
    expect(result.outputJson).not.toContain(SECRET);
    expect(Object.values(JSON.parse(result.outputJson!) as object)).toEqual([true, [1]]);
  });

  it("runs nothing when a hand edit leaves the file's vars: unreadable", async () => {
    await write(
      "scripts/mark.mjs",
      `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(path.join(root, "MARK"))}, String(process.env.MODE));`
    );
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { MODE: "original" } }
    );
    await fs.writeFile(flowFile("t"), "vars:\n  MODE: 1\nsteps: []\n", "utf8");

    await expect(
      flowAddScriptTool.execute(
        {},
        { name: "t", project_root: root, path: "../../scripts/mark.mjs" }
      )
    ).rejects.toThrow(/Nothing ran[\s\S]*non-string value for MODE/);
    await expect(fs.stat(path.join(root, "MARK"))).rejects.toThrow();
  });

  it("runs nothing when a hand edit broke a step before the call", async () => {
    await write(
      "scripts/mark.mjs",
      `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(path.join(root, "MARK"))}, "ran");`
    );
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root }
    );
    await fs.writeFile(flowFile("t"), `steps:\n  - echo: "created {{output:user[0]}}"\n`, "utf8");

    // The file could not take the step, so the script's side effects would be
    // for nothing.
    await expect(
      flowAddScriptTool.execute(
        {},
        { name: "t", project_root: root, path: "../../scripts/mark.mjs" }
      )
    ).rejects.toThrow(/Nothing ran[\s\S]*Step 1 \(`echo`\)/);
    await expect(fs.stat(path.join(root, "MARK"))).rejects.toThrow();
  });

  it("lets a step's name replace the file's in another casing on Windows", async () => {
    await write(
      "scripts/print.mjs",
      `console.log(JSON.stringify(Object.entries(process.env).filter(([n]) => n.toLowerCase() === "api_url")));`
    );
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root }
    );
    await fs.writeFile(
      flowFile("t"),
      `vars:\n  API_URL: https://file.example\nsteps: []\n`,
      "utf8"
    );

    const result = await onWin32(() =>
      flowAddScriptTool.execute(
        {},
        {
          name: "t",
          project_root: root,
          path: "../../scripts/print.mjs",
          env: { api_url: "https://step.example" },
        }
      )
    );

    expect(result.status).toBe("pass");
    expect(JSON.parse(result.log!.trim())).toEqual([["api_url", "https://step.example"]]);
  });

  it("records nothing when a secret in its env is missing", async () => {
    await write("scripts/noop.mjs", "");
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root }
    );

    const result = await flowAddScriptTool.execute(
      {},
      {
        name: "t",
        project_root: root,
        path: "../../scripts/noop.mjs",
        env: { K: "{{secret:NOT_DEFINED_ANYWHERE_42}}" },
      }
    );

    expect(result.status).toBe("error");
    expect(result.reason).toContain("NOT_DEFINED_ANYWHERE_42");
    expect((await onDisk("t")).steps).toEqual([]);
  });
});

describe("e2e-add-step with {{var:...}}", () => {
  const invokeTool = vi.fn(async (_id: string, _args?: unknown) => ({ ok: true }));
  const registry = {
    invokeTool,
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    resolveService: vi.fn(async () => ({
      isConnected: () => true,
      listConnectedBundleIds: () => [],
    })),
  } as unknown as Registry;
  const DEVICE = "emulator-5554";
  const addStep = (tool: string, args: Record<string, unknown>) =>
    createFlowAddStepTool(registry).execute(
      {},
      {
        name: "t",
        project_root: root,
        udid: DEVICE,
        step: `{ tool: ${tool}, args: ${JSON.stringify(args)} }`,
      }
    );
  const calls = (id: string) =>
    invokeTool.mock.calls.filter(([called]) => called === id).map(([, args]) => args);

  beforeEach(() => invokeTool.mockClear());

  it("runs the call with the recording's vars and records the reference", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { USER: "alice" } }
    );

    await addStep("probe-tool", { v: "hi {{var:USER}}", n: "{{var:MISSING ?? 3}}" });

    expect(calls("probe-tool")).toEqual([{ v: "hi alice", n: 3, udid: DEVICE }]);
    const [step] = (await onDisk("t")).steps;
    expect(step).toMatchObject({
      kind: "tool",
      name: "probe-tool",
      args: { v: "hi {{var:USER}}", n: "{{var:MISSING ?? 3}}" },
    });
  });

  it("hands the tool a var's secret placeholder, never its value, and records the reference", async () => {
    await flowStartRecordingTool.execute(
      {},
      {
        udid: "emulator-5554",
        name: "t",
        project_root: root,
        vars: { PASSWORD: "{{secret:API_KEY}}" },
      }
    );

    await addStep("probe-tool", { text: "{{var:PASSWORD}}" });

    expect(calls("probe-tool")).toEqual([{ text: "{{secret:API_KEY}}", udid: DEVICE }]);
    const yaml = await fs.readFile(flowFile("t"), "utf8");
    expect(yaml).toContain("{{var:PASSWORD}}");
    expect(yaml).not.toContain(SECRET);
  });

  it("refuses a var the recording does not set, and runs and records nothing", async () => {
    await flowStartRecordingTool.execute(
      {},
      { udid: "emulator-5554", name: "t", project_root: root, vars: { A: "1" } }
    );

    const result = await addStep("probe-tool", { v: "{{var:USER}}" });

    expect(result).not.toHaveProperty("recorded");
    expect(result.message).toMatch(/^Not recorded: .*\{\{var:USER\}\} has no value/);
    expect(calls("probe-tool")).toEqual([]);
    expect((await onDisk("t")).steps).toEqual([]);
  });
});
