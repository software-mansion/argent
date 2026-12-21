import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DeviceInfo, Registry } from "@argent/registry";
import type {
  DescribeNode,
  DescribeTreeData,
  HitCheckMissing,
} from "../../src/tools/describe/contract";
import {
  countedMatches,
  indexPlaces,
  selectorToNode,
  type Selector,
} from "../../src/utils/ui-tree-match";

// While recording, an action whose selector names several elements is not done
// and lists them. A replay, and a `run:` fragment of a recording, pick as always.
let currentTree: () => DescribeNode;
let truncated = false;
let hitCheckMissing: HitCheckMissing | undefined;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "android-devtools",
    ...(truncated ? { truncated } : {}),
    ...(hitCheckMissing ? { hitCheckMissing } : {}),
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
// Where each swipe starts.
let swipes: Array<{ x: number; y: number }>;
// Each device call a step sends, by tool, for a tree that changes after one.
let sent: string[];
// The arguments of each keyboard call.
let keys: Array<Record<string, unknown>>;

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
      sent.push(id);
      if (id === "gesture-tap") {
        taps.push({ x: args.x as number, y: args.y as number });
        return { tapped: true };
      }
      if (id === "gesture-swipe") {
        swipes.push({ x: args.fromX as number, y: args.fromY as number });
        return { swiped: true };
      }
      if (id === "keyboard") {
        keys.push(args);
        return { typed: true };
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
  swipes = [];
  sent = [];
  keys = [];
  truncated = false;
  hitCheckMissing = undefined;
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

describe("indexPlaces", () => {
  const placesOf = (children: DescribeNode[], selector: Selector) => {
    const tree = root(children);
    const pick = selectorToNode(tree, selector);
    if (!pick) throw new Error("no pick");
    return { tree, pick, places: indexPlaces(tree, selector, pick) };
  };
  const row = (y: number) =>
    n({ role: "Row", label: "Delete", frame: { x: 0, y, width: 1, height: 0.1 } });
  const label = (y: number, more: Partial<DescribeNode> = {}) =>
    n({
      role: "Text",
      label: "Delete",
      frame: { x: 0.05, y: y + 0.03, width: 0.2, height: 0.04 },
      ...more,
    });

  it("counts each row once when the pick is a row that holds a covered label, and says the cover decides", () => {
    const rows = [row(0.1), row(0.4)];
    const labels = [label(0.1, { coveredBy: "Toast" }), label(0.4, { coveredBy: "Toast" })];
    const { places } = placesOf([rows[0]!, labels[0]!, rows[1]!, labels[1]!], { text: "Delete" });

    expect(places).toEqual(
      [0, 1].map((i) => ({
        at: labels[i],
        node: rows[i],
        matches: [rows[i], labels[i]],
        coverDecides: true,
      }))
    );
  });

  it("names a row's free label, and leaves out a container that holds several rows", () => {
    const all = n({ role: "List", label: "Delete", frame: { x: 0, y: 0, width: 1, height: 1 } });
    const labels = [label(0.1), label(0.4)];
    const { places } = placesOf([all, row(0.1), labels[0]!, row(0.4), labels[1]!], {
      text: "Delete",
    });

    expect(places.map((p) => p.at)).toEqual(labels);
    expect(places[1]).toMatchObject({ node: labels[1], coverDecides: false });
  });

  it("counts what the refusal counts in a same-id cell, and presses its control", () => {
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
      frame: { x: 0.8, y: 0.12, width: 0.12, height: 0.05 },
    });
    const text = n({
      role: "Text",
      label: "Buy",
      frame: { x: 0.05, y: 0.12, width: 0.3, height: 0.05 },
    });
    const { places } = placesOf([cell, button, text], { text: "Buy" });

    expect(places.map((p) => p.at)).toEqual(count([cell, button, text], { text: "Buy" }));
    expect(places.map((p) => p.node)).toEqual([button, text]);
  });

  it("counts a same-id row once when a labelled view without the id sits between, as the refusal does", () => {
    // A group with an id, a cell without one, and a button with the group's id.
    const buyRow = (y: number) => [
      n({ label: "Buy", identifier: "item", frame: { x: 0, y, width: 1, height: 0.1 } }),
      n({ label: "Buy", frame: { x: 0.01, y: y + 0.01, width: 0.97, height: 0.08 } }),
      n({
        role: "Button",
        label: "Buy",
        identifier: "item",
        frame: { x: 0.7, y: y + 0.02, width: 0.2, height: 0.05 },
      }),
    ];
    const rows = [buyRow(0.1), buyRow(0.4)];
    const { tree, pick, places } = placesOf(rows.flat(), { text: "Buy" });

    expect(places.map((p) => p.at)).toEqual([rows[0]![0], rows[1]![0]]);
    expect(places.map((p) => p.node)).toEqual([rows[0]![2], rows[1]![2]]);
    expect(countedMatches(tree, { text: "Buy" }, pick)).toEqual([rows[0]![0], rows[1]![0]]);
  });

  it("counts a row once when its id is on a small view beside another match in it", () => {
    const rowWithId = n({
      label: "Play",
      identifier: "track",
      frame: { x: 0, y: 0.1, width: 1, height: 0.1 },
    });
    const title = n({
      role: "Text",
      label: "Play",
      identifier: "track",
      frame: { x: 0.05, y: 0.12, width: 0.3, height: 0.05 },
    });
    const button = n({
      role: "Button",
      label: "Play",
      frame: { x: 0.8, y: 0.12, width: 0.1, height: 0.05 },
    });
    const { places } = placesOf([rowWithId, title, button], { text: "Play" });

    expect(places.map((p) => p.at)).toEqual([button]);
  });

  it("counts a row once when each view with its id reaches a little past the one around it", () => {
    // The cell reaches 0.004 past the row and the button 0.004 past the cell,
    // so the row holds the cell and the cell the button, but not the row the button.
    const chain = (y: number) => [
      n({
        role: "Cell",
        label: "Buy",
        identifier: "item",
        frame: { x: 0, y, width: 0.5, height: 0.1 },
      }),
      n({
        role: "Group",
        label: "Buy",
        identifier: "item",
        frame: { x: 0, y: y + 0.01, width: 0.504, height: 0.08 },
      }),
      n({
        role: "Button",
        label: "Buy",
        identifier: "item",
        frame: { x: 0.3, y: y + 0.02, width: 0.208, height: 0.05 },
      }),
    ];
    const rows = [chain(0.1), chain(0.4)];
    const one = placesOf(rows[0]!, { text: "Buy" });
    const two = placesOf(rows.flat(), { text: "Buy" });

    expect(one.places.map((p) => p.node)).toEqual([rows[0]![2]]);
    expect(countedMatches(one.tree, { text: "Buy" }, one.pick)).toHaveLength(1);
    expect(two.places.map((p) => p.node)).toEqual([rows[0]![2], rows[1]![2]]);
    expect(countedMatches(two.tree, { text: "Buy" }, two.pick)).toHaveLength(2);
  });

  it("counts a row once when a view in it reaches a little past it and so has the larger frame", () => {
    // The row holds the group, whose frame is larger, but not the views in the
    // group, which reach 0.008 past the row.
    const views = [
      n({ role: "Cell", label: "Buy", frame: { x: 0, y: 0.1, width: 1, height: 0.1 } }),
      n({
        role: "Group",
        label: "Buy",
        identifier: "item",
        frame: { x: 0, y: 0.101, width: 1.004, height: 0.1 },
      }),
      n({
        role: "Button",
        label: "Buy",
        identifier: "item",
        coveredBy: "Toast",
        frame: { x: 0.05, y: 0.101, width: 0.958, height: 0.1 },
      }),
      n({
        role: "Text",
        label: "Buy",
        identifier: "item",
        frame: { x: 0.35, y: 0.122, width: 0.658, height: 0.06 },
      }),
    ];
    const { tree, pick, places } = placesOf(views, { text: "Buy" });

    expect(places).toHaveLength(1);
    expect(countedMatches(tree, { text: "Buy" }, pick)).toHaveLength(1);
  });

  it.each([
    ["before", true],
    ["after", false],
  ])("names an element when a label %s its control shares the control's frame", (_where, first) => {
    const group = n({
      label: "Save",
      identifier: "row",
      frame: { x: 0, y: 0.1, width: 1, height: 0.1 },
    });
    const frame = { x: 0.7, y: 0.12, width: 0.2, height: 0.05 };
    const button = n({ role: "Button", label: "Save", identifier: "row", frame });
    const text = n({ role: "TextView", label: "Save", frame });
    const { places } = placesOf(first ? [group, text, button] : [group, button, text], {
      text: "Save",
    });

    expect(places).toHaveLength(1);
    expect([button, text]).toContain(places[0]!.node);
  });

  it("says a Mac menu decides the place of a menu item over a window button of its text", () => {
    const item = n({
      role: "AXMenuItem",
      label: "Copy",
      layer: 1,
      frame: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
    });
    const button = n({
      role: "AXButton",
      label: "Copy",
      frame: { x: 0.12, y: 0.205, width: 0.1, height: 0.04 },
    });
    const { places } = placesOf([button, item], { text: "Copy" });

    expect(places).toEqual([
      { at: button, node: item, matches: [item, button], coverDecides: true },
    ]);
  });

  it("follows the pick's tier when only a hidden match names the text whole, as the action does", () => {
    const hiddenJoin = n({
      label: "Join",
      hidden: true,
      frame: { x: 0.1, y: 0.2, width: 0.1, height: 0.05 },
    });
    const joinNow = n({
      role: "Button",
      label: "Join now",
      frame: { x: 0.1, y: 0.5, width: 0.3, height: 0.05 },
    });
    const joinLater = n({
      role: "Button",
      label: "Join later",
      frame: { x: 0.1, y: 0.7, width: 0.3, height: 0.05 },
    });
    const { places } = placesOf([hiddenJoin, joinNow, joinLater], { text: "Join" });

    expect(places.map((p) => [p.at, p.node])).toEqual([
      [joinNow, joinNow],
      [joinLater, joinLater],
    ]);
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

// A cell with the id of the control inside it, off its center: a tap on the
// cell's center reaches no control.
function buyCell(y: number): DescribeNode[] {
  return [
    n({
      role: "Cell",
      label: "Buy",
      identifier: "item",
      frame: { x: 0, y, width: 1, height: 0.1 },
    }),
    n({
      role: "Button",
      label: "Buy",
      identifier: "item",
      frame: { x: 0.8, y: y + 0.02, width: 0.12, height: 0.05 },
    }),
  ];
}

// A SwiftUI row: the row and the views inside it carry one id.
function swiftUiRow(y: number): DescribeNode[] {
  return [
    n({ role: "AXButton", identifier: "row", frame: { x: 0, y, width: 1, height: 0.08 } }),
    n({
      role: "AXStaticText",
      label: "Title",
      identifier: "row",
      frame: { x: 0.21, y: y + 0.02, width: 0.4, height: 0.03 },
    }),
    n({
      role: "AXImage",
      identifier: "row",
      frame: { x: 0.05, y: y + 0.015, width: 0.05, height: 0.05 },
    }),
  ];
}

// Rows that name the station, each holding a label with the same text.
const LIST = n({
  role: "List",
  identifier: "list",
  frame: { x: 0, y: 0.1, width: 1, height: 0.7 },
});
function labelledRows(label: Partial<DescribeNode> = {}): DescribeNode[] {
  return ROW_Y.flatMap((y) => [
    n({ role: "Row", label: STATION, frame: { x: 0.02, y, width: 0.9, height: 0.1 } }),
    n({
      role: "TextView",
      label: STATION,
      frame: { x: 0.03, y: y + 0.03, width: 0.3, height: 0.04 },
      ...label,
    }),
  ]);
}

describe("a selector's index on a place of several matches", () => {
  it("presses the control of a same-id cell, as the selector without index does", async () => {
    serve(buyCell(0.2));

    const { warning } = await record("tap: { id: item, index: 3 }");
    await replay(v3("  - tap: { id: item, index: 0 }\n"));
    await replay(v3("  - tap: { id: item }\n"));

    expect(warning).toMatch(/index was not needed/);
    const button = { x: expect.closeTo(0.86, 9), y: expect.closeTo(0.245, 9) };
    expect(taps).toEqual([button, button, button]);
  });

  it("records a tap on a row whose same-id views each reach a little past the one around them", async () => {
    serve([
      n({
        role: "Cell",
        label: "Buy",
        identifier: "item",
        frame: { x: 0, y: 0.1, width: 0.5, height: 0.1 },
      }),
      n({
        role: "Group",
        label: "Buy",
        identifier: "item",
        frame: { x: 0, y: 0.11, width: 0.504, height: 0.08 },
      }),
      n({
        role: "Button",
        label: "Buy",
        identifier: "item",
        frame: { x: 0.3, y: 0.12, width: 0.208, height: 0.05 },
      }),
    ]);

    const plain = await record("tap: { text: Buy }");
    const indexed = await record("tap: { text: Buy, index: 1 }");

    expect(plain.message).toBe("Recorded step 1.");
    expect(indexed.warning).toMatch(/index was not needed/);
    const button = { x: expect.closeTo(0.404, 9), y: expect.closeTo(0.145, 9) };
    expect(taps).toEqual([button, button]);
  });

  it("presses in a SwiftUI row what the selector presses when only that row shows", async () => {
    serve(swiftUiRow(0.5));
    await replay(v3("  - tap: { id: row }\n"));
    serve([...swiftUiRow(0.2), ...swiftUiRow(0.5)]);

    await replay(v3("  - tap: { id: row, index: 1 }\n"));

    expect(taps).toHaveLength(2);
    expect(taps[1]).toEqual(taps[0]);
  });

  it("counts a region's rows once each, and presses the row a field-less selector takes", async () => {
    serve([LIST, ...labelledRows()]);
    const refused = await record("tap: { any: true, within: { id: list } }");
    await record("tap: { any: true, within: { id: list }, index: 2 }", "indexed");
    serve([LIST, ...labelledRows().slice(4)]);

    await replay(v3("  - tap: { any: true, within: { id: list } }\n"));

    expect(refused.message).toMatch(/^Not recorded: \* within \(id="list"\) matches 3 elements/);
    expect(refused.message).toContain("add index with the number");
    expect(taps).toHaveLength(2);
    expect(taps[0]).toEqual(taps[1]);
  });

  it("offers no index when a cover decides each row's match, and a replay judges the row", async () => {
    serve(labelledRows({ coveredBy: 'Toast "Saved"' }));

    const refused = await record(`tap: { text: ${STATION} }`);
    const indexed = await record(`tap: { text: ${STATION}, index: 1 }`, "indexed");
    const hidden = await replay(v3(`  - assert: { hidden: { text: ${STATION}, index: 1 } }\n`));
    const tapped = await replay(v3(`  - tap: { text: ${STATION}, index: 1 }\n`));

    expect(refused.message).toMatch(/matches 4 elements/);
    expect(refused.message).not.toContain("index");
    expect(indexed.message).toMatch(/index=1 names a place with 2 matches/);
    expect(hidden.steps[0]).toMatchObject({ status: "fail" });
    expect(tapped.ok).toBe(true);
    expect(taps).toEqual([{ x: expect.closeTo(0.47, 9), y: expect.closeTo(0.45, 9) }]);
  });

  it("presses the row of each number, not a container that holds two rows", async () => {
    const twoRows = n({ role: "Group", frame: { x: 0.01, y: 0.19, width: 0.95, height: 0.33 } });
    serve([LIST, twoRows, ...labelledRows()]);

    await replay(
      v3(
        "  - tap: { any: true, within: { id: list }, index: 0 }\n" +
          "  - tap: { any: true, within: { id: list }, index: 1 }\n"
      )
    );

    expect(taps).toEqual([rowCenter(ROW_Y[0]!), rowCenter(ROW_Y[1]!)]);
  });

  it("offers no index when a bare-string scope's id and text lookups both fill the list", async () => {
    const card = (y: number, own: Partial<DescribeNode>, del: Partial<DescribeNode> = {}) => [
      n({ role: "Card", ...own, frame: { x: 0, y, width: 1, height: 0.15 } }),
      n({
        role: "Button",
        label: "Delete",
        frame: { x: 0.7, y: y + 0.05, width: 0.2, height: 0.05 },
        ...del,
      }),
    ];
    serve([
      ...card(0.1, { identifier: "Card" }, { coveredBy: 'Toast "Saved"' }),
      ...card(0.4, { label: "Card" }),
      ...card(0.7, { label: "Card" }),
    ]);

    const { message } = await record("tap: { text: Delete, within: Card }");

    expect(message).toMatch(/^Not recorded: .* matches 3 elements/);
    expect(message).not.toContain("index");
  });

  it("names the id lookup of a bare string in the map form it offers", async () => {
    serve(BOARD.slice(0, 4));

    const { message } = await record("tap: row-delete");

    expect(message).toContain('send { id: "row-delete", index: <number> }');
  });

  it("shows the selector as saved in resolved, with or without a var", async () => {
    serve([
      n({ role: "Button", label: "Save", frame: { x: 0.1, y: 0.8, width: 0.3, height: 0.05 } }),
    ]);

    const plain = await record("tap: { text: Save, index: 1 }", "plain");
    const withVar = await record('tap: { text: "{{var:LABEL}}", index: 1 }', "var", {
      LABEL: "Save",
    });

    for (const { resolved } of [plain, withVar]) {
      expect(resolved).toEqual([expect.objectContaining({ selector: 'text="Save"' })]);
    }
  });

  it("says why a state check misses without the index it cannot apply there", async () => {
    serve([
      n({
        role: "Switch",
        label: "Wi-Fi",
        checkable: true,
        checked: false,
        frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
      }),
    ]);

    const result = await replay(
      v3("  - assert: { visible: { role: Switch, checked: true, index: 0 } }\n")
    );

    expect(result.steps[0]!.reason).toContain('role="Switch" shows, but not with checked=true');
  });

  it("types into the one field it matches as it moves, with no focus wait", async () => {
    const field = (y: number, focused = false) =>
      n({
        role: "EditText",
        label: "Name",
        ...(focused ? { focused } : {}),
        frame: { x: 0.1, y, width: 0.8, height: 0.05 },
      });
    // Keyboard avoidance moves the field up once it is tapped. A focus wait
    // reads the tree until the focus shows on the field.
    let readsBeforeTyping = 0;
    currentTree = () => {
      if (taps.length > 0 && !sent.includes("keyboard")) readsBeforeTyping++;
      return root(taps.length === 0 ? [field(0.7)] : [field(0.3, true)]);
    };

    const { message } = await record("type: { into: { text: Name, index: 4 }, text: Ada }");

    expect(message).toBe("Recorded step 1.");
    expect(sent).toContain("keyboard");
    expect(readsBeforeTyping).toBe(1);
  });
});

// A row that holds a Like button, as a feed shows a post.
function likeRow(y: number, covered = false): DescribeNode[] {
  return [
    n({ role: "Row", label: "Like", frame: { x: 0.02, y, width: 0.9, height: 0.1 } }),
    n({
      role: "Button",
      label: "Like",
      frame: { x: 0.03, y: y + 0.02, width: 0.15, height: 0.05 },
      ...(covered ? { coveredBy: 'Toast "Saved"' } : {}),
    }),
  ];
}
const rowCenter = (y: number) => ({ x: expect.closeTo(0.47, 9), y: expect.closeTo(y + 0.05, 9) });
const likeCenter = (y: number) => ({
  x: expect.closeTo(0.105, 9),
  y: expect.closeTo(y + 0.045, 9),
});

describe("a selector's index on a place where a cover decides the match", () => {
  it("refuses an index on one row as the selector without it is refused", async () => {
    serve(likeRow(0.2, true));

    const plain = await record("tap: { text: Like }");
    const indexed = await record("tap: { text: Like, index: 0 }", "indexed");
    const past = await record("tap: { text: Like, index: 1 }", "past");

    expect(plain.message).toMatch(/^Not recorded: text="Like" matches 2 elements/);
    expect(indexed.message.split("\n")).toEqual([
      'Not recorded: text="Like" index=0 names a place with 2 matches, so no tap was sent. The matches:',
      ' 0. Row "Like"  (0.02,0.2,0.9,0.1)',
      ' 1. Button "Like" covered  (0.03,0.22,0.15,0.05)',
      "The step takes the larger match only while the smaller one is covered or hidden, so " +
        "index cannot tell them apart.",
      "Send the step again with a selector that matches only the one you mean: add within, " +
        "next, has, or a role. Or add an await step before this one for the covered match, with " +
        "a selector that does not match the larger one (such as its role), then send this step " +
        "again. The e2e test file did not change.",
    ]);
    expect(past.message).toContain('text="Like" matches one element, so index 1 names none');
    for (const step of [indexed, past]) {
      expect(step.warning).toBeUndefined();
      expect(step.changed).toBe(false);
    }
    expect(taps).toEqual([]);
  });

  it.each([
    ["the button is hidden", { hidden: true }],
    ["the covered button is hidden too", { hidden: true, coveredBy: 'Toast "Saved"' }],
  ] as const)("offers no wait when %s, which a wait cannot end", async (_what, patch) => {
    const [row, like] = likeRow(0.2);
    serve([row!, { ...like!, ...patch }]);

    const { message } = await record("tap: { text: Like, index: 0 }");

    expect(message).toMatch(/index=0 names a place with 2 matches/);
    expect(message).not.toContain("await");
    expect(taps).toEqual([]);
  });

  it("records an index once the await it names for the covered match ends", async () => {
    const steps = [
      "await: { visible: { role: Button, text: Like, index: 1 } }",
      "tap: { text: Like, index: 1 }",
    ];
    // Row 1's button is covered until a tree read after the wait starts.
    let reads = 0;
    currentTree = () => root(ROW_Y.flatMap((y, i) => likeRow(y, i === 1 && reads++ < 2)));

    const refused = await record(steps[1]!, "covered");
    reads = 0;
    const waited = await record(steps[0]!);
    const readsWaited = reads;
    const tapped = await record(steps[1]!);

    expect(refused.message).toMatch(/index=1 names a place with 2 matches/);
    expect(waited.message).toBe("Recorded step 1.");
    expect(readsWaited).toBeGreaterThan(2);
    expect(tapped.message).toBe("Recorded step 1.");
    expect(taps).toEqual([likeCenter(0.4)]);
  });

  it("offers an index for same-id cells whose buttons are covered, where each cell takes the tap", async () => {
    const cells = [0.2, 0.5].flatMap((y) => {
      const [cell, button] = buyCell(y);
      return [cell!, { ...button!, coveredBy: 'Toast "Saved"' }];
    });
    serve(cells);

    const plain = await record("tap: { id: item }");
    const indexed = await record("tap: { id: item, index: 1 }", "indexed");

    expect(plain.message).toContain("add index with the number");
    expect(indexed.message).toBe("Recorded step 1.");
    expect(taps).toEqual([{ x: expect.closeTo(0.5, 9), y: expect.closeTo(0.55, 9) }]);
  });

  it("takes the button once nothing covers it, and saves the step without the index", async () => {
    serve(likeRow(0.2));

    const { warning } = await record("tap: { text: Like, index: 0 }");

    expect(warning).toMatch(/index was not needed/);
    expect(taps).toEqual([likeCenter(0.2)]);
  });

  it("takes a same-id cell whose button is covered, as the selector without index does", async () => {
    const [cell, button] = buyCell(0.2);
    serve([
      cell!,
      { ...button!, coveredBy: 'Toast "Saved"' },
      n({ role: "Text", label: "Buy", frame: { x: 0.05, y: 0.22, width: 0.3, height: 0.05 } }),
    ]);

    const { message } = await record("tap: { text: Buy, index: 0 }");

    expect(message).toBe("Recorded step 1.");
    expect(taps).toEqual([{ x: expect.closeTo(0.5, 9), y: expect.closeTo(0.25, 9) }]);
  });

  it("offers no index when a cover decides every row, and refuses each number", async () => {
    serve(ROW_Y.flatMap((y) => likeRow(y, true)));

    const plain = await record("tap: { text: Like }");
    const indexed = await record("tap: { text: Like, index: 1 }", "indexed");
    await replay(v3("  - tap: { text: Like, index: 1 }\n"));
    serve(ROW_Y.flatMap((y) => likeRow(y)));
    await replay(v3("  - tap: { text: Like, index: 1 }\n"));

    expect(plain.message).toMatch(/matches 4 elements/);
    expect(plain.message).not.toContain("index");
    expect(indexed.message).toMatch(/index=1 names a place with 2 matches/);
    expect(indexed.message).toContain(' 0. Row "Like"  (0.02,0.4,0.9,0.1)');
    expect(indexed.changed).toBe(false);
    expect(taps).toEqual([rowCenter(0.4), likeCenter(0.4)]);
  });

  it("offers an index when a cover decides only some rows, and takes a row it does not decide", async () => {
    serve(ROW_Y.flatMap((y, i) => likeRow(y, i === 0)));

    const plain = await record("tap: { text: Like }");
    const free = await record("tap: { text: Like, index: 1 }", "free");
    const covered = await record("tap: { text: Like, index: 0 }", "covered");

    expect(plain.message).toContain("add index with the number");
    expect(free.message).toBe("Recorded step 1.");
    expect(covered.message).toMatch(/index=0 names a place with 2 matches/);
    expect(taps).toEqual([likeCenter(0.4)]);
  });
});

describe("a selector's index on a scroll-to", () => {
  const scroller = (y: number, rows: string[]) =>
    n({
      role: "ScrollView",
      scrollable: true,
      frame: { x: 0, y, width: 1, height: 0.3 },
      children: rows.map((label, k) =>
        n({ role: "TextView", label, frame: { x: 0, y: y + k * 0.06, width: 1, height: 0.05 } })
      ),
    });

  it("decides once whether the container drops its index, and saves the step as decided", async () => {
    // One container until a swipe, then a second one shows below it.
    currentTree = () =>
      root(
        sent.includes("gesture-swipe")
          ? [scroller(0.1, ["A", "Zed"]), scroller(0.5, ["B"])]
          : [scroller(0.1, ["A"])]
      );

    const { message, warning } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { role: ScrollView, index: 1 } }"
    );

    expect(message).toBe("Recorded step 1.");
    expect(warning).toMatch(/index was not needed/);
    expect(parseFlow(await fs.readFile(filePath("board"), "utf8")).steps[0]).toMatchObject({
      within: { role: "ScrollView" },
    });
    expect(
      (parseFlow(await fs.readFile(filePath("board"), "utf8")).steps[0] as { within: object })
        .within
    ).not.toHaveProperty("index");
  });

  it("swipes in the container it took when a second one shows after a swipe", async () => {
    const swiped = () => sent.filter((id) => id === "gesture-swipe").length;
    currentTree = () =>
      root(
        swiped() === 0
          ? [scroller(0.1, ["A"])]
          : swiped() === 1
            ? [scroller(0.1, ["A"]), scroller(0.5, ["B"])]
            : [scroller(0.1, ["A", "Zed"]), scroller(0.5, ["B"])]
      );

    const { message } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { role: ScrollView, index: 1 } }"
    );

    expect(message).toBe("Recorded step 1.");
    expect(swipes).toHaveLength(2);
    for (const { y } of swipes) expect(y).toBeLessThan(0.4);
  });

  it("keeps a container index it kept on the first read, also when one container is left", async () => {
    currentTree = () =>
      root(
        sent.includes("gesture-swipe")
          ? [scroller(0.5, ["B"])]
          : [scroller(0.1, ["A"]), scroller(0.5, ["B"])]
      );

    const { message, changed } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { role: ScrollView, index: 1 } }"
    );

    expect(message).toContain('role="ScrollView" matches one element, so index 1 names none');
    expect(changed).toBe(false);
    expect(swipes).toHaveLength(1);
  });

  it("fails a container index past the end with the count", async () => {
    serve([scroller(0.1, ["A"]), scroller(0.5, ["B"])]);

    const { message } = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { role: ScrollView, index: 5 } }"
    );

    expect(message).toContain('role="ScrollView" matches 2 elements, so index 5 names none');
  });

  it("says a container or from count holds only the matches before the cut", async () => {
    const handle = (x: number) =>
      n({ identifier: "handle", frame: { x, y: 0.85, width: 0.2, height: 0.05 } });
    serve([scroller(0.1, ["A"]), scroller(0.5, ["B"]), handle(0.1), handle(0.6)]);
    truncated = true;

    const within = await record(
      "scroll-to: { target: { text: Zed }, direction: down, within: { role: ScrollView, index: 5 } }",
      "within"
    );
    const from = await record(
      "scroll-to: { target: { text: Zed }, direction: down, from: { id: handle, index: 7 } }",
      "from"
    );

    const cut = ": the UI tree was cut at a size limit";
    expect(within.message).toContain(
      `role="ScrollView" matches 2 elements before the cut, so index 5 names none${cut}`
    );
    expect(from.message).toContain(
      `scroll-to.from: id="handle" matches 2 elements before the cut, so index 7 names none${cut}`
    );
  });

  it("checks a from index while recording, also when the target shows", async () => {
    const handle = (y: number) =>
      n({ role: "View", identifier: "handle", frame: { x: 0.4, y, width: 0.2, height: 0.05 } });
    const zed = n({ label: "Zed", frame: { x: 0.1, y: 0.85, width: 0.3, height: 0.05 } });
    const step =
      "scroll-to: { target: { text: Zed }, direction: down, from: { id: handle, index: 7 } }";
    serve([handle(0.3), handle(0.6), zed]);
    const past = await record(step, "past");
    serve([handle(0.3), zed]);

    const sole = await record(step, "sole");

    expect(past.message).toContain(
      'scroll-to.from: id="handle" matches 2 elements, so index 7 names none'
    );
    expect(past.changed).toBe(false);
    expect(sole.warning).toMatch(/index was not needed/);
    expect(parseFlow(await fs.readFile(filePath("sole"), "utf8")).steps[0]).toMatchObject({
      from: { selector: { identifier: "handle" } },
    });
    expect(await fs.readFile(filePath("sole"), "utf8")).not.toContain("index");
  });
});

describe("a selector's index on a cut tree", () => {
  it("says the count holds only the matches before the cut, with the cut remedy", async () => {
    serve(stations());
    truncated = true;

    const tap = await replay(v3(`  - tap: { text: ${STATION}, index: 5 }\n`));
    const check = await replay(v3(`  - assert: { visible: { text: ${STATION}, index: 5 } }\n`));

    for (const step of [tap.steps[0]!, check.steps[0]!]) {
      expect(step.reason).toContain(
        `text="${STATION}" matches 3 elements before the cut, so index 5 names none: the UI ` +
          "tree was cut at a size limit"
      );
    }
  });

  it("warns a hidden check and a when: guard that more can match past the cut", async () => {
    serve(stations());
    truncated = true;

    const result = await replay(
      v3(
        [
          `  - assert: { hidden: { text: ${STATION}, index: 5 } }`,
          `  - when: { visible: { text: ${STATION}, index: 5 } }`,
          "    steps:",
          "      - tap: { text: Nowhere }",
          "",
        ].join("\n")
      )
    );

    const counted = `text="${STATION}" matches 3 elements before the cut, so index 5 names none`;
    expect(result.steps[0]!.warning).toContain(counted);
    expect(result.steps[1]!.warning).toContain(counted);
    expect(taps).toEqual([]);
  });
});

describe("a selector's index on a type step that clears its field", () => {
  const field = (y: number) =>
    n({ role: "EditText", label: "Name", frame: { x: 0.1, y, width: 0.8, height: 0.06 } });

  it("clears the field at the index, and drops an index that one field does not need", async () => {
    serve([field(0.2), field(0.4)]);
    const indexed = await record(
      "type: { into: { text: Name, index: 1 }, text: Ada, clear: true }",
      "indexed"
    );
    serve([field(0.4)]);

    const sole = await record("type: { into: { text: Name, index: 3 }, text: Ada, clear: true }");

    expect(indexed.message).toBe("Recorded step 1.");
    expect(sole.warning).toMatch(/index was not needed/);
    expect(taps).toEqual(
      [0, 1].map(() => ({ x: expect.closeTo(0.5, 9), y: expect.closeTo(0.43, 9) }))
    );
    expect(keys.filter((k) => k.text !== undefined)).toEqual(
      [0, 1].map(() => expect.objectContaining({ text: "Ada", clear: true }))
    );
    expect(parseFlow(await fs.readFile(filePath("indexed"), "utf8")).steps[0]).toMatchObject({
      into: { text: "Name", index: 1 },
      clear: true,
    });
    expect(parseFlow(await fs.readFile(filePath("board"), "utf8")).steps[0]).toMatchObject({
      into: { text: "Name" },
      clear: true,
    });
    expect(await fs.readFile(filePath("board"), "utf8")).not.toContain("index");
  });
});

describe("a selector's index on a miss", () => {
  it("adds the library note to the count on a read without the app's library", async () => {
    serve(stations());
    hitCheckMissing = { cause: "not-connected", bundleId: "com.example.app" };

    const result = await replay(v3(`  - tap: { text: ${STATION}, index: 5 }\n`));

    expect(result.steps[0]!.reason).toContain(
      `text="${STATION}" matches 3 elements, so index 5 names none. The Argent library in ` +
        "com.example.app is not connected"
    );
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

  it("says both hints when the unknown keys need both", () => {
    const refusal = (() => {
      try {
        parse("tap: { text: Save, contains: Sa, nth: 1 }");
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    })();

    expect(refusal).toContain("{ equals: <text> } for the whole text");
    expect(refusal).toContain("To take one of several matches, add `index`");
  });

  it("is refused by the writer as a fraction, and on a scroll-to target", () => {
    const tap = parse("tap: { text: Save, index: 1 }");
    (tap.steps[0] as { selector: { index: number } }).selector.index = 1.5;
    const scroll = parse("scroll-to: { target: Zed }");
    (scroll.steps[0] as { target: { index?: number } }).target.index = 1;

    expect(() => serializeFlow(tap)).toThrow(/`index` must be a whole number from 0/);
    expect(() => serializeFlow(scroll)).toThrow(/scroll-to.target takes no `index`/);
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
