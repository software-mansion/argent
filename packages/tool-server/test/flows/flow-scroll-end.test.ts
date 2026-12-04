import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type {
  DescribeNode,
  DescribeTreeData,
  HitCheckMissing,
  ScrollAction,
} from "../../src/tools/describe/contract";

// How `scroll-to` tells the end of a scroll from content the tree does not
// follow. The tree fetch and the screen captures are scripted.
let currentTree: () => DescribeNode;
// What each read says the app's library could not do, if anything.
let missingNow: () => HitCheckMissing | undefined = () => undefined;
vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => {
    const missing = missingNow();
    return {
      tree: currentTree(),
      source: "native-devtools",
      ...(missing ? { hitCheckMissing: missing } : {}),
    };
  }),
}));

// Each capture is the number of swipes sent so far, unless `capture` says
// otherwise; two captures compare as moving while `moves(before, after)`.
let capture: (() => number | undefined) | undefined;
let moves: (before: number, after: number) => boolean;
const captures: number[] = [];
vi.mock("../../src/tools/flows/flow-pixels", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/flow-pixels")>();
  return {
    ...actual,
    capturePixelsWithin: vi.fn(async () => {
      const at = capture ? capture() : swipeCount;
      if (at === undefined) return undefined;
      captures.push(at);
      return { width: 1, height: 1, data: Buffer.from([at, 0, 0, 255]) };
    }),
    comparePixels: vi.fn((a: { data: Buffer }, b: { data: Buffer }) =>
      moves(a.data[0]!, b.data[0]!) ? "moving" : "still"
    ),
    statusBarMaskFraction: vi.fn(async () => 0),
  };
});

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, type FlowStep } from "../../src/tools/flows/flow-utils";
import type { AXTreeNode } from "../../src/blueprints/ax-service";
import { adaptAxTree } from "../../src/tools/ui-tree/ios";
import { adaptIosUiTreeForFlows } from "../../src/tools/flows/flow-ios-tree";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS = "00000000-0000-0000-0000-0000000000ab";
const ANDROID = "emulator-5554";
const CHROMIUM = "chromium-cdp-9222";
const FULL = { x: 0, y: 0, width: 1, height: 1 };

let tmpDir: string;
let swipeCount = 0;
// Where each swipe went down.
const starts: { x: number; y: number }[] = [];

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, number>) => {
      if (id === "gesture-swipe" || id === "gesture-scroll") {
        swipeCount++;
        starts.push(
          id === "gesture-swipe" ? { x: args.fromX!, y: args.fromY! } : { x: args.x!, y: args.y! }
        );
      }
      return { ok: true };
    }),
    getTool: vi.fn((id: string) =>
      id === "gesture-swipe" || id === "gesture-scroll"
        ? { inputSchema: { properties: { udid: {} } } }
        : undefined
    ),
  } as unknown as Registry;
}

async function run(device: string, step: FlowStep): Promise<FlowRunResult["steps"][number]> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "end.yaml"),
    serializeFlow({ executionPrerequisite: "", steps: [step] }),
    "utf8"
  );
  const r = await createRunFlowTool(registry()).execute(
    {},
    { name: "end", project_root: tmpDir, device }
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r.steps[0]!;
}

const scrollTo = (text: string): FlowStep => ({
  kind: "scroll-to",
  target: { text },
  direction: "down",
});

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-scroll-end-"));
  swipeCount = 0;
  starts.length = 0;
  captures.length = 0;
  capture = undefined;
  moves = (a, b) => a !== b;
  missingNow = () => undefined;
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function iosTree(nodes: AXTreeNode[]): DescribeNode {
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

describe("scroll-to through a grid of image tiles with no label, on an iOS simulator", () => {
  // A UIScrollView as the simulator reports it: rows of three tiles with no
  // label, role or id, then a footer text. The flow tree has no leaf for a
  // tile, so only the scroller's leaf could change as the tiles move. In the
  // gallery layout the tiles are in a content view with an id, taller than the
  // screen, whose own leaf stops moving once it spans the screen.
  const SCROLLER = { x: 0, y: 0.126, width: 1, height: 0.771 };
  const FIRST_ROW = 0.183;
  const PITCH = 0.15;
  const FOOTER = FIRST_ROW + 15 * PITCH;
  const END = FOOTER + 0.09 - (SCROLLER.y + SCROLLER.height);

  // Each swipe travels half the screen, up to the end.
  const offsetAt = (swipes: number): number => Math.min(END, swipes * 0.5);

  function grid(gallery: boolean): () => DescribeNode {
    moves = (a, b) => offsetAt(a) !== offsetAt(b);
    return () => {
      const offset = offsetAt(swipeCount);
      const nodes: AXTreeNode[] = [
        { index: 0, label: "Grid", bundleId: "com.example.app" },
        { index: 1, parentIndex: 0, elementType: 46, frame: SCROLLER },
      ];
      // The service leaves out what is scrolled off the screen.
      const add = (node: Omit<AXTreeNode, "index" | "parentIndex">, parentIndex = 1): void => {
        const f = node.frame!;
        if (f.y < 1 && f.y + f.height > 0)
          nodes.push({ ...node, index: nodes.length, parentIndex });
      };
      let tileParent = 1;
      if (gallery) {
        tileParent = nodes.length;
        add({
          identifier: "gallery",
          elementType: 0,
          frame: { x: 0, y: FIRST_ROW - offset, width: 1, height: 15 * PITCH },
        });
      }
      for (let i = 0; i < 45; i++) {
        const x = 0.025 + (i % 3) * 0.325;
        const y = FIRST_ROW + Math.floor(i / 3) * PITCH - offset;
        add({ elementType: 0, frame: { x, y, width: 0.3, height: 0.138 } }, tileParent);
      }
      add({
        label: "End of grid",
        traits: ["staticText"],
        elementType: 48,
        frame: { x: 0.05, y: FOOTER - offset, width: 0.75, height: 0.046 },
      });
      return iosTree(nodes);
    };
  }

  const layouts = [
    { layout: "in the scroller", gallery: false },
    { layout: "in a content view with an id", gallery: true },
  ];

  it.each(layouts)(
    "keeps scrolling while the tiles move $layout, until the footer shows",
    async ({ gallery }) => {
      currentTree = grid(gallery);
      const step = await run(IOS, scrollTo("End of grid"));
      expect(step.status).toBe("pass");
      // The footer clears the bottom edge after the fourth swipe.
      expect(swipeCount).toBe(4);
      expect(captures).toEqual([]);
    }
  );

  it("scrolls by the tiles' frames, and lets the screen judge where they stop", async () => {
    currentTree = grid(false);
    const step = await run(IOS, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // Four swipes reach the end of the grid, with no capture while the tiles
    // move. Equal frames may be snapped cards that did move, so the screen
    // judges the fifth swipe and the sixth, which shows the first start point
    // stopped, then the seventh, from a second start point.
    expect(swipeCount).toBe(7);
    expect(captures).toEqual([5, 6, 7]);
  });

  it("ends at the end of the grid in a content view with an id after swipes the screen judges", async () => {
    // At the end the content view no longer spans the screen, so its leaf
    // stands for the tiles, and it stops moving with no position to show.
    currentTree = grid(true);
    const step = await run(IOS, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    expect(swipeCount).toBe(7);
    expect(captures).toEqual([5, 6, 7]);
  });
});

describe("scroll-to through a snapping carousel of identical cards with no label", () => {
  // A React Native horizontal FlatList with snapToInterval, as the simulator
  // reports it: each swipe snaps one card on, so from the second card on the
  // cards land on the same frames. UIKit's horizontal scroll bar reports the
  // position. The last card holds "See all".
  const CARDS = 10;
  const INTERVAL = 0.74;

  function carousel(): DescribeNode {
    const index = Math.min(CARDS - 1, swipeCount);
    const nodes: AXTreeNode[] = [
      { index: 0, label: "Shop", bundleId: "com.example.app" },
      {
        index: 1,
        parentIndex: 0,
        identifier: "banners",
        elementType: 46,
        frame: { x: 0, y: 0.3, width: 1, height: 0.25 },
      },
    ];
    for (let i = 0; i < CARDS; i++) {
      const x = 0.15 + (i - index) * INTERVAL;
      if (x >= 1 || x + 0.7 <= 0) continue;
      const card = nodes.length;
      nodes.push({
        index: card,
        parentIndex: 1,
        elementType: 0,
        frame: { x, y: 0.31, width: 0.7, height: 0.23 },
      });
      if (i === CARDS - 1) {
        nodes.push({
          index: nodes.length,
          parentIndex: card,
          label: "See all",
          traits: ["staticText"],
          elementType: 48,
          frame: { x: x + 0.2, y: 0.4, width: 0.3, height: 0.04 },
        });
      }
    }
    nodes.push({
      index: nodes.length,
      parentIndex: 1,
      label: "Horizontal scroll bar, 8 pages",
      value: `${Math.round((index / (CARDS - 1)) * 100)}%`,
      traits: ["adjustable"],
      elementType: 0,
      frame: { x: 0, y: 0.512, width: 1, height: 0.034 },
    });
    return iosTree(nodes);
  }

  it("keeps swiping while the scroll bar moves, until See all shows", async () => {
    currentTree = carousel;
    const step = await run(IOS, {
      kind: "scroll-to",
      target: { text: "See all" },
      direction: "right",
      within: { identifier: "banners" },
    });
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(CARDS - 1);
    expect(captures).toEqual([]);
  });
});

describe("scroll-to on Chromium, through a box of images with no leaf", () => {
  // The page's walk gives no leaf for an image with no alt in an overflow box,
  // so only the scroll offsets on the flow root say the box moved.
  function page(stopAt: number, buttonAt = 4): () => DescribeNode {
    return () =>
      n({
        role: "Screen",
        frame: FULL,
        scrollPosition: `0,0;0.1,0.1,0.8,0.8@0,${Math.min(stopAt, swipeCount) * 300}`,
        children: [
          n({ role: "header", label: "Gallery", frame: { x: 0, y: 0, width: 1, height: 0.1 } }),
          ...(swipeCount >= buttonAt
            ? [
                n({
                  role: "button",
                  label: "Load more",
                  frame: { x: 0.1, y: 0.8, width: 0.8, height: 0.08 },
                }),
              ]
            : []),
        ],
      });
  }

  it("scrolls on while the offsets change, until the button shows", async () => {
    currentTree = page(10);
    const step = await run(CHROMIUM, scrollTo("Load more"));
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(4);
    expect(captures).toEqual([]);
  });

  it("ends once the offsets stop changing, with no capture", async () => {
    currentTree = page(2, Infinity);
    const step = await run(CHROMIUM, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // The third wheel moves nothing, nor a fourth from a second start point.
    expect(swipeCount).toBe(4);
    expect(captures).toEqual([]);
  });

  it("ends at the end of the box while a carousel outside it scrolls by itself", async () => {
    // A box that stops after 2 wheels, and a carousel below it whose offset
    // changes on each read.
    let reads = 0;
    const BOX = { x: 0.1, y: 0.1, width: 0.8, height: 0.6 };
    currentTree = () =>
      n({
        role: "Screen",
        frame: FULL,
        scrollPosition:
          `0,0;0.1,0.1,0.8,0.6@0,${Math.min(2, swipeCount) * 300}` +
          `;0,0.85,1,0.1@${++reads * 50},0`,
        children: [n({ role: "div", identifier: "box", scrollable: true, frame: BOX })],
      });
    const step = await run(CHROMIUM, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // Not the limit of 25: the carousel is outside the box.
    expect(swipeCount).toBeLessThan(5);
  });
});

describe("scroll-to on a Chromium page the document scrolls, with a carousel that plays by itself", () => {
  // The carousel's images have no leaf, and its scrollLeft changes on each read.
  it("ends at the end of the page", async () => {
    let reads = 0;
    currentTree = () => {
      const off = Math.min(swipeCount, 2);
      reads++;
      return n({
        role: "Screen",
        frame: FULL,
        scrollPosition: `0,${off * 600};0,0.7,1,0.2@${reads * 300},0`,
        children: [0, 1, 2, 3].map((r) =>
          n({
            role: "p",
            label: `Para ${off * 4 + r}`,
            frame: { x: 0, y: 0.1 + r * 0.15, width: 1, height: 0.1 },
          })
        ),
      });
    };
    const step = await run(CHROMIUM, scrollTo("Never There"));
    expect(step.reason).toContain("reached the end of the scroll without finding");
  });
});

describe("scroll-to on Android, by the scroll actions of the list", () => {
  // A grid whose tiles land on the same frames after each swipe (it snaps), so
  // the fingerprint never changes. The list says which way it can still scroll.
  // With `pager`, a horizontal pager as tall as the list, under every point
  // where a swipe can start.
  function list(
    actions: (swipes: number) => ScrollAction[] | undefined,
    found = Infinity,
    pager = false
  ) {
    return () => {
      const canScroll = actions(swipeCount);
      return n({
        role: "Screen",
        frame: FULL,
        children: [
          n({
            role: "RecyclerView",
            scrollable: true,
            frame: { x: 0, y: 0.1, width: 1, height: 0.9 },
            ...(canScroll ? { canScroll } : {}),
          }),
          ...(pager
            ? [
                n({
                  role: "RecyclerView",
                  scrollable: true,
                  frame: { x: 0, y: 0.1, width: 1, height: 0.9 },
                  canScroll: ["forward", "right"] as ScrollAction[],
                }),
              ]
            : []),
          n({
            role: "ImageView",
            clickable: true,
            frame: { x: 0, y: 0.1, width: 0.5, height: 0.3 },
          }),
          ...(swipeCount >= found
            ? [
                n({
                  role: "Button",
                  label: "Load more",
                  frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 },
                }),
              ]
            : []),
        ],
      });
    };
  }

  it("scrolls on while the list offers down, with no capture", async () => {
    currentTree = list(() => ["forward", "backward", "down", "up"], 2);
    const step = await run(ANDROID, scrollTo("Load more"));
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(2);
    expect(captures).toEqual([]);
  });

  it("swipes from a second start point once while the list offers down, with no capture", async () => {
    currentTree = list(() => ["forward", "down"], 3);
    const step = await run(ANDROID, scrollTo("Load more"));
    expect(step.status).toBe("pass");
    // The list said it goes on at the first suspected end: the swipe may have
    // gone to a view the tree does not show, so the next ones start elsewhere.
    expect(starts).toEqual([
      { x: 0.5, y: 0.5 },
      { x: 0.15, y: 0.75 },
      { x: 0.15, y: 0.75 },
    ]);
    expect(captures).toEqual([]);
  });

  it("ends with no capture once the list stops offering down", async () => {
    currentTree = list((s) => (s < 1 ? ["forward", "down"] : ["backward", "up"]));
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    expect(swipeCount).toBe(1);
    expect(captures).toEqual([]);
  });

  it("ends at the list's end while a carousel row away from the swipe can still scroll", async () => {
    // The carousel at its start offers forward, which reads as down too; it is
    // not under the swipe, so only the list decides.
    const base = list(() => ["backward", "up"]);
    currentTree = () => {
      const tree = base();
      tree.children.push(
        n({
          role: "RecyclerView",
          scrollable: true,
          frame: { x: 0, y: 0.15, width: 1, height: 0.15 },
          canScroll: ["forward"],
        })
      );
      return tree;
    };
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    expect(swipeCount).toBe(1);
    expect(captures).toEqual([]);
  });

  it("reads forward for down when the list gives no directional action", async () => {
    currentTree = list((s) => (s < 2 ? ["forward"] : ["backward"]));
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    // Swipe 1 (fingerprint taken), swipe 2 (forward offered once), then the
    // list offers only backward: the end.
    expect(swipeCount).toBe(2);
    expect(captures).toEqual([]);
  });

  it("keeps to the list's word at each suspected end, with no capture", async () => {
    // A grid whose tiles have no leaf: every round is a suspected end.
    currentTree = list((s) => (s < 6 ? ["forward", "down"] : ["backward", "up"]));
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // The list said where it ended, so the end needs no word on the swipes.
    expect(step.reason).not.toContain("no swipe");
    expect(swipeCount).toBe(6);
    expect(captures).toEqual([]);
  });

  it("asks the screen when scrollers nest under the swipe point and the list says it goes on twice", async () => {
    // The swipe may move the pager, not the list, which offers down for ever.
    currentTree = list(() => ["forward", "down"], Infinity, true);
    moves = () => false;
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // Swipe 1 sets the fingerprint, swipe 2 follows the list's word; then a
    // capture, swipe 3, and a capture that shows nothing moved.
    expect(swipeCount).toBe(3);
    expect(captures).toEqual([2, 3]);
  });
});

describe("scroll-to with no positions and no scroll actions: the screen decides", () => {
  // An Android list read by a helper that writes no scroll actions, whose
  // tiles land on the same frames after each swipe.
  function list(found = Infinity): () => DescribeNode {
    return () =>
      n({
        role: "Screen",
        frame: FULL,
        children: [
          n({ role: "GridView", scrollable: true, frame: { x: 0, y: 0.1, width: 1, height: 0.9 } }),
          ...(swipeCount >= found
            ? [
                n({
                  role: "Button",
                  label: "Load more",
                  frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 },
                }),
              ]
            : []),
        ],
      });
  }

  it("scrolls on while the pixels move, then ends when they stop", async () => {
    currentTree = list();
    // The content moves for the first four swipes.
    moves = (a, b) => Math.min(a, 4) !== Math.min(b, 4);
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // From the first suspected end, one capture a round: the fifth swipe shows
    // the first start point stopped, and the sixth starts at the second.
    expect(swipeCount).toBe(6);
    expect(captures).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("finds a target past rounds where only the pixels moved", async () => {
    currentTree = list(3);
    const step = await run(ANDROID, scrollTo("Load more"));
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(3);
  });

  it("ends when the capture fails", async () => {
    currentTree = list();
    capture = () => undefined;
    const step = await run(ANDROID, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // One more swipe from a second start point, which no capture judges either.
    expect(swipeCount).toBe(2);
  });

  it("takes no capture for a list whose labels move", async () => {
    let rows = 0;
    currentTree = () => {
      rows = Math.min(swipeCount, 3);
      return n({
        role: "Screen",
        frame: FULL,
        children: [
          n({ role: "ListView", scrollable: true, frame: { x: 0, y: 0.1, width: 1, height: 0.9 } }),
          n({
            role: "TextView",
            label: `Row ${rows}`,
            frame: { x: 0, y: 0.2, width: 1, height: 0.1 },
          }),
        ],
      });
    };
    const step = await run(ANDROID, scrollTo("Row 3"));
    expect(step.status).toBe("pass");
    expect(captures).toEqual([]);
  });
});

describe("scroll-to, where the positions under the swipe do not say the scroll ended", () => {
  it("lets the screen judge an iOS carousel whose cards snap onto the same frames, with no scroll bar", async () => {
    const CARDS = 10;
    currentTree = () => {
      const index = Math.min(CARDS - 1, swipeCount);
      const nodes: AXTreeNode[] = [
        { index: 0, label: "Shop", bundleId: "com.example.app" },
        {
          index: 1,
          parentIndex: 0,
          identifier: "banners",
          elementType: 46,
          frame: { x: 0, y: 0.3, width: 1, height: 0.25 },
        },
      ];
      for (let i = 0; i < CARDS; i++) {
        const x = 0.15 + (i - index) * 0.74;
        if (x >= 1 || x + 0.7 <= 0) continue;
        const card = nodes.length;
        nodes.push({
          index: card,
          parentIndex: 1,
          elementType: 0,
          frame: { x, y: 0.31, width: 0.7, height: 0.23 },
        });
        if (i === CARDS - 1) {
          nodes.push({
            index: nodes.length,
            parentIndex: card,
            label: "See all",
            traits: ["staticText"],
            elementType: 48,
            frame: { x: x + 0.2, y: 0.4, width: 0.3, height: 0.04 },
          });
        }
      }
      return iosTree(nodes);
    };
    moves = (a, b) => Math.min(a, CARDS - 1) !== Math.min(b, CARDS - 1);
    const step = await run(IOS, {
      kind: "scroll-to",
      target: { text: "See all" },
      direction: "right",
      within: { identifier: "banners" },
    });
    expect(step.status).toBe("pass");
  });

  it("lets the screen judge an Android list that offers only forward, along the other axis", async () => {
    // A vertical RecyclerView: `forward` does not say along which axis.
    currentTree = () =>
      n({
        role: "Screen",
        frame: FULL,
        children: [
          n({
            role: "RecyclerView",
            scrollable: true,
            frame: { x: 0, y: 0.1, width: 1, height: 0.9 },
            canScroll: ["forward"],
          }),
          n({ role: "TextView", label: "Row 1", frame: { x: 0, y: 0.2, width: 1, height: 0.1 } }),
        ],
      });
    moves = () => false;
    const step = await run(ANDROID, {
      kind: "scroll-to",
      target: { text: "Never There" },
      direction: "right",
    });
    expect(step.reason).toContain("reached the end of the scroll without finding");
    expect(swipeCount).toBeLessThan(5);
  });

  it("does not end a nested strip with no scroll bar by the bar of the area around it", async () => {
    currentTree = () =>
      n({
        role: "Screen",
        frame: FULL,
        children: [
          n({
            role: "AXScrollArea",
            scrollable: true,
            identifier: "page",
            frame: FULL,
            scrollPosition: "0.3",
          }),
          n({
            role: "AXScrollArea",
            scrollable: true,
            identifier: "strip",
            frame: { x: 0, y: 0.4, width: 1, height: 0.2 },
          }),
          ...(swipeCount >= 5
            ? [
                n({
                  role: "AXButton",
                  label: "More",
                  frame: { x: 0.8, y: 0.45, width: 0.1, height: 0.1 },
                }),
              ]
            : []),
        ],
      });
    moves = (a, b) => Math.min(a, 6) !== Math.min(b, 6);
    const step = await run(CHROMIUM, {
      kind: "scroll-to",
      target: { text: "More" },
      direction: "right",
      within: { identifier: "strip" },
    });
    expect(step.status).toBe("pass");
  });
});

describe("scroll-to by the scroll bars of an iOS scroller", () => {
  const LIST = { x: 0, y: 0.1, width: 1, height: 0.8 };
  const bar = (index: number, vertical: boolean, value: string | undefined): AXTreeNode => ({
    index,
    parentIndex: 1,
    label: vertical ? "Vertical scroll bar, 4 pages" : "Horizontal scroll bar, 1 page",
    ...(value !== undefined ? { value } : {}),
    traits: ["adjustable"],
    elementType: 0,
    frame: vertical
      ? { x: 0.97, y: 0.1, width: 0.03, height: 0.8 }
      : { x: 0, y: 0.87, width: 1, height: 0.03 },
  });
  // A scroller with no label inside, two bars, and a target that shows once
  // `found` swipes went out.
  function scroller(bars: (swipes: number) => AXTreeNode[], found: number): () => DescribeNode {
    return () =>
      iosTree([
        { index: 0, label: "Canvas", bundleId: "com.example.app" },
        { index: 1, parentIndex: 0, elementType: 46, frame: LIST },
        ...bars(swipeCount),
        ...(swipeCount >= found
          ? [
              {
                index: 4,
                parentIndex: 1,
                label: "Load more",
                traits: ["button"],
                elementType: 9,
                frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.08 },
              } satisfies AXTreeNode,
            ]
          : []),
      ]);
  }

  it("follows the vertical bar of a scroller that shows both, the vertical one first", async () => {
    currentTree = scroller(
      (s) => [bar(2, true, `${Math.min(s, 4) * 20}%`), bar(3, false, "0%")],
      3
    );
    const step = await run(IOS, scrollTo("Load more"));
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(3);
  });

  it("lets the screen judge a scroller whose two bars give no value", async () => {
    currentTree = scroller(() => [bar(2, true, undefined), bar(3, false, undefined)], 3);
    const step = await run(IOS, scrollTo("Load more"));
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(3);
  });

  it("ends at the list's end while a carousel away from the swipe scrolls by itself", async () => {
    let reads = 0;
    currentTree = () => {
      reads++;
      return iosTree([
        { index: 0, label: "Feed", bundleId: "com.example.app" },
        { index: 1, parentIndex: 0, elementType: 46, frame: LIST },
        bar(2, true, `${Math.min(swipeCount, 2) * 50}%`),
        {
          index: 3,
          parentIndex: 1,
          identifier: "promos",
          elementType: 46,
          frame: { x: 0, y: 0.15, width: 1, height: 0.15 },
        },
        {
          index: 4,
          parentIndex: 3,
          label: "Horizontal scroll bar, 5 pages",
          value: `${(reads * 7) % 100}%`,
          traits: ["adjustable"],
          elementType: 0,
          frame: { x: 0, y: 0.28, width: 1, height: 0.02 },
        },
      ]);
    };
    const step = await run(IOS, scrollTo("Never There"));
    expect(step.status).toBe("fail");
    expect(step.reason).toContain("reached the end of the scroll without finding");
    // Two swipes reach the list's end, a third shows it, and a fourth goes
    // out from a second start point.
    expect(swipeCount).toBe(4);
  });
});

describe("scroll-to at the end of a list while the app's library connects", () => {
  it("takes no capture and sends no swipe while it waits for the library", async () => {
    const LIST = { x: 0, y: 0.3, width: 1, height: 0.6 };
    currentTree = () =>
      n({
        role: "Screen",
        frame: FULL,
        children: [
          n({ role: "AXScrollArea", scrollable: true, identifier: "list", frame: LIST }),
          // The last row hangs past the list's bottom edge.
          n({ role: "AXButton", label: "Footer", frame: { x: 0, y: 0.85, width: 1, height: 0.1 } }),
        ],
      });
    const t0 = Date.now();
    missingNow = () =>
      Date.now() - t0 < 5000 ? { cause: "not-connected", bundleId: "com.example.app" } : undefined;
    // Each capture differs; from the fourth on, something in the list animates.
    let shots = 0;
    capture = () => ++shots;
    moves = (_a, b) => b > 3;
    const step = await run(IOS, {
      kind: "scroll-to",
      target: { text: "Footer" },
      direction: "down",
      within: { identifier: "list" },
    });
    // The second capture shows the first start point stopped, the third the
    // second one.
    expect(step.status).toBe("pass");
    expect(swipeCount).toBe(3);
    expect(captures).toEqual([1, 2, 3]);
  });
});
