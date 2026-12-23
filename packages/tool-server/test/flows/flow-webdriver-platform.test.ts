import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { recordedRequirements } from "../../src/tools/flows/flow-device";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

const DEVICE = "webdriver-appium-abc123";

vi.mock("../../src/utils/webdriver/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/webdriver/sessions")>()),
  findWebDriverDevice: (id: string) => ({ id, os: "android" }),
}));

vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async () => ({
    tree: { role: "View", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] },
    source: "native-devtools",
  })),
}));

useAutoAdvancingClock();

const STEPS = `
steps:
  - launch: { ios: com.example.ios, android: com.example.android }
  - when: { platform: android }
    steps:
      - tool: button
        args: { button: back }
  - when: { platform: ios }
    steps:
      - tool: button
        args: { button: home }
`;

const calls: Array<[string, Record<string, unknown>]> = [];

const registry = {
  invokeTool: async (id: string, args: Record<string, unknown>) => {
    if (id === "list-devices") return { devices: [] };
    if (id === "restart-app" || id === "button") calls.push([id, args]);
    return { restarted: true };
  },
  getTool: () => ({ inputSchema: { properties: { udid: {} } } }),
} as unknown as Registry;

let projectRoot: string;

async function run(header: string): Promise<FlowRunResult> {
  await fs.writeFile(path.join(projectRoot, ".argent", "flows", "app.yaml"), header + STEPS);
  const tool = createRunFlowTool(registry);
  const result = await tool.execute({}, { name: "app", project_root: projectRoot, device: DEVICE });
  if (!("steps" in result)) throw new Error(result.notice);
  return result;
}

beforeEach(async () => {
  calls.length = 0;
  projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flow-webdriver-platform-"));
  await fs.mkdir(path.join(projectRoot, ".argent", "flows"), { recursive: true });
});

afterEach(() => fs.rm(projectRoot, { recursive: true, force: true }));

it.each(["version: 2", "version: 3"])(
  "runs the Android entries of a test on a WebDriver Android device (%s)",
  async (version) => {
    const result = await run(`${version}\nrequires: { platform: android }`);

    expect(result).toMatchObject({ ok: true });
    expect(calls).toEqual([
      ["restart-app", expect.objectContaining({ bundleId: "com.example.android", udid: DEVICE })],
      ["button", expect.objectContaining({ button: "back" })],
    ]);
  }
);

it("refuses a test that requires the other system", async () => {
  await expect(run("version: 3\nrequires: { platform: ios }")).rejects.toThrow(
    /excludes device webdriver-appium-abc123/
  );
});

it("records a WebDriver Android device as android in a multi-device test", async () => {
  await expect(
    recordedRequirements({ id: DEVICE, platform: "webdriver", kind: "emulator" })
  ).resolves.toEqual({ platform: ["android"], runtimeKind: "mobile" });
});
