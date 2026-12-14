import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DeviceInfo, Registry } from "@argent/registry";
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
import {
  __resetRecordingsForTesting,
  describeSelector,
  parseFlow,
  serializeFlow,
} from "../../src/tools/flows/flow-utils";
import { waitForFrame } from "../../src/tools/flows/flow-actions";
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

async function record(step: string, name = "board", vars?: Record<string, string>) {
  await flowStartRecordingTool.execute(
    {},
    {
      udid: DEVICE,
      name,
      project_root: tmpDir,
      executionPrerequisite: "on the board",
      ...(vars ? { vars } : {}),
    }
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
          `${String(i).padStart(2)}. Button "Delete" id=row-delete  ` +
          `(0.89,${+(0.1 + i * 0.06).toFixed(3)},0.064,0.04)`
      )
    );
    expect(lines.slice(11)).toEqual([
      "and 3 more.",
      "Send the step again with a selector that matches only the one you mean: " +
        "add within, next, has, or a role. If none tells them apart, add index with the " +
        "number of the one you mean. The e2e test file did not change.",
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
    // `{ text: Delete, index }` counts only the text match, and `{ id: Delete, index }` only the id one.
    expect(message).not.toContain("index");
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

// Three rows that show the same station, as a timetable lists them.
const STATION = "Berlin Hauptbahnhof";
const ROW_Y = [0.2, 0.4, 0.6];
function stations(patch: (i: number) => Partial<DescribeNode> = () => ({})): DescribeNode[] {
  return ROW_Y.map((y, i) =>
    n({
      role: "TextView",
      label: STATION,
      frame: { x: 0.1, y, width: 0.4, height: 0.05 },
      ...patch(i),
    })
  );
}
// The center of each row, where a tap goes.
const rowTap = (i: number) => ({
  x: expect.closeTo(0.3, 9),
  y: expect.closeTo(ROW_Y[i]! + 0.025, 9),
});

function v3(steps: string): string {
  return `version: 3\nsteps:\n${steps}`;
}

describe("a selector's index", () => {
  it("is offered after a more specific selector, with the list numbered from 0", async () => {
    serve(stations());

    const { message } = await record(`tap: { text: ${STATION} }`);

    expect(message.split("\n")).toEqual([
      `Not recorded: text="${STATION}" matches 3 elements, so no tap was sent. The matches:`,
      ` 0. TextView "${STATION}"  (0.1,0.2,0.4,0.05)`,
      ` 1. TextView "${STATION}"  (0.1,0.4,0.4,0.05)`,
      ` 2. TextView "${STATION}"  (0.1,0.6,0.4,0.05)`,
      "Send the step again with a selector that matches only the one you mean: add within, " +
        "next, has, or a role. If none tells them apart, add index with the number of the one " +
        "you mean. The e2e test file did not change.",
    ]);
  });

  it("is offered in map form to a bare string whose matches come from one lookup", async () => {
    serve(stations());

    const { message } = await record(`tap: ${STATION}`);

    expect(message).toContain(
      `If none tells them apart, send { text: "${STATION}", index: <number> } with the number of the one you mean.`
    );
  });

  it("records a tap on the match at that position, and a replay taps it again", async () => {
    serve(stations());

    const { message, changed } = await record(`tap: { text: ${STATION}, index: 1 }`);
    const saved = await fs.readFile(filePath("board"), "utf8");
    // The recording's prerequisite would hold the replay for an acknowledgment.
    const replayed = await replay(saved.replace(/^executionPrerequisite:.*\n/m, ""));

    expect(message).toBe("Recorded step 1.");
    expect(changed).toBe(true);
    expect(parseFlow(saved).steps[0]).toEqual({
      kind: "tap",
      selector: { text: STATION, index: 1 },
    });
    expect(replayed.ok).toBe(true);
    expect(taps).toEqual([rowTap(1), rowTap(1)]);
  });

  it("counts in reading order, not tree order", async () => {
    serve(stations().reverse());

    await replay(v3(`  - tap: { text: ${STATION}, index: 0 }\n`));

    expect(taps).toEqual([rowTap(0)]);
  });

  it("past the end of the list waits, then fails with the count and sends no tap", async () => {
    serve(stations());

    const recorded = await record(`tap: { text: ${STATION}, index: 5 }`);
    const replayed = await replay(v3(`  - tap: { text: ${STATION}, index: 5 }\n`));

    expect(recorded.message).toBe(
      `Not recorded: text="${STATION}" matches 3 elements, so index 5 names none. ` +
        "The e2e test file did not change."
    );
    expect(replayed.steps[0]).toMatchObject({
      status: "fail",
      reason: `text="${STATION}" matches 3 elements, so index 5 names none`,
    });
    expect(taps).toEqual([]);
  });

  it("fails as covered when its match is covered, and taps no other match", async () => {
    serve(stations((i) => (i === 1 ? { coveredBy: 'Toast "Saved"' } : {})));

    const recorded = await record(`tap: { text: ${STATION}, index: 1 }`);
    const replayed = await replay(v3(`  - tap: { text: ${STATION}, index: 1 }\n`));

    for (const reason of [recorded.message, replayed.steps[0]!.reason]) {
      expect(reason).toContain(
        `text="${STATION}" index=1 is covered by Toast "Saved", so no tap was sent.`
      );
    }
    expect(taps).toEqual([]);
  });

  it("names the first in reading order with 0, where a replay without it takes a free match", async () => {
    serve(stations((i) => (i === 0 ? { coveredBy: 'Toast "Saved"' } : {})));

    const plain = await replay(v3(`  - tap: { text: ${STATION} }\n`));
    const first = await replay(v3(`  - tap: { text: ${STATION}, index: 0 }\n`));

    expect(plain.ok).toBe(true);
    expect(first.steps[0]).toMatchObject({ status: "fail" });
    expect(taps).toEqual([rowTap(1)]);
  });

  it("judges each check on the element at that position", async () => {
    serve(
      stations((i) => ({
        label: ["Paris Nord", "Berlin Hbf", "Wien Hbf"][i],
        ...(i === 2 ? { coveredBy: 'Toast "Saved"' } : {}),
      }))
    );
    const row = (index: number) => `{ role: TextView, index: ${index} }`;

    const result = await replay(
      v3(
        [
          `  - assert: { visible: ${row(1)} }`,
          `  - assert: { hidden: ${row(2)} }`,
          `  - assert: { hidden: ${row(3)} }`,
          `  - assert: { exists: ${row(2)} }`,
          `  - assert: { text: { in: ${row(1)}, equals: Berlin Hbf } }`,
          `  - await: { visible: ${row(0)} }`,
          `  - when: { visible: ${row(1)} }`,
          `    steps:`,
          `      - assert: { text: { in: ${row(0)}, equals: Paris Nord } }`,
          `  - assert: { visible: ${row(2)} }`,
          "",
        ].join("\n")
      )
    );
    const exists = await replay(v3(`  - assert: { exists: ${row(3)} }\n`));

    expect(result.steps.map((step) => step.status)).toEqual([
      ...Array(6).fill("pass"),
      "pass",
      "pass",
      "fail",
    ]);
    expect(result.steps.at(-1)!.reason).toContain("covered by");
    expect(exists.steps[0]).toMatchObject({
      status: "fail",
      reason: 'role="TextView" matches 3 elements, so index 3 names none',
    });
  });

  it("is not needed on an action whose selector matches one element: the step is saved without it", async () => {
    serve([
      n({ role: "Button", label: "Save", frame: { x: 0.1, y: 0.8, width: 0.3, height: 0.05 } }),
    ]);

    const { message, warning } = await record("tap: { text: Save, index: 2 }");
    const saved = await fs.readFile(filePath("board"), "utf8");

    expect(message).toBe("Recorded step 1.");
    expect(warning).toBe(
      'text="Save" matches one element, so index was not needed. The step was saved without it.'
    );
    expect(parseFlow(saved).steps[0]).toEqual({ kind: "tap", selector: { text: "Save" } });
    expect(taps).toEqual([{ x: expect.closeTo(0.25, 9), y: expect.closeTo(0.825, 9) }]);
  });

  it("is saved away also from a selector that takes a var", async () => {
    serve([
      n({ role: "Button", label: "Save", frame: { x: 0.1, y: 0.8, width: 0.3, height: 0.05 } }),
    ]);

    const { message } = await record('tap: { text: "{{var:LABEL}}", index: 1 }', "board", {
      LABEL: "Save",
    });

    expect(message).toBe("Recorded step 1.");
    expect(parseFlow(await fs.readFile(filePath("board"), "utf8")).steps[0]).toEqual({
      kind: "tap",
      selector: { text: "{{var:LABEL}}" },
    });
  });

  it("stays on a check whose selector matches one element, and fails a replay past the end", async () => {
    serve([
      n({ role: "Button", label: "Save", frame: { x: 0.1, y: 0.8, width: 0.3, height: 0.05 } }),
    ]);

    const check = await record("assert: { exists: { text: Save, index: 0 } }");
    const replayed = await replay(v3("  - tap: { text: Save, index: 2 }\n"));

    expect(check.warning).toBeUndefined();
    expect(parseFlow(await fs.readFile(filePath("board"), "utf8")).steps[0]).toMatchObject({
      selector: { text: "Save", index: 0 },
    });
    expect(replayed.steps[0]).toMatchObject({
      status: "fail",
      reason: 'text="Save" matches one element, so index 2 names none',
    });
    expect(taps).toEqual([]);
  });

  it("takes one of several scroll containers without a refusal", async () => {
    const list = (y: number, label: string) =>
      n({
        role: "ScrollView",
        scrollable: true,
        frame: { x: 0, y, width: 1, height: 0.3 },
        children: [n({ role: "TextView", label, frame: { x: 0, y, width: 1, height: 0.05 } })],
      });
    serve([list(0.1, "A"), list(0.5, "B")]);

    const { message } = await record(
      "scroll-to: { target: { text: B }, direction: down, within: { role: ScrollView, index: 1 } }"
    );

    expect(message).toBe("Recorded step 1.");
  });

  it("resolves the frame a snapshot crops to", async () => {
    serve(stations());
    const env = {
      registry: registry(),
      device: { id: DEVICE, platform: "android" } as DeviceInfo,
    };

    const resolved = await waitForFrame(env, { text: STATION, index: 2 });

    expect(resolved).toEqual({ frame: { x: 0.1, y: 0.6, width: 0.4, height: 0.05 } });
  });
});

describe("a selector's index in the file", () => {
  const parse = (step: string, version = 3) =>
    parseFlow(`version: ${version}\nsteps:\n  - ${step}\n`);

  it.each([
    ["a string", 'tap: { text: Save, index: "1" }', /`index` takes a whole number from 0/],
    ["below 0", "tap: { text: Save, index: -1 }", /`index` takes a whole number from 0/],
    ["a fraction", "tap: { text: Save, index: 1.5 }", /`index` takes a whole number from 0/],
    [
      "in a scope",
      "tap: { text: Save, within: { id: card, index: 1 } }",
      /tap.within: `index` cannot go inside a scope .*Put it on the outer selector/,
    ],
    [
      "on a scroll-to target",
      "scroll-to: { target: { text: Save, index: 1 } }",
      /scroll-to.target takes no `index`: scrolling changes which match each number names. Scroll with a `swipe` or a `scroll-to` to a unique element, then use `index` in the next step/,
    ],
  ])("is refused as %s", (_what, step, refusal) => {
    expect(() => parse(step)).toThrow(refusal);
  });

  it("is kept on a scroll-to's within and from", () => {
    expect(
      parse(
        "scroll-to: { target: Zed, within: { role: list, index: 1 }, from: { id: handle, index: 0 } }"
      ).steps[0]
    ).toMatchObject({
      within: { role: "list", index: 1 },
      from: { selector: { identifier: "handle", index: 0 } },
    });
  });

  it("needs version 3, so the runner of older files never meets it", () => {
    expect(() => parse("tap: { text: Save, index: 1 }", 2)).toThrow(
      /a selector's `index` needs `version: 3`/
    );
  });

  it.each(["nth", "first", "last", "position"])("points %s to index", (key) => {
    expect(() => parse(`tap: { text: Save, ${key}: 1 }`)).toThrow(
      /To take one of several matches, add `index`/
    );
  });

  it("writes and reads back unchanged, and prints in reasons", () => {
    const flow = parse("tap: { text: Save, checked: true, index: 2, within: { id: card } }");

    const written = serializeFlow(flow);

    expect(written).toContain("index: 2");
    expect(parseFlow(written)).toEqual(flow);
    expect(describeSelector({ text: "Save", index: 2, within: { identifier: "card" } })).toBe(
      'text="Save" index=2 within (id="card")'
    );
  });

  it("is refused in a scope and on a bare string when written", () => {
    for (const selector of [
      { text: "Save", within: { identifier: "card", index: 1 } },
      { text: "Save", loose: true, index: 1 },
    ]) {
      expect(() =>
        serializeFlow({ executionPrerequisite: "", steps: [{ kind: "tap", selector }] })
      ).toThrow(/index/);
    }
  });
});
