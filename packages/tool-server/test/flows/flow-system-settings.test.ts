import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: {
      role: "AXWindow",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [],
    } as DescribeNode,
    source: "native-devtools",
  })),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import {
  __resetRecordingsForTesting,
  parseFlow,
  serializeFlow,
  validateFlow,
  type FlowFile,
  type FlowStep,
} from "../../src/tools/flows/flow-utils";

const DEVICE = "B6C52FD4-5408-402B-9369-EF7C66B98E6F"; // iOS UDID shape
let tmpDir: string;

type Call = { tool: string; args: Record<string, unknown> };

/** What the tool returns for a change: each key's read-back and previous value. */
function changed(args: Record<string, unknown>, applies = "live"): unknown {
  const settings = args.settings as Record<string, unknown>;
  return {
    settings: Object.fromEntries(
      Object.entries(settings).map(([key, value]) => [key, { value, previous: "old", applies }])
    ),
    restore: Object.fromEntries(Object.keys(settings).map((key) => [key, "old"])),
  };
}

function mockRegistry(
  calls: Call[],
  systemSettings: (args: Record<string, unknown>) => unknown = (args) => changed(args)
): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "list-devices") return { devices: [] };
      calls.push({ tool: id, args });
      if (id === "system-settings") return systemSettings(args);
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function writeFlow(name: string, flow: FlowFile): Promise<void> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.yaml`), serializeFlow(flow), "utf8");
}

async function run(
  name: string,
  systemSettings?: (args: Record<string, unknown>) => unknown,
  params: Record<string, unknown> = {}
): Promise<FlowRunResult & { calls: Call[] }> {
  const calls: Call[] = [];
  const tool = createRunFlowTool(mockRegistry(calls, systemSettings));
  const result = await tool.execute({}, { name, project_root: tmpDir, device: DEVICE, ...params });
  if (!("steps" in result)) throw new Error(`expected a run result, got: ${result.notice}`);
  return Object.assign(result, { calls });
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-system-settings-"));
  __resetRecordingsForTesting();
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("system-settings: parse/serialize", () => {
  it("round-trips the settings map in the order written, in steps and shutdown", () => {
    const yaml =
      "steps:\n" +
      "  - system-settings:\n" +
      "      textSize: extra-large\n" +
      "      appearance: dark\n" +
      "      language: [de-DE, en-US]\n" +
      "      boldText: true\n" +
      "  - launch: com.example.app\n" +
      "shutdown:\n" +
      "  - system-settings: { appearance: light }\n";
    const flow = parseFlow(yaml);
    const settings: FlowStep = {
      kind: "system-settings",
      settings: {
        textSize: "extra-large",
        appearance: "dark",
        language: ["de-DE", "en-US"],
        boldText: true,
      },
    };
    expect(flow.steps[0]).toEqual(settings);
    expect(Object.keys((flow.steps[0] as { settings: object }).settings)).toEqual([
      "textSize",
      "appearance",
      "language",
      "boldText",
    ]);
    expect(flow.shutdown).toEqual([{ kind: "system-settings", settings: { appearance: "light" } }]);

    const reparsed = parseFlow(serializeFlow(flow));
    expect(reparsed).toEqual(flow);
    expect(serializeFlow(reparsed)).toBe(serializeFlow(flow));
  });

  it("names the bad key or value", () => {
    expect(() => parseFlow("steps:\n  - system-settings: { apperance: dark }\n")).toThrow(
      /system-settings has unknown key `apperance` \(did you mean `appearance`\?\)/
    );
    expect(() => parseFlow("steps:\n  - system-settings: { appearance: dim }\n")).toThrow(
      /system-settings\.appearance: .*light.*dark/
    );
    expect(() => parseFlow("steps:\n  - system-settings: { boldText: 'yes' }\n")).toThrow(
      /system-settings\.boldText:/
    );
    expect(() => parseFlow("steps:\n  - system-settings: { language: [de_DE] }\n")).toThrow(
      /system-settings\.language\.0: a language tag such as de-DE/
    );
  });

  it("rejects an empty body and a body that is not a map", () => {
    expect(() => parseFlow("steps:\n  - system-settings: {}\n")).toThrow(
      /system-settings must name at least one setting: appearance, textSize/
    );
    expect(() => parseFlow("steps:\n  - system-settings:\n")).toThrow(
      /system-settings takes a map of settings/
    );
    expect(() => parseFlow("steps:\n  - system-settings: dark\n")).toThrow(
      /system-settings takes a map of settings/
    );
  });
});

describe("system-settings: before the launch", () => {
  const launch: FlowStep = { kind: "launch", app: "com.example.app" };
  const settings: FlowStep = { kind: "system-settings", settings: { appearance: "dark" } };
  const prerequisite = (steps: FlowStep[]): FlowFile => ({
    executionPrerequisite: "Home screen is open",
    steps,
  });
  const STANDALONE = /must not declare executionPrerequisite/;

  it("keeps a test that sets settings and then launches standalone", () => {
    expect(() => validateFlow(prerequisite([settings, launch]))).toThrow(STANDALONE);
  });

  it("keeps a platform when: holding only such steps before the launch standalone", () => {
    const iosOnly: FlowStep = {
      kind: "when",
      condition: { kind: "platform", platform: "ios" },
      steps: [{ kind: "system-settings", settings: { reduceTransparency: true } }, settings],
    };
    expect(() => validateFlow(prerequisite([iosOnly, settings, launch]))).toThrow(STANDALONE);
  });

  it("makes a test a fragment when the when: also acts on the screen, or reads it", () => {
    const acting: FlowStep = {
      kind: "when",
      condition: { kind: "platform", platform: "ios" },
      steps: [settings, { kind: "tap", x: 0.5, y: 0.5 }],
    };
    expect(() => validateFlow(prerequisite([acting, launch]))).not.toThrow();
    const reading: FlowStep = {
      kind: "when",
      condition: { kind: "ui", condition: "visible", selector: { text: "Banner" } },
      steps: [settings],
    };
    expect(() => validateFlow(prerequisite([reading, launch]))).not.toThrow();
  });
});

describe("system-settings: run", () => {
  it("calls the tool on the run device with the step's settings", async () => {
    await writeFlow("dark", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "system-settings",
          settings: { appearance: "dark", language: ["de-DE", "en-US"] },
        },
      ],
    });
    const result = await run("dark");
    expect(result.calls).toEqual([
      {
        tool: "system-settings",
        args: { udid: DEVICE, settings: { appearance: "dark", language: ["de-DE", "en-US"] } },
      },
    ]);
    expect(result.steps[0]).toMatchObject({
      kind: "system-settings",
      status: "pass",
      target: "appearance=dark, language=[de-DE, en-US]",
      reason: "appearance: old -> dark, language: old -> [de-DE, en-US]",
    });
    expect(result.steps[0]).not.toHaveProperty("warning");
    expect(result.ok).toBe(true);
  });

  it("fails the step with the tool's reason", async () => {
    await writeFlow("refused", {
      executionPrerequisite: "",
      steps: [{ kind: "system-settings", settings: { wifi: false } }],
    });
    const result = await run("refused", () => {
      throw new Error("wifi is not supported on an iOS simulator.");
    });
    expect(result.steps[0]).toMatchObject({
      kind: "system-settings",
      status: "fail",
      reason: expect.stringContaining("wifi is not supported on an iOS simulator"),
    });
    expect(result.ok).toBe(false);
  });

  it("warns when a setting the running app sees only after a restart follows the launch", async () => {
    await writeFlow("late", {
      executionPrerequisite: "",
      steps: [
        { kind: "system-settings", settings: { language: ["de-DE"] } },
        // The raw tool, which starts the app without the launch directive's
        // readiness gate this mock cannot answer.
        { kind: "tool", name: "launch-app", args: { bundleId: "com.example.app" } },
        { kind: "system-settings", settings: { language: ["fr-FR"] } },
      ],
    });
    const result = await run("late", (args) => changed(args, "relaunch"));
    const settingsSteps = result.steps.filter((s) => s.kind === "system-settings");
    expect(settingsSteps).toHaveLength(2);
    expect(settingsSteps[0]).not.toHaveProperty("warning");
    expect(settingsSteps[1]).toMatchObject({
      status: "pass",
      warning: expect.stringContaining("language takes effect when the app starts"),
    });
  });

  it("warns after a raw step that may start an app, or in a fragment whose app runs", async () => {
    await writeFlow("deep-link", {
      executionPrerequisite: "",
      steps: [
        { kind: "tool", name: "open-url", args: { url: "example://home" } },
        { kind: "system-settings", settings: { language: ["fr-FR"] } },
      ],
    });
    await writeFlow("fragment", {
      executionPrerequisite: "The app is open",
      steps: [{ kind: "system-settings", settings: { language: ["fr-FR"] } }],
    });
    const relaunch = (args: Record<string, unknown>) => changed(args, "relaunch");
    const deepLink = await run("deep-link", relaunch);
    const fragment = await run("fragment", relaunch, { prerequisiteAcknowledged: true });
    for (const result of [deepLink, fragment]) {
      expect(result.steps.find((s) => s.kind === "system-settings")).toMatchObject({
        status: "pass",
        warning: expect.stringContaining("language takes effect when the app starts"),
      });
    }
  });

  it("does not warn when the setting already had the value", async () => {
    await writeFlow("same", {
      executionPrerequisite: "",
      steps: [
        { kind: "tool", name: "launch-app", args: { bundleId: "com.example.app" } },
        { kind: "system-settings", settings: { language: ["fr-FR"] } },
      ],
    });
    const result = await run("same", (args) => {
      const value = (args.settings as { language: string[] }).language;
      return { settings: { language: { value, previous: value, applies: "relaunch" } } };
    });
    const step = result.steps.find((s) => s.kind === "system-settings");
    expect(step).toMatchObject({ status: "pass" });
    expect(step).not.toHaveProperty("warning");
  });

  it("escapes a raw device reading in the reason", async () => {
    await writeFlow("raw", {
      executionPrerequisite: "",
      steps: [{ kind: "system-settings", settings: { appearance: "dark" } }],
    });
    const result = await run("raw", () => ({
      settings: {
        appearance: { value: "dark", previous: { other: "odd\nline\u001b[2J" }, applies: "live" },
      },
    }));
    const reason = String(result.steps[0]!.reason);
    expect(reason).not.toContain("\n");
    expect(reason).not.toContain("\u001b");
    expect(reason).toContain("odd");
  });

  it("does not warn on a shutdown step that restores such a setting", async () => {
    await writeFlow("undo", {
      executionPrerequisite: "",
      steps: [
        { kind: "system-settings", settings: { language: ["de-DE"] } },
        { kind: "tool", name: "launch-app", args: { bundleId: "com.example.app" } },
      ],
      shutdown: [{ kind: "system-settings", settings: { language: ["en-US"] } }],
    });
    const result = await run("undo", (args) => changed(args, "relaunch"));
    const undo = result.steps.find((s) => s.kind === "system-settings" && s.shutdown);
    expect(undo).toMatchObject({ status: "pass" });
    expect(undo).not.toHaveProperty("warning");
  });
});

describe("system-settings: recorder", () => {
  async function startRecording(): Promise<void> {
    await flowStartRecordingTool.execute!(
      {},
      { name: "rec", project_root: tmpDir, executionPrerequisite: "Probe open" }
    );
  }
  const recordedFile = () => path.join(tmpDir, ".argent", "e2e", "rec.yaml");

  it("rewrites a recorded change into the system-settings: directive, in steps or shutdown", async () => {
    await startRecording();
    const calls: Call[] = [];
    const tool = createFlowAddStepTool(mockRegistry(calls));
    const added = await tool.execute(
      {},
      {
        name: "rec",
        project_root: tmpDir,
        command: "system-settings",
        args: JSON.stringify({
          udid: DEVICE,
          settings: { appearance: "dark", textSize: "extra-large" },
        }),
      }
    );
    expect(added.recorded).toBe("1. system-settings: appearance=dark, textSize=extra-large");
    await tool.execute(
      {},
      {
        name: "rec",
        project_root: tmpDir,
        command: "system-settings",
        args: JSON.stringify({ udid: DEVICE, settings: { appearance: "light" } }),
        shutdown: true,
      }
    );
    // The tool RAN both times, with the device bound.
    expect(calls.map((c) => c.args)).toEqual([
      { udid: DEVICE, settings: { appearance: "dark", textSize: "extra-large" } },
      { udid: DEVICE, settings: { appearance: "light" } },
    ]);
    const flow = parseFlow(await fs.readFile(recordedFile(), "utf8"));
    expect(flow.steps).toEqual([
      { kind: "system-settings", settings: { appearance: "dark", textSize: "extra-large" } },
    ]);
    expect(flow.shutdown).toEqual([{ kind: "system-settings", settings: { appearance: "light" } }]);
  });

  it("refuses a read without running it or recording a step", async () => {
    await startRecording();
    const calls: Call[] = [];
    const tool = createFlowAddStepTool(mockRegistry(calls));
    const result = await tool.execute(
      {},
      {
        name: "rec",
        project_root: tmpDir,
        command: "system-settings",
        args: JSON.stringify({ udid: DEVICE }),
      }
    );
    expect(result.recorded).toBeUndefined();
    expect(result.message).toMatch(/call system-settings directly/);
    expect(result.message).toMatch(/no step was recorded/);
    expect(calls).toEqual([]);
    expect(parseFlow(await fs.readFile(recordedFile(), "utf8")).steps).toEqual([]);
  });
});
