import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getFailureSignal, Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../../src/tools/describe/contract";

// The `when` tag of e2e-add-script: the guard of a block it opens is checked
// before the script runs. Real timers, for the script's child process.
let currentTree: () => DescribeNode;
vi.mock("../../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
  })),
}));

import { createFlowAddScriptTool } from "../../../src/tools/flows/flow-add-script";
import { flowStartRecordingTool } from "../../../src/tools/flows/flow-start-recording";
import { __resetRecordingsForTesting } from "../../../src/tools/flows/flow-utils";

vi.setConfig({ testTimeout: 30_000 });

// An Android emulator: a `platform: ios` guard names another platform.
const DEVICE = "emulator-5554";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;

function serve(label: string): void {
  const node: DescribeNode = {
    role: "Button",
    label,
    frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
    children: [],
  };
  currentTree = () => ({ role: "Screen", frame: FULL, children: [structuredClone(node)] });
}

const registry = {
  invokeTool: vi.fn(async (id: string) => {
    throw new Error(`Tool "${id}" not found`);
  }),
  getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  resolveService: vi.fn(async () => ({ isReady: () => true })),
} as unknown as Registry;

const scriptTool = createFlowAddScriptTool(registry);

async function start(name: string): Promise<void> {
  await flowStartRecordingTool.execute({}, { udid: DEVICE, name, project_root: tmpDir });
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    return { message: (err as Error).message, code: getFailureSignal(err)?.error_code };
  }
  throw new Error("expected the call to fail");
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-when-tag-script-"));
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("the when tag of e2e-add-script", () => {
  it("checks a script's guard before the script runs, and does not run one for another platform", async () => {
    serve("Compose");
    await start("t");
    const scripts = path.join(tmpDir, ".argent", "e2e");
    await fs.writeFile(
      path.join(scripts, "mark.mjs"),
      `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(path.join(tmpDir, "ran"))}, "1");\noutput.made = true;\n`
    );
    const script = (when: string) =>
      scriptTool.execute({}, { name: "t", project_root: tmpDir, path: "mark.mjs", when });

    const refused = await refusal(script("visible: { text: Got it }"));
    expect(refused.message).toMatch(/^Nothing ran: the guard visible text="Got it" does not hold/);

    const skipped = await script("platform: ios");
    expect(skipped.status).toBe("skip");
    expect(skipped.message).toMatch(
      /^Added script step to "t" e2e test\. Recorded step 1 of when block 1 \(platform ios\)\. The script did not run: see warning\./
    );
    await expect(fs.access(path.join(tmpDir, "ran"))).rejects.toThrow();

    const ran = await script("platform: android");
    expect(ran.status).toBe("pass");
    expect(ran.message).toMatch(
      /Recorded step 1 of when block 2 \(platform android\)\. It opened the block/
    );
    await fs.access(path.join(tmpDir, "ran"));

    const output = await script("{ output: made, exists: true }");
    expect(output.message).toMatch(/Recorded step 1 of when block 3 /);
  });

  it("refuses a list of guards past the file's 20 levels before the script runs", async () => {
    serve("Compose");
    await start("t");
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "mark.mjs"),
      `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(path.join(tmpDir, "ran"))}, "1");\n`
    );

    const refused = await refusal(
      scriptTool.execute(
        {},
        {
          name: "t",
          project_root: tmpDir,
          path: "mark.mjs",
          when: Array.from({ length: 21 }, () => "platform: android"),
        }
      )
    );

    expect(refused.message).toBe(
      "Nothing ran: the when tag lists 21 guards, more than the 20 levels of when: blocks " +
        "an e2e test file allows."
    );
    await expect(fs.access(path.join(tmpDir, "ran"))).rejects.toThrow();
  });
});
