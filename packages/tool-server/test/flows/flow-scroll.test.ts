import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DeviceInfo, Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData, FlowCover } from "../../src/tools/describe/contract";

// The scroll/settle loop reads the flow tree, so it is driven by stubbing the
// tree fetch itself (flows hard-fail rather than degrade to the AX tree). The
// mock returns a scripted tree per call; `revealTarget()` flips it to a screen
// where the target is visible (simulating a scroll bringing it on-screen).
let currentTree: () => DescribeNode | Promise<DescribeNode>;
// The window the read says is over the app, if any (Android).
let currentCover: FlowCover | undefined;
vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: await currentTree(),
    source: "native-devtools",
    ...(currentCover ? { cover: currentCover } : {}),
  })),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, type FlowStep } from "../../src/tools/flows/flow-utils";
import { stampKeyboardCovers } from "../../src/utils/ui-tree-match";
import { useAutoAdvancingClock } from "../helpers/auto-clock";
import { useMacosAppsFlag } from "../helpers/macos-apps-flag";
import type { AXTreeNode } from "../../src/blueprints/ax-service";
import type { IosDeviceRunnerApi } from "../../src/blueprints/ios-device-runner";
import { adaptAxTree } from "../../src/tools/ui-tree/ios";
import {
  adaptIosUiTreeForFlows,
  queryIosDeviceFlowTree,
} from "../../src/tools/flows/flow-ios-tree";
import { adaptFullAndroidHierarchyToDescribeResult } from "../../src/tools/flows/flow-android-tree";
import type { RunnerSnapshotNode } from "../../src/utils/ios-device/runner-commands";
import { setCurrentIosDeviceApp } from "../../src/utils/ios-device/app-session";

useAutoAdvancingClock();

const DEVICE = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape
// Where the cut a scroll-to reads comes from the walker's hit tests.
const CHROMIUM = "chromium-cdp-9222";
let tmpDir: string;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

function screen(children: DescribeNode[]): DescribeNode {
  return n({ role: "AXWindow", frame: { x: 0, y: 0, width: 1, height: 1 }, children });
}

interface SwipeCall {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  momentum: unknown;
}

function mockRegistry(swipes: SwipeCall[], onSwipe?: () => void): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "list-devices") return { devices: [] };
      // A wheel, recorded as the swipe that would scroll the same way.
      if (id === "gesture-scroll") {
        const x = args.x as number;
        const y = args.y as number;
        swipes.push({
          fromX: x,
          fromY: y,
          toX: x - ((args.deltaX as number | undefined) ?? 0),
          toY: y - ((args.deltaY as number | undefined) ?? 0),
          momentum: undefined,
        });
        onSwipe?.();
        return { ok: true };
      }
      if (id === "gesture-swipe") {
        swipes.push({
          fromX: args.fromX as number,
          fromY: args.fromY as number,
          toX: args.toX as number,
          toY: args.toY as number,
          momentum: args.momentum,
        });
        onSwipe?.();
        return { swiped: true };
      }
      return { ok: true };
    }),
    // Declare a udid input on the gestures so bindDeviceArgs injects the device.
    getTool: vi.fn((id: string) =>
      id === "gesture-swipe" || id === "gesture-scroll"
        ? { inputSchema: { properties: { udid: {} } } }
        : undefined
    ),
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

beforeEach(async () => {
  currentCover = undefined;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-scroll-"));
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("scroll-to directive", () => {
  it("scrolls momentum-free until the target is visible, then passes", async () => {
    const offscreen = screen([
      n({ label: "Top", frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 } }),
    ]);
    const withTarget = screen([
      n({ label: "Order #1234", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 } }),
    ]);
    let revealed = false;
    currentTree = () => (revealed ? withTarget : offscreen);

    const swipes: SwipeCall[] = [];
    // After the first scroll increment, the target comes into view.
    const registry = mockRegistry(swipes, () => {
      revealed = true;
    });

    await writeFlow("scroller", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Order #1234" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "scroller", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["scroll-to:pass"]);
    // Exactly one increment, momentum-free, finger travelling UP (reveal below).
    expect(swipes).toHaveLength(1);
    expect(swipes[0].momentum).toBe(false);
    expect(swipes[0].fromY).toBeGreaterThan(swipes[0].toY);
  });

  it("does not stop on a notification banner that shows the target's text", async () => {
    const banner = n({
      label: "Order #1234",
      banner: true,
      frame: { x: 0.02, y: 0.07, width: 0.96, height: 0.08 },
    });
    const offscreen = screen([
      banner,
      n({ label: "Top", frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.1 } }),
    ]);
    const withTarget = screen([
      banner,
      n({ label: "Order #1234", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 } }),
    ]);
    let revealed = false;
    currentTree = () => (revealed ? withTarget : offscreen);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      revealed = true;
    });

    await writeFlow("banner", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Order #1234" }, direction: "down" }],
    });
    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "banner", project_root: tmpDir, device: DEVICE })
    );

    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["scroll-to:pass"]);
    expect(swipes).toHaveLength(1);
  });

  it("returns immediately without scrolling when the target is already visible", async () => {
    currentTree = () =>
      screen([n({ label: "Account", frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 } })]);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);

    await writeFlow("present", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Account" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "present", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(swipes).toHaveLength(0);
  });

  it("accepts a full-screen target immediately, despite a ticking in-region label", async () => {
    // A target as tall as the screen can never fit both edges strictly inside
    // the clip — its extent equals the clip's — so full containment is
    // arithmetically unsatisfiable and only the spanning shape can accept it.
    // The ticking label defeats the end-of-scroll fingerprint fallback (no two
    // settled trees match), proving the zero-swipe acceptance comes from the
    // axis check itself; without the spanning shape this conjunction would
    // burn all MAX_SCROLL_ITERATIONS on a target visible the whole time.
    let reads = 0;
    currentTree = () => {
      reads++;
      return screen([
        n({ label: "Order form", frame: { x: 0, y: 0, width: 1, height: 1 } }),
        // Ticks every other read: each settle sees a stable pair, but no two
        // settled trees share the ticker's label (a ~1Hz clock, effectively).
        n({
          label: `elapsed ${Math.floor(reads / 2)}s`,
          frame: { x: 0.1, y: 0.05, width: 0.3, height: 0.05 },
        }),
      ]);
    };

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);

    await writeFlow("fullscreen", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Order form" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "fullscreen", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(0);
  });

  it("scrolls a target taller than its `within` clip until it spans the clip, then accepts", async () => {
    // A 0.4-tall card inside a 0.3-tall pane can never fit both edges inside
    // the clip. It must still be scrolled TOWARD: absent → partially entered
    // (covering neither clip edge — not accepted yet) → spanning the whole
    // pane, at which point no further scroll can reveal more of it.
    const pane = () => n({ identifier: "pane", frame: { x: 0, y: 0.3, width: 1, height: 0.3 } });
    let scrolled = 0;
    currentTree = () => {
      const card =
        scrolled >= 2
          ? [n({ label: "Tall card", frame: { x: 0.1, y: 0.25, width: 0.8, height: 0.4 } })] // spans 0.3..0.6
          : scrolled === 1
            ? [n({ label: "Tall card", frame: { x: 0.1, y: 0.55, width: 0.8, height: 0.4 } })] // entered, not spanning
            : []; // still off-screen
      return screen([pane(), ...card]);
    };

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled++;
    });

    await writeFlow("tall-card", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Tall card" },
          direction: "down",
          within: { identifier: "pane" },
        },
      ],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "tall-card", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    // Two increments: one to bring it on, one more until it spans the pane.
    expect(swipes).toHaveLength(2);
  });

  it("still scrolls a smaller-than-clip target that is only half inside the clip", async () => {
    // Regression guard for the spanning acceptance: a small row hanging out of
    // the pane's bottom covers neither clip edge and isn't fully contained
    // either — it must still be scrolled until fully inside, so a following
    // tap doesn't land on a clipped sliver.
    const pane = () => n({ identifier: "pane", frame: { x: 0, y: 0.3, width: 1, height: 0.3 } });
    let scrolled = false;
    currentTree = () =>
      screen([
        pane(),
        scrolled
          ? n({ label: "Row 5", frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 } })
          : // bottom half outside the pane (0.55..0.65 vs clip bottom 0.6)
            n({ label: "Row 5", frame: { x: 0.1, y: 0.55, width: 0.8, height: 0.1 } }),
      ]);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled = true;
    });

    await writeFlow("half-visible", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Row 5" },
          direction: "down",
          within: { identifier: "pane" },
        },
      ],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "half-visible", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(1);
  });

  it("keeps scrolling a target flush at the viewport edge until it clears the fold", async () => {
    // A flow tree clamps a partly-scrolled element's frame to the screen, so a
    // row half-revealed at the screen's edge sits flush against it (bottom, here) — its
    // frame is in-bounds and indistinguishable from fully-visible by area. The
    // axis check treats "flush at the bottom" as clipped and keeps scrolling
    // until the frame clears the edge, so a following tap doesn't hit a sliver.
    const flush = screen([
      n({ label: "Order #1234", frame: { x: 0.1, y: 0.9, width: 0.8, height: 0.1 } }), // y+h = 1.0
    ]);
    const cleared = screen([
      n({ label: "Order #1234", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 } }),
    ]);
    let scrolled = false;
    currentTree = () => (scrolled ? cleared : flush);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled = true;
    });

    await writeFlow("flush", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Order #1234" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "flush", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    // One increment: the flush first read didn't satisfy the axis check.
    expect(swipes).toHaveLength(1);
  });

  it("measures a `within` target against the container's clip window, not its frame", async () => {
    // The pane clips its content short of its frame (a scrollbar along its
    // bottom), so a half-revealed row is cut flush at 0.55, inside the frame.
    const pane = () =>
      n({
        identifier: "pane",
        frame: { x: 0, y: 0.3, width: 1, height: 0.3 },
        clipFrame: { x: 0, y: 0.3, width: 1, height: 0.25 },
      });
    let scrolled = false;
    currentTree = () =>
      screen([
        pane(),
        n({
          label: "Row 5",
          frame: scrolled
            ? { x: 0.1, y: 0.4, width: 0.8, height: 0.1 }
            : { x: 0.1, y: 0.5, width: 0.8, height: 0.05 },
        }),
      ]);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled = true;
    });

    await writeFlow("clip-window", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Row 5" },
          direction: "down",
          within: { identifier: "pane" },
        },
      ],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "clip-window", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(1);
  });

  it("fails without scrolling when the `within` container is not on screen", async () => {
    currentTree = () =>
      screen([n({ label: "Row 5", frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 } })]);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);
    await writeFlow("missing-within", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Row 5" },
          direction: "down",
          within: { identifier: "pane" },
        },
      ],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "missing-within", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.ok).toBe(false);
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toContain("scroll container");
    expect(result.steps[0].reason).toContain("is not visible");
    expect(swipes).toHaveLength(0);
  });

  async function scrollTo(
    name: string,
    nodes: (scrolled: boolean) => DescribeNode[],
    step: Record<string, unknown>,
    device = DEVICE
  ): Promise<SwipeCall[]> {
    let scrolled = false;
    currentTree = () => screen(nodes(scrolled));
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled = true;
    });
    await writeFlow(name, {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", ...step } as never],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute({}, { name, project_root: tmpDir, device })
    );
    expect(result.steps[0].status).toBe("pass");
    return swipes;
  }

  const list = n({
    identifier: "list",
    scrollable: true,
    frame: { x: 0, y: 0.1, width: 1, height: 0.8 },
    clipFrame: { x: 0, y: 0.1, width: 1, height: 0.7 },
  });

  // A row cut flush at the bottom (0.8) of a list window spanning 0.4-0.8 on
  // the right half, well inside the screen; one increment reveals it. The walker
  // found a wheel at (0.3, 0.45) reaches the list.
  const cutRow = (scrolled: boolean) =>
    n({
      identifier: "row",
      frame: scrolled
        ? { x: 0.6, y: 0.5, width: 0.3, height: 0.1 }
        : { x: 0.6, y: 0.75, width: 0.3, height: 0.05 },
      clipBounds: scrolled ? undefined : { x: 0, y: 0.4, width: 1, height: 0.4 },
      clipAnchors: scrolled ? undefined : { y: { x: 0.3, y: 0.45 } },
    });

  // A row its list clips whole: the walker gives it a zero-area frame (#1753).
  const clippedRow = (scrolled: boolean) =>
    n({
      identifier: "row",
      frame: scrolled
        ? { x: 0.1, y: 0.5, width: 0.8, height: 0.1 }
        : { x: 0.1, y: 0.8, width: 0.8, height: 0 },
    });

  it("scrolls the `within` box to a target it clips whole, then resolves", async () => {
    const swipes = await scrollTo("clipped-within", (scrolled) => [list, clippedRow(scrolled)], {
      target: { identifier: "row" },
      within: { identifier: "list" },
    });
    expect(swipes).toHaveLength(1);
  });

  it("fails at the end of the scroll on a target clipped whole that no scroll moves", async () => {
    currentTree = () => screen([list, clippedRow(false)]);
    const swipes: SwipeCall[] = [];
    await writeFlow("clipped-stuck", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { identifier: "row" }, direction: "down" }],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes)).execute(
        {},
        { name: "clipped-stuck", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toContain("reached the end of the scroll");
    expect(swipes.length).toBeGreaterThan(0);
  });

  it("scrolls a target its scroller cuts inside that scroller's clip window", async () => {
    // The scroller has no identifier, so the flow tree holds no node for it.
    const swipes = await scrollTo("cut-row", (scrolled) => [cutRow(scrolled)], {
      target: { identifier: "row" },
    });
    expect(swipes).toHaveLength(1);
    // At the walker's anchor, travelling half the window.
    expect(swipes[0].fromX).toBeCloseTo(0.3);
    expect(swipes[0].fromY).toBeCloseTo(0.45);
    expect(swipes[0].fromY - swipes[0].toY).toBeCloseTo(0.2);
  });

  it("accepts a whole target flush with its scroller's far edge without scrolling", async () => {
    const swipes = await scrollTo(
      "flush-row",
      () => [list, n({ identifier: "row", frame: { x: 0.1, y: 0.7, width: 0.8, height: 0.1 } })],
      { target: { identifier: "row" } }
    );
    expect(swipes).toHaveLength(0);
  });

  it("ends the scroll once the clip cutting a target stops moving, whatever moves outside it", async () => {
    // The list is at its end, so the row stays cut under a wheel at the anchor,
    // which moves the page's top bar.
    const swipes = await scrollTo(
      "stuck-cut",
      (scrolled) => [
        n({
          identifier: "bar",
          label: scrolled ? "moved" : "still",
          frame: { x: 0, y: 0, width: 1, height: 0.1 },
        }),
        cutRow(false),
      ],
      { target: { identifier: "row" } },
      CHROMIUM
    );
    // One retry at the centre of the window, which the row's cut survives too.
    expect(swipes).toHaveLength(2);
    expect(swipes[1].fromX).toBeCloseTo(0.75);
    expect(swipes[1].fromY).toBeCloseTo(0.6);
  });

  it("accepts a cut the anchor's swipe left in place off Chromium, with no retry", async () => {
    // The anchor is the centre of the window already: a retry would swipe there again.
    const swipes = await scrollTo("stuck-cut-touch", () => [cutRow(false)], {
      target: { identifier: "row" },
    });
    expect(swipes).toHaveLength(1);
  });

  it("ends the scroll on a cut that moves once and then stalls while a clock outside it ticks", async () => {
    let wheels = 0;
    currentTree = () =>
      screen([
        n({
          identifier: "clock",
          label: String(wheels),
          frame: { x: 0, y: 0, width: 1, height: 0.1 },
        }),
        n({
          identifier: "row",
          frame:
            wheels === 0
              ? { x: 0.6, y: 0.75, width: 0.3, height: 0.05 }
              : { x: 0.6, y: 0.7, width: 0.3, height: 0.2 },
          clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
          clipAnchors: { y: { x: 0.3, y: 0.45 } },
        }),
      ]);
    const swipes: SwipeCall[] = [];
    await writeFlow("moved-then-stuck-cut", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => wheels++)).execute(
        {},
        { name: "moved-then-stuck-cut", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    // The wheel that moved it, the one that did not, and the retry.
    expect(swipes).toHaveLength(3);
  });

  it("ends the scroll on a stuck cut while a clock outside it never stops ticking", async () => {
    let ticks = 0;
    currentTree = () =>
      screen([
        n({
          identifier: "clock",
          label: String(ticks),
          frame: { x: 0, y: 0, width: 1, height: 0.1 },
        }),
        cutRow(false),
      ]);
    const swipes: SwipeCall[] = [];
    await writeFlow("ticking-stuck-cut", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => ticks++)).execute(
        {},
        { name: "ticking-stuck-cut", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(2);
  });

  it.each([
    // Half the window that cuts the row (0.4-0.8, centred on the row's column).
    {
      name: "at the centre of the window that cuts it",
      within: undefined,
      at: [0.75, 0.6],
      travel: 0.2,
    },
    // Half the container.
    {
      name: "at the centre of the `within` container",
      within: "pane",
      at: [0.75, 0.6],
      travel: 0.3,
    },
    // No further than the row's visible start is from the window's (0.35).
    {
      name: "at the centre of a tall `within` container",
      within: "tall",
      at: [0.75, 0.55],
      travel: 0.35,
    },
  ])(
    "retries a cut the anchor's wheel left in place once, $name",
    async ({ within, at, travel }) => {
      // A wheel taker the walker cannot see (a closed shadow root's scroller, a
      // page's wheel listener) holds the anchor, and the tree shows nothing move.
      const panes = [
        n({
          identifier: "pane",
          scrollable: true,
          frame: { x: 0.5, y: 0.3, width: 0.5, height: 0.6 },
        }),
        n({
          identifier: "tall",
          scrollable: true,
          frame: { x: 0.5, y: 0.1, width: 0.5, height: 0.9 },
        }),
      ];
      let wheels = 0;
      currentTree = () => screen([...panes, cutRow(wheels > 1)]);
      const swipes: SwipeCall[] = [];
      const registry = mockRegistry(swipes, () => {
        wheels++;
      });
      await writeFlow("hidden-taker", {
        executionPrerequisite: "",
        steps: [
          {
            kind: "scroll-to",
            direction: "down",
            target: { identifier: "row" },
            within: within ? { identifier: within } : undefined,
          },
        ],
      });
      const result = asRun(
        await createRunFlowTool(registry).execute(
          {},
          { name: "hidden-taker", project_root: tmpDir, device: CHROMIUM }
        )
      );
      expect(result.steps[0].status).toBe("pass");
      expect(swipes).toHaveLength(2);
      expect([swipes[0].fromX, swipes[0].fromY]).toEqual([0.3, 0.45]);
      expect(swipes[1].fromX).toBeCloseTo(at[0]);
      expect(swipes[1].fromY).toBeCloseTo(at[1]);
      expect(swipes[1].fromY - swipes[1].toY).toBeCloseTo(travel);
    }
  );

  it.each([undefined, "pane"])(
    "accepts a stuck cut whose target lies under the retry's centre (within: %s)",
    async (within) => {
      // A wheel on the target (a textarea, a nested list) could scroll the target's
      // own content instead of the window that cuts it.
      const target = n({
        identifier: "editor",
        scrollable: true,
        frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.3 },
        clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
        clipAnchors: { y: { x: 0.5, y: 0.45 } },
      });
      const pane = n({
        identifier: "pane",
        scrollable: true,
        frame: { x: 0, y: 0.4, width: 1, height: 0.4 },
      });
      currentTree = () => screen([pane, target]);
      const swipes: SwipeCall[] = [];
      await writeFlow("target-under-retry", {
        executionPrerequisite: "",
        steps: [
          {
            kind: "scroll-to",
            direction: "down",
            target: { identifier: "editor" },
            within: within ? { identifier: within } : undefined,
          },
        ],
      });
      const result = asRun(
        await createRunFlowTool(mockRegistry(swipes, () => {})).execute(
          {},
          { name: "target-under-retry", project_root: tmpDir, device: CHROMIUM }
        )
      );
      expect(result.steps[0].status).toBe("pass");
      expect(swipes).toHaveLength(1);
    }
  );

  it("keeps retrying a tall cut target the retry carries under the window's centre", async () => {
    // Wheels at the anchor are held; one anywhere else moves the card by its travel.
    let cardY = 0.75;
    currentTree = () => {
      const bottom = cardY + 0.3;
      return screen([
        n({
          identifier: "card",
          frame: { x: 0.6, y: cardY, width: 0.3, height: Math.min(bottom, 0.8) - cardY },
          clipBounds: bottom > 0.8 ? { x: 0, y: 0.4, width: 1, height: 0.4 } : undefined,
          clipAnchors: bottom > 0.8 ? { y: { x: 0.3, y: 0.45 } } : undefined,
        }),
      ]);
    };
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      const last = swipes[swipes.length - 1];
      if (last.fromX !== 0.3) cardY -= last.fromY - last.toY;
    });
    await writeFlow("tall-card", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "card" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "tall-card", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(cardY + 0.3).toBeLessThanOrEqual(0.8 + 1e-9);
  });

  it("accepts a stuck cut whose target lies under the `within` container's centre", async () => {
    // The window that cuts the row is centred above it (0.6); the pane is centred on it.
    const target = n({
      identifier: "editor",
      frame: { x: 0.1, y: 0.65, width: 0.8, height: 0.15 },
      clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
      clipAnchors: { y: { x: 0.5, y: 0.45 } },
    });
    const pane = n({
      identifier: "pane",
      scrollable: true,
      frame: { x: 0, y: 0.5, width: 1, height: 0.5 },
    });
    currentTree = () => screen([pane, target]);
    const swipes: SwipeCall[] = [];
    await writeFlow("target-under-within", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          direction: "down",
          target: { identifier: "editor" },
          within: { identifier: "pane" },
        },
      ],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => {})).execute(
        {},
        { name: "target-under-within", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(1);
  });

  it("keeps scrolling a target the retry uncut while the screen still cuts it", async () => {
    // The anchor's wheel is held, the retry scrolls the list past its end of the row
    // cut, and the row then runs past the screen's bottom edge across its centre.
    let wheels = 0;
    const row = (): DescribeNode =>
      wheels < 2
        ? n({
            identifier: "row",
            frame: { x: 0.6, y: 0.75, width: 0.3, height: 0.05 },
            clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
            clipAnchors: { y: { x: 0.3, y: 0.45 } },
          })
        : wheels === 2
          ? n({ identifier: "row", frame: { x: 0, y: 0.3, width: 1, height: 0.8 } })
          : n({ identifier: "row", frame: { x: 0, y: 0.3, width: 1, height: 0.3 } });
    currentTree = () => screen([row()]);
    const swipes: SwipeCall[] = [];
    await writeFlow("uncut-then-offscreen", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => wheels++)).execute(
        {},
        { name: "uncut-then-offscreen", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(3);
  });

  it("fails a scroll-to whose target stops resolving after its anchor is spent", async () => {
    // The first wheel is held; the retry scrolls the list, and the row's label changes.
    let wheels = 0;
    currentTree = () =>
      screen([
        n({ identifier: "list", scrollable: true, frame: { x: 0, y: 0.4, width: 1, height: 0.4 } }),
        n({
          label: wheels < 2 ? "Load more" : "Loading…",
          frame: { x: 0.6, y: 0.75, width: 0.3, height: 0.05 },
          clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
          clipAnchors: { y: { x: 0.3, y: 0.45 } },
        }),
      ]);
    const swipes: SwipeCall[] = [];
    await writeFlow("vanishing-target", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { text: "Load more" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => wheels++)).execute(
        {},
        { name: "vanishing-target", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("fail");
  });

  it("keeps the anchor for a cut whose room recurs in a window of another length", async () => {
    // The first wheel scrolls the inner of two cutting lists until it no longer
    // cuts the row, leaving it as far from the outer list's window start.
    const states = [
      n({
        identifier: "row",
        frame: { x: 0.6, y: 0.75, width: 0.3, height: 0.1 },
        clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
        clipAnchors: { y: { x: 0.3, y: 0.45 } },
      }),
      n({
        identifier: "row",
        frame: { x: 0.6, y: 0.65, width: 0.3, height: 0.1 },
        clipBounds: { x: 0, y: 0.3, width: 1, height: 0.42 },
        clipAnchors: { y: { x: 0.2, y: 0.35 } },
      }),
      n({ identifier: "row", frame: { x: 0.6, y: 0.5, width: 0.3, height: 0.1 } }),
    ];
    let wheels = 0;
    currentTree = () => screen([states[Math.min(wheels, 2)]]);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      wheels++;
    });
    await writeFlow("regrown-cut", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "regrown-cut", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes.map((sw) => [sw.fromX, sw.fromY])).toEqual([
      [0.3, 0.45],
      [0.2, 0.35],
    ]);
  });

  it("keeps the anchor for a horizontal cut whose room recurs in a window of another width", async () => {
    // The first wheel scrolls the inner of two cutting carousels until it no longer
    // cuts the card, leaving it as far from the outer carousel's window start.
    const states = [
      n({
        identifier: "card",
        frame: { x: 0.75, y: 0.3, width: 0.1, height: 0.1 },
        clipBounds: { x: 0.4, y: 0, width: 0.4, height: 1 },
        clipAnchors: { x: { x: 0.45, y: 0.35 } },
      }),
      n({
        identifier: "card",
        frame: { x: 0.65, y: 0.3, width: 0.1, height: 0.1 },
        clipBounds: { x: 0.3, y: 0, width: 0.42, height: 1 },
        clipAnchors: { x: { x: 0.35, y: 0.32 } },
      }),
      n({ identifier: "card", frame: { x: 0.5, y: 0.3, width: 0.1, height: 0.1 } }),
    ];
    let wheels = 0;
    currentTree = () => screen([states[Math.min(wheels, 2)]]);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      wheels++;
    });
    await writeFlow("regrown-cut-x", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "right", target: { identifier: "card" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "regrown-cut-x", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes.map((sw) => [sw.fromX, sw.fromY])).toEqual([
      [0.45, 0.35],
      [0.35, 0.32],
    ]);
  });

  it("keeps the anchor for a cut that moved closer to its window's start in a window as long", async () => {
    // A row taller than one increment's travel: the first wheel shrinks its room
    // from 0.35 to 0.15 in the same 0.4-0.8 window, the second clears the cut.
    const cutAt = (y: number) =>
      n({
        identifier: "row",
        frame: { x: 0.6, y, width: 0.3, height: 0.3 },
        clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
        clipAnchors: { y: { x: 0.3, y: 0.45 } },
      });
    const states = [
      cutAt(0.75),
      cutAt(0.55),
      n({ identifier: "row", frame: { x: 0.6, y: 0.45, width: 0.3, height: 0.3 } }),
    ];
    let wheels = 0;
    currentTree = () => screen([states[Math.min(wheels, 2)]]);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      wheels++;
    });
    await writeFlow("shrunk-cut", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "shrunk-cut", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes.map((sw) => [sw.fromX, sw.fromY])).toEqual([
      [0.3, 0.45],
      [0.3, 0.45],
    ]);
  });

  it.each([
    {
      direction: "down",
      // A carousel beside the row holds the centre of the list window cutting it.
      beside: { x: 0, y: 0.55, width: 0.55, height: 0.1 },
      at: (y: number) => ({ x: 0.6, y, width: 0.3, height: 0.3 }),
      clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
      clipAnchors: { y: { x: 0.3, y: 0.45 } },
    },
    {
      direction: "right",
      beside: { x: 0.4, y: 0.45, width: 0.4, height: 0.45 },
      at: (x: number) => ({ x, y: 0.3, width: 0.3, height: 0.1 }),
      clipBounds: { x: 0.4, y: 0, width: 0.4, height: 1 },
      clipAnchors: { x: { x: 0.45, y: 0.35 } },
    },
  ])(
    "keeps scrolling a $direction cut target past a scroller holding its window's centre but not the target",
    async ({ direction, beside, at, clipBounds, clipAnchors }) => {
      // No scroller is under the target, so the whole screen is fingerprinted
      // and the target moving while still cut reads as progress.
      const scroller = n({ identifier: "beside", scrollable: true, frame: beside });
      const states = [
        n({ identifier: "card", frame: at(0.75), clipBounds, clipAnchors }),
        n({ identifier: "card", frame: at(0.55), clipBounds, clipAnchors }),
        n({ identifier: "card", frame: at(0.45) }),
      ];
      let wheels = 0;
      currentTree = () => screen([scroller, states[Math.min(wheels, 2)]]);
      const swipes: SwipeCall[] = [];
      await writeFlow(`beside-${direction}`, {
        executionPrerequisite: "",
        steps: [{ kind: "scroll-to", direction, target: { identifier: "card" } } as never],
      });
      const result = asRun(
        await createRunFlowTool(mockRegistry(swipes, () => wheels++)).execute(
          {},
          { name: `beside-${direction}`, project_root: tmpDir, device: DEVICE }
        )
      );
      expect(result.steps[0].status).toBe("pass");
      expect(swipes).toHaveLength(2);
    }
  );

  it("stops once a cut target keeps its place in the clip while the page moves both", async () => {
    // The list cannot scroll the row's cut away, so each wheel moves the page,
    // carrying the list window and the row up together.
    let pageScrolls = 0;
    currentTree = () => {
      const dy = -0.05 * pageScrolls;
      return screen([
        n({
          identifier: "row",
          frame: { x: 0.6, y: 0.75 + dy, width: 0.3, height: 0.05 },
          clipBounds: { x: 0, y: 0.4 + dy, width: 1, height: 0.4 },
          clipAnchors: { y: { x: 0.3, y: 0.45 + dy } },
        }),
      ]);
    };
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      pageScrolls++;
    });
    await writeFlow("pinned-cut", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "pinned-cut", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    // The anchor's wheel and one retry, both taken by the page.
    expect(swipes).toHaveLength(2);
  });

  it("stops once the page carries a cut target's window past the screen's top edge", async () => {
    // The list window starts at 0.05 and the screen cuts it as the page moves, so
    // its length and the row's distance from its start shrink together.
    let pageScrolls = 0;
    currentTree = () => {
      const top = 0.05 - 0.1 * pageScrolls;
      const bottom = top + 0.35;
      return screen([
        n({
          identifier: "row",
          frame: { x: 0.6, y: bottom - 0.05, width: 0.3, height: 0.05 },
          clipBounds: { x: 0, y: Math.max(0, top), width: 1, height: bottom - Math.max(0, top) },
          clipAnchors: { y: { x: 0.3, y: bottom - 0.1 } },
        }),
      ]);
    };
    const swipes: SwipeCall[] = [];
    await writeFlow("carried-off-screen", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => pageScrolls++)).execute(
        {},
        { name: "carried-off-screen", project_root: tmpDir, device: CHROMIUM }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(2);
  });

  it("keeps the anchor for a cut each wheel moves only slightly into its window", async () => {
    // Each wheel moves the row 0.0015 of the screen further into the window.
    const cutAt = (y: number) =>
      n({
        identifier: "row",
        frame: { x: 0.6, y, width: 0.3, height: 0.8 - y },
        clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
        clipAnchors: { y: { x: 0.3, y: 0.45 } },
      });
    const states = [
      cutAt(0.75),
      cutAt(0.7485),
      n({ identifier: "row", frame: { x: 0.6, y: 0.6, width: 0.3, height: 0.1 } }),
    ];
    let wheels = 0;
    currentTree = () => screen([states[Math.min(wheels, 2)]]);
    const swipes: SwipeCall[] = [];
    await writeFlow("creeping-cut", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } } as never],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes, () => wheels++)).execute(
        {},
        { name: "creeping-cut", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].status).toBe("pass");
    expect(swipes.map((sw) => [sw.fromX, sw.fromY])).toEqual([
      [0.3, 0.45],
      [0.3, 0.45],
    ]);
  });

  it("scrolls a target cut by a scroller whose window spans the whole screen on the axis", async () => {
    // A full-height side pane cuts the target at the screen's bottom edge.
    const swipes = await scrollTo(
      "full-height-cut",
      (scrolled) => [
        n({
          identifier: "row",
          frame: scrolled
            ? { x: 0.05, y: 0.1, width: 0.25, height: 0.6 }
            : { x: 0.05, y: 0.4, width: 0.25, height: 0.6 },
          clipBounds: scrolled ? undefined : { x: 0, y: 0, width: 1, height: 1 },
          clipAnchors: scrolled ? undefined : { y: { x: 0.175, y: 0.1 } },
        }),
      ],
      { target: { identifier: "row" } }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.175);
    expect(swipes[0].fromY).toBeCloseTo(0.1);
  });

  // A card in a horizontal carousel that ends at x 0.8: cut across a vertical
  // scroll only, so the walker spans the screen height and anchors x alone.
  const carouselCard = (scrolled: boolean, cutAt: { y: number; height: number }) =>
    n({
      identifier: "card",
      frame: scrolled
        ? { x: 0.64, y: 0.3, width: 0.16, height: 0.14 }
        : { x: 0.64, ...cutAt, width: 0.16 },
      clipBounds: scrolled ? undefined : { x: 0, y: 0, width: 0.8, height: 1 },
      clipAnchors: scrolled ? undefined : { x: { x: 0.08, y: cutAt.y + 0.01 } },
    });

  it("scrolls a target cut only across the axis like an uncut one", async () => {
    const swipes = await scrollTo(
      "cross-cut",
      (scrolled) => [carouselCard(scrolled, { y: 0.95, height: 0.05 })],
      { target: { identifier: "card" } }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.5);
    expect(swipes[0].fromY).toBeCloseTo(0.5);
  });

  it("scrolls a target cut only across the axis until the `within` container's frame holds it", async () => {
    // The pane clips its content at y 0.561 without scrolling natively; the
    // card is cut flush there.
    const pane = n({
      identifier: "pane",
      frame: { x: 0, y: 0.14025, width: 0.8, height: 0.42076 },
    });
    const swipes = await scrollTo(
      "cross-cut-within",
      (scrolled) => [pane, carouselCard(scrolled, { y: 0.49509, height: 0.06592 })],
      { target: { identifier: "card" }, within: { identifier: "pane" } }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.4);
    expect(swipes[0].fromY).toBeCloseTo(0.35063);
  });

  it("anchors a horizontal scroll where the walker found a wheel reaches the cutter", async () => {
    const swipes = await scrollTo(
      "cut-left",
      (scrolled) => [
        n({
          identifier: "card",
          frame: scrolled
            ? { x: 0.4, y: 0.3, width: 0.2, height: 0.1 }
            : { x: 0.2, y: 0.3, width: 0.05, height: 0.1 },
          clipBounds: scrolled ? undefined : { x: 0.2, y: 0, width: 0.6, height: 1 },
          clipAnchors: scrolled ? undefined : { x: { x: 0.7, y: 0.32 } },
        }),
      ],
      { target: { identifier: "card" }, direction: "left" }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.7);
    expect(swipes[0].fromY).toBeCloseTo(0.32);
  });

  it("scrolls a target cut at its scroller's right edge by half that scroller's window width", async () => {
    // The carousel's window spans 0.2-0.8; the card is cut flush at 0.8.
    const swipes = await scrollTo(
      "cut-right",
      (scrolled) => [
        n({
          identifier: "card",
          frame: scrolled
            ? { x: 0.4, y: 0.3, width: 0.2, height: 0.1 }
            : { x: 0.75, y: 0.3, width: 0.05, height: 0.1 },
          clipBounds: scrolled ? undefined : { x: 0.2, y: 0, width: 0.6, height: 1 },
          clipAnchors: scrolled ? undefined : { x: { x: 0.7, y: 0.32 } },
        }),
      ],
      { target: { identifier: "card" }, direction: "right" }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.7);
    expect(swipes[0].fromY).toBeCloseTo(0.32);
    expect(swipes[0].fromX - swipes[0].toX).toBeCloseTo(0.3);
  });

  it("scrolls a `within` target in the scroller cutting it, not at the named container's centre", async () => {
    // A padded panel round the list, which does not scroll itself.
    const panel = n({ identifier: "panel", frame: { x: 0, y: 0.2, width: 1, height: 0.75 } });
    const swipes = await scrollTo("cut-within", (scrolled) => [panel, cutRow(scrolled)], {
      target: { identifier: "row" },
      within: { identifier: "panel" },
    });
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromY).toBeCloseTo(0.45);
  });

  const SHEET = 'AXOther "Share"';

  it("does not swipe at the centre of a `within` container a sheet covers", async () => {
    // A swipe at the panel's centre (0.5, 0.575) would drag the sheet.
    const panel = n({
      identifier: "panel",
      frame: { x: 0, y: 0.2, width: 1, height: 0.75 },
      coveredBy: SHEET,
    });
    currentTree = () => screen([panel]);
    const swipes: SwipeCall[] = [];
    await writeFlow("covered-within", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Terms" },
          direction: "down",
          within: { identifier: "panel" },
        },
      ],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes)).execute(
        {},
        { name: "covered-within", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toContain(
      `scroll-to swipes at or near the center of id="panel", which ${SHEET} covers`
    );
    expect(swipes).toHaveLength(0);
  });

  it("swipes at a `from` point a sheet leaves free in a `within` container it covers", async () => {
    const panel = n({
      identifier: "panel",
      frame: { x: 0, y: 0.2, width: 1, height: 0.75 },
      coveredBy: SHEET,
    });
    currentTree = () => screen([panel]);
    const swipes: SwipeCall[] = [];
    await writeFlow("covered-within-from", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Terms" },
          direction: "down",
          within: { identifier: "panel" },
          from: { x: 0.5, y: 0.9 },
        },
      ],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes)).execute(
        {},
        { name: "covered-within-from", project_root: tmpDir, device: DEVICE }
      )
    );
    expect(result.steps[0].reason).not.toContain("at or near the center");
    expect(swipes.length).toBeGreaterThan(0);
    expect(swipes[0]).toMatchObject({ fromX: 0.5 });
  });

  it("scrolls a cut `within` target at the walker's anchor while a sheet covers the container's centre", async () => {
    const panel = n({
      identifier: "panel",
      frame: { x: 0, y: 0.2, width: 1, height: 0.75 },
      coveredBy: SHEET,
    });
    const swipes = await scrollTo("covered-within-cut", (scrolled) => [panel, cutRow(scrolled)], {
      target: { identifier: "row" },
      within: { identifier: "panel" },
    });
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromY).toBeCloseTo(0.45);
  });

  it("scrolls a target the `within` scroller cuts at the walker's anchor, not that scroller's centre", async () => {
    const swipes = await scrollTo("cut-by-within", (scrolled) => [list, cutRow(scrolled)], {
      target: { identifier: "row" },
      within: { identifier: "list" },
    });
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.3);
    expect(swipes[0].fromY).toBeCloseTo(0.45);
  });

  it("anchors a `within` gesture in the named container when the cut is across the axis", async () => {
    const panel = n({ identifier: "panel", frame: { x: 0, y: 0.2, width: 1, height: 0.75 } });
    const swipes = await scrollTo(
      "cross-within",
      (scrolled) => [
        panel,
        n({
          identifier: "card",
          frame: scrolled
            ? { x: 0.6, y: 0.6, width: 0.2, height: 0.1 }
            : { x: 0.6, y: 0.97, width: 0.2, height: 0.03 },
          clipBounds: { x: 0.2, y: 0, width: 0.6, height: 1 },
          clipAnchors: { x: { x: 0.7, y: 0.98 } },
        }),
      ],
      { target: { identifier: "card" }, within: { identifier: "panel" } }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromX).toBeCloseTo(0.5);
    expect(swipes[0].fromY).toBeCloseTo(0.575);
  });

  it("scrolls a target its cutting window holds at the `within` box's centre while that box cuts it", async () => {
    // Headless Chrome: an overflow:hidden box moved by its own wheel listener cuts the card
    // at 0.6875, inside the outer scroller's window (0-0.75) that cuts the card's box. The
    // second box clips there short of its frame (a scrollbar along its bottom).
    const boxes = [
      n({ identifier: "box", frame: { x: 0, y: 0.0625, width: 0.4, height: 0.625 } }),
      n({
        identifier: "box",
        scrollable: true,
        frame: { x: 0, y: 0.0625, width: 0.4, height: 0.645 },
        clipFrame: { x: 0, y: 0.0625, width: 0.4, height: 0.625 },
      }),
    ];
    for (const [i, box] of boxes.entries()) {
      const swipes = await scrollTo(
        `within-cuts-${i}`,
        (scrolled) => [
          box,
          n({
            identifier: "card",
            frame: scrolled
              ? { x: 0, y: 0.275, width: 0.4, height: 0.1875 }
              : { x: 0, y: 0.5875, width: 0.4, height: 0.1 },
            clipBounds: scrolled ? undefined : { x: 0, y: 0, width: 1, height: 0.75 },
            clipAnchors: scrolled ? undefined : { y: { x: 0.04, y: 0.075 } },
          }),
        ],
        { target: { identifier: "card" }, within: { identifier: "box" } }
      );
      expect(swipes, `box ${i}`).toHaveLength(1);
      expect(swipes[0].fromX, `box ${i}`).toBeCloseTo(0.2);
      expect(swipes[0].fromY, `box ${i}`).toBeCloseTo(box.frame.y + box.frame.height / 2);
    }
  });

  it("moves a cut target no further than its visible start is from the window's", async () => {
    // A 0.4 window at 0.4-0.8 on the axis; the target is taller than half of it,
    // and a 0.2 increment would carry its start past the window's.
    const cases = [
      { direction: "down", cut: { y: 0.5, height: 0.3 }, after: { y: 0.4, height: 0.35 } },
      { direction: "up", cut: { y: 0.4, height: 0.3 }, after: { y: 0.45, height: 0.35 } },
      { direction: "right", cut: { x: 0.5, width: 0.3 }, after: { x: 0.4, width: 0.35 } },
      { direction: "left", cut: { x: 0.4, width: 0.3 }, after: { x: 0.45, width: 0.35 } },
    ];
    for (const { direction, cut, after } of cases) {
      const vertical = direction === "up" || direction === "down";
      const base = vertical ? { x: 0.6, width: 0.3 } : { y: 0.3, height: 0.1 };
      const swipes = await scrollTo(
        `room-${direction}`,
        (scrolled) => [
          n({
            identifier: "card",
            frame: { ...base, ...(scrolled ? after : cut) } as DescribeNode["frame"],
            clipBounds: scrolled
              ? undefined
              : vertical
                ? { x: 0, y: 0.4, width: 1, height: 0.4 }
                : { x: 0.4, y: 0, width: 0.4, height: 1 },
            clipAnchors: scrolled
              ? undefined
              : vertical
                ? { y: { x: 0.75, y: 0.45 } }
                : { x: { x: 0.45, y: 0.35 } },
          }),
        ],
        { target: { identifier: "card" }, direction }
      );
      expect(swipes, direction).toHaveLength(1);
      const travel = vertical
        ? Math.abs(swipes[0].fromY - swipes[0].toY)
        : Math.abs(swipes[0].fromX - swipes[0].toX);
      expect(travel, direction).toBeCloseTo(0.1);
    }
  });

  it("moves a cut target its whole room even when that is under the minimum increment", async () => {
    // The card's start is 0.02 below its 0.4-0.8 window's; a 0.05 step would hide 0.03 of it.
    const swipes = await scrollTo(
      "room-sliver",
      (scrolled) => [
        n({
          identifier: "card",
          frame: { x: 0.6, y: scrolled ? 0.4 : 0.42, width: 0.3, height: 0.38 },
          clipBounds: scrolled ? undefined : { x: 0, y: 0.4, width: 1, height: 0.4 },
          clipAnchors: scrolled ? undefined : { y: { x: 0.75, y: 0.45 } },
        }),
      ],
      { target: { identifier: "card" } },
      CHROMIUM
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromY - swipes[0].toY).toBeCloseTo(0.02, 5);
  });

  it("accepts a cut target with less room than a swipe registers on a touch screen", async () => {
    // The same card: a 0.02 swipe could land as a tap.
    const swipes = await scrollTo(
      "room-sliver-touch",
      () => [
        n({
          identifier: "card",
          frame: { x: 0.6, y: 0.42, width: 0.3, height: 0.38 },
          clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
          clipAnchors: { y: { x: 0.75, y: 0.45 } },
        }),
      ],
      { target: { identifier: "card" } }
    );
    expect(swipes).toHaveLength(0);
  });

  it("swipes a cut target whose room is the swipe floor on a touch screen", async () => {
    // Half a row showing at the bottom of its 0.52-0.6 window, as Android clips
    // it: 0.57 - 0.52 comes out a hair under the 0.05 floor.
    const swipes = await scrollTo(
      "room-at-floor",
      (scrolled) => [
        n({
          identifier: "row",
          frame: { x: 0, y: scrolled ? 0.52 : 0.57, width: 1, height: scrolled ? 0.06 : 0.03 },
          clipBounds: scrolled ? undefined : { x: 0, y: 0.52, width: 1, height: 0.08 },
          clipAnchors: scrolled ? undefined : { y: { x: 0.5, y: 0.56 } },
        }),
      ],
      { target: { identifier: "row" } }
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromY - swipes[0].toY).toBeCloseTo(0.05, 5);
  });

  it("wheels a covered target its window cuts on both edges by more than nothing", async () => {
    // The card runs past both edges of its 0.4-0.8 window, so it has no room
    // left; only the banner over it keeps the scroll going.
    const swipes = await scrollTo(
      "covered-no-room",
      (scrolled) => [
        n({
          identifier: "card",
          frame: { x: 0.6, y: 0.35, width: 0.3, height: 0.5 },
          clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
          clipAnchors: { y: { x: 0.75, y: 0.45 } },
          ...(scrolled ? {} : { coveredBy: "div id=banner" }),
        }),
      ],
      { target: { identifier: "card" } },
      CHROMIUM
    );
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromY - swipes[0].toY).toBeGreaterThan(0);
  });

  it("measures a `within` target against an inner scroller cutting it, not the container's window", async () => {
    // The page pane's window runs on to 0.9; the inner list cuts the row at 0.8.
    const pane = n({
      identifier: "pane",
      scrollable: true,
      frame: { x: 0, y: 0, width: 1, height: 1 },
      clipFrame: { x: 0, y: 0.1, width: 1, height: 0.8 },
    });
    const swipes = await scrollTo("inner-cut", (scrolled) => [pane, cutRow(scrolled)], {
      target: { identifier: "row" },
      within: { identifier: "pane" },
    });
    expect(swipes).toHaveLength(1);
    // At the list's anchor: anchored on the pane, the gesture would carry the list along.
    expect(swipes[0].fromX).toBeCloseTo(0.3);
    expect(swipes[0].fromY).toBeCloseTo(0.45);
  });

  it("measures a target cut on the cross axis only against the screen along the scroll axis", async () => {
    const swipes = await scrollTo(
      "cross-cut",
      () => [
        n({
          identifier: "row",
          frame: { x: 0.2, y: 0.7, width: 0.5, height: 0.1 },
          clipBounds: { x: 0.2, y: 0, width: 0.5, height: 1 },
          clipAnchors: { x: { x: 0.3, y: 0.75 } },
        }),
      ],
      { target: { identifier: "row" } }
    );
    expect(swipes).toHaveLength(0);
  });

  it("accepts a last item flush at the far edge once the scroll hits its end", async () => {
    // The LAST item sits flush against the container's far edge at max scroll —
    // the axis check can never clear its entry edge. Since the tree stops
    // changing (no progress), it's genuinely fully revealed, so it's accepted
    // wherever it landed rather than looping/failing forever.
    currentTree = () =>
      screen([n({ label: "Bottom row 8", frame: { x: 0.1, y: 0.9, width: 0.8, height: 0.1 } })]);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);

    await writeFlow("last-item", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Bottom row 8" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "last-item", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    // One increment, one more from a second start point, then the no-progress
    // check accepted it.
    expect(swipes).toHaveLength(2);
  });

  it("sizes the increment to the within container, not the screen", async () => {
    // A carousel 0.3 of the screen wide: a half-SCREEN increment would move
    // ~1.7 container-widths per step, so consecutive container-viewports
    // wouldn't overlap and a narrow card could be scrolled fully past between
    // settle checkpoints. The increment must be half the CONTAINER's extent
    // along the scroll axis (0.15 here) so the views always overlap.
    const carousel = (children: DescribeNode[]) =>
      n({
        identifier: "carousel",
        frame: { x: 0.1, y: 0.4, width: 0.3, height: 0.2 },
        children,
      });
    const before = screen([
      carousel([n({ label: "Card 1", frame: { x: 0.12, y: 0.45, width: 0.1, height: 0.1 } })]),
    ]);
    const after = screen([
      carousel([n({ label: "Card 7", frame: { x: 0.15, y: 0.45, width: 0.1, height: 0.1 } })]),
    ]);
    let scrolled = false;
    currentTree = () => (scrolled ? after : before);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled = true;
    });

    await writeFlow("carousel", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Card 7" },
          direction: "right",
          within: { identifier: "carousel" },
        },
      ],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "carousel", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(swipes).toHaveLength(1);
    // Anchored at the container's center, travelling left to reveal content on
    // the right, by half the container's width — not half the screen.
    expect(swipes[0].fromX).toBeCloseTo(0.25, 5);
    expect(swipes[0].fromX - swipes[0].toX).toBeCloseTo(0.15, 5);
  });

  it("floors the increment so a sliver container still registers a scroll", async () => {
    // Half of a 0.04-tall container would be a 0.02 travel — tap-slop
    // territory. The floor (0.05) keeps the gesture recognizable as a scroll.
    const strip = (children: DescribeNode[]) =>
      n({
        identifier: "strip",
        frame: { x: 0, y: 0.5, width: 1, height: 0.04 },
        children,
      });
    const before = screen([
      strip([n({ label: "Row 1", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.04 } })]),
    ]);
    const after = screen([
      strip([n({ label: "Row 9", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.03 } })]),
    ]);
    let scrolled = false;
    currentTree = () => (scrolled ? after : before);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled = true;
    });

    await writeFlow("sliver", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Row 9" },
          direction: "down",
          within: { identifier: "strip" },
        },
      ],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "sliver", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(swipes).toHaveLength(1);
    expect(swipes[0].fromY - swipes[0].toY).toBeCloseTo(0.05, 5);
  });

  it("detects the end of the scroll despite an animating node outside the container", async () => {
    // A live ticker outside the `within` container mutates its label between
    // settles. The end-of-scroll check fingerprints only the container's
    // region, so the stuck scroller is still detected; a whole-tree fingerprint
    // would never repeat and the loop would burn all MAX_SCROLL_ITERATIONS
    // before failing with a misleading "not found after N attempts".
    let reads = 0;
    currentTree = () => {
      reads++;
      return screen([
        // Ticks every other read: each settle sees a stable pair, but no two
        // settled trees share the ticker's label (a ~1Hz clock, effectively).
        n({
          label: `elapsed ${Math.floor(reads / 2)}s`,
          frame: { x: 0.1, y: 0.05, width: 0.3, height: 0.05 },
        }),
        n({
          identifier: "list",
          frame: { x: 0, y: 0.2, width: 1, height: 0.6 },
          children: [n({ label: "Only row", frame: { x: 0.1, y: 0.25, width: 0.8, height: 0.1 } })],
        }),
      ]);
    };

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);

    await writeFlow("ticker", {
      executionPrerequisite: "",
      steps: [
        {
          kind: "scroll-to",
          target: { text: "Never There" },
          direction: "down",
          within: { identifier: "list" },
        },
      ],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "ticker", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(false);
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toContain("reached the end of the scroll");
    // One increment, one more from a second start point, then the no-progress
    // check stopped it.
    expect(swipes).toHaveLength(2);
  });

  it("finds a flush last item without `within` despite a screen-level ticking clock", async () => {
    // The no-`within` counterpart of the ticker test above: the fingerprint
    // must not scope to the whole screen just because no container was named.
    // The gesture anchors at the screen centre, so the scope is the scroll
    // container hit-tested there — the clock above it can tick freely without
    // masking end-of-scroll. The target sits flush against the screen bottom on
    // every read (the last item at max scroll), so the axis check can never
    // clear its entry edge and only end-of-scroll detection can accept it; a
    // whole-screen fingerprint would never repeat and the loop would burn all
    // MAX_SCROLL_ITERATIONS before failing "not found" on a visible element.
    let reads = 0;
    currentTree = () => {
      reads++;
      return screen([
        // Ticks every other read: each settle sees a stable pair, but no two
        // settled trees share the clock's label (a ~1Hz clock, effectively).
        n({
          label: `12:0${Math.floor(reads / 2)}`,
          frame: { x: 0.4, y: 0.02, width: 0.2, height: 0.05 },
        }),
        // The scroll container under the anchor (0.5, 0.5) — flat-leaf shape,
        // like the flow tree adapters emit (rows are siblings, not children).
        n({ role: "AXScrollArea", frame: { x: 0, y: 0.1, width: 1, height: 0.9 } }),
        n({ label: "Bottom row", frame: { x: 0.1, y: 0.9, width: 0.8, height: 0.1 } }),
      ]);
    };

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);

    await writeFlow("clocked-last-item", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Bottom row" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "clocked-last-item", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    // One increment, one more from a second start point, then the scoped
    // no-progress check accepted it.
    expect(swipes).toHaveLength(2);
  });

  it("keeps scrolling when only an outer scroller progresses past a static inner scrollable at the anchor", async () => {
    // A horizontal carousel sits exactly under the swipe anchor but doesn't
    // move for a vertical scroll — the gesture lands in the outer scroller. The
    // no-`within` fingerprint scopes to ALL scroll containers under the anchor,
    // so the outer scroller's real progress is seen; scoping to the innermost
    // alone would fingerprint only the static carousel and misread round two as
    // end-of-scroll, failing on a reachable target.
    let scrolled = 0;
    currentTree = () => {
      const rows =
        scrolled >= 2
          ? [n({ label: "Order #99", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 } })]
          : [
              n({
                label: `Row ${scrolled + 3}`,
                frame: { x: 0.1, y: 0.7, width: 0.8, height: 0.1 },
              }),
            ];
      return screen([
        n({ role: "AXScrollArea", frame: { x: 0, y: 0.1, width: 1, height: 0.9 } }),
        n({
          role: "AXScrollArea",
          identifier: "carousel",
          frame: { x: 0.2, y: 0.45, width: 0.6, height: 0.1 },
        }),
        n({ label: "Card A", frame: { x: 0.25, y: 0.47, width: 0.1, height: 0.06 } }),
        ...rows,
      ]);
    };

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      scrolled++;
    });

    await writeFlow("nested-scrollers", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Order #99" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "nested-scrollers", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(true);
    expect(result.steps[0].status).toBe("pass");
    // Two increments of real progress — neither misread as end-of-scroll.
    expect(swipes).toHaveLength(2);
  });

  it("fails with a no-progress reason when scrolling reveals nothing new", async () => {
    // The tree never changes, so the second settled read equals the first.
    currentTree = () =>
      screen([n({ label: "Only row", frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.1 } })]);

    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes);

    await writeFlow("stuck", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Never There" }, direction: "down" }],
    });

    const tool = createRunFlowTool(registry);
    const result = asRun(
      await tool.execute({}, { name: "stuck", project_root: tmpDir, device: DEVICE })
    );

    expect(result.ok).toBe(false);
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toContain("reached the end of the scroll");
    // One increment, one more from a second start point, then the no-progress
    // check stopped it.
    expect(swipes).toHaveLength(2);
  });
});

describe("scroll-to with the on-screen keyboard up", () => {
  // Two keys over the bottom quarter of the screen.
  const keys = [0, 0.5].map((x) =>
    n({ keyboard: true, frame: { x, y: 0.75, width: 0.5, height: 0.25 } })
  );
  // A taller keyboard, over the bottom 0.4 of the screen.
  const tallKeys = [0, 0.5].map((x) =>
    n({ keyboard: true, frame: { x, y: 0.6, width: 0.5, height: 0.4 } })
  );
  // As the iOS and Android flow trees serve a read: each app element where the
  // keys draw covered by the keyboard.
  const withKeys = (children: DescribeNode[]) => {
    const tree = structuredClone(screen([...children, ...keys]));
    stampKeyboardCovers(tree);
    return tree;
  };
  async function runScroll(
    step: Parameters<typeof serializeFlow>[0]["steps"][number],
    swipes: SwipeCall[],
    onSwipe?: () => void
  ) {
    await writeFlow("kb", { executionPrerequisite: "", steps: [step] });
    const tool = createRunFlowTool(mockRegistry(swipes, onSwipe));
    return asRun(await tool.execute({}, { name: "kb", project_root: tmpDir, device: DEVICE }));
  }

  it("does not swipe where the keyboard covers the centre of its container", async () => {
    // The pane's centre (0.5, 0.8) is on the keys.
    const pane = n({ identifier: "pane", frame: { x: 0, y: 0.6, width: 1, height: 0.4 } });
    currentTree = () => screen([pane, ...keys]);
    const swipes: SwipeCall[] = [];
    const within = { identifier: "pane" };
    const result = await runScroll(
      { kind: "scroll-to", target: { text: "Terms" }, direction: "down", within },
      swipes
    );
    expect(result.steps[0].reason).toBe(
      'scroll-to would start its swipe at (0.5, 0.8) in id="pane", where the on-screen ' +
        "keyboard is, so the swipe would land on the keyboard. Close the keyboard before this " +
        "step, or name in within: a scroll container above the keyboard"
    );
    expect(swipes).toHaveLength(0);
  });

  it("keeps scrolling while the keyboard covers its target", async () => {
    let scrolled = false;
    const row = (y: number) => n({ label: "Order #9", frame: { x: 0, y, width: 1, height: 0.1 } });
    currentTree = () => withKeys([row(scrolled ? 0.3 : 0.8)]);
    const swipes: SwipeCall[] = [];
    const step = {
      kind: "scroll-to" as const,
      target: { text: "Order #9" },
      direction: "down" as const,
    };
    const result = await runScroll(step, swipes, () => (scrolled = true));
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(1);
  });

  it("scrolls a cut target from the screen's centre when the keys cover its window's", async () => {
    // A list's window, 0.55-1, centred on the keys; the row runs past its bottom edge.
    let scrolled = false;
    currentTree = () =>
      withKeys([
        scrolled
          ? n({ label: "Order #9", frame: { x: 0, y: 0.4, width: 1, height: 0.1 } })
          : n({
              label: "Order #9",
              frame: { x: 0, y: 0.95, width: 1, height: 0.1 },
              clipBounds: { x: 0, y: 0.55, width: 1, height: 0.45 },
              clipAnchors: { y: { x: 0.5, y: 0.775 } },
            }),
      ]);
    const swipes: SwipeCall[] = [];
    const step = {
      kind: "scroll-to" as const,
      target: { text: "Order #9" },
      direction: "down" as const,
    };
    const result = await runScroll(step, swipes, () => (scrolled = true));
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(1);
    expect(swipes[0]).toMatchObject({ fromX: 0.5, fromY: 0.5 });
  });

  it("keeps swiping a cut target taller than its window until its center leaves the keys", async () => {
    // A list's window, 0.35-0.55, and terms running past both its edges, from
    // 0.34 to the screen's bottom: their center is on the keys (0.6-1) until
    // two swipes have moved them up by 0.1 each.
    let offset = 0;
    currentTree = () => {
      const app = adaptIosUiTreeForFlows(
        adaptAxTree({
          alertVisible: false,
          screenFrame: { width: 402, height: 874 },
          nodes: [
            { index: 0, label: "App", bundleId: "com.example.app" },
            {
              index: 1,
              parentIndex: 0,
              elementType: 46,
              frame: { x: 0, y: 0.35, width: 1, height: 0.2 },
            },
            {
              index: 2,
              parentIndex: 1,
              label: "Terms",
              frame: { x: 0, y: 0.34 - offset, width: 1, height: 1.3 },
            },
          ],
          truncated: false,
          foregroundApp: "com.example.app",
          interfaceOrientation: "portrait",
          treeVersion: 3,
        })
      );
      const tree = screen([...app.children, ...tallKeys]);
      stampKeyboardCovers(tree);
      return tree;
    };
    const swipes: SwipeCall[] = [];
    const step = {
      kind: "scroll-to" as const,
      target: { text: "Terms" },
      direction: "down" as const,
    };
    const result = await runScroll(step, swipes, () => {
      const s = swipes[swipes.length - 1]!;
      offset = Math.round((offset + s.fromY - s.toY) * 1e6) / 1e6;
    });
    expect(result.steps[0].status).toBe("pass");
    expect(swipes).toHaveLength(2);
  });

  it("fails when the end of the scroll leaves its target under the keyboard", async () => {
    // The last row: the list cannot scroll it above the keys.
    const row = n({ label: "Order #9", frame: { x: 0, y: 0.8, width: 1, height: 0.1 } });
    currentTree = () => withKeys([row]);
    const swipes: SwipeCall[] = [];
    const step = {
      kind: "scroll-to" as const,
      target: { text: "Order #9" },
      direction: "down" as const,
    };
    const result = await runScroll(step, swipes);
    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toContain("did not bring it above the keyboard");
    // Before the end, one more increment from a second start point.
    expect(swipes).toHaveLength(2);
  });
});

describe("scroll-to on a pointer desktop while a cover is over its target", () => {
  useMacosAppsFlag();

  const COVER = "div id=banner";
  const DESKTOPS = [
    ["a Chromium app", "chromium-cdp-9222"],
    ["a Mac app", "macos-app-com.example.app"],
  ];
  const AT_END = `reached the end of the scroll with id="row" covered by ${COVER}: a tap at its center goes to the cover. Add a step before this one that moves the cover away.`;

  /**
   * Run a `scroll-to` of id `row` down on `device`, the tree `nodes(wheels)`
   * after `wheels` wheel steps; `onWheel` may throw as gesture-scroll would.
   */
  async function scrollOn(
    device: string,
    nodes: (wheels: number) => DescribeNode[],
    onWheel?: () => void
  ): Promise<{ status: string; reason?: string; wheels: number }> {
    let wheels = 0;
    currentTree = () => screen(nodes(wheels));
    const registry = {
      invokeTool: vi.fn(async (id: string) => {
        if (id === "list-devices") return { devices: [] };
        if (id === "gesture-scroll") {
          wheels++;
          onWheel?.();
        }
        return { ok: true };
      }),
      getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    } as unknown as Registry;
    await writeFlow("desk", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", direction: "down", target: { identifier: "row" } }],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute({}, { name: "desk", project_root: tmpDir, device })
    );
    return { status: result.steps[0].status, reason: result.steps[0].reason, wheels };
  }

  const row = (extra: Partial<DescribeNode> = {}) =>
    n({ identifier: "row", frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.1 }, ...extra });

  it.each(DESKTOPS)(
    "scrolls on while the target is covered and passes once it is free, on %s",
    async (_name, device) => {
      const r = await scrollOn(device, (wheels) => [row(wheels === 0 ? { coveredBy: COVER } : {})]);
      expect(r).toEqual({ status: "pass", reason: undefined, wheels: 1 });
    }
  );

  it.each(DESKTOPS)(
    "fails at the end of the scroll with the target still covered, on %s",
    async (_name, device) => {
      const r = await scrollOn(device, () => [row({ coveredBy: COVER })]);
      // Before the end, one more increment from a second start point.
      expect(r).toEqual({ status: "fail", reason: AT_END, wheels: 2 });
    }
  );

  it("fails where nothing scrolls with the target covered", async () => {
    const r = await scrollOn(
      "macos-app-com.example.app",
      () => [row({ coveredBy: COVER })],
      () => {
        throw new Error("No scrollable view at the point");
      }
    );
    // Nothing scrolls at the center, nor at the second start point.
    expect(r).toEqual({ status: "fail", reason: AT_END, wheels: 2 });
  });

  // A row cut at the bottom (0.8) of its list's window, which neither the
  // wheel at the walker's anchor nor the retry moves: the page's bar does.
  it("fails once the anchor is spent on a cut target that stays covered", async () => {
    const r = await scrollOn("chromium-cdp-9222", (wheels) => [
      n({ identifier: "bar", label: String(wheels), frame: { x: 0, y: 0, width: 1, height: 0.1 } }),
      row({
        frame: { x: 0.6, y: 0.75, width: 0.3, height: 0.05 },
        clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
        clipAnchors: { y: { x: 0.3, y: 0.45 } },
        coveredBy: COVER,
      }),
    ]);
    expect(r).toEqual({ status: "fail", reason: AT_END, wheels: 2 });
  });

  // The cut target lies under the centre where the retry would wheel.
  it("fails on a stuck cut under the retry's centre that stays covered", async () => {
    const r = await scrollOn("chromium-cdp-9222", () => [
      n({ identifier: "pane", scrollable: true, frame: { x: 0, y: 0.4, width: 1, height: 0.4 } }),
      row({
        scrollable: true,
        frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.3 },
        clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
        clipAnchors: { y: { x: 0.5, y: 0.45 } },
        coveredBy: COVER,
      }),
    ]);
    expect(r).toEqual({ status: "fail", reason: AT_END, wheels: 1 });
  });

  it("names the cover after the last attempt when the target never shows free", async () => {
    // Each wheel changes the screen, so the scroll never reads as ended.
    const r = await scrollOn("chromium-cdp-9222", (wheels) => [
      n({ label: `Row ${wheels}`, frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 } }),
      row({ coveredBy: COVER }),
    ]);
    expect(r.status).toBe("fail");
    expect(r.reason).toBe(
      `id="row" is covered by ${COVER} after 25 scroll attempts: a tap at its center goes to the cover. Add a step before this one that moves the cover away.`
    );
  });
});

// A cover over the target's center takes the tap that follows, so scroll-to
// scrolls on until the target comes out from under it, on every platform. A
// cover that is a presentation of its own (`coverWindow`) does not move with
// the list: the step fails before a swipe lands on it.
describe("scroll-to while a cover other than the keyboard is over its target", () => {
  const TAB_BAR = 'AXGroup "Tab Bar"';
  const SHEET = 'AXGroup "Rate this app"';

  async function run(device: string, steps: FlowStep[], swipes: SwipeCall[]) {
    await writeFlow("covered", { executionPrerequisite: "", steps });
    return asRun(
      await createRunFlowTool(mockRegistry(swipes)).execute(
        {},
        { name: "covered", project_root: tmpDir, device }
      )
    );
  }

  it.each([
    ["an iOS simulator", DEVICE],
    ["an Android device", "emulator-5554"],
    ["Chromium", CHROMIUM],
  ])("scrolls the target out from under a tab bar, then taps it, on %s", async (_n, device) => {
    let scrolled = false;
    currentTree = () =>
      screen([
        n({ role: "AXScrollArea", scrollable: true, frame: { x: 0, y: 0, width: 1, height: 1 } }),
        n({
          identifier: "row",
          frame: { x: 0.1, y: scrolled ? 0.48 : 0.88, width: 0.8, height: 0.08 },
          ...(scrolled ? {} : { coveredBy: TAB_BAR }),
        }),
      ]);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => (scrolled = true));
    await writeFlow("under-tab-bar", {
      executionPrerequisite: "",
      steps: [
        { kind: "scroll-to", target: { identifier: "row" }, direction: "down" },
        { kind: "tap", selector: { identifier: "row" } },
      ],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "under-tab-bar", project_root: tmpDir, device }
      )
    );
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual([
      "scroll-to:pass",
      "tap:pass",
    ]);
    expect(swipes).toHaveLength(1);
  });

  it.each([
    ["an iOS simulator", DEVICE],
    ["an Android device", "emulator-5554"],
  ])("fails at once under a sheet, with no swipe, on %s", async (_n, device) => {
    currentTree = () =>
      screen([
        n({ role: "AXScrollArea", scrollable: true, frame: { x: 0, y: 0, width: 1, height: 1 } }),
        n({
          identifier: "row",
          frame: { x: 0.1, y: 0.7, width: 0.8, height: 0.08 },
          coveredBy: SHEET,
          coverWindow: true,
        }),
      ]);
    const swipes: SwipeCall[] = [];
    const result = await run(
      device,
      [{ kind: "scroll-to", target: { identifier: "row" }, direction: "up" }],
      swipes
    );
    expect(result.steps[0]).toMatchObject({
      status: "fail",
      reason:
        `id="row" is covered by ${SHEET}, which scrolling cannot move, so no scroll was sent. ` +
        "Add a step before this one that dismisses it.",
    });
    expect(swipes).toHaveLength(0);
  });

  it("fails at once when the keyboard is up over a sheet that covers the target", async () => {
    // The keys draw over the row, which the sheet also covers: the keyboard
    // names the cover, and the sheet still cannot move.
    currentTree = () => {
      const tree = screen([
        n({ role: "AXScrollArea", scrollable: true, frame: { x: 0, y: 0, width: 1, height: 1 } }),
        n({
          identifier: "row",
          frame: { x: 0.1, y: 0.8, width: 0.8, height: 0.05 },
          coveredBy: SHEET,
          coverWindow: true,
        }),
        ...[0, 0.5].map((x) =>
          n({ keyboard: true, frame: { x, y: 0.6, width: 0.5, height: 0.4 } })
        ),
      ]);
      stampKeyboardCovers(tree);
      return tree;
    };
    const swipes: SwipeCall[] = [];
    const result = await run(
      DEVICE,
      [{ kind: "scroll-to", target: { identifier: "row" }, direction: "up" }],
      swipes
    );
    expect(result.steps[0]).toMatchObject({
      status: "fail",
      reason:
        'id="row" is under the on-screen keyboard and a sheet, a dialog, or an alert that ' +
        "scrolling cannot move, so no scroll was sent. Add steps before this one that close " +
        "the keyboard and dismiss the window.",
    });
    expect(swipes).toHaveLength(0);
  });

  it("names the other direction when a cover at the leading edge carried the target out of view", async () => {
    let swiped = 0;
    currentTree = () =>
      screen([
        n({ role: "AXScrollArea", scrollable: true, frame: { x: 0, y: 0, width: 1, height: 1 } }),
        n({ label: `Row ${swiped}`, frame: { x: 0, y: 0.5, width: 1, height: 0.1 } }),
        ...(swiped === 0
          ? [
              n({
                identifier: "row",
                frame: { x: 0.1, y: 0.02, width: 0.8, height: 0.08 },
                coveredBy: 'AXGroup "Header"',
              }),
            ]
          : []),
      ]);
    const swipes: SwipeCall[] = [];
    await writeFlow("header", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { identifier: "row" }, direction: "down" }],
    });
    const result = asRun(
      await createRunFlowTool(
        mockRegistry(swipes, () => (swiped = Math.min(swiped + 1, 3)))
      ).execute({}, { name: "header", project_root: tmpDir, device: DEVICE })
    );
    expect(result.steps[0]).toMatchObject({
      status: "fail",
      reason:
        'id="row" was covered by AXGroup "Header", and scrolling down moved it out of view. If ' +
        "the cover is at the top edge, scroll with direction: up.",
    });
  });

  it("keeps the end text when the target is still covered at the end", async () => {
    currentTree = () =>
      screen([
        n({ role: "AXScrollArea", scrollable: true, frame: { x: 0, y: 0, width: 1, height: 1 } }),
        n({
          identifier: "row",
          frame: { x: 0.1, y: 0.88, width: 0.8, height: 0.08 },
          coveredBy: TAB_BAR,
        }),
      ]);
    const swipes: SwipeCall[] = [];
    const result = await run(
      DEVICE,
      [{ kind: "scroll-to", target: { identifier: "row" }, direction: "down" }],
      swipes
    );
    expect(result.steps[0]).toMatchObject({
      status: "fail",
      reason: `reached the end of the scroll with id="row" covered by ${TAB_BAR}: a tap at its center goes to the cover. Add a step before this one that moves the cover away.`,
    });
    // Before the end, one more increment from a second start point.
    expect(swipes).toHaveLength(2);
  });
});

// Each platform's flow tree, built by its adapter from what the platform
// reports: a list whose window spans y 0.1-0.5, rows 0.06 high, and a "Pay"
// button below it at 0.6. `offset` is how far the list has scrolled. At 0,
// "Row 6" (0.47-0.53) hangs out of the window's bottom edge; on iOS its frame
// runs on past the window, on Android its bounds end on the window's edge.
describe("scroll-to a row its list cuts, in each platform's flow tree", () => {
  const rowY = (i: number, offset: number) => 0.11 + 0.06 * i - offset;
  const ROWS = Array.from({ length: 10 }, (_, i) => i);

  function iosSimulatorTree(offset: number): DescribeNode {
    const nodes: AXTreeNode[] = [
      { index: 0, label: "App", bundleId: "com.example.app" },
      // A ScrollView, with no id: no `within` can name it.
      { index: 1, parentIndex: 0, elementType: 46, frame: { x: 0, y: 0.1, width: 1, height: 0.4 } },
      ...ROWS.map((i) => ({
        index: 2 + i,
        parentIndex: 1,
        label: `Row ${i}`,
        frame: { x: 0, y: rowY(i, offset), width: 1, height: 0.06 },
      })),
      {
        index: 20,
        parentIndex: 0,
        elementType: 9,
        label: "Pay",
        frame: { x: 0.1, y: 0.6, width: 0.8, height: 0.06 },
      },
    ];
    return adaptIosUiTreeForFlows(
      adaptAxTree({
        alertVisible: false,
        screenFrame: { width: 402, height: 874 },
        nodes,
        truncated: false,
        foregroundApp: "com.example.app",
        interfaceOrientation: "portrait",
        treeVersion: 3,
      })
    );
  }

  function androidTree(offset: number): DescribeNode {
    const W = 1080;
    const H = 2400;
    const top = 0.1 * H;
    const bottom = 0.5 * H;
    // uiautomator reports the part of a row its list shows, and no row it hides.
    const rows = ROWS.flatMap((i) => {
      const y1 = Math.max(top, Math.round(rowY(i, offset) * H));
      const y2 = Math.min(bottom, Math.round((rowY(i, offset) + 0.06) * H));
      return y2 <= y1
        ? []
        : [
            `<node class="android.widget.TextView" resource-id="row-${i}" text="Row ${i}" package="com.acme.app" bounds="[0,${y1}][${W},${y2}]" />`,
          ];
    });
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="com.acme.app" bounds="[0,0][${W},${H}]">
    <node class="androidx.recyclerview.widget.RecyclerView" package="com.acme.app" scrollable="true" bounds="[0,${top}][${W},${bottom}]">
      ${rows.join("\n      ")}
    </node>
    <node class="android.widget.Button" text="Pay" package="com.acme.app" clickable="true" bounds="[108,${0.6 * H}][972,${0.66 * H}]" />
  </node>
</hierarchy>`;
    return adaptFullAndroidHierarchyToDescribeResult(xml, W, H);
  }

  const IPHONE = "00008110-000978540290401E";

  // `top` and `height`: the list's window, its rows from 0.01 below its top.
  async function iosDeviceTree(offset: number, top = 0.1, height = 0.4): Promise<DescribeNode> {
    const W = 390;
    const H = 844;
    const node = (
      partial: Partial<RunnerSnapshotNode> & { index: number; depth: number }
    ): RunnerSnapshotNode => ({
      type: "Other",
      label: null,
      identifier: null,
      value: null,
      rect: { x: 0, y: 0, width: W, height: H },
      enabled: true,
      focused: null,
      selected: null,
      parentIndex: null,
      ...partial,
    });
    const nodes = [
      node({ index: 0, depth: 0, type: "Application" }),
      node({
        index: 1,
        depth: 1,
        parentIndex: 0,
        type: "ScrollView",
        rect: { x: 0, y: top * H, width: W, height: height * H },
      }),
      ...ROWS.map((i) =>
        node({
          index: 2 + i,
          depth: 2,
          parentIndex: 1,
          type: "StaticText",
          label: `Row ${i}`,
          rect: { x: 0, y: (rowY(i, offset) + top - 0.1) * H, width: W, height: 0.06 * H },
        })
      ),
      node({
        index: 20,
        depth: 1,
        parentIndex: 0,
        type: "Button",
        label: "Pay",
        rect: { x: 0.1 * W, y: 0.6 * H, width: 0.8 * W, height: 0.06 * H },
      }),
    ];
    setCurrentIosDeviceApp(IPHONE, "com.example.app");
    const api = { udid: IPHONE, run: vi.fn(async () => ({ nodes, quality: null })) };
    const { tree } = await queryIosDeviceFlowTree(
      { resolveService: async () => api as unknown as IosDeviceRunnerApi } as unknown as Registry,
      { id: IPHONE, platform: "ios", kind: "device" } as unknown as DeviceInfo
    );
    return tree;
  }

  /**
   * Run a `scroll-to` of `target` toward `direction` on `device`, the screen
   * `tree(offset)`; each swipe scrolls the list by the finger's travel along
   * the axis, wherever the finger goes down.
   */
  async function scrollList(
    device: string,
    tree: (offset: number) => DescribeNode | Promise<DescribeNode>,
    target: string,
    direction: "down" | "right" = "down"
  ): Promise<{ status: string; swipes: SwipeCall[]; offset: number }> {
    let offset = 0;
    currentTree = () => tree(offset);
    const swipes: SwipeCall[] = [];
    const registry = mockRegistry(swipes, () => {
      const last = swipes[swipes.length - 1]!;
      const travel = direction === "down" ? last.fromY - last.toY : last.fromX - last.toX;
      offset = Math.round((offset + travel) * 1e6) / 1e6;
    });
    await writeFlow("cut-list", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: target }, direction }],
    });
    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "cut-list", project_root: tmpDir, device }
      )
    );
    return { status: result.steps[0].status, swipes, offset };
  }

  it.each([
    ["an iOS simulator", DEVICE, iosSimulatorTree],
    ["an Android device", "emulator-5554", androidTree],
    ["an iPhone", IPHONE, iosDeviceTree],
  ] as const)(
    "scrolls a row hanging out of its list's bottom edge from the list's center, on %s",
    async (_name, device, tree) => {
      const r = await scrollList(device, tree, "Row 6");
      expect(r.status).toBe("pass");
      // One swipe at the center of the list's window, not the screen's: the row
      // shows in full after it, 0.27-0.33.
      expect(r.swipes).toHaveLength(1);
      expect(r.swipes[0]!.fromX).toBeCloseTo(0.5);
      expect(r.swipes[0]!.fromY).toBeCloseTo(0.3);
      expect(r.swipes[0]!.fromY - r.swipes[0]!.toY).toBeCloseTo(0.2);
    }
  );

  it("accepts a row its list cuts at the top edge on a scroll down, without a swipe", async () => {
    // Row 0 at 0.07-0.13 under the window's top edge (0.1): a scroll down
    // would only hide more of it.
    const r = await scrollList(DEVICE, (offset) => iosSimulatorTree(offset + 0.04), "Row 0");
    expect(r).toMatchObject({ status: "pass", swipes: [] });
  });

  it.each([
    ["an iOS simulator", DEVICE, iosSimulatorTree],
    ["an iPhone", IPHONE, iosDeviceTree],
  ] as const)(
    "accepts a whole row flush on its list's bottom edge without a swipe, on %s",
    async (_name, device, tree) => {
      // Row 6 at 0.44-0.50: its frame ends on the window's edge, so it shows in full.
      const r = await scrollList(device, (offset) => tree(offset + 0.03), "Row 6");
      expect(r).toMatchObject({ status: "pass", swipes: [] });
    }
  );
  it("scrolls a row its list cuts on the screen's bottom edge inside that list, on an iPhone", async () => {
    // The list fills the screen's bottom half, 0.55-1. Row 7 (0.98-1.04) hangs
    // past the screen, where the runner's tree clamps its frame.
    const r = await scrollList(IPHONE, (offset) => iosDeviceTree(offset, 0.55, 0.45), "Row 7");
    expect(r.status).toBe("pass");
    // At the list's center, not the screen's, which is above the list.
    expect(r.swipes).toHaveLength(1);
    expect(r.swipes[0]!.fromY).toBeCloseTo(0.775);
    expect(r.offset).toBeGreaterThan(0.04);
  });

  // An edge-to-edge carousel, y 0.1-0.3, of cards 0.3 wide; `offset` is how far
  // it has scrolled. At 0, "Card 2" (0.75-1.05) runs past the screen's right
  // edge, which clips its bounds.
  function androidCarousel(offset: number): DescribeNode {
    const W = 1080;
    const H = 2400;
    const cards = [0, 1, 2, 3, 4].flatMap((i) => {
      const x1 = Math.max(0, Math.round((0.05 + 0.35 * i - offset) * W));
      const x2 = Math.min(W, Math.round((0.35 + 0.35 * i - offset) * W));
      return x2 <= x1
        ? []
        : [
            `<node class="android.widget.TextView" text="Card ${i}" package="com.acme.app" bounds="[${x1},288][${x2},672]" />`,
          ];
    });
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="com.acme.app" bounds="[0,0][${W},${H}]">
    <node class="android.widget.HorizontalScrollView" package="com.acme.app" scrollable="true" bounds="[0,240][${W},720]">
      ${cards.join("\n      ")}
    </node>
  </node>
</hierarchy>`;
    return adaptFullAndroidHierarchyToDescribeResult(xml, W, H);
  }

  it("scrolls a card an edge-to-edge carousel cuts on the screen's edge inside the carousel, on an Android device", async () => {
    const r = await scrollList("emulator-5554", androidCarousel, "Card 2", "right");
    expect(r.status).toBe("pass");
    // On the carousel, not at the screen's center below it.
    expect(r.swipes).toHaveLength(1);
    expect(r.swipes[0]!.fromY).toBeCloseTo(0.2);
    // Card 2 shows whole.
    expect(r.offset).toBeGreaterThanOrEqual(0.05);
  });
});

describe("where scroll-to starts its swipe", () => {
  const LIST = { x: 0, y: 0.1, width: 1, height: 0.8 };
  // A nested list of the same axis across the center of the screen, as a row of
  // tabs with their own short scroll.
  const TABS = { x: 0.05, y: 0.45, width: 0.95, height: 0.11 };
  const onTabs = (s: SwipeCall): boolean => s.fromY >= TABS.y && s.fromY <= TABS.y + TABS.height;

  async function scrollTo(
    step: Partial<Extract<FlowStep, { kind: "scroll-to" }>>,
    tree: (swipes: SwipeCall[]) => DescribeNode,
    device = DEVICE
  ): Promise<{ status: string; reason?: string; swipes: SwipeCall[] }> {
    const swipes: SwipeCall[] = [];
    currentTree = () => tree(swipes);
    await writeFlow("start", {
      executionPrerequisite: "",
      steps: [{ kind: "scroll-to", target: { text: "Target" }, direction: "down", ...step }],
    });
    const result = asRun(
      await createRunFlowTool(mockRegistry(swipes)).execute(
        {},
        { name: "start", project_root: tmpDir, device }
      )
    );
    return { status: result.steps[0].status, reason: result.steps[0].reason, swipes };
  }

  // The list moves for each swipe that starts off the tabs, if any; `Target`
  // shows after `found` such swipes.
  const listWithTabs =
    (found = 1, tabs = true) =>
    (swipes: SwipeCall[]): DescribeNode => {
      const moved = swipes.filter((s) => !tabs || !onTabs(s)).length;
      return screen([
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Row ${moved}`, frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
            ...(tabs ? [n({ role: "AXScrollArea", identifier: "tabs", frame: TABS })] : []),
            ...(moved >= found
              ? [n({ label: "Target", frame: { x: 0, y: 0.7, width: 1, height: 0.1 } })]
              : []),
          ],
        }),
      ]);
    };

  it("starts off a nested scroller at the center", async () => {
    const r = await scrollTo({}, listWithTabs());
    expect(r.status).toBe("pass");
    expect(r.swipes).toHaveLength(1);
    expect(r.swipes[0]).toMatchObject({ fromX: 0.5, fromY: 0.75 });
  });

  it("ranks the second start again on each read, so it leaves a scroller the scroll brings in", async () => {
    // The first swipe lands as a tap. After the list moves once, a carousel
    // sits under the second start point and takes every swipe that starts on it.
    const CAROUSEL = { x: 0, y: 0.7, width: 1, height: 0.1 };
    const onCarousel = (s: SwipeCall): boolean =>
      s.fromY >= CAROUSEL.y && s.fromY <= CAROUSEL.y + CAROUSEL.height;
    const r = await scrollTo({}, (swipes) => {
      const moved = swipes.slice(1).filter((s, i) => i === 0 || !onCarousel(s)).length;
      return screen([
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Row ${moved}`, frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
            ...(moved >= 1
              ? [n({ role: "AXScrollArea", identifier: "carousel", frame: CAROUSEL })]
              : []),
            ...(moved >= 3
              ? [n({ label: "Target", frame: { x: 0, y: 0.4, width: 1, height: 0.1 } })]
              : []),
          ],
        }),
      ]);
    });
    expect(r.status).toBe("pass");
    expect(r.swipes.map((s) => [s.fromX, s.fromY])).toEqual([
      [0.5, 0.5],
      [0.15, 0.75],
      [0.15, 0.25],
      [0.15, 0.25],
    ]);
  });

  it("refuses a `from` on the keyboard, and keeps one above it", async () => {
    const keys = [0, 0.5].map((x) =>
      n({ keyboard: true, frame: { x, y: 0.45, width: 0.5, height: 0.55 } })
    );
    const still = (): DescribeNode =>
      screen([
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [n({ label: "Still", frame: { x: 0, y: 0.2, width: 1, height: 0.1 } })],
        }),
        ...keys,
      ]);
    const on = await scrollTo({ from: { x: 0.5, y: 0.7 } }, still);
    expect(on.status).toBe("fail");
    expect(on.reason).toBe(
      "scroll-to would start its swipe at (0.5, 0.7) for scroll-to.from, where the on-screen " +
        "keyboard is, so the swipe would land on the keyboard. Close the keyboard before this " +
        "step, or set from: above the keyboard"
    );
    expect(on.swipes).toHaveLength(0);

    const above = await scrollTo({ from: { x: 0.5, y: 0.2 } }, still);
    expect(above.reason).toBe('reached the end of the scroll without finding text="Target"');
    expect(above.swipes[0]).toMatchObject({ fromX: 0.5, fromY: 0.2 });
  });

  it("keeps the swipe on the screen in a container that runs past its edge", async () => {
    const r = await scrollTo({ within: { identifier: "pane" } }, () =>
      screen([
        n({
          role: "AXScrollArea",
          identifier: "pane",
          frame: { x: 0, y: 0.8, width: 1, height: 0.6 },
          children: [n({ label: "Still", frame: { x: 0, y: 0.85, width: 1, height: 0.1 } })],
        }),
      ])
    );
    expect(r.swipes.length).toBeGreaterThan(0);
    // It starts on the part of the container that shows, off the screen's edge.
    for (const s of r.swipes) {
      expect(s.fromY).toBeGreaterThan(0.8);
      expect(s.fromY).toBeLessThan(1);
      expect(s.toY).toBeGreaterThanOrEqual(0);
    }
  });

  it("leaves a band that takes the wheel at the center of a Chromium page", async () => {
    // The page scroller is not in the tree, so the band is the largest
    // scroller under the center, and the whole center row is on it.
    const BAND = { x: 0, y: 0.45, width: 1, height: 0.1 };
    const onBand = (s: SwipeCall): boolean => s.fromY >= BAND.y && s.fromY <= BAND.y + BAND.height;
    const r = await scrollTo(
      {},
      (swipes) => {
        const moved = swipes.filter((s) => !onBand(s)).length;
        return screen([
          n({ role: "div", identifier: "tabs", scrollable: true, frame: BAND }),
          n({ label: `Row ${moved}`, frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
          ...(moved >= 2
            ? [n({ label: "Target", frame: { x: 0, y: 0.7, width: 1, height: 0.1 } })]
            : []),
        ]);
      },
      CHROMIUM
    );
    expect(r.status).toBe("pass");
    expect(r.swipes[0]).toMatchObject({ fromX: 0.5, fromY: 0.5 });
    expect(r.swipes.slice(1).every((s) => !onBand(s))).toBe(true);
  });

  it("tries its second point on the list, not on a map below it", async () => {
    const LIST = { x: 0, y: 0.1, width: 1, height: 0.6 };
    const onList = (s: SwipeCall): boolean => s.fromY >= LIST.y && s.fromY <= LIST.y + LIST.height;
    // Something the tree does not show takes the swipes at the center.
    const atCenter = (s: SwipeCall): boolean => s.fromX === 0.5 && s.fromY === 0.5;
    const r = await scrollTo({}, (swipes) => {
      const moved = swipes.filter((s) => onList(s) && !atCenter(s)).length;
      return screen([
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Row ${moved}`, frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
            ...(moved >= 1
              ? [n({ label: "Target", frame: { x: 0, y: 0.4, width: 1, height: 0.1 } })]
              : []),
          ],
        }),
        n({ label: "Map", frame: { x: 0, y: 0.7, width: 1, height: 0.3 } }),
      ]);
    });
    expect(r.status).toBe("pass");
    expect(r.swipes.every(onList)).toBe(true);
  });

  it("does not scroll a sidebar next to the list once the list ends", async () => {
    const SIDE = { x: 0, y: 0, width: 0.3, height: 1 };
    const LIST = { x: 0.3, y: 0, width: 0.4, height: 1 };
    const inF = (f: typeof SIDE, s: SwipeCall): boolean =>
      s.fromX >= f.x && s.fromX <= f.x + f.width && s.fromY >= f.y && s.fromY <= f.y + f.height;
    const r = await scrollTo({}, (swipes) => {
      const list = Math.min(swipes.filter((s) => inF(LIST, s)).length, 2);
      const side = Math.min(swipes.filter((s) => inF(SIDE, s)).length, 6);
      return screen([
        n({
          role: "AXScrollArea",
          frame: SIDE,
          children: [
            n({ label: `Side ${side}`, frame: { x: 0, y: 0.2, width: 0.3, height: 0.1 } }),
          ],
        }),
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Row ${list}`, frame: { x: 0.3, y: 0.2, width: 0.4, height: 0.1 } }),
          ],
        }),
      ]);
    });
    expect(r.status).toBe("fail");
    expect(r.swipes.filter((s) => inF(SIDE, s))).toHaveLength(0);
  });

  it("keeps a short list under the center as the list to move, not a sidebar next to it", async () => {
    const SIDE = { x: 0, y: 0, width: 0.3, height: 1 };
    const LIST = { x: 0.3, y: 0.3, width: 0.7, height: 0.35 };
    const inF = (f: typeof SIDE, s: SwipeCall): boolean =>
      s.fromX >= f.x && s.fromX <= f.x + f.width && s.fromY >= f.y && s.fromY <= f.y + f.height;
    // Something the tree does not show takes the swipes at the center.
    const atCenter = (s: SwipeCall): boolean => s.fromX === 0.5 && s.fromY === 0.5;
    const r = await scrollTo({}, (swipes) => {
      const list = swipes.filter((s) => inF(LIST, s) && !atCenter(s)).length;
      const side = swipes.filter((s) => inF(SIDE, s)).length;
      return screen([
        n({
          role: "AXScrollArea",
          frame: SIDE,
          children: [
            n({ label: `Side ${side}`, frame: { x: 0, y: 0.2, width: 0.3, height: 0.1 } }),
          ],
        }),
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Row ${list}`, frame: { x: 0.3, y: 0.4, width: 0.7, height: 0.1 } }),
            ...(list >= 1
              ? [n({ label: "Target", frame: { x: 0.3, y: 0.5, width: 0.7, height: 0.1 } })]
              : []),
          ],
        }),
      ]);
    });
    expect(r.status).toBe("pass");
    expect(r.swipes.filter((s) => inF(SIDE, s))).toHaveLength(0);
  });

  it("tries a list beside the center next, and not a carousel nested in it", async () => {
    const LIST = { x: 0.6, y: 0, width: 0.4, height: 1 };
    const CAROUSEL = { x: 0.6, y: 0.7, width: 0.4, height: 0.1 };
    const inF = (f: typeof LIST, s: SwipeCall): boolean =>
      s.fromX >= f.x && s.fromX <= f.x + f.width && s.fromY >= f.y && s.fromY <= f.y + f.height;
    const r = await scrollTo({}, (swipes) => {
      const moved = swipes.filter((s) => inF(LIST, s) && !inF(CAROUSEL, s)).length;
      return screen([
        n({ label: "Pane", frame: { x: 0, y: 0, width: 0.6, height: 1 } }),
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Row ${moved}`, frame: { x: 0.6, y: 0.2, width: 0.4, height: 0.1 } }),
            n({ role: "AXScrollArea", identifier: "carousel", frame: CAROUSEL }),
            ...(moved >= 1
              ? [n({ label: "Target", frame: { x: 0.6, y: 0.4, width: 0.4, height: 0.1 } })]
              : []),
          ],
        }),
      ]);
    });
    expect(r.status).toBe("pass");
    expect(r.swipes.filter((s) => inF(CAROUSEL, s))).toHaveLength(0);
  });

  it("starts at the center with no nested scroller", async () => {
    const r = await scrollTo({}, listWithTabs(1, false));
    expect(r.status).toBe("pass");
    expect(r.swipes[0]).toMatchObject({ fromX: 0.5, fromY: 0.5 });
  });

  it("wheels off a nested scroller on Chromium too", async () => {
    const r = await scrollTo(
      {},
      (swipes) => {
        const moved = swipes.filter((s) => !onTabs(s)).length;
        return screen([
          n({ role: "main", identifier: "feed", scrollable: true, frame: LIST }),
          n({ role: "div", identifier: "tabs", scrollable: true, frame: TABS }),
          ...(moved >= 1
            ? [n({ label: "Target", frame: { x: 0, y: 0.7, width: 1, height: 0.1 } })]
            : []),
        ]);
      },
      CHROMIUM
    );
    expect(r.status).toBe("pass");
    expect(r.swipes[0]).toMatchObject({ fromX: 0.5, fromY: 0.75 });
  });

  it("tries a second start point before the end, and says when neither moved anything", async () => {
    const r = await scrollTo({}, () => screen([n({ label: "Still", frame: LIST })]));
    expect(r.status).toBe("fail");
    expect(r.reason).toBe(
      'reached the end of the scroll without finding text="Target" ' +
        "(no swipe from 2 start points moved the content; if it can still scroll, set from: to an element or a point on it)"
    );
    expect(r.swipes.map((s) => [s.fromX, s.fromY])).toEqual([
      [0.5, 0.5],
      [0.15, 0.75],
    ]);
  });

  it("keeps the end text when an earlier swipe moved the content", async () => {
    const r = await scrollTo({}, (swipes) =>
      screen([n({ label: `Row ${Math.min(swipes.length, 2)}`, frame: LIST })])
    );
    expect(r.status).toBe("fail");
    expect(r.reason).toBe('reached the end of the scroll without finding text="Target"');
    // Two swipes move the rows, the third moves nothing, the fourth starts elsewhere.
    expect(r.swipes).toHaveLength(4);
  });

  it("moves the list from the second start point once a scroller the tree does not show stops", async () => {
    // The tabs are not in the tree: the first swipes scroll them to their end.
    const r = await scrollTo({}, (swipes) => {
      const tabs = Math.min(swipes.filter(onTabs).length, 2);
      const moved = swipes.filter((s) => !onTabs(s)).length;
      return screen([
        n({
          role: "AXScrollArea",
          frame: LIST,
          children: [
            n({ label: `Tab ${tabs}`, frame: TABS }),
            ...(moved >= 1
              ? [n({ label: "Target", frame: { x: 0, y: 0.7, width: 1, height: 0.1 } })]
              : []),
          ],
        }),
      ]);
    });
    expect(r.status).toBe("pass");
    expect(r.swipes.map((s) => [s.fromX, s.fromY])).toEqual([
      [0.5, 0.5],
      [0.5, 0.5],
      [0.5, 0.5],
      [0.15, 0.75],
    ]);
  });

  it("keeps the center first with no scroller under it, and tries the list next", async () => {
    const low = { x: 0, y: 0.6, width: 1, height: 0.3 };
    const r = await scrollTo({}, (swipes) => {
      const moved = swipes.filter((s) => s.fromY >= low.y && s.fromY <= low.y + low.height).length;
      return screen([
        n({ label: "Header", frame: { x: 0, y: 0.1, width: 1, height: 0.4 } }),
        n({
          role: "AXScrollArea",
          frame: low,
          children:
            moved >= 1
              ? [n({ label: "Target", frame: { x: 0, y: 0.7, width: 1, height: 0.1 } })]
              : [],
        }),
      ]);
    });
    expect(r.status).toBe("pass");
    expect(r.swipes.map((s) => [s.fromX, s.fromY])).toEqual([
      [0.5, 0.5],
      [0.15, 0.75],
    ]);
  });

  it("starts each swipe at a `from` point, with no second start point", async () => {
    const r = await scrollTo({ from: { x: 0.3, y: 0.6 } }, () =>
      screen([n({ label: "Still", frame: LIST })])
    );
    expect(r.status).toBe("fail");
    expect(r.reason).toBe('reached the end of the scroll without finding text="Target"');
    expect(r.swipes).toEqual([expect.objectContaining({ fromX: 0.3, fromY: 0.6 })]);
  });

  it("keeps a `from` point, and moves one at the screen's edge just far enough to swipe", async () => {
    const r = await scrollTo({ from: { x: 0.3, y: 0.2 } }, listWithTabs(1, false));
    expect(r.swipes[0]).toMatchObject({ fromX: 0.3, fromY: 0.2, toY: 0 });
    const edge = await scrollTo({ from: { x: 0.3, y: 0.01 } }, listWithTabs(1, false));
    expect(edge.swipes[0]!.fromY).toBeCloseTo(0.05);
    expect(edge.swipes[0]!.toY).toBe(0);
  });

  it("passes at once with a `from` element that is gone when the target already shows", async () => {
    const r = await scrollTo({ from: { selector: { text: "Recommended" } } }, () =>
      screen([n({ label: "Target", frame: { x: 0, y: 0.5, width: 1, height: 0.1 } })])
    );
    expect(r.status).toBe("pass");
    expect(r.swipes).toHaveLength(0);
  });

  it("wheels off a padded tab strip at the center of a Chromium page", async () => {
    // The page scroller is not in the tree; the tabs take every wheel on them.
    const r = await scrollTo(
      {},
      (swipes) => {
        const moved = swipes.filter((s) => !onTabs(s)).length;
        return screen([
          n({ role: "div", identifier: "tabs", scrollable: true, frame: TABS }),
          n({ label: `Row ${moved}`, frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
          ...(moved >= 1
            ? [n({ label: "Target", frame: { x: 0, y: 0.7, width: 1, height: 0.1 } })]
            : []),
        ]);
      },
      CHROMIUM
    );
    expect(r.status).toBe("pass");
    expect(r.swipes.filter(onTabs)).toHaveLength(1);
  });

  it("keeps the point of a `from` element after the element moves", async () => {
    const r = await scrollTo({ from: { selector: { text: "Recommended" } } }, (swipes) =>
      screen([
        n({
          label: "Recommended",
          frame: { x: 0.1, y: 0.8 - swipes.length * 0.3, width: 0.2, height: 0.1 },
        }),
        ...(swipes.length >= 2
          ? [n({ label: "Target", frame: { x: 0, y: 0.5, width: 1, height: 0.1 } })]
          : []),
      ])
    );
    expect(r.status).toBe("pass");
    expect(r.swipes).toHaveLength(2);
    for (const s of r.swipes) {
      expect(s.fromX).toBeCloseTo(0.2);
      expect(s.fromY).toBeCloseTo(0.85);
    }
  });

  it("keeps each swipe on an Android app's dialog, where one that leaves it can close the dialog", async () => {
    // An AlertDialog with a short message box: the app below is not in the tree.
    const DIALOG = { x: 0.065, y: 0.43, width: 0.87, height: 0.18 };
    currentCover = {
      kind: "window",
      system: false,
      package: "com.example",
      scrolls: true,
      frame: DIALOG,
    };
    const r = await scrollTo(
      {},
      () =>
        screen([
          n({ label: "Rate this app", frame: { x: 0.12, y: 0.445, width: 0.75, height: 0.03 } }),
          n({
            role: "ScrollView",
            scrollable: true,
            frame: { x: 0.065, y: 0.484, width: 0.87, height: 0.024 },
          }),
        ]),
      "emulator-5554"
    );
    expect(r.status).toBe("fail");
    expect(r.swipes.length).toBeGreaterThan(1);
    const inDialog = (x: number, y: number): boolean =>
      x >= DIALOG.x &&
      x <= DIALOG.x + DIALOG.width &&
      y >= DIALOG.y &&
      y <= DIALOG.y + DIALOG.height;
    for (const s of r.swipes) {
      expect(inDialog(s.fromX, s.fromY), JSON.stringify(s)).toBe(true);
      expect(inDialog(s.toX, s.toY), JSON.stringify(s)).toBe(true);
    }
  });

  it("refuses a covered `from` element, and a `from` point outside `within`", async () => {
    const covered = await scrollTo(
      { from: { selector: { text: "Recommended" } } },
      () =>
        screen([
          n({
            label: "Recommended",
            frame: { x: 0.1, y: 0.8, width: 0.2, height: 0.1 },
            coveredBy: "div id=banner",
          }),
        ]),
      CHROMIUM
    );
    expect(covered.status).toBe("fail");
    expect(covered.reason).toMatch(/no swipe was sent/);
    expect(covered.swipes).toHaveLength(0);

    const outside = await scrollTo(
      { from: { x: 0.5, y: 0.95 }, within: { identifier: "list" } },
      () => screen([n({ role: "AXScrollArea", identifier: "list", frame: LIST })])
    );
    expect(outside.status).toBe("fail");
    expect(outside.reason).toBe(
      'scroll-to.from (0.5, 0.95) is outside id="list": the swipe must start inside the ' +
        "container it scrolls"
    );
    expect(outside.swipes).toHaveLength(0);
  });
});
