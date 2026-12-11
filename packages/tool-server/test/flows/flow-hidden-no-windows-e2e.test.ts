import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { AXServiceApi, AXTreeResponse } from "../../src/blueprints/ax-service";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow } from "../../src/tools/flows/flow-utils";
import { withConnectedLibrary } from "../helpers/connected-library";

// A `hidden` assert must not pass against a tree that could not be read. An
// unreadable read adapts to an empty tree, the element was never seen, so the
// poll loop would trust it and find the selector absent: a false green. The
// runner goes through the REAL fetchFlowTree -> queryIosSimulatorFlowTree; the
// ax-service is the only seam.

const DEVICE = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape
const APP = "com.example.app";
let tmpDir: string;

/** The app root and nothing under it: an app that exposes no accessible elements. */
const EMPTY_TREE: AXTreeResponse = {
  alertVisible: false,
  screenFrame: { width: 402, height: 874 },
  nodes: [{ index: 0, label: "App", bundleId: APP }],
  truncated: false,
  foregroundApp: APP,
  interfaceOrientation: "portrait",
  treeVersion: 3,
};

// The registry's tool surface is inert: the flow has no launch or tool steps.
function mockRegistry(ax: Pick<AXServiceApi, "degraded" | "tree">): Registry {
  return withConnectedLibrary({
    resolveService: async () => ax,
    invokeTool: async () => ({ ok: true }),
    getTool: () => undefined,
  } as unknown as Registry);
}

async function runHiddenAssert(
  ax: Pick<AXServiceApi, "degraded" | "tree">,
  condition: "hidden" | "visible" = "hidden"
): Promise<FlowRunResult> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "hidden.yaml"),
    serializeFlow({
      executionPrerequisite: "",
      steps: [{ kind: "assert", condition, selector: { identifier: "General" } }],
    }),
    "utf8"
  );
  const r = await createRunFlowTool(mockRegistry(ax)).execute(
    {},
    { name: "hidden", project_root: tmpDir, device: DEVICE }
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-hidden-unread-"));
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("hidden assert against an unreadable tree (end-to-end)", () => {
  it.each([
    {
      name: "an empty tree",
      ax: { degraded: false, tree: async () => EMPTY_TREE },
      reason:
        /accessibility tree of .* is empty: the foreground app \(com\.example\.app\) exposes no accessible elements/,
    },
    {
      name: "an empty tree on a simulator without the pre-boot accessibility settings",
      ax: { degraded: true, tree: async () => EMPTY_TREE },
      reason:
        /accessibility tree of .* is empty: argent could not verify the simulator's pre-boot accessibility settings/,
    },
    {
      name: "a read that fails",
      ax: {
        degraded: false,
        tree: async (): Promise<AXTreeResponse> => {
          throw new Error("socket closed");
        },
      },
      reason: /accessibility tree of .* could not be read: socket closed/,
    },
  ])("fails with the tree-source reason on $name", async ({ ax, reason }) => {
    const result = await runHiddenAssert(ax);

    expect(result.ok).toBe(false);
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["assert:fail"]);
    expect(result.steps[0].reason).toMatch(/could not read the UI tree/);
    expect(result.steps[0].reason).toMatch(reason);
  });
});

// A walk the ax-service cut short (node, depth or time cap) still finds what it
// read, so a large screen stays usable. The cut never changes a result: an
// absence on it passes, and says that it proves nothing.
describe("assert against a cut-short tree (end-to-end)", () => {
  const cutShort = (withGeneral: boolean): Pick<AXServiceApi, "degraded" | "tree"> => ({
    degraded: false,
    tree: async () => ({
      ...EMPTY_TREE,
      truncated: true,
      nodes: [
        ...EMPTY_TREE.nodes,
        {
          index: 1,
          parentIndex: 0,
          label: withGeneral ? "General" : "Other",
          identifier: withGeneral ? "General" : "Other",
          traits: ["button"],
          frame: { x: 0, y: 0.5, width: 1, height: 0.1 },
        },
      ],
    }),
  });

  it("passes visible on an element the walk read", async () => {
    const result = await runHiddenAssert(cutShort(true), "visible");
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["assert:pass"]);
  });

  it("passes hidden on an element the walk did not reach, with the absence warning", async () => {
    const result = await runHiddenAssert(cutShort(false));
    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["assert:pass"]);
    expect(result.steps[0].warning).toBe(
      'The UI tree was cut at a size limit, and no element shown before the cut matched id="General". ' +
        "An element past the cut is not in the tree, so this result does not prove that the " +
        "element is absent."
    );
  });

  it("fails visible on an element the walk did not reach, naming the cut", async () => {
    const result = await runHiddenAssert(cutShort(false), "visible");
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["assert:fail"]);
    expect(result.steps[0].reason).toBe(
      'no element matched selector id="General": the UI tree was cut at a size limit, and an ' +
        "element past the cut is not in the tree. Reduce what the screen shows before this step " +
        "(for example, close a long list or web page)."
    );
    expect(result.steps[0].warning).toBeUndefined();
  });

  it("gives a hidden that the walk disproves no warning", async () => {
    const result = await runHiddenAssert(cutShort(true));
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["assert:fail"]);
    expect(result.steps[0].warning).toBeUndefined();
  });
});
