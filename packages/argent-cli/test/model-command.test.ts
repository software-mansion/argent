import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { model } from "../src/index.js";
import { ensureTlc, ModelError, type TlcOptions, type TlcResult } from "../src/model-tlc.js";
import { readStates } from "../src/model-validate.js";

const flag = vi.hoisted(() => ({ on: true }));
vi.mock("@argent/configuration-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/configuration-core")>()),
  isFeatureEnabled: () => flag.on,
}));

const runTlc = vi.hoisted(() => vi.fn<(options: TlcOptions) => Promise<TlcResult>>());
vi.mock("../src/model-tlc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/model-tlc.js")>()),
  runTlc,
}));

const client = vi.hoisted(() => ({
  callTool: vi.fn(),
  baseUrl: vi.fn(async () => ({ url: "http://127.0.0.1:4141", token: "tok" })),
}));
vi.mock("@argent/tools-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/tools-client")>()),
  createToolsClient: () => client,
  materializeArtifacts: async (data: unknown) => ({ result: data, images: [] }),
}));

const paths = { bundlePath: "", simulatorServerDir: "", nativeDevtoolsDir: "" } as never;

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

let dir: string;
let previousCwd: string;
let out: string[];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-model-test-")));
  previousCwd = process.cwd();
  process.chdir(dir);
  flag.on = true;
  out = [];
  const print = (...args: unknown[]) => void out.push(args.join(" "));
  vi.spyOn(console, "log").mockImplementation(print);
  vi.spyOn(console, "error").mockImplementation(print);
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new ExitError(Number(code));
  });
});

afterEach(() => {
  process.chdir(previousCwd);
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  runTlc.mockReset();
  client.callTool.mockReset();
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function run(...argv: string[]): Promise<{ code: number; text: string }> {
  out = [];
  try {
    await model(argv, { paths });
  } catch (err) {
    if (err instanceof ExitError) return { code: err.code, text: out.join("\n") };
    throw err;
  }
  return { code: 0, text: out.join("\n") };
}

/** A sequence as TLC writes it: each step is an action and the state after it. */
function tlcTrace(start: object, ...steps: [string, object][]): string {
  const states = [start, ...steps.map(([, state]) => state)].map((state, i) => [i + 1, state]);
  const action = steps.map(([name], i) => [states[i], { name }, states[i + 1]]);
  return JSON.stringify({ counterexample: { action, state: states } });
}

describe("argent model", () => {
  it("does nothing while the feature flag is off", async () => {
    flag.on = false;
    write("Sync.tla", "");
    write("Sync.cfg", "");
    const { code, text } = await run("check", "Sync.tla");
    expect(code).toBe(2);
    expect(text).toContain("argent enable model-checking");
    expect(runTlc).not.toHaveBeenCalled();
  });

  describe("check", () => {
    beforeEach(() => {
      write("Sync.tla", "");
      write("Sync.cfg", "");
    });

    it("prints and saves the sequence that breaks a rule", async () => {
      runTlc.mockImplementation(async ({ trace }) => {
        fs.writeFileSync(trace!, tlcTrace({ sent: 0, ok: true }, ["Tap", { sent: 1, ok: true }]));
        const output = "Error: Invariant NothingIsLost is violated.\nError: The behavior…";
        return { outcome: "broken", output, shortest: true };
      });
      const { code, text } = await run("check", "Sync.tla", "--save-trace", "traces/lost.json");
      expect(code).toBe(1);
      expect(text).toContain("Invariant NothingIsLost is violated.");
      // Only what the step changed.
      expect(text).toContain("1. Tap: sent = 1\n");
      expect(JSON.parse(fs.readFileSync("traces/lost.json", "utf8"))).toHaveProperty(
        "counterexample"
      );
    });

    it("warns about an action that never happened, from the last counts TLC printed", async () => {
      const counts = (tap: string, fail: string) =>
        `<Tap line 5, col 1 to line 5, col 3 of module Sync>: ${tap}\n` +
        `<Fail line 6, col 1 to line 6, col 4 of module Sync>: ${fail}\n`;
      runTlc.mockResolvedValue({
        outcome: "holds",
        output: counts("0:0", "0:0") + counts("3:4", "0:0") + "4 distinct states found",
        shortest: false,
      });
      const { code, text } = await run("check", "Sync.tla");
      expect(code).toBe(0);
      expect(text).toContain("Fail never happened");
      expect(text).not.toContain("Tap");
    });

    it("reports a model that TLC can't read as a problem, not as a broken rule", async () => {
      runTlc.mockResolvedValue({
        outcome: "failed",
        output: "Parsing file /x/Sync.tla\n***Parse Error***\nEncountered x",
        shortest: false,
      });
      const { code, text } = await run("check", "Sync.tla");
      expect(code).toBe(2);
      expect(text).toContain("***Parse Error***");
      expect(text).not.toContain("Parsing file");
    });
  });

  describe("replay", () => {
    const mapping = `export default {
      reset: ["launch: com.example.app"],
      setup: ["tap: { id: open }"],
      actions: {
        Tap: { event: () => ({ do: "tap" }), steps: () => ["tap: { id: save }"] },
        Return: { steps: () => [] },
      },
      observe: {
        toast: { default: "none", probes: { saved: { await: 'visible: { text: "Saved" }' } } },
        count: { probes: { 0: { when: "visible: { id: zero }" }, 1: { when: "visible: { id: one }" } } },
      },
      shutdown: ["tap: { id: cleanup }"],
    };`;

    /**
     * Runs the generated test against an app that shows `visible`, as the
     * tool-server reports it: a failure skips the later steps, and shutdown
     * steps still run.
     */
    function app(visible: string[]): void {
      client.callTool.mockImplementation(async (_tool: string, args: { e2e_test_path: string }) => {
        const test = parseYaml(fs.readFileSync(args.e2e_test_path, "utf8")) as Record<
          string,
          any[]
        >;
        const steps: object[] = [];
        let failed = false;
        let clock = 0;
        const shows = (condition: { visible: { id?: string; text?: string } }) =>
          visible.includes(condition.visible.id ?? condition.visible.text ?? "");
        const exec = (step: any, shutdown: boolean): void => {
          if (step.when) {
            if (!failed && shows(step.when)) for (const s of step.steps) exec(s, shutdown);
            return;
          }
          const kind = step.tool ? "tool" : Object.keys(step)[0]!;
          const target = step.await ?? (step.tap ? { visible: step.tap } : undefined);
          const ok = target === undefined || shows(target);
          const status = failed && !shutdown ? "skip" : ok ? "pass" : "fail";
          if (!ok && !shutdown) failed = true;
          clock += step.await ? 30_000 : 1_000;
          steps.push({
            kind,
            status,
            startedAt: clock,
            ...(shutdown ? { shutdown } : {}),
            ...(step.echo ? { message: step.echo } : {}),
            ...(step.tool
              ? { tool: step.tool, result: { image: path.join(dir, "shot.png") } }
              : {}),
            ...(status === "fail" ? { reason: "not visible" } : {}),
          });
        };
        for (const step of test.steps!) exec(step, false);
        for (const step of test.shutdown ?? []) exec(step, true);
        return { data: { device: "DEVICE", steps } };
      });
    }

    const recording = () =>
      JSON.parse(fs.readFileSync("sync/out/lost/recording.json", "utf8")) as Record<string, any>;

    beforeEach(() => {
      write("shot.png", "png");
      write("sync/sync.argent.mjs", mapping);
      write(
        "sync/traces/lost.json",
        tlcTrace(
          { toast: "none", count: 0 },
          ["Tap", { toast: "none", count: 0 }],
          ["Return", { toast: "saved", count: 1 }]
        )
      );
    });

    it("records what the replay did and saw, in order, with a picture of what it waited for", async () => {
      app(["open", "save", "Saved", "one", "cleanup"]);
      const { code } = await run("replay", "sync/traces/lost.json", "--device", "DEVICE");
      expect(recording().events).toEqual([
        { do: "tap" },
        // The app already showed both values after the first action.
        { see: "toast", value: "saved" },
        { see: "count", value: "1" },
        { see: "toast", value: "saved" },
        { see: "count", value: "1" },
      ]);
      expect(code).toBe(1);
      expect(fs.readFileSync("sync/out/lost/step-2-toast-saved.png", "utf8")).toBe("png");
      // A step that waits for nothing gets a picture too.
      expect(fs.existsSync("sync/out/lost/step-1.png")).toBe(true);
      // The second step took as long as its toast.
      expect(recording().steps[1].seconds).toBeGreaterThanOrEqual(30);
      expect(client.callTool.mock.calls[0]![1]).toMatchObject({ device: "DEVICE" });
    });

    it("tells an app that differs from the model apart from a replay that failed", async () => {
      app(["open", "save", "zero", "cleanup"]);
      const differs = await run("replay", "sync/traces/lost.json");
      expect(differs.code).toBe(1);
      expect(recording().stopped).toMatchObject({
        in: "prediction",
        action: 2,
        waitedFor: { see: "toast", value: "saved" },
      });

      app(["save", "zero", "cleanup"]);
      const failed = await run("replay", "sync/traces/lost.json");
      expect(failed.code).toBe(2);
      expect(recording().stopped).toMatchObject({ in: "setup" });
      expect(failed.text).toContain("says nothing about the rule");
    });

    it("warns about a value that was never read at the end, since the replay still passes", async () => {
      app(["open", "save", "Saved", "cleanup"]);
      const { text } = await run("replay", "sync/traces/lost.json");
      expect(text).toContain("Warning: count was not read after the last action");
      expect(text).not.toContain("Warning: toast");
    });

    it("doesn't use a recording in which a variable has two values at once", async () => {
      app(["open", "save", "zero", "one", "Saved", "cleanup"]);
      const { code, text } = await run("replay", "sync/traces/lost.json");
      expect(code).toBe(2);
      expect(text).toContain("both 0 and 1");
      expect(recording().stopped).toMatchObject({ in: "action", action: 1 });
    });

    it("keeps a recording whole when only the cleanup fails", async () => {
      app(["open", "save", "Saved", "one"]);
      await run("replay", "sync/traces/lost.json");
      expect(recording().stopped).toBeNull();
    });

    it("removes the last recording when the new run doesn't finish", async () => {
      write("sync/out/lost/recording.json", "{}");
      client.callTool.mockRejectedValue(new Error("no device"));
      const { code, text } = await run("replay", "sync/traces/lost.json");
      expect(code).toBe(2);
      expect(text).toContain("no device");
      expect(fs.existsSync("sync/out/lost/recording.json")).toBe(false);
    });

    it("names an action that the mapping lacks before it touches a device", async () => {
      write("sync/traces/lost.json", tlcTrace({ toast: "none" }, ["Expire", { toast: "none" }]));
      const { code, text } = await run("replay", "sync/traces/lost.json");
      expect(code).toBe(2);
      expect(text).toContain('"Expire"');
      expect(client.callTool).not.toHaveBeenCalled();
    });
  });

  describe("validate", () => {
    const dump = (...followed: number[]) =>
      followed.map((n, i) => `State ${i + 1}:\n/\\ count = 0\n/\\ followed = ${n}\n`).join("\n");

    /** TLC, for a model that can follow `alone` events, and `kept` while the rule holds. */
    function tlc(alone: number, kept: number): void {
      runTlc.mockImplementation(async ({ config, module, states, trace }) => {
        const can = fs.readFileSync(config, "utf8").includes("CONSTRAINT") ? kept : alone;
        const asked = Number(/followed < (\d+)/.exec(fs.readFileSync(module, "utf8"))![1]);
        if (can < asked) {
          fs.writeFileSync(states!, dump(...Array.from({ length: can + 1 }, (_, i) => i)));
          return { outcome: "holds", output: "", shortest: false };
        }
        const steps = Array.from({ length: asked }, (_, i): [string, object] => [
          "Follows",
          { count: 0, followed: i + 1 },
        ]);
        fs.writeFileSync(trace!, tlcTrace({ count: 0, followed: 0 }, ...steps));
        const output = "Error: Invariant FollowsFewer is violated.";
        return { outcome: "broken", output, shortest: true };
      });
    }

    const events = [{ do: "tap" }, { see: "count", value: "2" }];
    const record = (recording: object) =>
      write("out/twice/recording.json", JSON.stringify({ start: { count: 0 }, ...recording }));
    const check = () =>
      run("validate", "SyncTrace.tla", "out/twice/recording.json", "--rule", "Once");

    beforeEach(() => {
      write("SyncTrace.tla", "");
      write("SyncTrace.cfg", "SPECIFICATION TraceSpec\n");
    });

    it("says that the app broke the rule when only ways that break it are left", async () => {
      record({ events });
      tlc(2, 1);
      const { code, text } = await check();
      expect(code).toBe(3);
      expect(text).toContain("The app broke Once");
    });

    it("blames the model, not the app, for a recording that the model can't follow", async () => {
      record({ events });
      tlc(1, 1);
      const { code, text } = await check();
      expect(code).toBe(1);
      expect(text).not.toContain("The app broke");
    });

    it("gives no verdict when the app never showed that the rule broke", async () => {
      // The model breaks the rule at the tap, and nothing was read after it.
      record({ events: [{ see: "count", value: "0" }, { do: "tap" }] });
      tlc(2, 1);
      const unread = await check();
      expect(unread.code).toBe(2);
      expect(unread.text).not.toContain("The app broke");

      record({ events, stopped: { in: "prediction" } });
      const stopped = await check();
      expect(stopped.code).toBe(2);
      expect(stopped.text).not.toContain("The app broke");
      const file = "out/twice/validation-Once/validation.json";
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ rule: { holds: null } });
    });
  });
});

describe("readStates", () => {
  it("reads values that TLC splits over lines", () => {
    const text =
      'State 1:\n/\\ tasks = { [kind |-> "a"],\n  [kind |-> "b"] }\n/\\ followed = 0\n\n' +
      "State 2:\n/\\ tasks = {}\n/\\ followed = 1\n";
    expect(readStates(text)).toEqual([
      { tasks: '{ [kind |-> "a"], [kind |-> "b"] }', followed: "0" },
      { tasks: "{}", followed: "1" },
    ]);
  });
});

describe("ensureTlc", () => {
  it("refuses a download with the wrong checksum and keeps nothing of it", async () => {
    const home = path.join(dir, "home");
    vi.stubEnv("ARGENT_HOME_DIR", home);
    try {
      const fetchImpl = async () => new Response("not the jar");
      await expect(ensureTlc(fetchImpl as typeof fetch)).rejects.toThrow(ModelError);
      expect(fs.existsSync(path.join(home, "tlc"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
