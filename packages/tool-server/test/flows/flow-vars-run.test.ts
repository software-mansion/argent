import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// Flows resolve selectors against the flow tree; serve it directly.
let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "native-devtools",
  })),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

/**
 * `{{var:NAME}}` through a real run: the file's `vars:`, a fragment's, the
 * run's own, and a var that holds a `{{secret:NAME}}` placeholder.
 */

useAutoAdvancingClock();
vi.setConfig({ testTimeout: 30_000 });

const DEVICE = "00000000-0000-0000-0000-0000000000ab";
const SHOT = { id: "shot-1", kind: "screenshot", hostPath: "/tmp/shot-1.png" };
let root: string;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

const invokeTool = vi.fn(async (id: string, _args?: unknown): Promise<unknown> => {
  if (id === "list-devices") return { devices: [] };
  if (id === "screenshot") return { image: SHOT };
  return { ok: true };
});
const registry = {
  invokeTool,
  getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
} as unknown as Registry;

function calls(id: string): Array<Record<string, unknown>> {
  return invokeTool.mock.calls
    .filter(([called]) => called === id)
    .map(([, args]) => args as Record<string, unknown>);
}

/** The text each keyboard call typed; a `type` step also sends keys of its own. */
function typed(): unknown[] {
  return calls("keyboard")
    .map((args) => args.text)
    .filter((text) => text !== undefined);
}

async function write(relative: string, contents: string): Promise<void> {
  const file = path.join(root, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Version 2: on an iOS simulator an older file runs on the version 1 runner.
  await fs.writeFile(file, `version: 2\n${contents}`, "utf8");
}

async function run(name: string, params: Record<string, unknown> = {}): Promise<FlowRunResult> {
  const result = await createRunFlowTool(registry).execute({}, {
    project_root: root,
    name,
    device: DEVICE,
    ...params,
  } as never);
  if (!("steps" in result)) throw new Error(`expected a run result, got: ${result.notice}`);
  return result;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-vars-run-"));
  invokeTool.mockClear();
  currentTree = () =>
    n({
      role: "AXWindow",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        n({
          role: "AXTextField",
          label: "User",
          frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
        }),
        n({ role: "AXButton", label: "Go", frame: { x: 0.4, y: 0.8, width: 0.2, height: 0.1 } }),
      ],
    });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("a var in a step", () => {
  it("fills typed text, a selector and a tool argument, the run's value over the file's", async () => {
    await write(
      ".argent/e2e/fill.yaml",
      [
        "vars: { USER: alice, BUTTON: Go }",
        "steps:",
        '  - type: { into: { text: User }, text: "{{var:USER}}" }',
        '  - tap: { text: "{{var:BUTTON}}" }',
        "  - tool: probe-tool",
        '    args: { n: "{{var:COUNT ?? 3}}", s: "hi {{var:USER}}", q: \'{{var:COUNT ?? "3"}}\' }',
        "",
      ].join("\n")
    );

    const result = await run("fill", { vars: { USER: "bob" } });

    expect(result.ok).toBe(true);
    expect(typed()).toEqual(["bob"]);
    // The tap landed on the button the var named, at its centre.
    const tap = calls("gesture-tap").at(-1)!;
    expect(tap.x).toBeCloseTo(0.5);
    expect(tap.y).toBeCloseTo(0.85);
    expect(calls("probe-tool")).toEqual([expect.objectContaining({ n: 3, s: "hi bob", q: "3" })]);
  });

  it("refuses the run before step 1 when a step references a var nobody sets", async () => {
    await write(
      ".argent/e2e/unset.yaml",
      'steps:\n  - tool: probe-tool\n    args: { v: first }\n  - when: { platform: ios }\n    steps:\n      - type: { into: { text: User }, text: "{{var:MISSING}}" }\n'
    );

    await expect(run("unset")).rejects.toThrow(
      /Step 2\.1 \(`type`\): `type\.text` takes \{\{var:MISSING\}\}, but the run sets no vars/
    );
    expect(calls("probe-tool")).toEqual([]);
  });

  it("fails a run: step whose fragment references a var nobody sets, before its steps", async () => {
    await write(
      ".argent/e2e/frag.yaml",
      'steps:\n  - tool: probe-tool\n    args: { v: "{{var:ONLY_HERE}}" }\n'
    );
    await write(".argent/e2e/caller.yaml", "vars: { OTHER: x }\nsteps:\n  - run: frag.yaml\n");

    const result = await run("caller");

    expect(result.ok).toBe(false);
    expect(result.steps[0]).toMatchObject({ kind: "run", status: "error" });
    expect(result.steps[0]!.reason).toContain(
      'Fragment "frag.yaml" step 1 (`tool`): `args.v` takes {{var:ONLY_HERE}}, but the run sets no var ONLY_HERE (vars: OTHER)'
    );
    expect(calls("probe-tool")).toEqual([]);
  });

  it("gives a fragment's vars only to names its callers did not set, and only inside it", async () => {
    await write(
      ".argent/e2e/frag.yaml",
      'vars: { A: fragment, B: fragment }\nsteps:\n  - tool: probe-tool\n    args: { v: "{{var:A}}-{{var:B}}" }\n'
    );
    await write(
      ".argent/e2e/caller.yaml",
      'vars: { A: caller }\nsteps:\n  - run: frag.yaml\n  - tool: probe-tool\n    args: { v: "{{var:B ?? none}}" }\n'
    );

    const result = await run("caller");

    expect(result.ok).toBe(true);
    expect(calls("probe-tool").map((args) => args.v)).toEqual(["caller-fragment", "none"]);
  });
});

describe("a var that holds a secret", () => {
  const SECRET_VARS = 'vars: { PASSWORD: "{{secret:APP_PASSWORD}}" }';

  it("is typed as the placeholder, and turns off the screenshot of a later failure", async () => {
    await write(
      ".argent/e2e/login.yaml",
      [
        SECRET_VARS,
        "steps:",
        '  - type: { into: { text: User }, text: "{{var:PASSWORD}}" }',
        "  - assert: { visible: Welcome }",
        "",
      ].join("\n")
    );

    const result = await run("login");

    // The keyboard tool resolves the placeholder, as it does one the step spells.
    expect(typed()).toEqual(["{{secret:APP_PASSWORD}}"]);
    expect(result.steps[1]).toMatchObject({ kind: "assert", status: "fail" });
    expect(calls("screenshot")).toEqual([]);
    expect(result.steps[1]!.artifacts).toBeUndefined();
  });

  it("is refused where it would be compared as text, in a selector or a check", async () => {
    await write(
      ".argent/e2e/check.yaml",
      `${SECRET_VARS}\nsteps:\n  - assert: { text: { in: { text: User }, equals: "{{var:PASSWORD}}" } }\n`
    );

    const result = await run("check");

    expect(result.steps[0]).toMatchObject({ kind: "assert", status: "error" });
    expect(result.steps[0]!.reason).toContain(
      "`assert.text.equals` takes {{var:PASSWORD}}, whose value is a {{secret:...}} placeholder"
    );
  });

  it("is refused in an await selector", async () => {
    await write(
      ".argent/e2e/wait.yaml",
      `${SECRET_VARS}\nsteps:\n  - await: { visible: { id: "{{var:PASSWORD}}" } }\n`
    );

    const result = await run("wait");

    expect(result.steps[0]).toMatchObject({ kind: "await", status: "error" });
    expect(result.steps[0]!.reason).toContain("`await.visible.id` takes {{var:PASSWORD}}");
  });
});
