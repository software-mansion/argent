import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// `text: { equals: … }` selects by the whole text, where a plain `text` is a
// substring that a longer text ("Following", "Sam Tester Edited") also passes.
let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
  })),
}));

import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import {
  __resetRecordingsForTesting,
  describeSelector,
  parseFlow,
  serializeFlow,
} from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const DEVICE = "emulator-5554";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;
let taps: Array<{ x: number; y: number }>;

function n(partial: Partial<DescribeNode>): DescribeNode {
  return {
    role: "TextView",
    children: [],
    frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
    ...partial,
  };
}

function serve(children: DescribeNode[]): void {
  currentTree = () => n({ role: "Screen", frame: FULL, children: structuredClone(children) });
}

const FOLLOWING = n({
  role: "Button",
  label: "Following",
  frame: { x: 0.1, y: 0.3, width: 0.3, height: 0.05 },
});
const FOLLOW = n({
  role: "Button",
  label: "Follow",
  frame: { x: 0.5, y: 0.5, width: 0.2, height: 0.1 },
});

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "gesture-tap") {
        taps.push({ x: args.x as number, y: args.y as number });
        return { tapped: true };
      }
      if (id === "list-devices" || id === "screenshot") return {};
      throw new Error(`Tool "${id}" not found`);
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    resolveService: vi.fn(async () => ({ isReady: () => true })),
  } as unknown as Registry;
}

function filePath(name: string): string {
  return path.join(tmpDir, ".argent", "e2e", `${name}.yaml`);
}

async function startRecording(vars?: Record<string, string>): Promise<void> {
  await flowStartRecordingTool.execute(
    {},
    {
      udid: DEVICE,
      name: "rec",
      project_root: tmpDir,
      executionPrerequisite: "on the profile",
      ...(vars ? { vars } : {}),
    }
  );
}

async function addStep(step: string, when?: string) {
  return createFlowAddStepTool(registry()).execute(
    {},
    { name: "rec", project_root: tmpDir, udid: DEVICE, step, ...(when ? { when } : {}) }
  );
}

async function replay(yaml: string) {
  await fs.mkdir(path.dirname(filePath("replay")), { recursive: true });
  await fs.writeFile(filePath("replay"), yaml);
  const result = await createRunFlowTool(registry()).execute(
    {},
    { name: "replay", project_root: tmpDir, device: DEVICE }
  );
  if (!("steps" in result)) throw new Error(result.notice);
  return result;
}

function file(steps: string, head = "version: 3\n"): string {
  return `${head}steps:\n${steps}`;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-text-equals-"));
  taps = [];
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("text: { equals } selector: parse and write", () => {
  it("round-trips through every selector slot as text: { equals }", () => {
    const yaml = file(
      [
        "  - tap: { text: { equals: Follow } }",
        "  - assert: { visible: { text: { equals: Follow }, role: Button } }",
        "  - assert: { hidden: { text: { equals: Follow } } }",
        "  - await: { exists: { text: { equals: Follow } } }",
        "  - assert: { text: { in: { text: { equals: Name } }, equals: Sam } }",
        "  - tap: { id: x, within: { text: { equals: Card } } }",
        "  - tap: { id: x, has: { text: { equals: Row } } }",
        "  - tap: { role: Switch, after: { text: { equals: Wi-Fi } } }",
        "  - tap: { role: Switch, next: { text: { equals: Wi-Fi } } }",
        "  - when: { visible: { text: { equals: Allow } } }",
        "    steps:",
        "      - tap: { text: { equals: Allow } }",
      ].join("\n") + "\n"
    );
    const flow = parseFlow(yaml);
    expect(flow.steps[0]).toEqual({ kind: "tap", selector: { textEquals: "Follow" } });
    expect(flow.steps[1]).toMatchObject({ selector: { textEquals: "Follow", role: "Button" } });
    const written = serializeFlow(flow);
    expect(written.match(/equals: /g)).toHaveLength(12);
    expect(written).not.toMatch(/textEquals/);
    expect(parseFlow(written)).toEqual(flow);
  });

  it("refuses an empty or invisible value, a second matcher key, and `any: true`", () => {
    const refusal = (selector: string) => () =>
      parseFlow(file(`  - assert: { visible: ${selector} }\n`));
    expect(refusal("{ text: { equals: '' } }")).toThrow(/non-empty `equals`/);
    expect(refusal("{ text: { equals: '​' } }")).toThrow(
      /text\.equals: text must contain at least one visible character/
    );
    expect(refusal("{ text: { equals: Follow, matches: Fol } }")).toThrow(
      /a text matcher takes exactly one key/
    );
    expect(refusal("{ any: true, text: { equals: Follow }, within: { id: card } }")).toThrow(
      /`any: true` already matches every element/
    );
  });

  it("needs version 3, so the runner of older files never meets it", () => {
    expect(() =>
      parseFlow(file("  - tap: { text: { equals: Follow } }\n", "version: 2\n"))
    ).toThrow(/a selector's `text.equals` needs `version: 3`/);
  });

  it("takes a var, which the regex form refuses", () => {
    expect(
      parseFlow(file('  - assert: { visible: { text: { equals: "{{var:NAME}}" } } }\n')).steps[0]
    ).toMatchObject({ selector: { textEquals: "{{var:NAME}}" } });
    expect(() =>
      parseFlow(file('  - assert: { visible: { text: { matches: "{{var:NAME}}" } } }\n'))
    ).toThrow(/takes no \{\{output:\.\.\.\}\} or \{\{var:\.\.\.\}\} reference/);
  });

  it("prints apart from a substring in failure reasons", () => {
    expect(describeSelector({ textEquals: "Follow" })).toBe('text=="Follow"');
    expect(describeSelector({ text: "Follow" })).toBe('text="Follow"');
  });

  it("points textMatch and other guessed keys to the forms that work", () => {
    const forms = /text: Follow\).*text: \{ equals: Follow \}/;
    for (const yaml of [
      "  - assert: { visible: { text: Follow, textMatch: equals } }\n",
      "  - assert: { visible: { text: Follow }, textMatch: equals }\n",
      "  - await: { visible: { text: Follow }, textMatch: equals }\n",
      "  - when: { visible: { text: Follow }, textMatch: equals }\n    steps:\n      - tap: x\n",
      "  - tap: { text: Follow, exact: true }\n",
    ]) {
      expect(() => parseFlow(file(yaml))).toThrow(forms);
    }
    // An unrelated typo keeps the plain list.
    expect(() => parseFlow(file("  - assert: { visible: { text: Follow, rol: x } }\n"))).toThrow(
      /allowed keys: [^.]*$/
    );
  });
});

describe("text: { equals } selector: replay", () => {
  it("fails visible and passes hidden on a longer text, where a plain text does the reverse", async () => {
    serve([FOLLOWING]);
    const exact = await replay(
      file(
        "  - assert: { hidden: { text: { equals: Follow } } }\n" +
          "  - assert: { visible: { text: { equals: Follow } } }\n"
      )
    );
    expect(exact.steps.map((s) => s.status)).toEqual(["pass", "fail"]);
    expect(exact.steps[1]?.reason).toContain('text=="Follow"');

    const plain = await replay(file("  - assert: { hidden: { text: Follow } }\n"));
    expect(plain.steps.map((s) => s.status)).toEqual(["fail"]);
  });

  it("compares as a text check's equals does: letter case and whitespace runs aside, label or value", async () => {
    serve([
      n({ label: "Sam Tester" }),
      n({
        role: "EditText",
        value: "New name",
        frame: { x: 0.1, y: 0.4, width: 0.5, height: 0.05 },
      }),
    ]);
    const result = await replay(
      file(
        "  - assert: { visible: { text: { equals: 'sam  TESTER' } } }\n" +
          "  - assert: { visible: { text: { equals: new name } } }\n"
      )
    );
    expect(result.steps.map((s) => s.status)).toEqual(["pass", "pass"]);
  });

  it("reads an element's own text, not the text it holds", async () => {
    serve([n({ identifier: "card", subtreeText: "Follow" })]);
    const result = await replay(file("  - assert: { exists: { text: { equals: Follow } } }\n"));
    expect(result.steps.map((s) => s.status)).toEqual(["fail"]);
  });

  it("compares with the value of a var", async () => {
    const yaml = file(
      '  - assert: { visible: { text: { equals: "{{var:NAME}}" } } }\n',
      "version: 3\nvars:\n  NAME: Sam Tester\n"
    );
    serve([n({ label: "Sam Tester" })]);
    expect((await replay(yaml)).steps.map((s) => s.status)).toEqual(["pass"]);
    serve([n({ label: "Sam Tester Edited" })]);
    expect((await replay(yaml)).steps.map((s) => s.status)).toEqual(["fail"]);
  });

  it("taps the element whose whole text it names, and not a longer one", async () => {
    serve([FOLLOWING, FOLLOW]);
    expect((await replay(file("  - tap: { text: { equals: Follow } }\n"))).steps[0]?.status).toBe(
      "pass"
    );
    expect(taps).toEqual([{ x: 0.6, y: 0.55 }]);

    taps = [];
    serve([FOLLOWING]);
    expect((await replay(file("  - tap: { text: { equals: Follow } }\n"))).steps[0]?.status).toBe(
      "fail"
    );
    expect(taps).toEqual([]);
  });

  it("gives no part-match warning on a replay of a substring check", async () => {
    serve([FOLLOWING]);
    const result = await replay(file("  - assert: { visible: { text: Follow } }\n"));
    expect(result.steps[0]).toMatchObject({ status: "pass" });
    expect(result.steps[0]?.warning).toBeUndefined();
  });
});

describe("the recorder's note on a substring check", () => {
  const NOTE =
    'text "Follow" matched only a part of "Following"; to match the whole text, ' +
    'use text: { equals: "Follow" }.';

  it.each([
    "assert: { visible: { text: Follow } }",
    "assert: { exists: { text: Follow } }",
    "await: { visible: { text: Follow } }",
    "assert: { visible: { text: Follow, role: Button } }",
  ])("names the whole text and the exact form for %s", async (step) => {
    serve([FOLLOWING]);
    await startRecording();

    const result = await addStep(step);

    expect(result.message).toBe("Recorded step 1.");
    expect(result.warning).toBe(NOTE);
  });

  it("names it for a when guard the step opens", async () => {
    serve([FOLLOWING]);
    await startRecording();

    const result = await addStep("tap: { role: Button }", "visible: { text: Follow }");

    expect(result.recorded).toBeDefined();
    expect(result.warning).toBe(NOTE);
  });

  it("writes the exact form to the file", async () => {
    serve([FOLLOWING]);
    await startRecording();

    await addStep("assert: { hidden: { text: { equals: Follow } } }");

    expect(await fs.readFile(filePath("rec"), "utf8")).toContain(
      "- assert:\n      hidden:\n        text:\n          equals: Follow"
    );
  });

  it.each([
    [
      "a shown match holds the text whole",
      [FOLLOWING, FOLLOW],
      "assert: { visible: { text: Follow } }",
    ],
    [
      "the selector is exact",
      [FOLLOWING, FOLLOW],
      "assert: { visible: { text: { equals: Follow } } }",
    ],
    ["the selector is a regex", [FOLLOWING], "assert: { visible: { text: { matches: Follow } } }"],
    ["the check is hidden", [], "assert: { hidden: { text: Follow } }"],
    [
      "the check is a text check",
      [FOLLOWING],
      "assert: { text: { in: { role: Button }, contains: Follow } }",
    ],
    ["the step is an action", [FOLLOWING], "tap: { text: Follow }"],
    [
      "a bare string names the match by its id",
      [n({ label: "Following", identifier: "follow" })],
      "assert: { visible: follow }",
    ],
  ])("is not given when %s", async (_why, nodes, step) => {
    serve(nodes);
    await startRecording();

    const result = await addStep(step);

    expect(result.recorded).toBeDefined();
    expect(result.warning).toBeUndefined();
  });

  it("is not given for a step that is not recorded", async () => {
    serve([FOLLOWING]);
    await startRecording();

    const result = await addStep("assert: { visible: { text: Follow, role: Switch } }");

    expect(result.recorded).toBeUndefined();
    expect(result.warning).toBeUndefined();
  });
});
