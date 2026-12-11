import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createFlowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { __resetRecordingsForTesting, parseFlow } from "../../src/tools/flows/flow-utils";

// The registry runs only the guard check of a `when` tag.
const flowInsertEchoTool = createFlowInsertEchoTool({} as never);

/**
 * Starting a recording under the name of a finished test used to truncate that
 * test and answer a plain "Started recording", so a committed test was lost
 * without any sign of it.
 */

const DEVICE = "00000000-0000-0000-0000-0000000000ab";

let root: string;

const flowPath = (name: string): string => path.join(root, ".argent", "e2e", `${name}.yaml`);

const start = (name: string, extra: { overwrite?: boolean } = {}) =>
  flowStartRecordingTool.execute({}, { udid: DEVICE, name, project_root: root, ...extra });

async function recordSavedTest(name: string, messages: string[]): Promise<void> {
  await start(name);
  for (const message of messages) {
    await flowInsertEchoTool.execute({}, { name, project_root: root, message });
  }
  await flowFinishRecordingTool.execute({}, { name, project_root: root });
}

async function stepCount(name: string): Promise<number> {
  return parseFlow(await fs.readFile(flowPath(name), "utf8")).steps.length;
}

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-start-overwrite-"));
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

describe("e2e-start-recording over a saved test", () => {
  it("refuses and leaves the file as it was", async () => {
    await recordSavedTest("login", ["one", "two"]);
    const before = await fs.readFile(flowPath("login"), "utf8");

    const err = await start("login").catch((e: unknown) => e);

    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_FILE_EXISTS);
    expect((err as Error).message).toContain("2 steps");
    expect((err as Error).message).toContain("overwrite: true");
    expect(await fs.readFile(flowPath("login"), "utf8")).toBe(before);
  });

  it("replaces it with overwrite: true", async () => {
    await recordSavedTest("login", ["one", "two"]);

    await start("login", { overwrite: true });

    expect(await stepCount("login")).toBe(0);
  });

  it("refuses a file it cannot parse rather than destroying it", async () => {
    await fs.mkdir(path.dirname(flowPath("broken")), { recursive: true });
    await fs.writeFile(flowPath("broken"), "steps: [unterminated", "utf8");

    const err = await start("broken").catch((e: unknown) => e);

    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.FLOW_FILE_EXISTS);
    expect(await fs.readFile(flowPath("broken"), "utf8")).toBe("steps: [unterminated");
  });

  it.skipIf(process.platform === "win32")(
    "replaces a target that is not a regular file without reading it",
    async () => {
      await fs.mkdir(path.dirname(flowPath("pipe")), { recursive: true });
      execFileSync("mkfifo", [flowPath("pipe")]);

      await start("pipe");

      expect((await fs.stat(flowPath("pipe"))).isFile()).toBe(true);
    }
  );

  it("still restarts a live take without overwrite", async () => {
    await start("draft");
    await flowInsertEchoTool.execute({}, { name: "draft", project_root: root, message: "x" });

    const result = await start("draft");

    expect(result.restarted).toBe(true);
    expect(result.discardedSteps).toBe(1);
  });

  it("starts over a saved test that holds no steps", async () => {
    await recordSavedTest("empty", []);

    await expect(start("empty")).resolves.toMatchObject({ e2eTestFile: expect.any(String) });
  });
});
