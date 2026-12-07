import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import { ToolNotFoundError, ToolExecutionError } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import type { AXTreeNode } from "../../src/blueprints/ax-service";

// `await-ui-element` reads the agent-facing describe tree; the `await:`/`assert:`
// directive polish converts the step into reads `fetchFlowTree`'s. Neither tree
// contains the other, so a check can pass live and fail once converted. These
// tests serve the runner's tree, stub the live wait, and use the real adapters.

let fetchCount: number;
// The whole fetch is the seam; `beforeEach` resets it between tests.
let fetchRunnerTree: () => Promise<DescribeTreeData>;
// Makes `probeWhenCondition` REJECT for the one test whose subject is that arm.
let probeRejection: Error | undefined;
vi.mock("../../src/tools/flows/flow-actions", async () => {
  const actual = await vi.importActual<typeof import("../../src/tools/flows/flow-actions")>(
    "../../src/tools/flows/flow-actions"
  );
  return {
    ...actual,
    probeWhenCondition: (...args: Parameters<typeof actual.probeWhenCondition>) =>
      probeRejection ? Promise.reject(probeRejection) : actual.probeWhenCondition(...args),
  };
});

// Spread the original: only the fetch is stubbed.
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn((): Promise<DescribeTreeData> => {
    fetchCount += 1;
    return fetchRunnerTree();
  }),
}));

import { createAwaitUiElementTool, evaluateMatches } from "../../src/tools/await-ui-element";
import { assertSupported } from "../../src/utils/capability";
import { resolveDevice } from "../../src/utils/device-info";
import { findAll, type Selector } from "../../src/utils/ui-tree-match";
import {
  adaptIosUiTreeForFlows,
  queryIosSimulatorFlowTree,
} from "../../src/tools/flows/flow-ios-tree";
import { adaptAxTree } from "../../src/tools/ui-tree/ios";
import { adaptFullAndroidHierarchyToDescribeResult } from "../../src/tools/flows/flow-android-tree";
import { parseUiAutomatorDump } from "../../src/tools/describe/platforms/android/uiautomator-parser";
import { adaptChromiumTreeForFlows } from "../../src/tools/flows/flow-chromium-tree";
import { adaptVegaTreeForFlows } from "../../src/tools/flows/flow-vega-tree";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import {
  createFlowAddStepTool,
  directiveCommandHint,
  UNHINTED_DIRECTIVE_KEYS,
} from "../../src/tools/flows/flow-add-step";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { flowSetVarsTool } from "../../src/tools/flows/flow-set-vars";
import { flowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import {
  __resetRecordingsForTesting,
  parseFlow,
  serializeFlow,
  STEP_DIRECTIVE_KEYS,
} from "../../src/tools/flows/flow-utils";
import { n } from "./harness";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape
const ANDROID = "emulator-5554"; // adb-serial shape → classifies android
const CHROMIUM = "chromium-cdp-9222"; // chromium-cdp- prefix → classifies chromium
const VEGA = "amazon-4a27df03c9777152"; // amazon- prefix → classifies vega
const IOS_REMOTE = `remote:${IOS}`; // remote: prefix → classifies ios-remote

const FULL: DescribeNode["frame"] = { x: 0, y: 0, width: 1, height: 1 };
const ROW: DescribeNode["frame"] = { x: 0.1, y: 0.1, width: 0.5, height: 0.05 };

let tmpDir: string;

// Normalized, as the ax-service reports frames.
const IOS_ROW = { x: 0, y: 0.11, width: 1, height: 0.05 };

type IosElement = Omit<AXTreeNode, "index" | "parentIndex">;

/** One ax-service `tree` reply under an app root, through the iOS flow adapter. */
function iosRunnerTree(elements: IosElement[]): DescribeNode {
  const nodes: AXTreeNode[] = [
    { index: 0, label: "App", bundleId: "com.acme.app" },
    ...elements.map((e, i) => ({ ...e, index: i + 1, parentIndex: 0 })),
  ];
  return adaptIosUiTreeForFlows(
    adaptAxTree({
      alertVisible: false,
      screenFrame: { width: 402, height: 874 },
      nodes,
      truncated: false,
      foregroundApp: "com.acme.app",
      interfaceOrientation: "portrait",
      treeVersion: 3,
    })
  );
}

function iosLabel(label: string, extra: Partial<IosElement> = {}): IosElement {
  return { label, traits: ["staticText"], frame: IOS_ROW, ...extra };
}

const ANDROID_W = 1080;
const ANDROID_H = 1920;

/** One `android-devtools` dump. Both Android sides parse THIS same XML. */
function androidDump(rows: string): string {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="com.acme.app" bounds="[0,0][1080,1920]">
    ${rows}
  </node>
</hierarchy>`;
}

/** That dump through the Android FLOW adapter — what the runner resolves. */
function androidRunnerTree(rows: string): DescribeNode {
  return adaptFullAndroidHierarchyToDescribeResult(androidDump(rows), ANDROID_W, ANDROID_H);
}

/** The same dump through the TRIM — what `await-ui-element` read live. */
function androidRecorderTree(rows: string): DescribeNode {
  return parseUiAutomatorDump(androidDump(rows), ANDROID_W, ANDROID_H);
}

/** The CDP DOM walker's own `DescribeNode` output, through the Chromium adapter. */
function chromiumRunnerTree(children: DescribeNode[]): DescribeNode {
  return adaptChromiumTreeForFlows(n({ role: "html", frame: FULL, children }));
}

/** The Vega toolkit's parsed page source, through the Vega adapter. */
function vegaRunnerTree(children: DescribeNode[]): DescribeNode {
  return adaptVegaTreeForFlows(n({ role: "Screen", frame: FULL, children }));
}

/** A registry whose `await-ui-element` always reports the condition met. */
function registryWhereWaitSucceeds(): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "await-ui-element") return { success: true, elapsed: 120 };
      if (id === "gesture-tap") return { tapped: true };
      throw new ToolNotFoundError(id);
    }),
    getTool: vi.fn(() => undefined),
  } as unknown as Registry;
}

/** `await-ui-element` returns `{ success: false }`: the condition never held. */
function registryWhereWaitTimesOut(): Registry {
  return registryWhereWaitFails("no element matched the selector");
}

/**
 * `{ success: false }` with a `note` and optional `cause`. Without `cause` a
 * blind window and a genuine miss write the same note.
 */
function registryWhereWaitFails(note: string, extra: { cause?: string } = {}): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "await-ui-element") return { success: false, elapsed: 1500, note, ...extra };
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn(() => undefined),
  } as unknown as Registry;
}

type WaitArgs = {
  udid?: string;
  condition: "visible" | "hidden" | "exists" | "text";
  selector: Record<string, unknown>;
  expectedText?: string;
  textMatch?: "contains" | "equals";
};

async function startRecording(name: string): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    { name, project_root: tmpDir, executionPrerequisite: "on the form" }
  );
}

/**
 * Client (remote) mode: the in-memory flow is authoritative and this host never
 * owns the file. A `project_root` absent from this host is what selects it.
 */
async function startRemoteRecording(name: string): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    { name, project_root: tmpDir, executionPrerequisite: "on the form" },
    { fileInputs: { project_root: { presentOnHost: false } } } as never
  );
}

async function recordWait(
  name: string,
  wait: WaitArgs,
  opts: { registry?: Registry; delayMs?: number; signal?: AbortSignal } = {}
) {
  const tool = createFlowAddStepTool(opts.registry ?? registryWhereWaitSucceeds());
  return tool.execute(
    {},
    {
      name,
      project_root: tmpDir,
      command: "await-ui-element",
      args: JSON.stringify({ udid: IOS, ...wait }),
      delayMs: opts.delayMs,
    },
    (opts.signal ? { signal: opts.signal } : undefined) as never
  );
}

async function recordedSteps(name: string) {
  const yaml = await fs.readFile(path.join(tmpDir, ".argent", "e2e", `${name}.yaml`), "utf8");
  return parseFlow(yaml).steps;
}

/** The probe's reason, quoted back. It is the only part the cap governs. */
function echoedReasonOf(warning: string): string {
  const open = "directives against (";
  const close = "). As the raw";
  const start = warning.indexOf(open);
  const end = warning.indexOf(close);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return warning.slice(start + open.length, end);
}

/** The warning half of `message`. "Step added" prefixes EVERY message. */
function warningOf(result: { message: string }, name: string): string | undefined {
  const prefix = `Step added to "${name}" e2e test`;
  expect(result.message.startsWith(prefix)).toBe(true);
  const rest = result.message.slice(prefix.length);
  return rest === "" ? undefined : rest.replace(/^ — /, "");
}

/**
 * Verdicts from a finished `summary`, keyed by the step they follow. Each is its
 * own ARRAY ELEMENT: a folded newline would reach the agent escaped.
 */
function verdictsIn(summary: string[]): Map<number, string> {
  const prefix = "   warning: ";
  const byStep = new Map<number, string>();
  let step: number | undefined;
  for (const line of summary) {
    const numbered = /^(\d+)\. /.exec(line);
    if (numbered) {
      step = Number(numbered[1]);
      continue;
    }
    expect(line.startsWith(prefix)).toBe(true);
    expect(step).toBeDefined();
    byStep.set(step as number, line.slice(prefix.length));
  }
  return byStep;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-cross-tree-"));
  __resetRecordingsForTesting();
  fetchCount = 0;
  probeRejection = undefined;
  fetchRunnerTree = async () => ({
    tree: iosRunnerTree([iosLabel("Continue")]),
    source: "ax-service",
    screen: { width: 402, height: 874 },
  });
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
  vi.clearAllMocks();
});

/**
 * Serve one runner-tree read. `source` is a label only: the platform arm comes
 * from the UDID shape alone, so a fixture exercises the SHAPE, not the source.
 */
const serveTree = (tree: DescribeNode, source: DescribeTreeData["source"] = "ax-service") => {
  fetchRunnerTree = async () => ({ tree, source });
};

describe("a recorded wait is re-probed against the runner's tree", () => {
  it("records the step, with no warning, when both trees agree", async () => {
    await startRecording("agree");

    const result = await recordWait("agree", {
      condition: "visible",
      selector: { text: "Continue" },
    });

    expect(warningOf(result, "agree")).toBeUndefined();
    // The whole artifact: a step of the wrong shape passes a length check.
    expect(await recordedSteps("agree")).toEqual([
      {
        kind: "tool",
        name: "await-ui-element",
        args: { condition: "visible", selector: { text: "Continue" } },
        delayMs: undefined,
      },
    ]);
  });

  // The probe uses flowFindAll + evaluateCondition; the live wait used findAll +
  // evaluateMatches. If they drift, the recorder warns on every correct wait.
  const AGREEMENT: Array<{ name: string; wait: WaitArgs; tree: () => DescribeNode }> = [
    {
      name: "visible",
      wait: { condition: "visible", selector: { text: "Continue" } },
      tree: () => iosRunnerTree([iosLabel("Continue")]),
    },
    {
      name: "exists",
      wait: { condition: "exists", selector: { identifier: "row" } },
      tree: () => iosRunnerTree([iosLabel("Continue", { identifier: "row" })]),
    },
    {
      name: "hidden",
      wait: { condition: "hidden", selector: { text: "Spinner" } },
      tree: () => iosRunnerTree([iosLabel("Continue")]),
    },
    {
      name: "text/contains",
      wait: { condition: "text", selector: { text: "Total" }, expectedText: "$5.00" },
      tree: () => iosRunnerTree([iosLabel("Total: $5.00")]),
    },
    {
      name: "text/equals",
      wait: {
        condition: "text",
        selector: { text: "Total" },
        expectedText: "Total: $5.00",
        textMatch: "equals",
      },
      tree: () => iosRunnerTree([iosLabel("Total: $5.00")]),
    },
    {
      name: "role selector",
      wait: { condition: "visible", selector: { role: "StaticText" } },
      tree: () => iosRunnerTree([iosLabel("Continue")]),
    },
  ];

  for (const testCase of AGREEMENT) {
    it(`agrees with the live evaluator on a \`${testCase.name}\` wait`, async () => {
      const tree = testCase.tree();
      serveTree(tree);

      // The premise: await-ui-element's own evaluator passes on this tree.
      const liveVerdict = evaluateMatches(
        { udid: IOS, ...testCase.wait } as Parameters<typeof evaluateMatches>[0],
        findAll(tree, testCase.wait.selector as Selector)
      );
      expect(liveVerdict).toBe(true);

      await startRecording("agreecase");
      const result = await recordWait("agreecase", testCase.wait);

      expect(warningOf(result, "agreecase")).toBeUndefined();
    });
  }

  // An unmet condition returns `{ success: false }` and the step is still
  // recorded. The warning claims the raw step "replays fine", and it never passed.
  it("does not claim a wait that never held replays fine", async () => {
    // The runner's tree agrees, so a probe would have found nothing to warn about.
    await startRecording("unmet");

    const result = await recordWait(
      "unmet",
      { condition: "visible", selector: { text: "Continue" } },
      { registry: registryWhereWaitTimesOut() }
    );

    const warning = warningOf(result, "unmet");
    expect(warning).toContain("the wait itself never held");
    expect(warning).toContain("FAILS the step and stops the run there");
    expect(warning).not.toContain("replays fine");
    // Nothing was compared, so nothing may blame a tree divergence.
    expect(warning).not.toContain("neither contains the other");
    expect(warning).not.toContain("present in both");
    // "Delete it from the .yaml" holds in host mode only.
    expect(warning).toContain("after `e2e-finish-recording`");
    expect(fetchCount).toBe(0);
    expect(await recordedSteps("unmet")).toHaveLength(1);
  });

  // `success: false` also reports that the tool never saw the screen: the tree
  // source failed, or the caller cancelled. Neither is a false condition.
  it("does not call an unreadable tree source a condition that never held", async () => {
    await startRecording("blind");

    const result = await recordWait(
      "blind",
      { condition: "visible", selector: { text: "Continue" } },
      { registry: registryWhereWaitFails("last tree fetch failed: CDP not connected") }
    );

    const warning = warningOf(result, "blind");
    expect(warning).toContain("without a trustworthy read of the UI tree");
    expect(warning).toContain("UNKNOWN, not known-bad");
    // The note carries an error only where a fetch threw. An empty tree gives none.
    expect(warning).toContain("names the tree-source error where a fetch threw");
    expect(warning).not.toContain("read `toolResult.note` for the tree-source error");
    // A window that goes dark only at the end classifies here, and it did compare.
    expect(warning).not.toContain("nothing was ever compared");
    expect(warning).not.toContain("the wait itself never held");
    expect(warning).not.toContain("re-record it once the condition can actually hold");
    expect(warning).not.toContain("delete the step from the .yaml");
    expect(warning).not.toContain("present in both");
    expect(fetchCount).toBe(0);
    expect(await recordedSteps("blind")).toHaveLength(1);
  });

  it("reads the cause off the RESULT, not off a note that reads like a miss", async () => {
    // A blind window writes the same note as a genuine miss; only `cause` parts them.
    await startRecording("carried");

    const result = await recordWait(
      "carried",
      { condition: "visible", selector: { text: "Continue" } },
      {
        registry: registryWhereWaitFails("no element matched the selector before timeout", {
          cause: "unreadable",
        }),
      }
    );

    const warning = warningOf(result, "carried");
    expect(warning).toContain("without a trustworthy read of the UI tree");
    expect(warning).toContain("UNKNOWN, not known-bad");
    expect(warning).not.toContain("the wait itself never held");
    // The control: the same note with no cause leaves `unmet` the only answer.
    await startRecording("bare");
    const bare = await recordWait(
      "bare",
      { condition: "visible", selector: { text: "Continue" } },
      { registry: registryWhereWaitFails("no element matched the selector before timeout") }
    );
    expect(warningOf(bare, "bare")).toContain("the wait itself never held");
  });

  // The delete advice must say WHEN: after the finish, in both modes. In host
  // mode the re-read renumbers the steps the verdicts are anchored to.
  it("records against a remote client, and defers the delete to the finish", async () => {
    await startRemoteRecording("remoteunmet");

    const result = await recordWait(
      "remoteunmet",
      { condition: "visible", selector: { text: "Continue" } },
      { registry: registryWhereWaitTimesOut() }
    );

    const warning = warningOf(result, "remoteunmet");
    expect(warning).toContain("the wait itself never held");
    expect(warning).toContain("after `e2e-finish-recording` rather than mid-recording");
    // The advice the create-flow skill forbids; it renumbers the steps.
    expect(warning).not.toContain("in host (local) mode, where the recorder re-reads");
    // The host wrote no file, so the step and its verdict live in memory.
    expect(result.savedTo).not.toBe(null);
  });

  it("re-probes a wait recorded against a remote client too", async () => {
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await startRemoteRecording("remoteprobe");

    const result = await recordWait("remoteprobe", {
      condition: "visible",
      selector: { text: "Continue" },
    });

    expect(warningOf(result, "remoteprobe")).toContain(
      "does NOT hold against the tree the runner resolves"
    );
    // The probe reads the device the same way in either mode.
    expect(fetchCount).toBeGreaterThan(0);
  });

  it("carries a verdict through a client-mode finish", async () => {
    // Client mode has no file: the finish serializes the flow, parses it back,
    // and compares against the RAW objects. `summarizeStep` must render both alike.
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await startRemoteRecording("remotefinish");
    await recordWait("remotefinish", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("remotefinish", { condition: "visible", selector: { text: "Continue" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "remotefinish", project_root: tmpDir }
    );

    expect([...verdictsIn(finished.summary).keys()]).toEqual([1]);
    expect(verdictsIn(finished.summary).get(1)).toContain("does NOT hold");
    expect(finished.message).toContain("1 step carries a cross-tree warning");
    expect(finished.message).not.toContain("NOT in `summary`");
    expect(finished.savedTo).not.toBe(tmpDir);
  });

  it("does not call an unconfirmable `hidden` a condition that never held", async () => {
    await startRecording("blindhidden");

    const result = await recordWait(
      "blindhidden",
      { condition: "hidden", selector: { text: "Continue" } },
      {
        registry: registryWhereWaitFails(
          "could not confirm the element is hidden — the UI tree was empty or unreadable at timeout"
        ),
      }
    );

    const warning = warningOf(result, "blindhidden");
    expect(warning).toContain("UNKNOWN, not known-bad");
    expect(warning).not.toContain("the wait itself never held");
  });

  it("does not call a cancelled wait a condition that never held", async () => {
    await startRecording("cancelledwait");

    const result = await recordWait(
      "cancelledwait",
      { condition: "visible", selector: { text: "Continue" } },
      { registry: registryWhereWaitFails("wait was cancelled before the condition was met") }
    );

    const warning = warningOf(result, "cancelledwait");
    expect(warning).toContain("cancelled before its deadline");
    expect(warning).toContain("UNKNOWN, not known-bad");
    expect(warning).not.toContain("the wait itself never held");
    expect(fetchCount).toBe(0);
  });

  // Each guard returns before the probe reads, so `fetchCount` proves it fired.
  it.each([
    ["a non-string condition", { condition: 7, selector: { text: "Continue" } }],
    ["a null selector", { condition: "visible", selector: null }],
    ["a non-object selector", { condition: "visible", selector: "Continue" }],
    ["a non-string udid", { condition: "visible", selector: { text: "Continue" }, udid: 42 }],
  ])("does not probe a wait carrying %s", async (label, badArgs) => {
    const name = `guard${label.replace(/\W/g, "")}`;
    await startRecording(name);
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());

    const result = await tool.execute(
      {},
      {
        name,
        project_root: tmpDir,
        command: "await-ui-element",
        args: JSON.stringify({ udid: IOS, ...badArgs }),
      }
    );

    expect(warningOf(result, name)).toBeUndefined();
    expect(fetchCount).toBe(0);
    expect(await recordedSteps(name)).toHaveLength(1);
  });

  it("does not re-probe a command that is not a wait", async () => {
    await startRecording("tap");
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());

    const result = await tool.execute(
      {},
      {
        name: "tap",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: IOS, x: 0.2, y: 0.15 }),
      }
    );

    expect(warningOf(result, "tap")).toBeUndefined();
    // One read, the tap's own selector capture. A second means the probe ran.
    expect(fetchCount).toBe(1);
  });

  // `delayMs` is a replay-time sleep; it says nothing about which tree resolves.
  it("still re-probes a wait that carries delayMs", async () => {
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await startRecording("delayed");

    const result = await recordWait(
      "delayed",
      { condition: "visible", selector: { text: "Continue" } },
      { delayMs: 250 }
    );

    expect(warningOf(result, "delayed")).toContain("does NOT hold against the tree the runner");
    expect(await recordedSteps("delayed")).toEqual([
      {
        kind: "tool",
        name: "await-ui-element",
        args: { condition: "visible", selector: { text: "Continue" } },
        delayMs: 250,
      },
    ]);
  });

  // The probe reads `args.selector` strictly. The grammar's bare string is a
  // LOOSE selector: identifier first, then text. Where a node's id equals the
  // recorded text the two spellings resolve different elements.
  const CONTINUE_BUTTON = () =>
    chromiumRunnerTree([
      n({ role: "button", identifier: "Continue", value: "Proceed", frame: ROW, children: [] }),
    ]);

  it("judges the recorded selector strictly, not as the loose bare string", async () => {
    const tree = CONTINUE_BUTTON();
    serveTree(tree, "cdp-dom");

    expect(findAll(tree, { identifier: "Continue" })).toHaveLength(1);
    expect(findAll(tree, { text: "Continue" })).toHaveLength(0);

    await startRecording("strictclean");
    const result = await recordWait("strictclean", {
      udid: CHROMIUM,
      condition: "hidden",
      selector: { text: "Continue" },
    });

    // Strict reading: nothing matches `text=Continue`, so `hidden` holds.
    expect(warningOf(result, "strictclean")).toBeUndefined();
  });

  it("names the strict spelling the verdict is about when it warns", async () => {
    serveTree(CONTINUE_BUTTON(), "cdp-dom");
    await startRecording("strictwarn");

    const result = await recordWait("strictwarn", {
      udid: CHROMIUM,
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "strictwarn") ?? "";

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    // Without it the author converts to `{ visible: Continue }`, a check never made.
    expect(warning).toContain("convert it in the strict map spelling");
    expect(warning).toContain("re-parses as a LOOSE selector");
  });

  // `await-ui-element` defaults to `contains` and the YAML omits a defaulted
  // field. The `text:` directive has no default, so polish must choose.
  it("judges a text wait with the tool's `contains` default, not `equals`", async () => {
    const totalRow = () => iosRunnerTree([iosLabel("Total: $5.00")]);

    serveTree(totalRow());
    await startRecording("textdefault");
    const defaulted = await recordWait("textdefault", {
      condition: "text",
      selector: { text: "Total" },
      expectedText: "$5.00",
    });
    expect(warningOf(defaulted, "textdefault")).toBeUndefined();

    serveTree(totalRow());
    await startRecording("textequals");
    const exact = await recordWait("textequals", {
      condition: "text",
      selector: { text: "Total" },
      expectedText: "$5.00",
      textMatch: "equals",
    });
    expect(warningOf(exact, "textequals")).toContain('its text was "Total: $5.00"');
  });

  // ── Per-platform divergences, each produced by that platform's adapter ────

  // iOS: both sides read the accessibility tree, so the story names what the
  // runner's projection drops rather than a second tree.
  it("iOS: explains a divergence with what the runner's projection drops", async () => {
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await startRecording("ios");

    const result = await recordWait("ios", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "ios");

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    // The probe uses the same short grace an `assert:` uses. The consequence is
    // conditional because the same verdict also comes from a screen that moved on.
    expect(warning).toContain(
      "if the trees really do differ over this element, an `assert:` conversion fails the same way"
    );
    expect(warning).toContain("an `await:` does too unless the element reaches that tree");
    expect(warning).toContain(
      "if the SCREEN simply moved on since the live wait, this verdict is no evidence"
    );
    expect(warning).not.toContain("WILL fail");
    expect(warning).toContain(
      "Both read the accessibility tree. The runner drops what is scrolled or clipped out of " +
        "view, and keeps what an alert, sheet or popover covers and unlabelled scrolling " +
        "containers, which `describe` does not print. On an iOS simulator, a runner selector does not match a text " +
        "field by the text in the field: check that text with a `text` condition on the field."
    );
    // The admission no tree story rules out, appended per arm.
    expect(warning).toContain(
      "changed between the live wait and this re-probe reads the same way, so rule that out " +
        "first. `describe` " +
        "shows the tree the runner reads on iOS (the runner also drops elements scrolled or " +
        "clipped out of view, and keeps what an alert, sheet or popover covers, which " +
        "`describe` leaves out)"
    );
    expect(warning).toContain(
      "retarget the DIRECTIVE at an `id` or text the runner tree carries and prove it with " +
        "`e2e-execute`, or keep the step raw"
    );
    expect(warning).not.toContain("native-find-views");
    expect(warning).not.toContain("native-full-hierarchy");
    // The skill gates on visible text and retargets at polish, which PRODUCES this.
    expect(warning).not.toContain("re-record");
    expect(await recordedSteps("ios")).toHaveLength(1);
  });

  it("iOS: says the runner's conditions do not see a key the live wait held on", async () => {
    const shift = n({ label: "shift", keyboard: true, frame: ROW });
    serveTree(n({ role: "AXGroup", frame: FULL, children: [shift] }));
    await startRecording("key");

    const result = await recordWait("key", { condition: "visible", selector: { text: "shift" } });

    expect(warningOf(result, "key")).toContain(
      "The runner's conditions do not see the on-screen keyboard: a wait on a key holds only " +
        "as the raw `tool:` step."
    );
  });

  it("iOS: a remote simulator reads as iOS, not as an unnamed platform", async () => {
    // A cloud sim resolves as platform "ios-remote", but both its trees are the
    // iOS ones — so the prose is the iOS prose. Read raw, "ios-remote" matches
    // no clause and the author gets UNSUPPORTED_PLATFORM, which says no tool on
    // this platform is known.
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await startRecording("iosremote");

    const result = await recordWait("iosremote", {
      udid: IOS_REMOTE,
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "iosremote");

    expect(warning).toContain("Both read the accessibility tree.");
    expect(warning).toContain("`describe` shows the tree the runner reads on iOS");
    expect(warning).toContain("retarget the DIRECTIVE at an `id` or text the runner tree carries");
    // The fallback the fold exists to keep the author out of.
    expect(warning).not.toContain("No read-only tool is known to report");
  });

  // On `hidden` the longer `await:` waits for the element to LEAVE, not to arrive.
  it("does not tell a `hidden` wait to wait for the element to arrive", async () => {
    serveTree(iosRunnerTree([iosLabel("Spinner")]));
    await startRecording("hiddenaway");

    const result = await recordWait("hiddenaway", {
      condition: "hidden",
      selector: { text: "Spinner" },
    });
    const warning = warningOf(result, "hiddenaway") ?? "";

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    expect(warning).toContain("unless the element LEAVES that tree within its longer timeout");
    expect(warning).not.toContain("the element reaches that tree");
    // A `hidden` verdict fires because the tree still HAS the element; retarget inverts.
    expect(warning).toContain("this verdict says that tree still HAS the element");
    expect(warning).toContain("retargeting at an `id` or text it definitely carries");
    expect(warning).toContain("narrow the selector until it matches only what you expect to leave");
    expect(warning).not.toContain("retarget the DIRECTIVE");
  });

  it("Android: inverts the retarget remedy for `hidden` too", async () => {
    // Per platform AND per condition: Android names a `resource-id`, iOS an `id`.
    serveTree(androidRunnerTree(ANDROID_ROW), "android-devtools");
    await startRecording("hiddenandroid");

    const result = await recordWait(
      "hiddenandroid",
      { udid: ANDROID, condition: "hidden", selector: { identifier: "continue-row" } },
      {}
    );
    const warning = warningOf(result, "hiddenandroid") ?? "";

    expect(warning).toContain("this verdict says that tree still HAS the element");
    expect(warning).toContain("retargeting at a `resource-id` it definitely carries");
    expect(warning).not.toContain("retarget the DIRECTIVE");
  });

  // Android: an RN `Pressable testID` wrapping a pressable `Text testID`. The
  // TRIM makes the clickable row BORROW its descendant's text. The FLOW parse
  // keeps both: the row borrows nothing from a clickable inside it, and the
  // inner resource-id shields its text.
  const ANDROID_ROW = `<node index="0" class="android.widget.LinearLayout" resource-id="com.acme.app:id/continue-row" clickable="true" package="com.acme.app" bounds="[40,400][1040,480]">
           <node index="0" class="android.widget.TextView" resource-id="com.acme.app:id/continue-label" text="Continue" clickable="true" package="com.acme.app" bounds="[60,410][600,470]" />
         </node>`;

  it("Android: warns when the trim's collapse gave the runner's node no text", async () => {
    const wait: WaitArgs = {
      udid: ANDROID,
      condition: "text",
      selector: { identifier: "com.acme.app:id/continue-row" },
      expectedText: "Continue",
    };

    // The premise, on the same dump: the LIVE side really does pass.
    const recorderTree = androidRecorderTree(ANDROID_ROW);
    expect(
      evaluateMatches(
        wait as Parameters<typeof evaluateMatches>[0],
        findAll(recorderTree, wait.selector as Selector)
      )
    ).toBe(true);

    serveTree(androidRunnerTree(ANDROID_ROW), "android-devtools");
    await startRecording("android");

    const result = await recordWait("android", wait);
    const warning = warningOf(result, "android");

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    // Its own sentence after the period, so it must start capitalized.
    expect(warning).toContain(
      "first. No read-only tool exposes the runner's full hierarchy on Android"
    );
    // No tree story rules out a screen that moved on, so every platform says so.
    expect(warning).toContain("changed between the live wait and this re-probe");
    expect(warning).not.toContain("native-find-views");
    // Pin Android's OWN story: one dump parsed two ways on this host.
    // `describeAndroid` and `flow-android-tree` both call `getHierarchy()`.
    expect(warning).toContain("Both read the same `getHierarchy` dump");
    expect(warning).toContain("this host then parses it two ways");
    expect(warning).toContain("each holds elements the other drops");
    expect(warning).not.toContain("full native view hierarchy");
    expect(warning).not.toContain("the runner reads the full hierarchy");
    expect(await recordedSteps("android")).toHaveLength(1);
  });

  // Chromium: `projectChromiumNode` drops a node with no on-screen frame, and the
  // walker clamps an off-viewport frame to zero area. `describe` still lists it.
  it("Chromium: warns when the runner's projection drops an off-viewport node", async () => {
    serveTree(
      chromiumRunnerTree([
        // Addressable by id AND by text, so the message must not blame the selector.
        n({
          role: "div",
          identifier: "far",
          value: "Continue",
          frame: { x: 0.03, y: 1, width: 0.94, height: 0 },
        }),
      ]),
      "cdp-dom"
    );
    await startRecording("chromium");

    const result = await recordWait("chromium", {
      udid: CHROMIUM,
      condition: "exists",
      selector: { identifier: "far" },
    });
    const warning = warningOf(result, "chromium");

    // A node is kept only when onScreen AND addressable; naming the latter blames the selector.
    expect(warning).toContain("addressable nodes");
    expect(warning).toContain("did not clip to zero area");
    expect(warning).toContain("off-viewport");
    expect(warning).toContain("`scroll-to` before the check rather than a different selector");
    // Both axes. The walker clips each edge alone, so a sideways node is zero-WIDTH.
    expect(warning).toContain("zero width for one cut off left or right");
    // Not the other direction: the live `exists` passed, so the recorder saw it.
    expect(warning).toContain("5000-element limit is not what went wrong");
    expect(warning).not.toContain("past the end of what it read");

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    expect(warning).toContain(
      "first. No read-only tool exposes the runner's trimmed tree on Chromium"
    );
    expect(warning).not.toContain("native-find-views");
    expect(await recordedSteps("chromium")).toHaveLength(1);
  });

  it("Chromium: inverts its own remedy for a `hidden` divergence", async () => {
    // A `hidden` verdict means that tree still HAS the element.
    serveTree(
      chromiumRunnerTree([
        n({
          role: "div",
          identifier: "still-here",
          value: "Loading",
          frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.05 },
        }),
      ]),
      "cdp-dom"
    );
    await startRecording("chromiumhidden");

    const result = await recordWait("chromiumhidden", {
      udid: CHROMIUM,
      condition: "hidden",
      selector: { identifier: "still-here" },
    });
    const warning = warningOf(result, "chromiumhidden") ?? "";

    expect(warning).toContain("settle it by running the conversion");
    expect(warning).toContain("This verdict says that tree still HAS the element");
    expect(warning).toContain("matches only what you expect to leave");
    expect(warning).not.toContain("the fix there is a `scroll-to` before the check");
    expect(warning).not.toContain("only an `id`/`role` selector can match it");
    // On `hidden` the runner's tree KEPT the element, so its own drops are not the cause.
    expect(warning).toContain("it is the RECORDER that never saw the element");
    expect(warning).toContain("past the end of what it read");
    expect(warning).not.toContain("keeps only addressable nodes");
  });

  // Not a MEMBERSHIP divergence. `text` inspects one winner and
  // `firstInReadingOrder` breaks a tie by order: `findAll` pre, `flattenHoisting` post.
  it("Chromium: names the multi-match cause when a `text` wait elects two different winners", async () => {
    const TIE = { x: 0.007, y: 0.062, width: 0.98, height: 0.014 };
    const recorderRow = n({
      role: "div",
      identifier: "row",
      label: "Total",
      frame: TIE,
      children: [n({ role: "span", value: "Total: $5.00", frame: TIE })],
    });
    serveTree(chromiumRunnerTree([recorderRow]), "cdp-dom");
    await startRecording("tie");

    // The premise: the two enumeration orders hand back opposite winners.
    const sel: Selector = { text: "Total" };
    const recorderMatches = findAll(n({ role: "html", frame: FULL, children: [recorderRow] }), sel);
    const runnerMatches = findAll(chromiumRunnerTree([recorderRow]), sel);
    expect(recorderMatches).toHaveLength(2);
    expect(runnerMatches).toHaveLength(2);
    expect(recorderMatches[0].identifier).toBe("row"); // container first
    expect(runnerMatches[0].value).toBe("Total: $5.00"); // child first

    const result = await recordWait("tie", {
      udid: CHROMIUM,
      condition: "text",
      selector: { text: "Total" },
      expectedText: "Total",
      textMatch: "equals",
    });
    const warning = warningOf(result, "tie");

    expect(warning).toContain("selector matches more than one element");
    expect(warning).toContain("elect DIFFERENT ones from the very same nodes");
    expect(warning).toContain("narrow the selector until it resolves a single node");
    // Membership and timing are both inapplicable, and the message must say so.
    expect(warning).toContain("both trees hold both elements");
    expect(warning).toContain("a longer `await:` timeout cannot help");
    // `text` has its own `awaitStillNeeds` arm; without it the `visible` one applies.
    expect(warning).toContain(
      "unless the element THAT tree elects comes to match on it within its longer timeout"
    );
    expect(warning).not.toContain("that element's text comes to match");
    expect(warning).not.toContain("the element reaches that tree");
    // The MECHANISM: nested pre-order against flattened post-order.
    expect(warning).toContain("lists a container before its children");
  });

  it("does not raise the multi-match cause on a condition that cannot have it", async () => {
    // `exists`/`visible`/`hidden` quantify over every match, so order cannot matter.
    serveTree(
      chromiumRunnerTree([
        n({ role: "div", identifier: "far", value: "Continue", frame: { ...ROW, height: 0 } }),
      ]),
      "cdp-dom"
    );
    await startRecording("notie");

    const result = await recordWait("notie", {
      udid: CHROMIUM,
      condition: "exists",
      selector: { identifier: "far" },
    });
    const warning = warningOf(result, "notie");

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    expect(warning).not.toContain("elect DIFFERENT ones");
  });

  // Chromium, the OTHER direction: the runner KEEPS the node but redacts a
  // password leaf's name to `[password]`, so only an `id` selector resolves it.
  it("Chromium: does not claim the runner dropped a password field it kept", async () => {
    const tree = chromiumRunnerTree([
      n({
        role: "input",
        identifier: "pw-field",
        label: "Enter your secret",
        password: true,
        clickable: true,
        frame: ROW,
      }),
    ]);
    serveTree(tree, "cdp-dom");

    expect(findAll(tree, { identifier: "pw-field" })).toHaveLength(1);
    expect(findAll(tree, { text: "secret" })).toHaveLength(0);
    expect(findAll(tree, { text: "[password]" })).toHaveLength(1);

    await startRecording("chromiumpw");
    const result = await recordWait("chromiumpw", {
      udid: CHROMIUM,
      condition: "visible",
      selector: { text: "secret" },
    });
    const warning = warningOf(result, "chromiumpw") ?? "";

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    // The verdict is right; the explanation must not name the wrong cause.
    expect(warning).not.toContain("never reaches the runner");
    expect(warning).toContain("`[password]`");
    expect(warning).toContain("only an `id`/`role` selector");
    // `describe` is not a superset: past its shorter walk it omits nodes.
    expect(warning).not.toContain("full DOM the recorder read");
    expect(warning).toContain("omits nodes the runner keeps");
  });

  // Vega's runner tree CANNOT disagree on an unchanged screen: `projectVegaNode`
  // skips nothing. Its only edit is a hoisted `subtreeText`, added beside own text.
  it("Vega: the text hoist alone never turns a passing check into a warning", async () => {
    const parsed = [
      n({
        identifier: "totals",
        label: "Total",
        frame: ROW,
        children: [n({ role: "text", label: "$5.00", frame: { ...ROW, y: 0.16 }, children: [] })],
      }),
    ];
    const flowTree = vegaRunnerTree(parsed);
    serveTree(flowTree, "vega-automation");
    await startRecording("vegahoist");

    expect(findAll(flowTree, { identifier: "totals" })[0]?.subtreeText).toContain("$5.00");

    const result = await recordWait("vegahoist", {
      udid: VEGA,
      condition: "text",
      selector: { identifier: "totals" },
      expectedText: "Total",
      textMatch: "equals",
    });

    expect(warningOf(result, "vegahoist")).toBeUndefined();
  });

  it("Vega: blames a changed screen, not two different projections", async () => {
    // The only way a Vega probe disagrees: the screen moved on.
    serveTree(
      vegaRunnerTree([n({ role: "text", label: "Proceed", frame: ROW })]),
      "vega-automation"
    );
    await startRecording("vega");

    const result = await recordWait("vega", {
      udid: VEGA,
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "vega");

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    // Anchored on the word this arm and the `text` arm differ by, not the shared prefix.
    expect(warning).toContain(
      "disagreement means the SCREEN changed between the live wait and this re-probe"
    );
    expect(warning).not.toContain("elected different elements");
    expect(warning).toContain("`describe` reads the same source the runner does");
    expect(warning).not.toContain("different projections of the screen");
    // Here a disagreement MEANS the screen changed, and on that cause conversion passes.
    expect(warning).not.toContain("WILL fail");
    expect(warning).toContain(
      "if the SCREEN simply moved on since the live wait, this verdict is no evidence"
    );
    // Here the selector is fine, so nothing may send the author to rewrite it.
    expect(warning).not.toContain("retarget the DIRECTIVE");
    expect(warning).not.toContain("re-record with a selector");
    expect(warning).toContain("re-run the wait");
    expect(await recordedSteps("vega")).toHaveLength(1);
  });

  it("Vega: admits the tie its own text clause names two sentences later", async () => {
    // The tie comes from the two enumeration orders, and Vega has them too.
    const TIE = { x: 0.1, y: 0.1, width: 0.5, height: 0.05 };
    const row = n({
      identifier: "row",
      label: "Total",
      frame: TIE,
      children: [n({ role: "text", label: "Total: $5.00", frame: TIE, children: [] })],
    });
    serveTree(vegaRunnerTree([row]), "vega-automation");
    await startRecording("vegatie");

    const result = await recordWait("vegatie", {
      udid: VEGA,
      condition: "text",
      selector: { text: "Total" },
      expectedText: "Total",
      textMatch: "equals",
    });
    const warning = warningOf(result, "vegatie") ?? "";

    expect(warning).toContain("elect DIFFERENT ones from the very same nodes");
    expect(warning).toContain("either the SCREEN changed");
    expect(warning).toContain("or the two sides elected different elements");
    // The absolute belongs only to the conditions that cannot have a tie.
    expect(warning).not.toContain("disagreement means the SCREEN changed");
  });

  // Each platform's remedy must be its own; a substring check lets a reword collapse two.
  it("gives each platform a distinct remedy", async () => {
    const warnings = new Map<string, string>();
    for (const [name, udid] of [
      ["ios", IOS],
      ["android", ANDROID],
      ["chromium", CHROMIUM],
      ["vega", VEGA],
    ] as const) {
      serveTree(iosRunnerTree([iosLabel("Proceed")]));
      await startRecording(`distinct-${name}`);
      const result = await recordWait(`distinct-${name}`, {
        udid,
        condition: "visible",
        selector: { text: "Continue" },
      });
      warnings.set(name, warningOf(result, `distinct-${name}`) ?? "");
    }

    expect(new Set(warnings.values()).size).toBe(4);
    for (const warning of warnings.values()) {
      expect(warning).not.toContain("on this platform — keep the step raw");
    }
  }, 15_000);

  // ── Indeterminate: unknown must never be dressed up as a verdict ──────────

  it("records with a warning when the runner's tree cannot be read at all", async () => {
    // Indeterminate is not a verdict, so refusing here would block a sanctioned form.
    fetchRunnerTree = async () => {
      throw new Error("the accessibility tree could not be read");
    };
    await startRecording("blind");

    const result = await recordWait("blind", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "blind");

    expect(warning).toContain("could not be re-verified against the tree the RUNNER reads");
    expect(warning).toContain("is UNKNOWN, not known-bad");
    expect(warning).not.toContain("neither contains the other");
    expect(warning).not.toContain("No read-only tool");
    expect(warning).not.toContain("re-record");
    expect(await recordedSteps("blind")).toHaveLength(1);
  });

  it("warns without probing on a platform whose runner has no UI tree", async () => {
    // The served tree agrees, so a probe that ran would raise no warning at all.
    await startRecording("harmony");

    const result = await recordWait("harmony", {
      udid: "harmony-127.0.0.1:5555",
      condition: "visible",
      selector: { text: "Continue" },
    });

    expect(warningOf(result, "harmony")).toBe(
      "this platform's e2e runner has no UI tree, so an `await:`/`assert:` conversion of " +
        "this step always fails there; keep it as a `tool:` step."
    );
    expect(fetchCount).toBe(0);
    expect(await recordedSteps("harmony")).toHaveLength(1);
  });

  // The recorder's tree is the accessibility tree only on iOS and Android.
  it("does not call the recorder's tree the accessibility tree on Chromium", async () => {
    fetchRunnerTree = async () => {
      throw new Error("CDP session closed");
    };
    await startRecording("blindchromium");

    const result = await recordWait("blindchromium", {
      udid: CHROMIUM,
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "blindchromium");

    expect(warning).toContain("the tree `await-ui-element` reads");
    expect(warning).not.toContain("accessibility tree");
    // The bundleId caveat is iOS-only: nothing on Chromium resolves a target app.
    expect(warning).not.toContain("no directive takes a bundleId");
  });

  /**
   * The iOS caveat rides on a reason the RUNNER's own tree source writes, so
   * build that reason with the real function. A hand-copied one is what let the
   * caveat go on describing a message production had stopped emitting.
   */
  async function realIosTreeFailure(udid = IOS): Promise<Error> {
    const registry = {
      resolveService: vi.fn(async () => {
        throw new Error("connect ENOENT /tmp/ax-00000000.sock");
      }),
    } as unknown as Registry;
    return (await queryIosSimulatorFlowTree(registry, resolveDevice(udid)).catch(
      (err: unknown) => err
    )) as Error;
  }

  // That reason carries its own remedy, so the caveat must not answer it with a
  // second one.
  it("iOS: adds no remedy of its own to the reason the runner's source wrote", async () => {
    const failure = await realIosTreeFailure();
    expect(failure.message).toContain(`the accessibility tree of ${IOS} could not be read`);
    fetchRunnerTree = async () => {
      throw failure;
    };
    await startRecording("iosblind");

    const result = await recordWait("iosblind", {
      condition: "visible",
      selector: { text: "General" },
    });
    const warning = warningOf(result, "iosblind");

    // The reason arrives whole, its own recovery included.
    expect(warning).toContain(failure.message);
    expect(warning).toContain("Boot the simulator with `boot-device`");
    // The reason is not always the iOS tree source's: a blind-but-not-throwing
    // read is described by the poll loop instead, and names no recovery at all.
    // So the caveat asserts nothing about where the reason came from.
    expect(warning).not.toContain("tree source writes it");
    // What the reason cannot see — this step — is still said.
    expect(warning).toContain("no directive takes a bundleId");
  });

  it("iOS: the caveat holds when the step DID carry a bundleId", async () => {
    const failure = await realIosTreeFailure();
    fetchRunnerTree = async () => {
      throw failure;
    };
    await startRecording("iosblindbundle");

    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    const result = await tool.execute(
      {},
      {
        name: "iosblindbundle",
        project_root: tmpDir,
        command: "await-ui-element",
        args: JSON.stringify({
          udid: IOS,
          bundleId: "com.apple.Preferences",
          condition: "visible",
          selector: { text: "General" },
        }),
      }
    );

    // Supplying one changes nothing, so the warning must not imply it might.
    expect(warningOf(result, "iosblindbundle")).toContain(
      "the `bundleId` on this step reached the live wait only"
    );
  });

  it("offers the iOS repair on a remote simulator, whose source is real", async () => {
    // `ios-remote` folds to iOS for the PROSE above, and the repair is a machine
    // question — but the machine reads the iOS accessibility tree too, over the
    // sim-remote tunnel. So a silent read there is an outage like any other, and
    // the iOS remedy is the one that repairs it.
    const failure = await realIosTreeFailure(IOS_REMOTE);
    fetchRunnerTree = async () => {
      throw failure;
    };
    await startRecording("remoteblind");

    const result = await recordWait("remoteblind", {
      udid: IOS_REMOTE,
      condition: "visible",
      selector: { text: "General" },
    });
    const warning = warningOf(result, "remoteblind");

    // Recorded, honestly labelled UNKNOWN — and repaired with the iOS advice,
    // which the iOS source writes into the reason it throws.
    expect(warning).toContain("is UNKNOWN, not known-bad");
    // An outage, so the author is told to wait for the source to come back.
    expect(warning).toContain("re-probe once that tree source is back");
    expect(warning).toContain(failure.message);
    expect(warning).toContain("Boot the simulator with `boot-device`");
    expect(warning).toContain("no directive takes a bundleId");
    expect(await recordedSteps("remoteblind")).toHaveLength(1);
  });

  // `probeWhenCondition` budgets its POLL LOOP at the 1s assert grace, but each
  // read is unbounded (10s Chromium CDP, 15s Android `getHierarchy`).
  it("gives up on a tree read that outruns the probe budget, and stops it", async () => {
    // A read held open past the ceiling, then released. One that never settles proves less.
    let releaseRead: () => void = () => {};
    const readLanded = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    // Resolves the instant a SECOND fetch is issued, which must not happen.
    let sawSecondRead: () => void = () => {};
    const secondRead = new Promise<void>((resolve) => {
      sawSecondRead = resolve;
    });
    let reads = 0;
    fetchRunnerTree = async () => {
      if ((reads += 1) > 1) sawSecondRead();
      await readLanded;
      // A tree that does NOT satisfy the condition, or the loop would end here.
      return { tree: iosRunnerTree([iosLabel("Proceed")]), source: "ax-service" };
    };
    await startRecording("slow");

    const startedAt = Date.now();
    const result = await recordWait("slow", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const elapsed = Date.now() - startedAt;
    const warning = warningOf(result, "slow");

    expect(warning).toContain("could not be re-verified against the tree the RUNNER reads");
    // The source answered, just too slowly. It is not absent.
    expect(warning).toContain("the source is slow, not down");
    expect(warning).toContain("when the device is quieter");
    expect(warning).not.toContain("once that tree source is back");
    expect(warning).not.toContain("does NOT hold");
    // This bound is a BACKSTOP, not the proof: the read cannot land until
    // `releaseRead()`, so a probe that never gave up would park forever.
    expect(elapsed).toBeLessThan(12_000);
    expect(await recordedSteps("slow")).toHaveLength(1);
    expect(fetchCount).toBe(1);

    // Let the abandoned read land. Past its deadline the poll loop takes one more
    // full read (`finalPoll`) unless it was stopped, which would move the stall
    // behind the recorder's next step. Raced, not slept.
    releaseRead();
    await Promise.race([secondRead, new Promise((resolve) => setTimeout(resolve, 750))]);
    expect(fetchCount).toBe(1);
  }, 15_000);

  // A determinate verdict costs TWO full reads, so a ceiling of "grace plus one
  // read" turns a merely slow device into an indeterminate warning.
  it("still reaches a determinate verdict when each read is slower than the grace window", async () => {
    // 1.9s per read is over the 1s grace, so the loop takes two reads, 3.8s:
    // above the 3500ms ceiling, under the 6000ms budget.
    fetchRunnerTree = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1900));
      return { tree: iosRunnerTree([iosLabel("Proceed")]), source: "ax-service" };
    };
    await startRecording("slowdeterminate");

    const result = await recordWait("slowdeterminate", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "slowdeterminate");

    expect(fetchCount).toBe(2);
    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    expect(warning).not.toContain("could not be re-verified");
  }, 20_000);

  // A `text` reason quotes the matched element's content, and on the flow tree
  // that content is HOISTED. Unbounded, one check pastes a whole log pane.
  it("caps the screen text it echoes back", async () => {
    const wall = "Lorem ipsum dolor sit amet ".repeat(60); // ~1600 chars
    serveTree(iosRunnerTree([iosLabel(`Total ${wall}`)]));
    await startRecording("long");

    const result = await recordWait("long", {
      condition: "text",
      selector: { text: "Total" },
      expectedText: "$5.00",
    });
    const warning = warningOf(result, "long") ?? "";

    expect(warning).toContain("does NOT hold against the tree the runner resolves");
    expect(warning).toContain("more chars)");
    expect(warning).toContain("Lorem ipsum");
    // Bound the ECHOED REASON: the fixed prose around it is longer than this fixture.
    const echoed = echoedReasonOf(warning);
    expect(echoed.length).toBeLessThanOrEqual(200);
    const [, tail] = echoed.split(/… \(\d+ more chars\) …/);
    expect(tail).toHaveLength(60);
  });

  // The cap bounds what is EMITTED, not what is kept. Budgeting the kept content
  // let a 201-character reason come out at 218, announcing "(1 more chars)".
  it("never emits a reason over the cap, or longer than the reason itself", async () => {
    // The fixed prose around the label is 76 characters.
    const FIXED = 76;
    for (const reasonLength of [199, 200, 201, 205, 220, 260]) {
      const label = `Total ${"z".repeat(reasonLength - FIXED - "Total ".length)}`;
      serveTree(iosRunnerTree([iosLabel(label)]));
      const name = `cap${reasonLength}`;
      await startRecording(name);

      const result = await recordWait(name, {
        condition: "text",
        selector: { text: "Total" },
        expectedText: "$5.00",
      });
      const echoed = echoedReasonOf(warningOf(result, name) ?? "");

      expect(echoed.length).toBeLessThanOrEqual(200);
      expect(echoed.length).toBeLessThanOrEqual(reasonLength);
      if (reasonLength <= 200) expect(echoed).not.toContain("more chars)");
      else expect(echoed).toContain("more chars)");
    }
  }, 30_000);

  // The cap ELIDES THE MIDDLE: the note about a dark final poll lives at the END.
  it("keeps the tail of an over-long reason, where the final-poll note lives", async () => {
    const wall = "Lorem ipsum dolor sit amet ".repeat(60);
    // Trusted reads keep the condition false; the source dies at 900ms, so the
    // dark tail runs from the 600ms read: 400ms, past one poll interval but
    // inside CONDITION_DARK_TAIL_TOLERANCE_MS, so the verdict stays firm.
    let firstReadAt: number | undefined;
    fetchRunnerTree = async () => {
      firstReadAt ??= Date.now();
      if (Date.now() - firstReadAt >= 900) throw new Error("the ax-service went away");
      return { tree: iosRunnerTree([iosLabel(`Total ${wall}`)]), source: "ax-service" };
    };
    await startRecording("tail");

    const result = await recordWait("tail", {
      condition: "text",
      selector: { text: "Total" },
      expectedText: "$5.00",
    });
    const warning = warningOf(result, "tail") ?? "";

    // This tier holds only while the dark tail is inside
    // CONDITION_DARK_TAIL_TOLERANCE_MS (2 poll intervals, 600ms).
    expect(
      warning,
      "expected the blip tier: a dark tail past CONDITION_DARK_TAIL_TOLERANCE_MS turns this indeterminate"
    ).toContain("does NOT hold against the tree the runner resolves");
    expect(warning).toContain("Lorem ipsum");
    expect(warning).toContain("more chars)");
    // The note the head-only cap threw away.
    expect(warning).toContain("the ax-service went away");
  });

  it("reports a probe that threw outright as indeterminate, not as a verdict", async () => {
    // Elsewhere `fetchFlowTree` throws into an indeterminate VALUE; here the probe rejects.
    probeRejection = new Error("probe blew up");
    await startRecording("threw");

    const result = await recordWait("threw", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "threw") ?? "";

    expect(warning).toContain("could not be re-verified against the tree the RUNNER reads");
    expect(warning).toContain("reading the runner's tree failed: probe blew up");
    expect(warning).toContain("UNKNOWN, not known-bad");
    // A throw is an outage, not slowness: the two get different next moves.
    expect(warning).toContain("re-probe once that tree source is back");
    expect(warning).not.toContain("the source is slow, not down");
    expect(warning).not.toContain("does NOT hold");
    expect(await recordedSteps("threw")).toHaveLength(1);
  });

  it("points to a run on this screen when only the app's library did not answer", async () => {
    // The re-probe does not wait for or measure the library, so its reason has
    // no remedy for an app that is not connected; a run's reason has one.
    fetchRunnerTree = async () => ({
      tree: iosRunnerTree([iosLabel("Proceed")]),
      source: "ax-service",
      hitCheckMissing: { cause: "not-connected", bundleId: "com.example.app" },
    });
    await startRecording("nolib");

    const result = await recordWait("nolib", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "nolib") ?? "";

    expect(warning).toContain("could not be re-verified against the tree the RUNNER reads");
    expect(warning).toContain("the Argent library in com.example.app is not connected");
    expect(warning).toContain(
      "settle the conversion by running the directive in a scratch e2e test with `e2e-execute` on this screen"
    );
    expect(warning).not.toContain("re-probe once that tree source is back");
  });

  it("raises no warning for a wait nested inside a recorded run-sequence", async () => {
    // The recorder keys wait warnings off the tool id, so `run-sequence` is never probed.
    const registry = {
      invokeTool: vi.fn(async (id: string) => {
        if (id === "run-sequence") return { completed: 0, total: 2, steps: [] };
        throw new Error(`Tool "${id}" not found`);
      }),
      getTool: vi.fn(() => undefined),
    } as unknown as Registry;
    await startRecording("nested");

    const tool = createFlowAddStepTool(registry);
    const result = await tool.execute(
      {},
      {
        name: "nested",
        project_root: tmpDir,
        command: "run-sequence",
        args: JSON.stringify({
          udid: IOS,
          steps: [
            {
              tool: "await-ui-element",
              args: { condition: "visible", selector: { text: "Nope" } },
            },
            { tool: "gesture-tap", args: { x: 0.5, y: 0.5 } },
          ],
        }),
      }
    );

    expect(warningOf(result, "nested")).toBeUndefined();
    expect(fetchCount).toBe(0);
    expect(result.toolResult).toMatchObject({ completed: 0, total: 2 });
  });

  it("quotes a reason at or under the cap verbatim", async () => {
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await startRecording("short");

    const result = await recordWait("short", {
      condition: "visible",
      selector: { text: "Continue" },
    });

    // Well under 200 chars, so nothing may be elided and nothing appended.
    expect(echoedReasonOf(warningOf(result, "short") ?? "")).toBe(
      'no element matched selector text="Continue"'
    );
  });

  it("does not truncate the reason when the runner's tree cannot be read", async () => {
    // An environment error carries no screen content, and its TAIL is the fix.
    const advice =
      `the accessibility tree of ${IOS} could not be read: connect ENOENT ` +
      "/tmp/ax-00000000.sock. Boot the simulator with `boot-device` (`force: true` when it is " +
      "already booted), then run the e2e test again.";
    expect(advice.length).toBeGreaterThan(200);
    fetchRunnerTree = async () => {
      throw new Error(advice);
    };
    await startRecording("blindlong");

    const result = await recordWait("blindlong", {
      condition: "visible",
      selector: { text: "Continue" },
    });
    const warning = warningOf(result, "blindlong") ?? "";

    expect(warning).toContain("could not be re-verified against the tree the RUNNER reads");
    expect(warning).toContain(advice);
    expect(warning).not.toContain("more chars)");
  });

  // Polish begins after flow-finish-recording, so a verdict must survive it.

  it("carries each step's verdict into flow-finish-recording", async () => {
    await startRecording("polish");

    // Step 1 agrees, so no warning.
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("polish", { condition: "visible", selector: { text: "Continue" } });
    // Step 2 diverges.
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("polish", { condition: "visible", selector: { text: "Continue" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "polish", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(3);
    const verdicts = verdictsIn(finished.summary);
    expect([...verdicts.keys()]).toEqual([2]);
    expect(verdicts.get(2)).toContain("does NOT hold against the tree the runner resolves");
    expect(finished.message).toContain("1 step carries a cross-tree warning");
  });

  it("says nothing about warnings when every recorded wait agreed", async () => {
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await startRecording("clean");
    await recordWait("clean", { condition: "visible", selector: { text: "Continue" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "clean", project_root: tmpDir }
    );

    expect(finished.message).toBe('Finished recording "clean" e2e test (1 steps)');
    expect(finished.summary[0]).not.toContain("warning:");
  });

  it("does not headline a wait that never held as a conversion warning", async () => {
    // The re-probe is skipped on any `success: false`; this step failed LIVE.
    await startRecording("neverheld");
    await recordWait(
      "neverheld",
      { condition: "visible", selector: { text: "NoSuchThing" } },
      { registry: registryWhereWaitTimesOut() }
    );

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "neverheld", project_root: tmpDir }
    );

    expect(verdictsIn(finished.summary).get(1)).toContain("the wait itself never held");
    expect(finished.message).toContain("1 step recorded a wait that did not pass");
    expect(finished.message).not.toContain("cross-tree warning");
  });

  it("pluralizes both counts, and joins them", async () => {
    // The wait arm's plural was unpinned. Two of each also pins the join.
    await startRecording("plural");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("plural", { condition: "visible", selector: { text: "Continue" } });
    await recordWait("plural", { condition: "visible", selector: { text: "Sign in" } });
    for (const text of ["NoSuchThing", "NorThis"]) {
      await recordWait(
        "plural",
        { condition: "visible", selector: { text } },
        { registry: registryWhereWaitTimesOut() }
      );
    }

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "plural", project_root: tmpDir }
    );

    expect(finished.message).toBe(
      'Finished recording "plural" e2e test (4 steps) — 2 steps carry a cross-tree warning about ' +
        "converting a recorded wait, and 2 steps recorded a wait that did not pass; read " +
        "`summary` before converting or replaying"
    );
  });

  it("counts a probed verdict and an unpassed wait separately", async () => {
    await startRecording("mixed");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("mixed", { condition: "visible", selector: { text: "Continue" } });
    await recordWait(
      "mixed",
      { condition: "visible", selector: { text: "NoSuchThing" } },
      { registry: registryWhereWaitTimesOut() }
    );

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "mixed", project_root: tmpDir }
    );

    expect(finished.message).toBe(
      'Finished recording "mixed" e2e test (2 steps) — 1 step carries a cross-tree warning about ' +
        "converting a recorded wait, and 1 step recorded a wait that did not pass; read " +
        "`summary` before converting or replaying"
    );
  });

  it("keeps every verdict when the recording ends with an echo", async () => {
    // `flow-add-echo` appends through the same helper and files no verdict, so it
    // can leave the recording longer than the count flow-add-step kept.
    await startRecording("echolast");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("echolast", { condition: "visible", selector: { text: "Continue" } });
    await recordWait("echolast", { condition: "visible", selector: { text: "Sign in" } });
    await flowInsertEchoTool.execute(
      {},
      { name: "echolast", project_root: tmpDir, message: "form submitted" }
    );

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "echolast", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(5);
    expect([...verdictsIn(finished.summary).keys()]).toEqual([1, 2]);
    expect(finished.summary[4]).toContain("3. echo:");
    expect(finished.message).toContain("2 steps carry a cross-tree warning");
  });

  it("drops every verdict when a hand edit renumbered the steps", async () => {
    // Host mode re-reads on every append, so a delete renumbers each later step.
    await startRecording("edited");
    // Step 1 agrees, step 2 diverges and carries the verdict, step 3 agrees.
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("edited", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("edited", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("edited", { condition: "visible", selector: { text: "Continue" } });

    // Delete the MIDDLE step: the innocent third slides into the anchored position 2.
    const file = path.join(tmpDir, ".argent", "e2e", "edited.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = [parsed.steps[0], parsed.steps[2]];
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "edited", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(2);
    for (const line of finished.summary) expect(line).not.toContain("warning:");
    // …and `message` must not advertise what the summary no longer carries.
    expect(finished.message).toBe(
      'Finished recording "edited" e2e test (2 steps) — 1 warning raised during this recording is ' +
        "NOT in `summary`: a hand edit to the .yaml moved the step it judged, so which step it " +
        "belongs to is no longer knowable — re-record that wait to see it again"
    );
  });

  it("drops an untouched step's verdict when a LATER step was edited in place", async () => {
    // Check 1's own behaviour. The edit is on step 2's args: same length, same
    // order, so only the whole-flow comparison notices, and it drops EVERY verdict.
    await startRecording("inplace");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("inplace", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Sign in")]));
    await recordWait("inplace", { condition: "visible", selector: { text: "Sign in" } });

    const file = path.join(tmpDir, ".argent", "e2e", "inplace.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    const second = parsed.steps[1];
    if (second.kind !== "tool") throw new Error("fixture: expected a recorded tool step");
    second.args = { ...second.args, timeoutMs: 1600 };
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "inplace", project_root: tmpDir }
    );

    // Step 1 never moved, so check 2 would have kept it.
    expect(finished.summary).toHaveLength(2);
    expect(finished.summary[0]).toContain('"Continue"');
    expect(verdictsIn(finished.summary).size).toBe(0);
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("drops the verdict when a hand edit REORDERED the steps", async () => {
    // The flow is still the length the recorder appended, so the count says nothing.
    await startRecording("swapped");
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("swapped", { condition: "visible", selector: { text: "Continue" } });
    // Diverges — the verdict lands on step 2.
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("swapped", { condition: "hidden", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("swapped", { condition: "exists", selector: { text: "Continue" } });

    // Hand-swap steps 2 and 3. The step inheriting number 2 agrees across both trees.
    const file = path.join(tmpDir, ".argent", "e2e", "swapped.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = [parsed.steps[0], parsed.steps[2], parsed.steps[1]];
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "swapped", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(3);
    for (const line of finished.summary) expect(line).not.toContain("warning:");
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("drops the verdict of a step deleted before the recording went on", async () => {
    // The append re-reads the edited file, so nothing in it says an edit happened.
    await startRecording("deleted");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("deleted", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Sign in")]));
    await recordWait("deleted", { condition: "visible", selector: { text: "Sign in" } });

    // Delete the diverging step 1, the remedy `unmetWaitWarning` offers.
    const file = path.join(tmpDir, ".argent", "e2e", "deleted.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = parsed.steps.slice(1);
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    serveTree(iosRunnerTree([iosLabel("Done")]));
    await recordWait("deleted", { condition: "visible", selector: { text: "Done" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "deleted", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(2);
    // Step 1 is now the clean "Sign in" wait; the verdict under 1 judged a goner.
    expect(finished.summary[0]).toContain('"Sign in"');
    expect(verdictsIn(finished.summary).size).toBe(0);
    for (const line of finished.summary) expect(line).not.toContain("warning:");
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("drops the verdict a hand edit moved onto an identical twin step", async () => {
    // The case both content checks are blind to. A verdict is not a function of
    // content: a twin can diverge at one position and agree at another.
    await startRecording("twins");
    serveTree(iosRunnerTree([iosLabel("Ready marker")]));
    await recordWait("twins", { condition: "visible", selector: { text: "Ready marker" } });
    // Step 2 diverges: the runner's tree does not hold "Continue".
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("twins", { condition: "visible", selector: { text: "Continue" } });
    // Step 3 is the byte-identical call against a tree that DOES hold it.
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("twins", { condition: "visible", selector: { text: "Continue" } });

    const file = path.join(tmpDir, ".argent", "e2e", "twins.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = parsed.steps.slice(1);
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    // …and record on, so the append re-reads the edited file.
    serveTree(iosRunnerTree([iosLabel("Ready marker")]));
    await recordWait("twins", { condition: "visible", selector: { text: "Ready marker" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "twins", project_root: tmpDir }
    );

    // Step 1 diverged; step 2 is the twin that passed. A verdict on either is a lie.
    expect(finished.summary).toHaveLength(3);
    expect(verdictsIn(finished.summary).size).toBe(0);
    expect(finished.summary[1]).toContain('"Continue"');
    for (const line of finished.summary) expect(line).not.toContain("warning:");
  });

  it("drops the verdict a delete INSIDE the prefix moved onto an identical twin", async () => {
    // The same false conviction, but mid-prefix. The shortened file renders like
    // an unedited one; only a hypothesis anchored at 2 sees the splice.
    await startRecording("midtwins");
    serveTree(iosRunnerTree([iosLabel("Ready marker")]));
    await recordWait("midtwins", { condition: "visible", selector: { text: "Ready marker" } });
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("midtwins", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("midtwins", { condition: "visible", selector: { text: "Continue" } });

    // Hand-delete the diverging step 2, leaving its twin to inherit the number.
    const file = path.join(tmpDir, ".argent", "e2e", "midtwins.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = [parsed.steps[0], parsed.steps[2]];
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    serveTree(iosRunnerTree([iosLabel("Ready marker")]));
    await recordWait("midtwins", { condition: "visible", selector: { text: "Ready marker" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "midtwins", project_root: tmpDir }
    );

    // Number 2 now holds the twin that AGREED, so a verdict there convicts it.
    expect(finished.summary).toHaveLength(3);
    expect(verdictsIn(finished.summary).size).toBe(0);
    expect(finished.summary[1]).toContain('"Continue"');
    for (const line of finished.summary) expect(line).not.toContain("warning:");
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("drops the moved verdict when e2e-set-vars is the call that re-reads the edit", async () => {
    await startRecording("envtwins");
    serveTree(iosRunnerTree([iosLabel("Ready marker")]));
    await recordWait("envtwins", { condition: "visible", selector: { text: "Ready marker" } });
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("envtwins", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("envtwins", { condition: "visible", selector: { text: "Continue" } });

    const file = path.join(tmpDir, ".argent", "e2e", "envtwins.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = [parsed.steps[0], parsed.steps[2]];
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    await flowSetVarsTool.execute({}, { name: "envtwins", project_root: tmpDir, vars: { A: "1" } });
    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "envtwins", project_root: tmpDir }
    );

    expect(finished.summary[1]).toContain('"Continue"');
    for (const line of finished.summary) expect(line).not.toContain("warning:");
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("keeps a live verdict when a delete makes the next append reuse its number", async () => {
    // TWO verdicts alive across the edit make the reused key reachable: the next
    // append returns a `stepCount` a verdict already holds.
    await startRecording("collide");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("collide", { condition: "visible", selector: { text: "Alpha" } });
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("collide", { condition: "visible", selector: { text: "Beta" } });

    // Delete "Alpha": the file is one step long again, so the next append is 2.
    const file = path.join(tmpDir, ".argent", "e2e", "collide.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = parsed.steps.slice(1);
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    const third = await recordWait("collide", {
      condition: "visible",
      selector: { text: "Gamma" },
    });
    expect(third.stepCount).toBe(2);

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "collide", project_root: tmpDir }
    );

    // "Beta" moved from 2 to 1, so its verdict has no number, but it must be COUNTED.
    expect(finished.summary[0]).toContain('"Beta"');
    expect([...verdictsIn(finished.summary).keys()]).toEqual([2]);
    expect(finished.summary[2]).toContain('"Gamma"');
    expect(finished.message).toContain("1 step carries a cross-tree warning");
    expect(finished.message).toContain(
      "2 warnings raised during this recording are NOT in `summary`"
    );
  });

  it("says nothing about discarded verdicts when none were", async () => {
    // A clean recording's `message` must stay the bare line.
    await startRecording("nodrop");
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("nodrop", { condition: "visible", selector: { text: "Continue" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "nodrop", project_root: tmpDir }
    );

    expect(finished.message).toBe('Finished recording "nodrop" e2e test (1 steps)');
  });

  it("keeps the verdicts a hand edit left in place", async () => {
    // Removing an UNwarned step must not cost earlier steps their verdicts. The
    // removed step must be DISTINGUISHABLE, or the file matches both alignments.
    await startRecording("kept");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("kept", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Sign in")]));
    await recordWait("kept", { condition: "visible", selector: { text: "Sign in" } });

    // Delete the clean step 2, then record one more warned step.
    const file = path.join(tmpDir, ".argent", "e2e", "kept.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = parsed.steps.slice(0, 1);
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("kept", { condition: "visible", selector: { text: "Sign in" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "kept", project_root: tmpDir }
    );

    expect([...verdictsIn(finished.summary).keys()]).toEqual([1, 2]);
    expect(finished.message).toContain("2 steps carry a cross-tree warning");
  });

  it("drops the verdict when a delete of a twin puts the length back", async () => {
    // The case a prefix comparison alone cannot see. Step 1 diverges, step 2 is
    // its twin that agrees. Delete step 1 and record one more that agrees: the
    // length is back and the survivor at 1 renders like the step judged.
    await startRecording("relen");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("relen", { condition: "visible", selector: { text: "Continue" } });
    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("relen", { condition: "visible", selector: { text: "Continue" } });

    const file = path.join(tmpDir, ".argent", "e2e", "relen.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = parsed.steps.slice(1);
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("relen", { condition: "visible", selector: { text: "Continue" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "relen", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(2);
    expect(verdictsIn(finished.summary).size).toBe(0);
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("drops the verdict when an inserted twin takes the warned step's number", async () => {
    // The same blindness reversed: number 1 holds an inserted copy, never probed.
    await startRecording("grown");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("grown", { condition: "visible", selector: { text: "Continue" } });

    const file = path.join(tmpDir, ".argent", "e2e", "grown.yaml");
    const parsed = parseFlow(await fs.readFile(file, "utf8"));
    parsed.steps = [parsed.steps[0], parsed.steps[0]];
    await fs.writeFile(file, serializeFlow(parsed), "utf8");

    serveTree(iosRunnerTree([iosLabel("Continue")]));
    await recordWait("grown", { condition: "visible", selector: { text: "Continue" } });

    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "grown", project_root: tmpDir }
    );

    expect(finished.summary).toHaveLength(3);
    expect(verdictsIn(finished.summary).size).toBe(0);
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  it("records the next step when a hand edit made an earlier one unserializable", async () => {
    // The anchor check renders both views of the prefix, and a cyclic YAML alias
    // has no rendering. Throwing fails an append that already ran.
    await startRecording("cyclic");
    serveTree(iosRunnerTree([iosLabel("Proceed")]));
    await recordWait("cyclic", { condition: "visible", selector: { text: "Continue" } });

    // Alias the step's own `args` map back into itself: it cannot be stringified.
    const file = path.join(tmpDir, ".argent", "e2e", "cyclic.yaml");
    await fs.writeFile(
      file,
      [
        "steps:",
        "  - tool: await-ui-element",
        "    args: &cyc",
        `      udid: ${IOS}`,
        "      condition: visible",
        "      selector:",
        "        text: Continue",
        "      self: *cyc",
        "executionPrerequisite: on the form",
        "",
      ].join("\n"),
      "utf8"
    );

    const echo = await flowInsertEchoTool.execute(
      {},
      { name: "cyclic", project_root: tmpDir, message: "form submitted" }
    );

    expect(echo.stepCount).toBe(2);
    expect((await recordedSteps("cyclic")).map((s) => s.kind)).toEqual(["tool", "echo"]);

    // The edited step cannot be vouched for, so its verdict goes.
    const finished = await flowFinishRecordingTool.execute(
      {},
      { name: "cyclic", project_root: tmpDir }
    );
    expect(verdictsIn(finished.summary).size).toBe(0);
    expect(finished.message).toContain(
      "1 warning raised during this recording is NOT in `summary`"
    );
  });

  // ── Cancellation ─────────────────────────────────────────────────────────

  it("keeps the step when the run is cancelled during the re-probe", async () => {
    // The mock ignores the signal, so the abort lands AFTER the recorded tool ran.
    await startRecording("cancel");
    const controller = new AbortController();
    controller.abort();

    const result = await recordWait(
      "cancel",
      { condition: "visible", selector: { text: "Continue" } },
      { signal: controller.signal }
    );

    const warning = warningOf(result, "cancel");
    expect(warning).toContain("re-probe against the tree the RUNNER reads was cancelled");
    // Nothing was compared, so the verdict is unknown — not a divergence.
    expect(warning).toContain("UNKNOWN, not known-bad");
    expect(warning).not.toContain("does NOT hold");
    expect(await recordedSteps("cancel")).toHaveLength(1);
    // ZERO reads. The signal must reach the POLL LOOP, not just the wait for it.
    expect(fetchCount).toBe(0);
  });

  it("aborts mid-probe in band rather than as a tool failure", async () => {
    // The abort arrives while the probe polls. A throw there loses the step.
    const controller = new AbortController();
    fetchRunnerTree = async () => {
      controller.abort();
      throw new Error("cancelled mid-read");
    };
    await startRecording("cancelmid");

    const result = await recordWait(
      "cancelmid",
      { condition: "visible", selector: { text: "Continue" } },
      { signal: controller.signal }
    );

    expect(warningOf(result, "cancelmid")).toContain("was cancelled before it answered");
    expect(await recordedSteps("cancelmid")).toHaveLength(1);
  });

  // The wait tool itself accepts a remote sim: it polls the same AX tree through
  // describeIos, which the ax-service blueprint routes over the sim-remote
  // tunnel. The re-probe reaches the recorder's table too — the flow tools
  // declare no capability at all, so nothing gates a remote udid out — and
  // FLOW_TREE_SOURCES answers for one with its own `ios-remote` arm onto the
  // iOS accessibility tree. This file stubs that fetch, so the determinate
  // verdict the arm buys is pinned in flow-remote-tree.test.ts, which reads the
  // real table.
  it("is reachable on ios-remote: await-ui-element accepts the device", () => {
    const tool = createAwaitUiElementTool(registryWhereWaitSucceeds());
    expect(tool.capability?.appleRemote).toEqual({ simulator: true });
    expect(() =>
      assertSupported("await-ui-element", tool.capability, resolveDevice(`remote:${IOS}`))
    ).not.toThrow();
  });
});

// `await-network-request` reads the capture layers, not a UI tree, and has no
// `await:` form to convert to, so an unmet one is never re-probed.
describe("a recorded network wait", () => {
  it("keeps an unmet await-network-request as a wait step, with the wait warning and no re-probe", async () => {
    const args = { bundleId: "com.acme.app", method: "POST", url: "/v1/auth/login" };
    const registry = {
      invokeTool: vi.fn(async (id: string) => {
        if (id === "await-network-request") {
          return { success: false, elapsed: 10_000, cause: "unmet", note: "No request matched." };
        }
        throw new ToolNotFoundError(id);
      }),
      getTool: vi.fn(() => undefined),
    } as unknown as Registry;
    await startRecording("netunmet");

    const result = await createFlowAddStepTool(registry).execute(
      {},
      {
        name: "netunmet",
        project_root: tmpDir,
        command: "await-network-request",
        args: JSON.stringify({ udid: IOS, ...args }),
      }
    );

    const warning = warningOf(result, "netunmet");
    expect(warning).toContain("the wait never held");
    expect(warning).toContain("at replay an unmet wait FAILS the step");
    expect(warning).not.toMatch(/re-probe|UI tree/);
    expect(fetchCount).toBe(0);
    expect(await recordedSteps("netunmet")).toEqual([
      { kind: "tool", name: "await-network-request", args, delayMs: undefined },
    ]);
  });
});

describe("a recorded absent network wait", () => {
  it("says the forbidden request was sent, not that the matcher missed", async () => {
    const args = { bundleId: "com.acme.app", url: "/analytics", absent: true };
    const registry = {
      invokeTool: vi.fn(async () => ({
        success: false,
        elapsed: 120,
        cause: "unmet",
        match: { id: "ios-t1-3", layer: "ios-native", method: "GET", url: "/analytics" },
        note: "A request that must not be sent was captured.",
      })),
      getTool: vi.fn(() => undefined),
    } as unknown as Registry;
    await startRecording("netabsent");

    const result = await createFlowAddStepTool(registry).execute(
      {},
      {
        name: "netabsent",
        project_root: tmpDir,
        command: "await-network-request",
        args: JSON.stringify({ udid: IOS, ...args }),
      }
    );

    const warning = warningOf(result, "netabsent");
    expect(warning).toContain("a request that this `absent` wait forbids was sent");
    expect(warning).not.toContain("record the action that sends the request");
    expect(await recordedSteps("netabsent")).toEqual([
      { kind: "tool", name: "await-network-request", args, delayMs: undefined },
    ]);
  });
});

describe("a flow-directive name points at the tool that records it", () => {
  beforeEach(async () => {
    await flowStartRecordingTool.execute(
      {},
      { name: "hints", project_root: tmpDir, executionPrerequisite: "anywhere" }
    );
  });

  const hint = async (command: string) => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    return tool.execute({}, { name: "hints", project_root: tmpDir, command });
  };

  it("answers EVERY directive the parser accepts, or lists it as deliberately unanswered", async () => {
    const unanswered = STEP_DIRECTIVE_KEYS.filter((key) => directiveCommandHint(key) === undefined);
    expect([...unanswered].sort()).toEqual([...UNHINTED_DIRECTIVE_KEYS].sort());
  });

  it("names no tool for the directives that have none, and says what to do instead", async () => {
    const cases: [string, string][] = [
      ["wait", "a fixed sleep is not a readiness signal"],
      ["long-press", "there is no gesture-long-press"],
      ["scroll-to", "it SEARCHES"],
      ["snapshot", "compares the screen against a stored baseline"],
      ["when", "it GUARDS the steps nested under it"],
    ];
    for (const [command, why] of cases) {
      const result = await hint(command);
      expect(result.message, command).toContain("is an e2e test directive, not a tool");
      expect(result.message, command).toContain("records one");
      expect(result.message, command).toContain(why);
      expect(result.message, command).not.toContain("Record it by calling");
      expect(result.message, command).toContain("no step was recorded");
      expect(result.stepCount, command).toBe(0);
    }
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("sends `script` to flow-add-script, not to a hand-written step", async () => {
    // The other half of the same contract as the nested-recorder refusal above:
    // one of the two names is the call to make, the other refuses the nesting.
    const result = await hint("script");
    expect(result.message).toContain('"script" is an e2e test directive');
    expect(result.message).toContain("Call `e2e-add-script` directly");
    expect(result.message).not.toContain("Add the `script:` step by hand");
    expect(result.stepCount).toBe(0);
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("names gesture-pinch for `pinch`, stored raw", async () => {
    const result = await hint("pinch");
    expect(result.message).toContain("gesture-pinch");
    expect(result.message).toContain("stored as a raw `tool: gesture-pinch` step");
    expect(result.stepCount).toBe(0);
  });

  it("names flow-add-echo for `echo`", async () => {
    const result = await hint("echo");
    expect(result.message).toContain("e2e-add-echo");
    expect(result.message).toContain("no step was recorded");
  });

  it("names restart-app for `launch`", async () => {
    expect((await hint("launch")).message).toContain("restart-app");
  });

  it("refuses a recorder tool as `command` instead of nesting it", async () => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    for (const command of [
      "flow-add-echo",
      "flow-add-script",
      "flow-add-step",
      "flow-start-recording",
      "flow-finish-recording",
    ]) {
      const result = await tool.execute(
        {},
        { name: "hints", project_root: tmpDir, command, args: "{}" }
      );
      expect(result.message, command).toContain("no step was recorded");
      expect(result.stepCount, command).toBe(0);
    }
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("gives each refused recorder tool ITS OWN reason", async () => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    const reasons: [string, string[], string[]][] = [
      [
        "flow-add-echo",
        ["must be called DIRECTLY", "fails on every replay"],
        ["truncates", "ends the recording"],
      ],
      [
        "flow-add-script",
        ["records its own step", "Call it directly", "not through e2e-add-step"],
        ["truncates", "ends the recording"],
      ],
      ["flow-add-step", ["cannot record itself"], ["truncates", "ends the recording"]],
      [
        "flow-start-recording",
        ["truncates the e2e test it names", "erase"],
        ["ends the recording"],
      ],
      [
        "flow-finish-recording",
        ["ends the recording", "cannot also be a step in it"],
        ["truncates"],
      ],
    ];
    for (const [command, present, absent] of reasons) {
      const result = await tool.execute(
        {},
        { name: "hints", project_root: tmpDir, command, args: "{}" }
      );
      for (const fragment of present) {
        expect(result.message, `${command} should say "${fragment}"`).toContain(fragment);
      }
      for (const fragment of absent) {
        expect(result.message, `${command} should not say "${fragment}"`).not.toContain(fragment);
      }
    }
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("refuses a recorder tool BEFORE parsing `args`, so malformed `args` cannot pre-empt the guidance", async () => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    const result = await tool.execute(
      {},
      { name: "hints", project_root: tmpDir, command: "flow-add-echo", args: "{not valid json" }
    );
    expect(result.message).toContain("must be called DIRECTLY");
    expect(result.message).toContain("no step was recorded");
    expect(result.stepCount).toBe(0);
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("still answers a directive name when `args` is malformed", async () => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    for (const command of ["echo", "wait", "tap", "run"]) {
      const result = await tool.execute(
        {},
        { name: "hints", project_root: tmpDir, command, args: "{not json" }
      );
      expect(result.message, command).toContain("is an e2e test directive");
      expect(result.message, command).toContain("no step was recorded");
      expect(result.stepCount, command).toBe(0);
    }
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("lets a REGISTERED command's malformed `args` fail as the syntax error it is", async () => {
    const registryWhereTapIsRegistered = {
      invokeTool: vi.fn(async () => ({ ok: true })),
      getTool: vi.fn((id: string) => (id === "tap" ? ({ id } as never) : undefined)),
    } as unknown as Registry;
    const tool = createFlowAddStepTool(registryWhereTapIsRegistered);
    await expect(
      tool.execute({}, { name: "hints", project_root: tmpDir, command: "tap", args: "{not json" })
    ).rejects.toThrow(SyntaxError);
    expect(await recordedSteps("hints")).toEqual([]);
  });

  it("reports the step count as the hand-edited file now stands, not the stale snapshot", async () => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    const flowPath = path.join(tmpDir, ".argent", "e2e", "hints.yaml");

    await tool.execute(
      {},
      {
        name: "hints",
        project_root: tmpDir,
        command: "gesture-tap",
        args: JSON.stringify({ udid: IOS, x: 0.5, y: 0.5 }),
      }
    );
    expect(await recordedSteps("hints")).toHaveLength(1);

    await fs.writeFile(flowPath, "steps:\n  - echo: one\n  - echo: two\n  - echo: three\n", "utf8");

    const result = await tool.execute(
      {},
      { name: "hints", project_root: tmpDir, command: "echo", args: "{}" }
    );

    expect(result.message).toContain("e2e-add-echo");
    expect(result.message).not.toContain("could not be read");
    expect(result.stepCount).toBe(3); // the file, not the snapshot's 1
  });

  it("qualifies the step count when the persisted flow can no longer be read", async () => {
    const tool = createFlowAddStepTool(registryWhereWaitSucceeds());
    await fs.writeFile(
      path.join(tmpDir, ".argent", "e2e", "hints.yaml"),
      "steps:\n  - [unclosed",
      "utf8"
    );

    const result = await tool.execute(
      {},
      { name: "hints", project_root: tmpDir, command: "echo", args: "{}" }
    );

    expect(result.message).toContain("e2e-add-echo");
    expect(result.message).toContain("The persisted e2e test could not be read and parsed");
    expect(result.message).toContain("last valid in-memory snapshot");
    expect(result.stepCount).toBe(0);
  });

  it("does not claim a rewrite for the commands the recorder stores raw", async () => {
    for (const command of ["type", "await", "assert"]) {
      const result = await hint(command);
      expect(result.message, command).toContain("stored as a raw");
      expect(result.message, command).toContain("polish pass");
    }
    expect((await hint("launch")).message).toContain("rewrites it into the `launch:` step");
  });

  it("names the TOOL that records each directive the recorder stores raw", async () => {
    const named: [string, string][] = [
      ["type", "keyboard"],
      ["await", "await-ui-element"],
      ["assert", "await-ui-element"],
    ];
    for (const [command, tool] of named) {
      const message = (await hint(command)).message;
      expect(message, command).toContain(`Record it by calling \`${tool}\` through e2e-add-step`);
      expect(message, command).toContain(`stored as a raw \`tool: ${tool}\` step`);
    }
    expect((await hint("type")).message).not.toContain("await-ui-element");
    for (const command of ["await", "assert"]) {
      expect((await hint(command)).message, command).not.toContain("`keyboard`");
    }
  });

  it("qualifies a rewrite hint with the delayMs opt-out", async () => {
    const tap = (await hint("tap")).message;
    expect(tap).toContain("rewrites it into the `tap:` step");
    expect(tap).toContain("delayMs");
    expect(tap).toContain("raw `tool: gesture-tap`");
  });

  it("names flow-execute for `run`, with the sibling-flow rewrite condition", async () => {
    const msg = (await hint("run")).message;
    expect(msg).toContain("e2e-execute");
    expect(msg).toContain("rewrites it into the `run:` step");
    expect(msg).toContain("sibling e2e test");
    expect(msg).toContain("delayMs");
    expect(msg).toContain("in this recording's folder, on the computer that has the project");
    expect(msg).toContain("refused outright and records nothing");
  });

  it("lets a genuine tool failure report itself", async () => {
    await expect(hint("screenshot")).rejects.toThrow(/not found/i);
  });

  it("does not rewrite a REGISTERED tool's own 'not found' failure into a directive hint", async () => {
    const registryWhereTapRanAndFailed = {
      invokeTool: vi.fn(async () => {
        throw new ToolExecutionError("tap", "element not found");
      }),
      getTool: vi.fn(() => undefined),
    } as unknown as Registry;
    const tool = createFlowAddStepTool(registryWhereTapRanAndFailed);
    await expect(
      tool.execute({}, { name: "hints", project_root: tmpDir, command: "tap", args: "{}" })
    ).rejects.toThrow(/element not found/);
  });

  it("treats a prototype-member command name as a plain not-found, not a table hit", async () => {
    for (const command of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      await expect(hint(command), command).rejects.toThrow(/not found/i);
    }
    expect(await recordedSteps("hints")).toEqual([]);
  });
});

describe("a recorded wait re-probed on a cut runner tree", () => {
  const cutTree = () => {
    fetchRunnerTree = async () => ({
      tree: iosRunnerTree([iosLabel("Continue")]),
      source: "ax-service",
      screen: { width: 402, height: 874 },
      truncated: true,
    });
  };
  const absence = (sel: string) =>
    `The UI tree was cut at a size limit, and no element shown before the cut matched ${sel}. An ` +
    "element past the cut is not in the tree, so this result does not prove that the element " +
    "is absent.";

  it("passes on it, and says the pass is not proof", async () => {
    cutTree();
    await startRecording("cuthidden");
    const result = await recordWait("cuthidden", {
      condition: "hidden",
      selector: { text: "Spinner" },
    });
    const warning = warningOf(result, "cuthidden");
    expect(warning).toContain(absence('text="Spinner"'));
    expect(warning).toContain("the tree the RUNNER reads was cut at a size limit");
    expect(await recordedSteps("cuthidden")).toHaveLength(1);
  });

  it("misses on it, and calls the conversion unknown, not known-bad", async () => {
    cutTree();
    await startRecording("cutvisible");
    const result = await recordWait("cutvisible", {
      condition: "visible",
      selector: { text: "Checkout" },
    });
    const warning = warningOf(result, "cutvisible");
    expect(warning).toContain(absence('text="Checkout"'));
    expect(warning).toContain("UNKNOWN, not known-bad");
    expect(warning).not.toContain("does NOT hold");
    expect(warning).not.toContain("retarget the DIRECTIVE");
    expect(await recordedSteps("cutvisible")).toHaveLength(1);
  });
});
