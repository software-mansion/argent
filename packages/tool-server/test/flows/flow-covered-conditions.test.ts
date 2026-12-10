import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode } from "../../src/tools/describe/contract";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

// `coveredBy` through the real runner and the real Chromium tree adapter: the
// page walk is the only seam. A covered element is in the tree, but the
// conditions do not count it as shown.
useAutoAdvancingClock();

const FULL = { x: 0, y: 0, width: 1, height: 1 };
const COVER = 'dialog "Discard changes?"';

function el(partial: Partial<DescribeNode>): DescribeNode {
  return { role: "div", frame: FULL, children: [], ...partial } as DescribeNode;
}

function page(...children: DescribeNode[]): DescribeNode {
  return el({ role: "html", children });
}

const save = (extra: Partial<DescribeNode> = {}) =>
  el({
    role: "button",
    clickable: true,
    label: "Save",
    frame: { x: 0.1, y: 0.4, width: 0.3, height: 0.05 },
    ...extra,
  });

const indent = (yaml: string) =>
  yaml
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");

async function run(tree: DescribeNode, port: number, yaml: string): Promise<FlowRunResult> {
  const registry = {
    resolveService: async () => ({
      refreshViewport: async () => ({ width: 1000, height: 1000 }),
      getViewport: () => ({ width: 1000, height: 1000 }),
      cdp: { send: async () => ({ result: { value: JSON.stringify({ tree }) } }) },
    }),
    invokeTool: async (id: string) => (id === "list-devices" ? { devices: [] } : { ok: true }),
    getTool: () => ({ inputSchema: { properties: { udid: {} } } }),
  } as unknown as Registry;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-covered-"));
  try {
    const dir = path.join(root, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "flow.yaml"), `version: 3\nsteps:\n${indent(yaml)}`, "utf8");
    const r = await createRunFlowTool(registry).execute(
      {},
      { name: "flow", project_root: root, device: `chromium-cdp-${port}` },
      {} as never
    );
    if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
    return r;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const VISIBLE_MISS = `element(s) matched text="Save" but none was visible: it is covered by ${COVER}`;

describe("an e2e condition on an element another element covers at its center", () => {
  it("passes exists and hidden, and fails visible with the cover's name", async () => {
    const r = await run(
      page(save({ coveredBy: COVER })),
      9501,
      [
        "- assert: { exists: { text: Save } }",
        "- assert: { hidden: { text: Save } }",
        "- assert: { visible: { text: Save } }",
      ].join("\n")
    );
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "pass", "fail"]);
    expect(r.steps[2]!.reason).toBe(VISIBLE_MISS);
  });

  it("times out an await for visible with the same reason", async () => {
    const r = await run(
      page(save({ coveredBy: COVER })),
      9503,
      "- await: { visible: { text: Save }, timeout: 1000 }"
    );
    expect(r.steps[0]!.status).toBe("fail");
    expect(r.steps[0]!.reason).toContain(VISIBLE_MISS);
  });

  it("skips a when: guard for visible", async () => {
    const r = await run(
      page(save({ coveredBy: COVER })),
      9505,
      [
        "- when: { visible: { text: Save } }",
        "  steps:",
        "    - assert: { exists: { text: Save } }",
      ].join("\n")
    );
    expect(r.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["when:skip", "assert:skip"]);
  });

  it("passes visible on a free match beside a covered one, and a text check reads the free one", async () => {
    const free = el({
      role: "button",
      clickable: true,
      label: "Save",
      value: "Save draft",
      frame: { x: 0.1, y: 0.8, width: 0.3, height: 0.05 },
    });
    const r = await run(
      page(save({ coveredBy: COVER, value: "Save all" }), free),
      9507,
      [
        "- assert: { visible: { text: Save } }",
        "- assert: { text: { in: { text: Save }, contains: draft } }",
        "- assert: { hidden: { text: Save } }",
      ].join("\n")
    );
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "pass", "fail"]);
  });

  it("keeps today's results for the same page with no cover", async () => {
    const r = await run(
      page(save()),
      9509,
      ["- assert: { visible: { text: Save } }", "- assert: { hidden: { text: Save } }"].join("\n")
    );
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "fail"]);
  });
});
