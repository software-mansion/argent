import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getFailureSignal, Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// The `when` tag of the recording tools groups steps into `when:` blocks. The
// runner's tree is served directly; a tap may change it.
let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
  })),
}));

import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { createFlowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import {
  __resetRecordingsForTesting,
  parseFlow,
  placeStep,
  type FlowStep,
} from "../../src/tools/flows/flow-utils";
import { parseStepLine } from "../../src/tools/flows/flow-step-line";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

// An Android emulator: a `platform: ios` guard names another platform.
const DEVICE = "emulator-5554";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;
let taps: Array<{ x: number; y: number }>;
let onTap: () => void;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "View", children: [], ...partial };
}

function button(label: string, y: number): DescribeNode {
  return n({ role: "Button", label, frame: { x: 0.1, y, width: 0.5, height: 0.05 } });
}

function serve(...labels: string[]): void {
  const children = labels.map((label, i) => button(label, 0.1 + i * 0.1));
  currentTree = () => n({ role: "Screen", frame: FULL, children: structuredClone(children) });
}

const registry = {
  invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
    if (id === "gesture-tap") {
      taps.push({ x: args.x as number, y: args.y as number });
      onTap();
      return { tapped: true };
    }
    throw new Error(`Tool "${id}" not found`);
  }),
  getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  resolveService: vi.fn(async () => ({ isReady: () => true })),
} as unknown as Registry;

const addStepTool = createFlowAddStepTool(registry);
const echoTool = createFlowInsertEchoTool(registry);

async function start(name: string): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    { udid: DEVICE, name, project_root: tmpDir, executionPrerequisite: "on the home screen" }
  );
}

function addStep(step: string, extra: { when?: string | string[]; shutdown?: boolean } = {}) {
  return addStepTool.execute({}, { name: "t", project_root: tmpDir, udid: DEVICE, step, ...extra });
}

function file(): Promise<string> {
  return fs.readFile(path.join(tmpDir, ".argent", "e2e", "t.yaml"), "utf8");
}

/** The saved steps, against the YAML of each expected step. */
async function expectSteps(...yaml: string[]): Promise<void> {
  expect(parseFlow(await file()).steps).toEqual(yaml.map(parseStepLine));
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
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-when-tag-"));
  taps = [];
  onTap = () => {};
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("the when tag of e2e-add-step", () => {
  it("opens a block while the guard holds, and the next step with the tag joins it unchecked", async () => {
    // Tapping "Got it" opens a dialog: the guard no longer holds.
    serve("Got it");
    onTap = () => serve("Close");
    await start("t");

    const opened = await addStep("tap: { text: Got it }", { when: "visible: { text: Got it }" });
    expect(opened.message).toBe(
      'Recorded step 1 of when block 1 (visible text="Got it"). It opened the block: its guard held.'
    );
    expect(opened.recorded).toBe('1.1. tap: {"text":"Got it"}');

    onTap = () => serve("Compose");
    const joined = await addStep("tap: { text: Close }", { when: "visible: { text: Got it }" });
    expect(joined.message).toBe(
      'Recorded step 2 of when block 1 (visible text="Got it"). It joined the block without a guard check.'
    );

    const after = await addStep("tap: { text: Compose }");
    expect(after.message).toBe('Recorded step 2, after when block 1 (visible text="Got it").');

    expect(taps).toHaveLength(3);
    await expectSteps(
      [
        "when: { visible: { text: Got it } }",
        "steps:",
        "  - tap: { text: Got it }",
        "  - tap: { text: Close }",
      ].join("\n"),
      "tap: { text: Compose }"
    );
  });

  it("refuses a step whose guard does not hold, and runs nothing", async () => {
    serve("Compose");
    await start("t");
    const before = await file();

    const result = await addStep("tap: { text: Got it }", { when: "visible: { text: Got it }" });

    expect(result.message).toBe(
      'Not recorded: the guard visible text="Got it" does not hold, so the step did not run. ' +
        "A block opens only while its guard holds: bring the app into that state, for example " +
        "by triggering the tip, and send this step again. The e2e test file did not change."
    );
    expect(result).not.toHaveProperty("recorded");
    expect(taps).toEqual([]);
    expect(await file()).toBe(before);
  });

  it("compares guards by condition, not by spelling, and opens a new block for another guard", async () => {
    serve("Got it", "Later");
    await start("t");

    await addStep("tap: { text: Got it }", { when: "visible: { text: Got it }" });
    const joined = await addStep("tap: { text: Later }", { when: 'visible: {text: "Got it"}' });
    expect(joined.message).toMatch(/^Recorded step 2 of when block 1 /);
    const second = await addStep("tap: { text: Later }", { when: "visible: { text: Later }" });
    expect(second.message).toMatch(/^Recorded step 1 of when block 2 .*It opened the block/);

    await expectSteps(
      [
        "when: { visible: { text: Got it } }",
        "steps:",
        "  - tap: { text: Got it }",
        "  - tap: { text: Later }",
      ].join("\n"),
      ["when: { visible: { text: Later } }", "steps:", "  - tap: { text: Later }"].join("\n")
    );
  });

  it("opens a new block after an untagged step, and checks its guard again", async () => {
    serve("Got it");
    await start("t");

    await addStep("tap: { text: Got it }", { when: "visible: { text: Got it }" });
    await addStep("tap: { text: Got it }");
    serve("Compose");
    const result = await addStep("tap: { text: Got it }", {
      when: "visible: { text: Got it }",
    });

    expect(result.message).toMatch(/^Not recorded: the guard visible text="Got it" does not hold/);
    expect(taps).toHaveLength(2);
  });

  it("records into the shutdown list with shutdown: true", async () => {
    serve("Got it");
    await start("t");
    await addStep("tap: { text: Got it }");

    const result = await addStep("tap: { text: Got it }", {
      when: "visible: { text: Got it }",
      shutdown: true,
    });

    expect(result.message).toMatch(/^Recorded shutdown step 1 of when block 1 /);
    expect(parseFlow(await file()).shutdown).toEqual([
      parseStepLine(
        "{ when: { visible: { text: Got it } }, steps: [ { tap: { text: Got it } } ] }"
      ),
    ]);
  });

  it("refuses a whole when: block in a step line whose guard does not hold", async () => {
    serve("Compose");
    await start("t");
    const before = await file();

    const result = await addStep(
      "{ when: { visible: { text: Got it } }, steps: [ { tap: { id: no-such-button } } ] }"
    );

    expect(result.message).toMatch(
      /^Not recorded: the guard visible text="Got it" of a when: block in the step does not hold, so its steps did not run\b.*send it with the when tag/
    );
    expect(await file()).toBe(before);
  });

  it("refuses a step line whose nested when: block did not run, and says the outer steps ran", async () => {
    serve("Got it");
    await start("t");

    const result = await addStep(
      [
        "when: { visible: { text: Got it } }",
        "steps:",
        "  - tap: { text: Got it }",
        "  - when: { visible: { text: Allow } }",
        "    steps:",
        "      - tap: { text: Allow }",
      ].join("\n")
    );

    expect(result.message).toMatch(
      /^Not recorded: the guard visible text="Allow" of a when: block/
    );
    expect(result.message).toContain("ran a part of its steps before it was refused");
    expect(taps).toHaveLength(1);
  });

  it("refuses a step whose tag would nest blocks past the file's 20 levels, before it runs", async () => {
    serve("Got it");
    await start("t");
    const before = await file();
    // 20 nested blocks: as deep as a file allows. The tag's block is one more.
    const deepest = Array.from({ length: 20 }).reduce<string>(
      (inner) => `{ when: { platform: android }, steps: [ ${inner} ] }`,
      "{ tap: { text: Got it } }"
    );

    const result = await refusal(addStep(deepest, { when: "visible: { text: Got it }" }));

    expect(result.message).toBe(
      "`when:` blocks would nest deeper than 20 levels, the most an e2e test file allows."
    );
    expect(taps).toEqual([]);
    expect(await file()).toBe(before);
  });

  it("checks a guard against the vars of the file, with a hand edit made mid-recording", async () => {
    serve("Got it");
    await start("t");
    const yaml = path.join(tmpDir, ".argent", "e2e", "t.yaml");
    await fs.writeFile(yaml, `${await fs.readFile(yaml, "utf8")}vars:\n  TIP: Got it\n`);
    const tag = 'visible: { text: "{{var:TIP}}" }';

    const step = await addStep('tap: { text: "{{var:TIP}}" }', { when: tag });
    const echo = await echoTool.execute(
      {},
      { name: "t", project_root: tmpDir, message: "x", when: 'exists: { text: "{{var:TIP}}" }' }
    );

    expect(step.message).toMatch(/^Recorded step 1 of when block 1 .*It opened the block/);
    expect(echo.message).toMatch(/Recorded step 1 of when block 2 .*It opened the block/);
    expect(taps).toHaveLength(1);
  });

  it("refuses a tag that is not a guard, before anything runs", async () => {
    serve("Got it");
    await start("t");

    const result = await refusal(
      addStep("tap: { text: Got it }", { when: "when: { visible: { text: Got it } }" })
    );

    expect(result.message).toMatch(/^Nothing ran: the when tag is not valid: /);
    expect(taps).toEqual([]);
  });
});

describe("a platform guard for another platform", () => {
  it("saves the steps of its block without running them, and the finish lists the block", async () => {
    serve("Allow");
    await start("t");

    const first = await addStep("tap: { text: Allow }", { when: "platform: ios" });
    expect(first.message).toBe(
      "Recorded step 1 of when block 1 (platform ios). It did not run: see warning."
    );
    expect(first.warning).toBe(
      "The steps under platform ios did not run: the guard names another platform than this " +
        "android device. Replay the e2e test on a device of that platform before you call it done."
    );
    const second = await addStep("tap: { text: Later }", { when: "platform: ios" });
    expect(second.message).toMatch(
      /^Recorded step 2 of when block 1 \(platform ios\)\. It did not run: see warning\./
    );
    const echo = await echoTool.execute(
      {},
      { name: "t", project_root: tmpDir, message: "ios only", when: "platform: ios" }
    );
    expect(echo.message).toMatch(
      /Recorded step 3 of when block 1 \(platform ios\)\. It did not run: see warning\./
    );
    expect(taps).toEqual([]);

    const finish = await flowFinishRecordingTool.execute({}, { name: "t", project_root: tmpDir });

    expect(finish.notRun).toEqual(["1. when: platform ios (3 steps)"]);
    expect(finish.message).toContain(
      "1 when block did not run, since the guard names another platform than android (see notRun)."
    );
  });

  it("saves a whole when: block for another platform with a warning", async () => {
    serve("Allow");
    await start("t");

    const result = await addStep(
      "{ when: { platform: ios }, steps: [ { tap: { text: Allow } } ] }"
    );

    expect(result.message).toBe("Recorded step 1.");
    expect(result.warning).toMatch(/^The steps under platform ios did not run/);
    expect(taps).toEqual([]);
  });

  it("does not list a block whose platform guard holds", async () => {
    serve("Allow");
    await start("t");
    await addStep("tap: { text: Allow }", { when: "platform: android" });

    const finish = await flowFinishRecordingTool.execute({}, { name: "t", project_root: tmpDir });

    expect(taps).toHaveLength(1);
    expect(finish).not.toHaveProperty("notRun");
  });
});

describe("the when tag of e2e-add-echo", () => {
  it("checks the guard of a shutdown echo after the deferred fragment shutdown, as a replay does", async () => {
    // The fragment's shutdown taps "Close", which leaves "Closed".
    serve("Close");
    onTap = () => serve("Closed");
    await start("t");
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "frag.yaml"),
      "version: 3\nsteps:\n  - echo: in\nshutdown:\n  - tap: { text: Close }\n"
    );
    await addStep("run: frag.yaml");

    const result = await echoTool.execute(
      {},
      {
        name: "t",
        project_root: tmpDir,
        message: "closed",
        shutdown: true,
        when: "visible: { text: Closed }",
      }
    );

    expect(result.message).toMatch(
      /^Shutdown echo added to "t" e2e test\. Recorded shutdown step 1 of when block 1 .*It opened the block: its guard held\./
    );
    expect(result.fragmentShutdown?.ok).toBe(true);
    expect(taps).toHaveLength(1);
  });

  it("checks and saves a tagged echo in one turn, so a step line sent alongside joins its block", async () => {
    serve("Got it");
    await start("t");
    const tag = "visible: { text: Got it }";

    const [echo, step, second] = await Promise.all([
      echoTool.execute({}, { name: "t", project_root: tmpDir, message: "a", when: tag }),
      addStep("tap: { text: Got it }", { when: tag }),
      echoTool.execute({}, { name: "t", project_root: tmpDir, message: "b", when: tag }),
    ]);

    // Whichever call takes the lock first opens the block; the others join it.
    const messages = [echo.message, step.message, second.message];
    expect(messages.filter((m) => m.includes("It opened the block"))).toHaveLength(1);
    expect(messages.filter((m) => m.includes("It joined the block"))).toHaveLength(2);
    expect(step.recorded).toBeDefined();
    expect(taps).toHaveLength(1);
    const steps = parseFlow(await file()).steps;
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: "when" });
    expect((steps[0] as { steps: unknown[] }).steps).toHaveLength(3);
  });

  it("puts an echo in the last block, and refuses one that would open a block whose guard does not hold", async () => {
    serve("Got it");
    await start("t");
    await addStep("tap: { text: Got it }", { when: "visible: { text: Got it }" });
    serve("Compose");

    const joined = await echoTool.execute(
      {},
      { name: "t", project_root: tmpDir, message: "tip closed", when: "visible: { text: Got it }" }
    );
    expect(joined.message).toBe(
      'Echo added to "t" e2e test. Recorded step 2 of when block 1 (visible text="Got it"). ' +
        "It joined the block without a guard check."
    );
    const refused = await refusal(
      echoTool.execute(
        {},
        { name: "t", project_root: tmpDir, message: "x", when: "visible: { text: Later }" }
      )
    );
    expect(refused.message).toMatch(
      /^Nothing ran: the guard visible text="Later" does not hold\. A block opens only while/
    );

    await expectSteps(
      [
        "when: { visible: { text: Got it } }",
        "steps:",
        "  - tap: { text: Got it }",
        "  - echo: tip closed",
      ].join("\n")
    );
  });
});

describe("a list of guards in the when tag", () => {
  const TIP = "visible: { text: Got it }";
  const ALLOW = "visible: { text: Allow }";

  it("joins the outer block unchecked, opens the inner one after its steps, and a shorter tag leaves it", async () => {
    // Tapping "Got it" replaces the tip with an "Allow" prompt.
    serve("Got it");
    onTap = () => serve("Allow");
    await start("t");

    await addStep("tap: { text: Got it }", { when: [TIP] });
    const plain = await addStep("tap: { text: Allow }", { when: [TIP] });
    expect(plain.message).toMatch(/^Recorded step 2 of when block 1 .*joined the block/);

    // "Got it" is gone: only the new inner guard is checked.
    const inner = await addStep("tap: { text: Allow }", { when: [TIP, ALLOW] });
    expect(inner.message).toBe(
      'Recorded step 1 of when block 1.3 (visible text="Allow"). It joined the outer block ' +
        "without a guard check and opened the block: its guard held."
    );
    const both = await addStep("tap: { text: Allow }", { when: [TIP, ALLOW] });
    expect(both.message).toBe(
      'Recorded step 2 of when block 1.3 (visible text="Allow"). It joined 2 nested blocks ' +
        "without a guard check."
    );
    const shorter = await addStep("tap: { text: Allow }", { when: [TIP] });
    expect(shorter.message).toBe(
      'Recorded step 4 of when block 1 (visible text="Got it"). It joined the block without ' +
        "a guard check."
    );
    const after = await addStep("tap: { text: Allow }");
    expect(after.message).toBe('Recorded step 2, after when block 1 (visible text="Got it").');

    expect(taps).toHaveLength(6);
    await expectSteps(
      [
        "when: { visible: { text: Got it } }",
        "steps:",
        "  - tap: { text: Got it }",
        "  - tap: { text: Allow }",
        "  - when: { visible: { text: Allow } }",
        "    steps:",
        "      - tap: { text: Allow }",
        "      - tap: { text: Allow }",
        "  - tap: { text: Allow }",
      ].join("\n"),
      "tap: { text: Allow }"
    );
  });

  it("opens several blocks at once, and an untagged step in between makes the list open a new outer block", async () => {
    serve("Got it", "Allow");
    await start("t");

    const opened = await addStep("tap: { text: Allow }", { when: [TIP, ALLOW] });
    expect(opened.message).toBe(
      'Recorded step 1 of when block 1.1 (visible text="Allow"). It opened 2 nested blocks: ' +
        "their guards held."
    );
    await addStep("tap: { text: Allow }");
    const again = await addStep("tap: { text: Allow }", { when: [TIP, ALLOW] });
    expect(again.message).toMatch(
      /^Recorded step 1 of when block 3\.1 .*It opened 2 nested blocks/
    );
  });

  it("refuses the step and saves none of its blocks when a new inner guard does not hold", async () => {
    serve("Got it");
    await start("t");
    const before = await file();

    const result = await addStep("tap: { text: Allow }", { when: [TIP, ALLOW] });

    expect(result.message).toMatch(
      /^Not recorded: the guard visible text="Allow" does not hold, so the step did not run\./
    );
    expect(taps).toEqual([]);
    expect(await file()).toBe(before);
  });

  it("saves the step without running it when any guard of the list names another platform", async () => {
    serve("Compose");
    await start("t");

    const outer = await addStep("tap: { text: Allow }", { when: ["platform: ios", ALLOW] });
    expect(outer.message).toBe(
      'Recorded step 1 of when block 1.1 (visible text="Allow"). It did not run: see warning.'
    );
    // The inner platform guard keeps the outer UI guard from being checked.
    const inner = await addStep("tap: { text: Allow }", { when: [TIP, "platform: ios"] });
    expect(inner.message).toMatch(/^Recorded step 1 of when block 2\.1 \(platform ios\)/);
    expect(taps).toEqual([]);

    const finish = await flowFinishRecordingTool.execute({}, { name: "t", project_root: tmpDir });
    expect(finish.notRun).toEqual([
      "1. when: platform ios (1 step)",
      "2.1. when: platform ios (1 step)",
    ]);
  });

  it("refuses a list that would nest blocks past the file's 20 levels, before the step runs", async () => {
    serve("Got it");
    await start("t");
    const before = await file();
    const when = (n: number) => Array.from({ length: n }, () => "platform: android");

    const result = await refusal(addStep("tap: { text: Got it }", { when: when(21) }));

    expect(result.message).toBe(
      "Nothing ran: the when tag lists 21 guards, more than the 20 levels of when: blocks " +
        "an e2e test file allows."
    );
    expect(taps).toEqual([]);
    expect(await file()).toBe(before);
    const deepest = await addStep("tap: { text: Got it }", { when: when(20) });
    expect(deepest.message).toMatch(/^Recorded step 1 of when block (1\.){19}1 /);
  });

  it("refuses a list past 20 guards before the deferred fragment shutdown runs", async () => {
    // The fragment's shutdown taps "Close": a refused call must not run it.
    serve("Close");
    await start("t");
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "frag.yaml"),
      "version: 3\nsteps:\n  - echo: in\nshutdown:\n  - tap: { text: Close }\n"
    );
    await addStep("run: frag.yaml");
    const when = Array.from({ length: 21 }, () => "platform: android");
    const expected =
      "Nothing ran: the when tag lists 21 guards, more than the 20 levels of when: blocks " +
      "an e2e test file allows.";

    const step = await refusal(addStep("tap: { text: Close }", { when, shutdown: true }));
    const echo = await refusal(
      echoTool.execute({}, { name: "t", project_root: tmpDir, message: "x", shutdown: true, when })
    );

    expect(step.message).toBe(expected);
    expect(echo.message).toBe(expected);
    expect(taps).toEqual([]);
  });

  it("takes the list as one YAML string, and refuses an empty list", async () => {
    serve("Got it", "Allow");
    await start("t");

    const result = await addStep("tap: { text: Allow }", {
      when: '["visible: { text: Got it }", "visible: { text: Allow }"]',
    });
    expect(result.message).toMatch(/^Recorded step 1 of when block 1\.1 /);
    const empty = await refusal(addStep("tap: { text: Allow }", { when: "[]" }));
    expect(empty.message).toBe("Nothing ran: the when tag is an empty list.");
  });
});

describe("placeStep", () => {
  // A script checks its guard, then runs outside the step-line lock: another
  // call can open the same block before the script's step is saved.
  it("refuses a step that would open a block another call opened after its guard was checked", () => {
    const opened = parseStepLine("{ when: { visible: { text: Got it } }, steps: [ { echo: a } ] }");
    const flow = parseFlow(`version: 3\nsteps: []\n`);
    const withBlock = { ...flow, steps: [opened] };
    const guard = (opened as Extract<FlowStep, { kind: "when" }>).condition;
    const step = parseStepLine("{ when: { visible: { text: Got it } }, steps: [ { echo: b } ] }");

    expect(() => placeStep(withBlock, step, { block: "steps", into: [], open: [guard] })).toThrow(
      "Another call opened the when block for this step as the last entry of the steps list " +
        "after its guard was checked: the e2e test file changed. Nothing was saved."
    );
    expect(placeStep(flow, step, { block: "steps", into: [], open: [guard] }).position).toEqual([
      1,
    ]);
  });
});
