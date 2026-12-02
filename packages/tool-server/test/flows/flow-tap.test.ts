import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

// Serve the flow tree directly: flows resolve selectors against the platform's
// full-hierarchy source and hard-fail rather than degrade to the AX tree, so
// these unit tests stub the tree fetch itself.
let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "native-devtools",
  })),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, parseFlow } from "../../src/tools/flows/flow-utils";
import { waitForFrame } from "../../src/tools/flows/flow-actions";
import { resolveDevice } from "../../src/utils/device-info";
import { KEYBOARD_COVER, stampKeyboardCovers } from "../../src/utils/ui-tree-match";
import { useMacosAppsFlag } from "../helpers/macos-apps-flag";

const DEVICE = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape
let tmpDir: string;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

function screen(children: DescribeNode[]): DescribeNode {
  return n({ role: "AXWindow", frame: { x: 0, y: 0, width: 1, height: 1 }, children });
}

/**
 * A screen with the on-screen keyboard up, as the iOS and Android flow trees
 * serve it: a new tree per read, each app element where the keys draw covered
 * by the keyboard.
 */
function keyboardScreen(children: DescribeNode[]): DescribeNode {
  const tree = structuredClone(screen(children));
  stampKeyboardCovers(tree);
  return tree;
}

/** Registry that records every gesture tool invocation's args. */
function mockRegistry(calls: Array<{ tool: string; args: Record<string, unknown> }>): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "list-devices") return { devices: [] };
      calls.push({ tool: id, args });
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function writeFlow(name: string, yaml: Parameters<typeof serializeFlow>[0]): Promise<void> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.yaml`), serializeFlow(yaml), "utf8");
}

function asRun(r: FlowRunResult | { notice: string }): FlowRunResult {
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r;
}

async function run(
  name: string,
  device = DEVICE
): Promise<FlowRunResult & { calls: Array<{ tool: string; args: Record<string, unknown> }> }> {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const tool = createRunFlowTool(mockRegistry(calls));
  const result = asRun(await tool.execute({}, { name, project_root: tmpDir, device }));
  return Object.assign(result, { calls });
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-gestures-"));
  currentTree = () => screen([]);
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("tap times: parse/serialize", () => {
  it("round-trips the options form and the coordinate form", () => {
    const flow = {
      executionPrerequisite: "",
      steps: [
        { kind: "tap" as const, selector: { text: "Photo", loose: true }, times: 2 },
        { kind: "tap" as const, selector: { identifier: "map" }, times: 3 },
        { kind: "tap" as const, x: 0.5, y: 0.5, times: 2 },
        { kind: "tap" as const, selector: { text: "Plain", loose: true } },
      ],
    };
    expect(parseFlow(serializeFlow(flow)).steps).toEqual(flow.steps);
  });

  it("serializes the canonical minimal spelling", () => {
    const yaml = serializeFlow({
      executionPrerequisite: "",
      steps: [
        { kind: "tap", selector: { text: "Photo", loose: true }, times: 2 },
        { kind: "tap", selector: { text: "Plain", loose: true } },
      ],
    });
    // Options form only when an option is present; plain taps stay bare.
    expect(yaml).toContain("on: Photo");
    expect(yaml).toContain("times: 2");
    expect(yaml).toContain("- tap: Plain");
  });

  it("parses `on` with the usual selector sugar; a bare on-form canonicalizes away", () => {
    const steps = parseFlow(
      "steps:\n" +
        '  - tap: { on: "Photo", times: 2 }\n' + // bare inside on = loose
        "  - tap: { on: { text: Photo }, times: 2 }\n" + // map inside on = strict
        '  - tap: { on: "Photo" }\n' // no options — plain loose tap
    ).steps;
    expect(steps).toEqual([
      { kind: "tap", selector: { text: "Photo", loose: true }, times: 2 },
      { kind: "tap", selector: { text: "Photo" }, times: 2 },
      { kind: "tap", selector: { text: "Photo", loose: true } },
    ]);
  });

  it("normalizes times: 1 to absent (round-trip stays inverse)", () => {
    const steps = parseFlow('steps:\n  - tap: { on: "Photo", times: 1 }\n').steps;
    expect(steps).toEqual([{ kind: "tap", selector: { text: "Photo", loose: true } }]);
    expect(serializeFlow({ executionPrerequisite: "", steps })).toContain("- tap: Photo");
  });

  it("rejects a text selector with no visible characters, both at parse and at serialize", () => {
    // The 0.15.0 QA repro: an icon-font tab bar exposed its Private Use Area
    // glyph (U+E163) as the accessibility label; the recorder wrote
    // `tap: { text: <PUA> }` — YAML that DISPLAYS as `text:` (empty) — and
    // replay green-lit against it. Such selectors must be refused loudly.
    expect(() => parseFlow('steps:\n  - tap: { text: "\\uE163" }\n')).toThrow(/visible character/i);
    // Zero-width-only text is the same class; plain-empty already fails min(1).
    expect(() => parseFlow('steps:\n  - tap: { text: "\\u200B" }\n')).toThrow(/visible character/i);
    expect(() => parseFlow('steps:\n  - tap: { text: "" }\n')).toThrow();
    // Serialization boundary guards the strict map spelling too — a hand-built
    // selector can't write a flow file whose selector displays as empty.
    expect(() =>
      serializeFlow({
        executionPrerequisite: "",
        steps: [{ kind: "tap", selector: { text: "\uE163" } }],
      })
    ).toThrow(/visible character/i);
    // Text that merely contains an icon glyph next to real text stays valid.
    expect(parseFlow('steps:\n  - tap: { text: "\\uE163 Explore" }\n').steps).toEqual([
      { kind: "tap", selector: { text: "\uE163 Explore" } },
    ]);
  });

  it("rejects selector fields alongside times with the nested-selector hint", () => {
    // zod would silently STRIP times from a selector map — this must be loud.
    expect(() => parseFlow('steps:\n  - tap: { text: "Test", times: 2 }\n')).toThrow(
      /options form takes a nested selector/i
    );
  });

  it("rejects malformed options forms", () => {
    expect(() => parseFlow("steps:\n  - tap: { times: 2 }\n")).toThrow(/needs a target/i);
    expect(() => parseFlow("steps:\n  - tap: { on: A, foo: 1 }\n")).toThrow(
      /accepts only \{ on, times, button, modifiers \}/i
    );
    // Coordinates never sit next to option keys — the old mixed spelling and
    // stray x/y both get the nested-point hint.
    for (const mixed of ["{ on: A, x: 0.5, y: 0.5 }", "{ x: 0.5, y: 0.5, times: 2 }"]) {
      expect(() => parseFlow(`steps:\n  - tap: ${mixed}\n`)).toThrow(
        /options form takes a nested point/i
      );
    }
  });

  it("validates the times value on both target kinds", () => {
    for (const bad of ["0", "11", "1.5", '"2"']) {
      expect(() => parseFlow(`steps:\n  - tap: { on: A, times: ${bad} }\n`)).toThrow(
        /times must be an integer between 1 and 10/i
      );
    }
    expect(() => parseFlow("steps:\n  - tap: { on: { x: 0.5, y: 0.5 }, times: 0 }\n")).toThrow(
      /times must be an integer between 1 and 10/i
    );
  });
});

describe("tap button: parse/serialize", () => {
  it("round-trips a right tap on a selector and on a point, alone and with times", () => {
    const flow = {
      executionPrerequisite: "",
      steps: [
        { kind: "tap" as const, selector: { identifier: "box.context" }, button: "right" as const },
        { kind: "tap" as const, x: 0.3, y: 0.4, button: "right" as const },
        {
          kind: "tap" as const,
          selector: { text: "Row", loose: true },
          times: 2,
          button: "right" as const,
        },
      ],
    };
    const yaml = serializeFlow(flow);
    expect(yaml).toContain("button: right");
    expect(parseFlow(yaml).steps).toEqual(flow.steps);
  });

  it("parses the options form with a button, and normalizes button: left to absent", () => {
    const steps = parseFlow(
      "steps:\n" +
        "  - tap: { on: { id: box.context }, button: right }\n" +
        "  - tap: { on: { x: 0.5, y: 0.5 }, button: right, times: 2 }\n" +
        '  - tap: { on: "Photo", button: left }\n'
    ).steps;
    expect(steps).toEqual([
      { kind: "tap", selector: { identifier: "box.context" }, button: "right" },
      { kind: "tap", x: 0.5, y: 0.5, times: 2, button: "right" },
      { kind: "tap", selector: { text: "Photo", loose: true } },
    ]);
    expect(serializeFlow({ executionPrerequisite: "", steps: [steps[2]!] })).toContain(
      "- tap: Photo"
    );
  });

  it("rejects an unknown button, a button with no target, and a button beside selector fields", () => {
    for (const bad of ["middle", "Right", "2", "true"]) {
      expect(() => parseFlow(`steps:\n  - tap: { on: A, button: ${bad} }\n`)).toThrow(
        /tap\.button must be left or right/i
      );
    }
    expect(() => parseFlow("steps:\n  - tap: { button: right }\n")).toThrow(/needs a target/i);
    // zod would silently STRIP the button from a selector map, replaying a left click.
    expect(() => parseFlow("steps:\n  - tap: { id: box.context, button: right }\n")).toThrow(
      /options form takes a nested selector/i
    );
    expect(() => parseFlow("steps:\n  - tap: { x: 0.5, y: 0.5, button: right }\n")).toThrow(
      /options form takes a nested point/i
    );
  });
});

describe("tap modifiers: parse/serialize", () => {
  it("round-trips held keys on a selector and on a point, alone and with times and button", () => {
    const flow = {
      executionPrerequisite: "",
      steps: [
        {
          kind: "tap" as const,
          selector: { identifier: "row" },
          modifiers: ["command" as const],
        },
        { kind: "tap" as const, x: 0.3, y: 0.4, modifiers: ["shift" as const, "command" as const] },
        {
          kind: "tap" as const,
          selector: { text: "Row", loose: true },
          times: 2,
          button: "right" as const,
          modifiers: ["control" as const, "option" as const, "shift" as const, "command" as const],
        },
      ],
    };
    const yaml = serializeFlow(flow);
    expect(yaml).toContain("modifiers:");
    expect(parseFlow(yaml).steps).toEqual(flow.steps);
  });

  it("normalizes the keys to canonical order without repeats, and an empty list to absent", () => {
    const steps = parseFlow(
      "steps:\n" +
        "  - tap: { on: { id: row }, modifiers: [command, shift, shift] }\n" +
        "  - tap: { on: { x: 0.5, y: 0.5 }, modifiers: [option, control], times: 2 }\n" +
        '  - tap: { on: "Photo", modifiers: [] }\n'
    ).steps;
    expect(steps).toEqual([
      { kind: "tap", selector: { identifier: "row" }, modifiers: ["shift", "command"] },
      { kind: "tap", x: 0.5, y: 0.5, times: 2, modifiers: ["control", "option"] },
      { kind: "tap", selector: { text: "Photo", loose: true } },
    ]);
    expect(serializeFlow({ executionPrerequisite: "", steps: [steps[2]!] })).toContain(
      "- tap: Photo"
    );
  });

  it("rejects keys that are not a list of modifier names, keys with no target, and keys beside target fields", () => {
    for (const bad of [
      "command",
      "[cmd]",
      "[Command]",
      "[command, fn]",
      "[1]",
      "{ command: true }",
    ]) {
      expect(() => parseFlow(`steps:\n  - tap: { on: A, modifiers: ${bad} }\n`)).toThrow(
        /tap\.modifiers must be a list of control, option, shift, command/i
      );
    }
    expect(() => parseFlow("steps:\n  - tap: { modifiers: [command] }\n")).toThrow(
      /tap with times, button or modifiers needs a target/i
    );
    // zod would silently STRIP the keys from a selector map, replaying a plain click.
    expect(() => parseFlow("steps:\n  - tap: { id: row, modifiers: [command] }\n")).toThrow(
      /options form takes a nested selector/i
    );
    expect(() => parseFlow("steps:\n  - tap: { x: 0.5, y: 0.5, modifiers: [command] }\n")).toThrow(
      /options form takes a nested point/i
    );
  });
});

describe("tap targets: raw points", () => {
  it("parses a point bare and under `on`", () => {
    const steps = parseFlow(
      "steps:\n" +
        "  - tap: { x: 0.5, y: 0.6 }\n" +
        "  - tap: { on: { x: 0.5, y: 0.6 }, times: 2 }\n"
    ).steps;
    expect(steps).toEqual([
      { kind: "tap", x: 0.5, y: 0.6 },
      { kind: "tap", x: 0.5, y: 0.6, times: 2 },
    ]);
  });

  it("rejects a target mixing selector fields with coordinates", () => {
    expect(() => parseFlow('steps:\n  - tap: { on: { text: "Row", x: 0.5, y: 0.5 } }\n')).toThrow(
      /selector or x\/y coordinates, not both/i
    );
  });

  it("rejects malformed points", () => {
    expect(() => parseFlow('steps:\n  - tap: { x: "0.5", y: 0.5 }\n')).toThrow(
      /needs numeric x and y/i
    );
    expect(() => parseFlow("steps:\n  - tap: { x: 0.5 }\n")).toThrow(/needs numeric x and y/i);
    expect(() => parseFlow("steps:\n  - tap: { x: 0.5, y: 0.5, z: 1 }\n")).toThrow(
      /takes only \{ x, y \}/i
    );
  });

  it("rejects out-of-range coordinates", () => {
    for (const bad of [
      "{ x: 250, y: 0.5 }",
      "{ x: 0.5, y: -0.1 }",
      "{ x: .nan, y: 0.5 }",
      "{ x: 0.5, y: .inf }",
    ]) {
      expect(() => parseFlow(`steps:\n  - tap: ${bad}\n`)).toThrow(/normalized 0–1 fractions/i);
    }
    expect(parseFlow("steps:\n  - tap: { x: 0, y: 1 }\n").steps).toEqual([
      { kind: "tap", x: 0, y: 1 },
    ]);
  });
});

describe("tap times: execution", () => {
  it("resolves the selector once and dispatches one multi-tap gesture", async () => {
    currentTree = () =>
      screen([n({ label: "Photo", frame: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 } })]);
    await writeFlow("double", {
      executionPrerequisite: "",
      steps: [{ kind: "tap", selector: { text: "Photo", loose: true }, times: 2 }],
    });

    const result = await run("double");

    expect(result.ok).toBe(true);
    expect(result.calls).toEqual([
      { tool: "gesture-tap", args: { udid: DEVICE, x: 0.5, y: 0.5, clickCount: 2 } },
    ]);
  });

  it("sends no clickCount for a plain tap", async () => {
    currentTree = () =>
      screen([n({ label: "Photo", frame: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 } })]);
    await writeFlow("single", {
      executionPrerequisite: "",
      steps: [{ kind: "tap", selector: { text: "Photo", loose: true } }],
    });

    const result = await run("single");

    expect(result.ok).toBe(true);
    expect(result.calls[0]!.args).not.toHaveProperty("clickCount");
  });

  it.each([
    ["a touch device", undefined, /is a mouse right-click.*takes none\. .*long-press$/],
    // HarmonyOS refuses long-press too, and Chromium is a mouse platform.
    ["HarmonyOS", "harmony-127.0.0.1:5555", /is a mouse right-click.*harmony takes none$/],
    ["a Chromium app", "chromium-cdp-9222", /does not support it on chromium yet$/],
  ])("fails a right tap on %s before it reads the tree or taps", async (_name, device, reason) => {
    let reads = 0;
    currentTree = () => {
      reads++;
      return screen([n({ label: "Photo", frame: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 } })]);
    };
    await writeFlow("right-click", {
      executionPrerequisite: "",
      steps: [{ kind: "tap", selector: { text: "Photo", loose: true }, button: "right" }],
    });

    const result = await run("right-click", device);

    expect(result.ok).toBe(false);
    expect(result.steps[0]!.reason).toMatch(reason);
    // Only the screenshot every failed step attaches; no tap went out.
    expect(result.calls.map((c) => c.tool)).toEqual(["screenshot"]);
    expect(reads).toBe(0);
  });

  it.each([
    ["a touch device", undefined, /holds keyboard keys through a mouse click.*ios takes none$/],
    [
      "an Android device",
      "emulator-5554",
      /holds keyboard keys through a mouse click.*android takes none$/,
    ],
    [
      "a Chromium app",
      "chromium-cdp-9222",
      /holds keyboard keys.*does not support it on chromium yet$/,
    ],
  ])(
    "fails a tap holding keys on %s before it reads the tree or taps",
    async (_name, device, reason) => {
      let reads = 0;
      currentTree = () => {
        reads++;
        return screen([n({ label: "Photo", frame: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 } })]);
      };
      await writeFlow("held", {
        executionPrerequisite: "",
        steps: [{ kind: "tap", selector: { text: "Photo", loose: true }, modifiers: ["command"] }],
      });

      const result = await run("held", device);

      expect(result.ok).toBe(false);
      expect(result.steps[0]!.reason).toMatch(reason);
      expect(result.calls.map((c) => c.tool)).toEqual(["screenshot"]);
      expect(reads).toBe(0);
    }
  );

  it("dispatches clickCount on a coordinate multi-tap", async () => {
    await writeFlow("coord", {
      executionPrerequisite: "",
      steps: [{ kind: "tap", x: 0.3, y: 0.7, times: 3 }],
    });

    const result = await run("coord");

    expect(result.ok).toBe(true);
    expect(result.calls).toEqual([
      { tool: "gesture-tap", args: { udid: DEVICE, x: 0.3, y: 0.7, clickCount: 3 } },
    ]);
  });
});

describe("tap with the on-screen keyboard up", () => {
  afterEach(() => vi.useRealTimers());

  // Two keys over the bottom quarter; the right one, smaller than any app element, takes `right`.
  const keys = (right: Partial<DescribeNode> = {}) => [
    n({ label: "q", keyboard: true, frame: { x: 0, y: 0.75, width: 0.5, height: 0.25 } }),
    n({ keyboard: true, frame: { x: 0.75, y: 0.875, width: 0.25, height: 0.125 }, ...right }),
  ];
  const top = (label: string) => n({ label, frame: { x: 0, y: 0, width: 0.5, height: 0.5 } });
  // Centre (0.25, 0.8125), on the "q" key.
  const save = n({ label: "Save", frame: { x: 0, y: 0.75, width: 0.5, height: 0.125 } });
  const tapAt = (x: number, y: number) => ({ tool: "gesture-tap", args: { udid: DEVICE, x, y } });
  async function runSteps(steps: Parameters<typeof serializeFlow>[0]["steps"]) {
    await writeFlow("kb", { executionPrerequisite: "", steps });
    return run("kb");
  }
  /** Serve `next()` per read, 2s of fake Date apart, so the 7.5s action wait ends in a few reads. */
  function serveReads(next: () => DescribeNode): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    currentTree = () => {
      vi.setSystemTime(Date.now() + 2000);
      return next();
    };
  }

  it("taps the app's Done, not a smaller key labelled done", async () => {
    currentTree = () => keyboardScreen([top("Done"), ...keys({ label: "done" })]);
    const result = await runSteps([{ kind: "tap", selector: { text: "Done" } }]);
    expect(result.calls).toEqual([tapAt(0.25, 0.25)]);
  });

  it("goes on past an id lookup that finds only a key: bare `tap: Delete`", async () => {
    currentTree = () => keyboardScreen([top("Delete"), ...keys({ identifier: "delete" })]);
    const result = await runSteps([{ kind: "tap", selector: { text: "Delete", loose: true } }]);
    expect(result.calls).toEqual([tapAt(0.25, 0.25)]);
  });

  it("a condition does not see keys: hidden passes while only a key says done", async () => {
    currentTree = () => keyboardScreen([top("Title"), ...keys({ label: "done" })]);
    const result = await runSteps([
      { kind: "assert", condition: "hidden", selector: { text: "done" } },
    ]);
    expect(result.steps.map((s) => s.status)).toEqual(["pass"]);
  });

  it("fails a tap on an element under the keys and taps nothing", async () => {
    serveReads(() => keyboardScreen([save, ...keys()]));
    const result = await runSteps([{ kind: "tap", selector: { text: "Save" } }]);
    expect(result.steps[0]!.reason).toBe(
      'text="Save" is covered by the keyboard, so no tap was sent. Close the keyboard before ' +
        "this step, or bring the element above it with a scroll-to step."
    );
    expect(result.calls.filter((c) => c.tool === "gesture-tap")).toEqual([]);
  });

  it("taps the covered element once the keyboard closes during the wait", async () => {
    let reads = 0;
    serveReads(() => keyboardScreen(reads++ < 2 ? [save, ...keys()] : [save]));
    const result = await runSteps([{ kind: "tap", selector: { text: "Save" } }]);
    expect(result.calls).toEqual([tapAt(0.25, 0.8125)]);
    expect(reads).toBeGreaterThan(2);
  });

  it("swipes to an element under the keys, but not from one", async () => {
    serveReads(() => keyboardScreen([top("Card"), save, ...keys()]));
    const card = { selector: { text: "Card" } };
    const covered = { selector: { text: "Save" } };
    const from = await runSteps([{ kind: "swipe", from: covered, to: card }]);
    expect(from.steps[0]!.reason).toContain("is covered by the keyboard, so no swipe was sent");
    expect(from.calls.filter((c) => c.tool === "gesture-swipe")).toEqual([]);
    const to = await runSteps([{ kind: "swipe", from: card, to: covered }]);
    expect(to.steps[0]!.status).toBe("pass");
  });

  it("reports a swipe end that matches nothing before a `from` the keys cover", async () => {
    serveReads(() => keyboardScreen([save, ...keys()]));
    const result = await runSteps([
      {
        kind: "swipe",
        from: { selector: { text: "Save" } },
        to: { selector: { text: "Nowhere" } },
      },
    ]);
    expect(result.steps[0]!.reason).toContain('text="Nowhere"');
    expect(result.steps[0]!.reason).not.toContain("covered");
    expect(result.calls.filter((c) => c.tool === "gesture-swipe")).toEqual([]);
  });

  // The gate reads the cover the tree source stamped, on every device whose
  // source stamps it: no keys need to be in the tree.
  it.each([
    ["an iOS simulator", DEVICE],
    ["a physical iPhone", "00008110-000978540290401E"],
    ["an Android device", "emulator-5554"],
  ])("refuses a tap on a leaf the keyboard covers on %s", async (_name, device) => {
    serveReads(() => screen([n({ ...save, coveredBy: KEYBOARD_COVER })]));
    await writeFlow("kb-cover", {
      executionPrerequisite: "",
      steps: [{ kind: "tap", selector: { text: "Save" } }],
    });
    const result = await run("kb-cover", device);
    expect(result.steps[0]!.reason).toBe(
      'text="Save" is covered by the keyboard, so no tap was sent. Close the keyboard before ' +
        "this step, or bring the element above it with a scroll-to step."
    );
    expect(result.calls.filter((c) => c.tool === "gesture-tap")).toEqual([]);
  });
});

describe("tap modifiers: execution on a Mac app", () => {
  useMacosAppsFlag();
  const MAC = "macos-app-com.example.app";

  it("passes the held keys to gesture-tap beside clickCount and button", async () => {
    await writeFlow("mac-held", {
      executionPrerequisite: "",
      steps: [
        { kind: "tap", x: 0.3, y: 0.7, modifiers: ["shift", "command"] },
        { kind: "tap", x: 0.5, y: 0.5, times: 2, button: "right", modifiers: ["option"] },
        { kind: "tap", x: 0.2, y: 0.2 },
      ],
    });

    const result = await run("mac-held", MAC);

    expect(result.ok).toBe(true);
    expect(result.calls).toEqual([
      { tool: "gesture-tap", args: { udid: MAC, x: 0.3, y: 0.7, modifiers: ["shift", "command"] } },
      {
        tool: "gesture-tap",
        args: { udid: MAC, x: 0.5, y: 0.5, clickCount: 2, button: "right", modifiers: ["option"] },
      },
      { tool: "gesture-tap", args: { udid: MAC, x: 0.2, y: 0.2 } },
    ]);
  });
});

describe("a target that cannot take the touch", () => {
  useMacosAppsFlag();
  afterEach(() => vi.useRealTimers());

  const IPHONE = "00008110-000978540290401E";
  const ANDROID = "emulator-5554";
  const CHROMIUM = "chromium-cdp-9222";
  const MAC = "macos-app-com.example.app";
  const TOAST = 'AXButton "Saved" id=toast';
  const DISMISS =
    "Add a step before this one that dismisses the cover, waits for it to close, or scrolls the " +
    "target away from it.";
  // Centre (0.25, 0.45).
  const save = (extra: Partial<DescribeNode> = {}) =>
    n({
      role: "AXButton",
      label: "Save",
      frame: { x: 0, y: 0.4, width: 0.5, height: 0.1 },
      ...extra,
    });
  const card = n({ label: "Card", frame: { x: 0, y: 0, width: 0.5, height: 0.2 } });
  const SAVE = { text: "Save" };

  /** Serve `next()` per read, 2s of fake Date apart, so the 7.5s action wait ends in a few reads. */
  function serveReads(next: () => DescribeNode): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    currentTree = () => {
      vi.setSystemTime(Date.now() + 2000);
      return next();
    };
  }
  async function runOn(device: string, steps: Parameters<typeof serializeFlow>[0]["steps"]) {
    await writeFlow("blocked", { executionPrerequisite: "", steps });
    return run("blocked", device);
  }
  /** What the run sent to the device, less the screenshot a failed step attaches. */
  const sent = (calls: Array<{ tool: string }>) =>
    calls.map((c) => c.tool).filter((t) => t !== "screenshot");

  it.each([
    ["an iOS simulator", DEVICE],
    ["a physical iPhone", IPHONE],
    ["an Android device", ANDROID],
    ["a Chromium app", CHROMIUM],
    ["a Mac app", MAC],
  ])(
    "refuses a tap on a covered element on %s, names the cover and sends nothing",
    async (_name, device) => {
      serveReads(() => screen([save({ coveredBy: TOAST })]));
      const result = await runOn(device, [{ kind: "tap", selector: SAVE }]);
      expect(result.steps[0]!.reason).toBe(
        `text="Save" is covered by ${TOAST}, so no tap was sent. ${DISMISS}`
      );
      expect(sent(result.calls)).toEqual([]);
    }
  );

  it.each([
    ["an iOS simulator", DEVICE],
    ["a Chromium app", CHROMIUM],
  ])("taps the element once a later read finds it free on %s", async (_name, device) => {
    let reads = 0;
    serveReads(() => screen([save(reads++ < 2 ? { coveredBy: TOAST } : {})]));
    const result = await runOn(device, [{ kind: "tap", selector: SAVE }]);
    expect(result.steps[0]!.status).toBe("pass");
    expect(result.calls.filter((c) => c.tool === "gesture-tap")).toEqual([
      { tool: "gesture-tap", args: { udid: device, x: 0.25, y: 0.45 } },
    ]);
    expect(reads).toBeGreaterThan(2);
  });

  it.each<[string, Parameters<typeof serializeFlow>[0]["steps"][number]]>([
    ["long-press", { kind: "long-press", selector: SAVE }],
    ["text", { kind: "type", into: SAVE, text: "abc" }],
    ["swipe", { kind: "swipe", from: { selector: SAVE }, to: { selector: { text: "Card" } } }],
    ["pinch", { kind: "pinch", selector: SAVE, scale: 2 }],
    ["rotate", { kind: "rotate", selector: SAVE, by: 90 }],
  ])("refuses a %s on a covered element and sends nothing", async (gesture, step) => {
    serveReads(() => screen([card, save({ coveredBy: TOAST })]));
    const result = await runOn(DEVICE, [step]);
    expect(result.steps[0]!.reason).toBe(
      `text="Save" is covered by ${TOAST}, so no ${gesture} was sent. ${DISMISS}`
    );
    expect(sent(result.calls)).toEqual([]);
  });

  it.each([
    ["a Chromium app", CHROMIUM],
    ["an iOS simulator", DEVICE],
    ["an Android device", ANDROID],
  ])("refuses to type into a covered field on %s", async (_name, device) => {
    serveReads(() => screen([save({ role: "AXTextField", coveredBy: TOAST })]));
    const result = await runOn(device, [{ kind: "type", into: SAVE, text: "abc" }]);
    expect(result.steps[0]!.reason).toBe(
      `text="Save" is covered by ${TOAST}, so no text was sent. ${DISMISS}`
    );
    expect(sent(result.calls)).toEqual([]);
  });

  it("swipes from a free element to a covered one: the finger only lifts there", async () => {
    currentTree = () => screen([card, save({ coveredBy: TOAST })]);
    const result = await runOn(DEVICE, [
      { kind: "swipe", from: { selector: { text: "Card" } }, to: { selector: SAVE } },
    ]);
    expect(result.steps[0]!.status).toBe("pass");
    expect(sent(result.calls)).toEqual(["gesture-swipe"]);
  });

  it("reports a swipe end that matches nothing before a covered `from`", async () => {
    serveReads(() => screen([save({ coveredBy: TOAST })]));
    const result = await runOn(DEVICE, [
      { kind: "swipe", from: { selector: SAVE }, to: { selector: { text: "Nowhere" } } },
    ]);
    expect(result.steps[0]!.reason).toContain('text="Nowhere"');
    expect(result.steps[0]!.reason).not.toContain("covered");
  });

  it("names a system alert with the remedy that taps it or grants the permission", async () => {
    serveReads(() => screen([save({ coveredBy: 'the system alert "Allow Camera?"' })]));
    const result = await runOn(DEVICE, [{ kind: "tap", selector: SAVE }]);
    expect(result.steps[0]!.reason).toBe(
      'text="Save" is covered by the system alert "Allow Camera?", so no tap was sent. Add a ' +
        "step before this one that taps a button of the alert, such as `tap: { text: Allow }`, " +
        "or grant the permission before the e2e test with the `settings-permissions` tool."
    );
  });

  it("taps a bare string's free text match over a covered id match", async () => {
    // Centre (0.75, 0.65).
    const byText = n({
      role: "AXButton",
      label: "Save",
      frame: { x: 0.5, y: 0.6, width: 0.5, height: 0.1 },
    });
    serveReads(() =>
      screen([n({ identifier: "Save", frame: save().frame, coveredBy: TOAST }), byText])
    );
    const result = await runOn(DEVICE, [{ kind: "tap", selector: { text: "Save", loose: true } }]);
    expect(result.steps[0]!.status).toBe("pass");
    expect(result.calls.filter((c) => c.tool === "gesture-tap")).toEqual([
      { tool: "gesture-tap", args: { udid: DEVICE, x: 0.75, y: 0.65 } },
    ]);
  });

  it("refuses a bare string's covered id match over a text match Android hides", async () => {
    const hidden = n({
      label: "Save",
      hidden: true,
      frame: { x: 0.5, y: 0.6, width: 0.5, height: 0.1 },
    });
    serveReads(() =>
      screen([n({ identifier: "Save", frame: save().frame, coveredBy: TOAST }), hidden])
    );
    const result = await runOn(ANDROID, [{ kind: "tap", selector: { text: "Save", loose: true } }]);
    expect(result.steps[0]!.reason).toBe(
      `text="Save" is covered by ${TOAST}, so no tap was sent. ${DISMISS}`
    );
    expect(sent(result.calls)).toEqual([]);
  });

  it("refuses a disabled control on Chromium, which sends it no click", async () => {
    serveReads(() => screen([save({ disabled: true })]));
    const result = await runOn(CHROMIUM, [{ kind: "tap", selector: SAVE }]);
    expect(result.steps[0]!.reason).toBe(
      'text="Save" is disabled, so no tap was sent. Add a step before this one that waits for ' +
        "it to be enabled, or remove the step."
    );
    expect(sent(result.calls)).toEqual([]);
  });

  // Elsewhere `disabled` comes from accessibility data, which an app can set on
  // a control that still acts.
  it.each([
    ["an iOS simulator", DEVICE],
    ["an Android device", ANDROID],
    ["a Mac app", MAC],
  ])("taps a disabled element on %s", async (_name, device) => {
    currentTree = () => screen([save({ disabled: true })]);
    const result = await runOn(device, [{ kind: "tap", selector: SAVE }]);
    expect(result.steps[0]!.status).toBe("pass");
    expect(sent(result.calls)).toEqual(["gesture-tap"]);
  });

  it("taps a Chromium button once a later read finds it enabled", async () => {
    let reads = 0;
    serveReads(() => screen([save(reads++ < 2 ? { disabled: true } : {})]));
    const result = await runOn(CHROMIUM, [{ kind: "tap", selector: SAVE }]);
    expect(result.steps[0]!.status).toBe("pass");
    expect(sent(result.calls)).toEqual(["gesture-tap"]);
    expect(reads).toBeGreaterThan(2);
  });

  // `snapshot: { cropOn }` resolves its element through waitForFrame: it
  // presses nothing, so a cover does not refuse it.
  it("resolves the frame of a covered element for a snapshot crop", async () => {
    currentTree = () => screen([save({ coveredBy: TOAST })]);
    const env = { registry: mockRegistry([]), device: resolveDevice(DEVICE) };
    expect(await waitForFrame(env, SAVE)).toEqual({ frame: save().frame });
  });
});
