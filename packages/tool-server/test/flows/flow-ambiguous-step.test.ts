import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import { countedMatches, selectorToNode, type Selector } from "../../src/utils/ui-tree-match";

// While recording, an action whose selector names several elements is not done
// and lists them. A replay, and a `run:` fragment of a recording, pick as always.
let currentTree: () => DescribeNode;
let truncated = false;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
    ...(truncated ? { truncated } : {}),
  })),
}));

import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import { __resetRecordingsForTesting } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const DEVICE = "emulator-5554";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;
let taps: Array<{ x: number; y: number }>;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "View", children: [], ...partial };
}

function root(children: DescribeNode[]): DescribeNode {
  return n({ role: "Screen", frame: FULL, children });
}

function serve(children: DescribeNode[]): void {
  currentTree = () => root(structuredClone(children));
}

// Teamboard: 13 task rows, each with a title and a Delete button of one id.
const TITLES = Array.from({ length: 13 }, (_, i) => `Task ${String.fromCharCode(65 + i)}`);
const BOARD = TITLES.flatMap((title, i) => [
  n({
    role: "TextView",
    label: title,
    frame: { x: 0.05, y: 0.1 + i * 0.06, width: 0.6, height: 0.04 },
  }),
  n({
    role: "Button",
    label: "Delete",
    identifier: "row-delete",
    frame: { x: 0.89, y: 0.1 + i * 0.06, width: 0.064, height: 0.04 },
  }),
]);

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

async function record(step: string, name = "board") {
  await flowStartRecordingTool.execute(
    {},
    { udid: DEVICE, name, project_root: tmpDir, executionPrerequisite: "on the board" }
  );
  const before = await fs.readFile(filePath(name), "utf8");
  const result = await createFlowAddStepTool(registry()).execute(
    {},
    { name, project_root: tmpDir, udid: DEVICE, step }
  );
  const changed = (await fs.readFile(filePath(name), "utf8")) !== before;
  return { message: result.message, warning: result.warning, resolved: result.resolved, changed };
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

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-ambiguous-"));
  taps = [];
  truncated = false;
  __resetRecordingsForTesting();
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("a recorded action whose selector names several elements", () => {
  it("is not done or saved, and lists the first 10 matches in reading order", async () => {
    serve(BOARD);

    const { message, changed } = await record("tap: { id: row-delete }");

    const lines = message.split("\n");
    expect(lines[0]).toBe(
      'Not recorded: id="row-delete" matches 13 elements, so no tap was sent. The matches:'
    );
    expect(lines.slice(1, 11)).toEqual(
      Array.from(
        { length: 10 },
        (_, i) =>
          `${String(i + 1).padStart(2)}. Button "Delete" id=row-delete  ` +
          `(0.89,${+(0.1 + i * 0.06).toFixed(3)},0.064,0.04)`
      )
    );
    expect(lines.slice(11)).toEqual([
      "and 3 more.",
      "Send the step again with a selector that matches only the one you mean: " +
        "add within, next, has, or a role. The e2e test file did not change.",
    ]);
    expect(taps).toEqual([]);
    expect(changed).toBe(false);
  });

  it("is recorded once a scope leaves one match, and taps that one", async () => {
    serve(BOARD);

    const { message, changed } = await record("tap: { id: row-delete, next: { text: Task E } }");

    expect(message).toBe("Recorded step 1.");
    expect(changed).toBe(true);
    expect(taps).toEqual([{ x: 0.922, y: expect.closeTo(0.36, 9) }]);
  });

  it("is recorded with a has scope that names the row by a text inside it", async () => {
    // Each row is a container with one repeated id and no text of its own.
    serve(
      TITLES.slice(0, 4).flatMap((title, i) => [
        n({
          role: "listitem",
          identifier: "task-row",
          frame: { x: 0, y: 0.1 + i * 0.1, width: 1, height: 0.08 },
        }),
        ...BOARD.slice(2 * i, 2 * i + 2).map((leaf) => ({
          ...leaf,
          frame: { ...leaf.frame, y: 0.12 + i * 0.1 },
        })),
      ])
    );

    const bare = await record("tap: { id: row-delete, within: { id: task-row } }", "bare");
    const scoped = await record(
      "tap: { id: row-delete, within: { id: task-row, has: { text: Task C } } }",
      "scoped"
    );

    expect(bare.message).toMatch(/^Not recorded: .* matches 4 elements/);
    expect(scoped.message).toBe("Recorded step 1.");
    expect(await fs.readFile(filePath("scoped"), "utf8")).toContain(
      "within:\n        id: task-row\n        has:\n          text: Task C\n"
    );
    expect(taps).toEqual([{ x: 0.922, y: expect.closeTo(0.34, 9) }]);
  });

  it("counts nested containers that hold the text as one, and taps the smallest", async () => {
    serve([
      n({ role: "LinearLayout", frame: { x: 0, y: 0.1, width: 1, height: 0.6 } }),
      n({ role: "LinearLayout", frame: { x: 0, y: 0.3, width: 1, height: 0.1 } }),
      n({
        role: "TextView",
        label: "Hotspot",
        frame: { x: 0.1, y: 0.32, width: 0.3, height: 0.05 },
      }),
      n({ role: "LinearLayout", frame: { x: 0, y: 0.5, width: 1, height: 0.1 } }),
      n({
        role: "TextView",
        label: "Tethering",
        frame: { x: 0.1, y: 0.52, width: 0.3, height: 0.05 },
      }),
    ]);

    const { message } = await record("tap: { role: LinearLayout, has: { text: Hotspot } }");

    expect(message).toBe("Recorded step 1.");
    expect(taps).toEqual([{ x: 0.5, y: expect.closeTo(0.35, 9) }]);
  });

  it("is checked in a when: block, and not in a run: fragment", async () => {
    serve(BOARD);
    await fs.mkdir(path.dirname(filePath("frag")), { recursive: true });
    await fs.writeFile(filePath("frag"), "version: 3\nsteps:\n  - tap: { id: row-delete }\n");

    const guarded = await record(
      "{ when: { visible: { text: Task A } }, steps: [ { tap: { id: row-delete } } ] }",
      "guarded"
    );
    const fragment = await record("run: frag.yaml", "composed");

    expect(guarded.message).toMatch(/^Not recorded: id="row-delete" matches 13 elements/);
    expect(fragment.message).toBe("Recorded step 1.");
    expect(taps).toEqual([{ x: 0.922, y: expect.closeTo(0.12, 9) }]);
  });

  it("counts the element a bare string's id names under a cover, beside the free text match", async () => {
    serve([
      n({
        role: "Button",
        identifier: "Delete",
        coveredBy: "Toast",
        frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
      }),
      n({ role: "Button", label: "Delete", frame: { x: 0.1, y: 0.7, width: 0.3, height: 0.05 } }),
    ]);

    const { message, changed } = await record("tap: Delete");

    expect(message).toMatch(/^Not recorded: text="Delete" matches 2 elements, so no tap was sent/);
    expect(taps).toEqual([]);
    expect(changed).toBe(false);
  });

  it("fails a scroll-to whose container several elements match, with no swipe sent", async () => {
    const list = (y: number, label: string) =>
      n({
        role: "ScrollView",
        scrollable: true,
        frame: { x: 0, y, width: 1, height: 0.3 },
        children: [n({ role: "TextView", label, frame: { x: 0, y, width: 1, height: 0.05 } })],
      });
    serve([list(0.1, "A"), list(0.5, "B")]);

    const { message, changed } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { role: ScrollView } }"
    );

    expect(message).toMatch(
      /^Not recorded: role="ScrollView" matches 2 elements, so no swipe was sent/
    );
    expect(changed).toBe(false);
  });

  it("tells an any: true selector to use a scope, not a role it cannot take", async () => {
    const list = n({
      role: "List",
      identifier: "list",
      frame: { x: 0, y: 0.1, width: 1, height: 0.5 },
    });
    const item = (y: number) =>
      n({ label: `Item ${y}`, frame: { x: 0.1, y, width: 0.3, height: 0.05 } });
    serve([list, item(0.15), item(0.3)]);

    const { message } = await record("tap: { any: true, within: { id: list } }");

    expect(message).toMatch(/^Not recorded: .* matches 2 elements/);
    expect(message).toContain(
      "only the one you mean: use a scope that leaves one element, such as next."
    );
  });

  it("fails a swipe or a scroll-to whose from several elements match, with no swipe sent", async () => {
    const handle = (y: number) =>
      n({ role: "View", identifier: "handle", frame: { x: 0.4, y, width: 0.2, height: 0.05 } });
    serve([handle(0.3), handle(0.6)]);

    const swipe = await record("swipe: { from: { id: handle }, direction: up }", "swipe");
    const scroll = await record(
      "scroll-to: { target: { text: Zed }, direction: down, from: { id: handle } }",
      "scroll"
    );

    for (const { message, changed } of [swipe, scroll]) {
      expect(message).toMatch(
        /^Not recorded: id="handle" matches 2 elements, so no swipe was sent/
      );
      expect(changed).toBe(false);
    }
  });

  it("fails a scroll-to whose from several elements match, also when the target shows", async () => {
    const handle = (y: number) =>
      n({ role: "View", identifier: "handle", frame: { x: 0.4, y, width: 0.2, height: 0.05 } });
    serve([
      handle(0.3),
      handle(0.6),
      n({ label: "Zed", frame: { x: 0.1, y: 0.8, width: 0.3, height: 0.05 } }),
    ]);

    const { message, changed, resolved } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, from: { id: handle } }"
    );

    expect(message).toMatch(/^Not recorded: id="handle" matches 2 elements, so no swipe was sent/);
    expect(changed).toBe(false);
    expect(resolved).toContainEqual(expect.objectContaining({ selector: 'id="handle"' }));
  });

  it("keeps the part-match warning on a scroll-to container that several elements match", async () => {
    const list = (y: number, label: string) =>
      n({
        role: "ScrollView",
        label,
        scrollable: true,
        frame: { x: 0, y, width: 1, height: 0.3 },
        children: [
          n({
            role: "TextView",
            label: `${label} row`,
            frame: { x: 0, y, width: 1, height: 0.05 },
          }),
        ],
      });
    serve([list(0.1, "Results A"), list(0.5, "Results B")]);
    truncated = true;

    const { message, warning } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { text: Results } }"
    );

    expect(message).toMatch(/^Not recorded: text="Results" matches 2 elements/);
    expect(warning).toMatch(/matched only a part of the text "Results A/);
  });

  it("fails a free row picked over a hidden layout it holds: the inner one takes a replay once shown", async () => {
    serve([
      n({ role: "LinearLayout", frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
      n({
        role: "LinearLayout",
        hidden: true,
        frame: { x: 0.05, y: 0.22, width: 0.3, height: 0.06 },
      }),
    ]);

    const { message } = await record("tap: { role: LinearLayout }");

    expect(message).toMatch(/^Not recorded: role="LinearLayout" matches 2 elements/);
    expect(taps).toEqual([]);
  });

  it("says that a cut tree can hold more matches", async () => {
    serve(BOARD.slice(0, 4));
    truncated = true;

    const { message } = await record("tap: { id: row-delete }");

    expect(message.split("\n")[3]).toBe(
      "The UI tree was cut at a size limit, so more elements past the cut can match."
    );
  });

  it("fails a type into a field that several elements match, with no text sent", async () => {
    const field = (y: number) =>
      n({ role: "EditText", label: "Name", frame: { x: 0.1, y, width: 0.8, height: 0.05 } });
    serve([field(0.2), field(0.4)]);

    const { message } = await record("type: { into: { text: Name }, text: Ada }");

    expect(message).toMatch(/^Not recorded: text="Name" matches 2 elements, so no text was sent/);
  });

  it("does not change a replay: it taps the first match and passes", async () => {
    serve(BOARD);

    const result = await replay("version: 3\nsteps:\n  - tap: { id: row-delete }\n");

    expect(result.ok).toBe(true);
    expect(result.steps[0]).not.toHaveProperty("warning");
    expect(taps).toEqual([{ x: 0.922, y: expect.closeTo(0.12, 9) }]);
  });
});

// The count, on a tree of one level, as the flow trees are.
function count(children: DescribeNode[], selector: Selector): DescribeNode[] {
  const tree = root(children);
  const pick = selectorToNode(tree, selector);
  if (!pick) throw new Error("no pick");
  return countedMatches(tree, selector, pick);
}

describe("countedMatches", () => {
  const at = (y: number, w = 0.3, h = 0.05, x = 0.1) => ({ x, y, width: w, height: h });

  it("counts the shown pick, not a hidden element whose whole text matches (Join / Join now)", () => {
    const hiddenJoin = n({ label: "Join", hidden: true, frame: at(0.2, 0.1) });
    const joinNow = n({ role: "Button", label: "Join now", frame: at(0.5) });

    expect(count([hiddenJoin, joinNow], { text: "Join" })).toEqual([joinNow]);
  });

  it("counts two shown partial matches beside a hidden whole-text one, and not the hidden one", () => {
    const hiddenJoin = n({ label: "Join", hidden: true, frame: at(0.2, 0.1) });
    const joinNow = n({ role: "Button", label: "Join now", frame: at(0.5) });
    const joinLater = n({ role: "Button", label: "Join later", frame: at(0.7) });

    expect(count([hiddenJoin, joinNow, joinLater], { text: "Join" })).toEqual([joinNow, joinLater]);
  });

  it("takes the whole text over elements that only hold it", () => {
    const task = n({ label: "Task", frame: at(0.5) });
    const nodes = [
      n({ label: "Tasks", frame: at(0.1) }),
      n({ label: "New task", frame: at(0.3) }),
      task,
    ];

    expect(count(nodes, { text: "Task" })).toEqual([task]);
  });

  it("counts an element the tree lists two times one time", () => {
    const twin = () => n({ role: "AXButton", label: "Share", identifier: "share", frame: at(0.4) });

    expect(count([twin(), twin()], { text: "Share" })).toHaveLength(1);
  });

  it("does not count a row that holds the pick, also when it ends just past the row (Bold Text)", () => {
    const row = n({
      role: "AXSwitch",
      label: "Bold Text",
      frame: { x: 0, y: 0.15, width: 0.9, height: 0.06 },
    });
    const toggle = n({
      role: "AXSwitch",
      label: "Bold Text",
      frame: { x: 0.78, y: 0.16, width: 0.124975, height: 0.04 },
    });

    expect(count([row, toggle], { text: "Bold Text" })).toEqual([toggle]);
  });

  it("counts a covered match, and two rows that each hold their own button as two", () => {
    const sheetDelete = n({ role: "Button", label: "Delete", frame: at(0.8) });
    const listDelete = n({
      role: "Button",
      label: "Delete",
      coveredBy: "Sheet",
      frame: at(0.3, 0.2, 0.04, 0.6),
    });
    const rowA = n({ label: "Delete", frame: { x: 0, y: 0.1, width: 1, height: 0.1 } });
    const buttonA = n({ role: "Button", label: "Delete", frame: at(0.12, 0.1, 0.05, 0.85) });
    const rowB = n({ label: "Delete", frame: { x: 0, y: 0.5, width: 1, height: 0.1 } });
    const buttonB = n({ role: "Button", label: "Delete", frame: at(0.52, 0.1, 0.05, 0.85) });

    expect(count([sheetDelete, listDelete], { text: "Delete" })).toEqual([listDelete, sheetDelete]);
    expect(count([rowA, buttonA, rowB, buttonB], { text: "Delete" })).toEqual([buttonA, buttonB]);
  });

  it("counts a covered or hidden button apart from the row picked over it", () => {
    const row = n({ label: "Delete", frame: { x: 0, y: 0.1, width: 1, height: 0.1 } });
    const covered = n({
      role: "Button",
      label: "Delete",
      coveredBy: "the keyboard",
      frame: at(0.12, 0.2, 0.05, 0.05),
    });
    const hidden = n({ ...covered, coveredBy: undefined, hidden: true });

    expect(count([row, covered], { text: "Delete" })).toEqual([row, covered]);
    expect(count([row, hidden], { text: "Delete" })).toEqual([row, hidden]);
  });

  it("counts a view with the pick's id as its row, and a view without it on its own", () => {
    const cell = n({
      role: "Cell",
      label: "Buy",
      identifier: "item",
      frame: { x: 0, y: 0.1, width: 1, height: 0.1 },
    });
    const button = n({
      role: "Button",
      label: "Buy",
      identifier: "item",
      frame: at(0.12, 0.1, 0.05, 0.8),
    });
    const text = n({ role: "Text", label: "Buy", frame: at(0.12, 0.3, 0.05, 0.05) });

    expect(count([cell, button], { text: "Buy" })).toEqual([cell]);
    expect(count([cell, button, text], { text: "Buy" })).toEqual([cell, text]);
  });

  it("counts two small neighbors that overlap a little as two", () => {
    const box = (x: number) => n({ role: "checkbox", frame: at(0.5, 0.0068, 0.012, x) });

    expect(count([box(0.1), box(0.1042)], { role: "checkbox" })).toHaveLength(2);
  });

  it("counts a match behind a Mac sheet: the sheet's button is not the only one", () => {
    const sheetOk = n({ role: "AXButton", label: "OK", layer: 1, frame: at(0.6, 0.1) });
    const windowOk = n({ role: "AXButton", label: "OK", frame: at(0.8, 0.1, 0.05, 0.8) });

    expect(selectorToNode(root([sheetOk, windowOk]), { text: "OK" })).toBe(sheetOk);
    expect(count([sheetOk, windowOk], { text: "OK" })).toEqual([sheetOk, windowOk]);
  });

  it("does not count a key of the keyboard against an app element", () => {
    const done = n({ role: "Button", label: "Done", frame: at(0.1) });
    const key = n({ role: "Key", label: "done", keyboard: true, frame: at(0.9, 0.2, 0.05, 0.7) });

    expect(count([done, key], { text: "Done" })).toEqual([done]);
  });

  it("counts the views of one SwiftUI row that share its id as one", () => {
    const row = n({
      role: "AXButton",
      identifier: "row-1",
      frame: { x: 0, y: 0.2, width: 1, height: 0.08 },
    });
    const title = n({
      role: "AXStaticText",
      label: "Title",
      identifier: "row-1",
      frame: at(0.21, 0.4, 0.03, 0.05),
    });
    const icon = n({ role: "AXImage", identifier: "row-1", frame: at(0.21, 0.05, 0.05, 0.9) });
    const otherRow = n({
      role: "AXButton",
      identifier: "row-1",
      frame: { x: 0, y: 0.5, width: 1, height: 0.08 },
    });

    expect(count([row, title, icon], { identifier: "row-1" })).toEqual([row]);
    expect(count([row, title, icon, otherRow], { identifier: "row-1" })).toEqual([row, otherRow]);
  });

  it("counts every element of a region for a field-less selector", () => {
    const list = n({
      role: "List",
      identifier: "list",
      frame: { x: 0, y: 0.1, width: 1, height: 0.5 },
    });
    const items = [0.15, 0.3, 0.45].map((y) => n({ label: `Item ${y}`, frame: at(y) }));

    expect(count([list, ...items], { within: { identifier: "list" } })).toEqual(items);
  });
});
