import { describe, expect, it } from "vitest";
import type { DescribeNode } from "../../src/tools/describe/contract";
import {
  type ClipRect,
  flattenHoisting,
  type NodeProjection,
  scrollCut,
} from "../../src/tools/flows/flow-tree-flatten";

// A list window spanning y 0.1-0.5 on the middle of the screen.
const LIST: ClipRect = { x: 0.1, y: 0.1, w: 0.8, h: 0.4 };

describe("scrollCut", () => {
  it("stamps a row crossing the window's bottom edge along y only", () => {
    expect(scrollCut({ x: 0.2, y: 0.47, w: 0.6, h: 0.06 }, [LIST])).toEqual({
      // The window along y, the whole screen along x.
      clipBounds: { x: 0, y: 0.1, width: 1, height: expect.closeTo(0.4) },
      clipAnchors: { y: { x: 0.5, y: expect.closeTo(0.3) } },
    });
  });

  it("leaves a row inside the window alone", () => {
    expect(scrollCut({ x: 0.2, y: 0.3, w: 0.6, h: 0.06 }, [LIST])).toBeUndefined();
  });

  it("stamps clipped bounds that end flush on the window's edge, as Android reports a cut row", () => {
    const flush = { x: 0.2, y: 0.47, w: 0.6, h: 0.03 };
    expect(scrollCut(flush, [LIST], 1, 1, true)).toMatchObject({
      clipAnchors: { y: { x: 0.5, y: expect.closeTo(0.3) } },
    });
    // An unclipped frame flush on the edge is a whole row: it shows in full.
    expect(scrollCut(flush, [LIST])).toBeUndefined();
  });

  it("clamps a window that runs past the screen to the screen", () => {
    const window: ClipRect = { x: 0, y: 0.5, w: 1, h: 0.8 };
    // Crossing the window's bottom edge, below the screen.
    expect(scrollCut({ x: 0.2, y: 1.25, w: 0.6, h: 0.1 }, [window])).toEqual({
      clipBounds: { x: 0, y: 0.5, width: 1, height: 0.5 },
      clipAnchors: { y: { x: 0.5, y: 0.75 } },
    });
  });

  it("divides an adapter's pixels by the screen size", () => {
    // Android, 1080x2400: a list at [0,240][1080,1200] and a row it cuts to a
    // sliver at its bottom edge.
    const cut = scrollCut(
      { x: 0, y: 1128, w: 1080, h: 72 },
      [{ x: 0, y: 240, w: 1080, h: 960 }],
      1080,
      2400,
      true
    );
    expect(cut?.clipBounds).toEqual({
      x: 0,
      y: expect.closeTo(0.1),
      width: 1,
      height: expect.closeTo(0.4),
    });
    expect(cut?.clipAnchors?.y).toEqual({ x: 0.5, y: expect.closeTo(0.3) });
    // Flush with the list's sides too, but it spans the screen.
    expect(cut?.clipAnchors?.x).toBeUndefined();
  });

  it("stamps a clipped rect its scroller cuts on the screen's edge", () => {
    // 1080x2400. An edge-to-edge carousel, y 0.1-0.3, and a card it cuts at the
    // screen's right edge: the scroll goes down on the carousel, not the screen's center.
    expect(
      scrollCut(
        { x: 810, y: 288, w: 270, h: 384 },
        [{ x: 0, y: 240, w: 1080, h: 480 }],
        1080,
        2400,
        true
      )
    ).toEqual({
      clipBounds: { x: 0, y: 0, width: 1, height: 1 },
      clipAnchors: { x: { x: 0.5, y: expect.closeTo(0.2) } },
    });
    // A list on the bottom half of the screen and a row it cuts at the screen's bottom.
    expect(
      scrollCut(
        { x: 0, y: 2328, w: 1080, h: 72 },
        [{ x: 0, y: 1320, w: 1080, h: 1080 }],
        1080,
        2400,
        true
      )?.clipAnchors
    ).toEqual({ y: { x: 0.5, y: expect.closeTo(0.775) } });
    // A list filling the screen cuts its row no more than the screen does.
    expect(
      scrollCut(
        { x: 0, y: 2328, w: 1080, h: 72 },
        [{ x: 0, y: 0, w: 1080, h: 2400 }],
        1080,
        2400,
        true
      )
    ).toBeUndefined();
  });

  it("leaves a clipped rect on the screen's edge alone where scrollers share that edge", () => {
    // 1080x2400. The carousel inside a page as wide as the screen: Android clips
    // both to its right edge, so which of them cuts the card there is unknown.
    const page: ClipRect = { x: 0, y: 240, w: 1080, h: 1920 };
    const carousel: ClipRect = { x: 0, y: 960, w: 1080, h: 480 };
    expect(
      scrollCut({ x: 810, y: 1008, w: 270, h: 384 }, [page, carousel], 1080, 2400, true)
    ).toBeUndefined();
    // A page below a toolbar, y 0.08-1, holds an inner list whose top shows at
    // the screen's bottom, and its first row fills what shows of it. The inner
    // list can show no more of the row, and the screen cuts it at its bottom.
    const below: ClipRect = { x: 0, y: 192, w: 1080, h: 2208 };
    const inner: ClipRect = { x: 0, y: 2208, w: 1080, h: 192 };
    expect(
      scrollCut({ x: 0, y: 2208, w: 1080, h: 192 }, [below, inner], 1080, 2400, true)
    ).toBeUndefined();
  });

  it("builds each axis's window from the scrollers that cut along it", () => {
    // A carousel across a list's bottom edge: the card runs past the carousel's
    // right edge and the list's bottom one, but the carousel holds it along y.
    const list: ClipRect = { x: 0, y: 0.1, w: 1, h: 0.4 };
    const carousel: ClipRect = { x: 0, y: 0.4, w: 1, h: 0.2 };
    expect(scrollCut({ x: 0.8, y: 0.42, w: 0.4, h: 0.16 }, [list, carousel])).toEqual({
      clipBounds: { x: 0, y: expect.closeTo(0.1), width: 1, height: expect.closeTo(0.4) },
      clipAnchors: {
        // Where the list and the carousel overlap.
        x: { x: 0.5, y: expect.closeTo(0.45) },
        // On the list, not on the carousel's sliver of it.
        y: { x: 0.5, y: expect.closeTo(0.3) },
      },
    });
  });

  it("anchors where the cutting scroller shows, inside the scrollers around it", () => {
    // A kanban board, 0-0.7 wide, and a column running past its right edge; the
    // column cuts a row at its bottom. The column's own center, 0.75, is past
    // the board, over whatever sits beside it.
    const board: ClipRect = { x: 0, y: 0.1, w: 0.7, h: 0.8 };
    const column: ClipRect = { x: 0.6, y: 0.15, w: 0.3, h: 0.4 };
    expect(scrollCut({ x: 0.62, y: 0.5, w: 0.26, h: 0.1 }, [board, column])).toMatchObject({
      clipAnchors: { y: { x: expect.closeTo(0.65), y: expect.closeTo(0.35) } },
    });
  });

  it("keeps a scroller around the cutting one in the window, though it does not cut the row", () => {
    // A page ending at 0.6 holds a list running on to 1.2; the list cuts a row
    // at its top. Only 0.45-0.6 of the list shows, so a scroll moves the row no
    // further than that before the page hides it.
    const page: ClipRect = { x: 0, y: 0.1, w: 1, h: 0.5 };
    const list: ClipRect = { x: 0.1, y: 0.45, w: 0.8, h: 0.75 };
    expect(scrollCut({ x: 0.1, y: 0.44, w: 0.8, h: 0.06 }, [page, list])).toEqual({
      clipBounds: { x: 0, y: 0.45, width: 1, height: expect.closeTo(0.15) },
      clipAnchors: { y: { x: 0.5, y: expect.closeTo(0.525) } },
    });
  });

  it("leaves out a scroller that runs past the screen without cutting the row", () => {
    // A page and, past the screen's bottom, an inner list whose top shows. The
    // row is whole in the inner list; the page cuts it at the screen's edge.
    const page: ClipRect = { x: 0, y: 0, w: 1, h: 1 };
    const inner: ClipRect = { x: 0, y: 0.9, w: 1, h: 0.7 };
    expect(scrollCut({ x: 0.1, y: 0.95, w: 0.8, h: 0.1 }, [page, inner])).toEqual({
      clipBounds: { x: 0, y: 0, width: 1, height: 1 },
      clipAnchors: { y: { x: 0.5, y: 0.5 } },
    });
    // Without the page, nothing cuts it.
    expect(scrollCut({ x: 0.1, y: 0.95, w: 0.8, h: 0.1 }, [inner])).toBeUndefined();
  });
});

interface Raw {
  id: string;
  rect: ClipRect;
  scrolls?: boolean;
  children?: Raw[];
}

/** The projection an adapter writes: a leaf per node, stamped against its clip. */
const project: NodeProjection<Raw> = (node, clip) => {
  const { x, y, w, h } = node.rect;
  return {
    skip: false,
    children: node.children ?? [],
    ownText: node.id,
    leaf: {
      role: "AXOther",
      identifier: node.id,
      frame: { x, y, width: w, height: h },
      children: [],
      ...(clip ? scrollCut(node.rect, clip.scrollers) : {}),
    },
    shield: true,
    rect: node.rect,
    scrolls: node.scrolls,
  };
};

function flatten(root: Raw): Map<string, DescribeNode> {
  const out: DescribeNode[] = [];
  flattenHoisting(root, project, out);
  return new Map(out.map((leaf) => [leaf.identifier!, leaf]));
}

describe("flattenHoisting with a projection that stamps cuts", () => {
  it("stamps a row against the scrollers around it that cut it, and a scroller against the ones around it", () => {
    const leaves = flatten({
      id: "outer",
      scrolls: true,
      rect: { x: 0, y: 0.1, w: 1, h: 0.4 },
      children: [
        {
          id: "inner",
          scrolls: true,
          rect: { x: 0, y: 0.3, w: 1, h: 0.6 },
          children: [
            // Inside the inner list, cut by the outer one's bottom edge.
            { id: "row", rect: { x: 0.1, y: 0.45, w: 0.8, h: 0.1 } },
            { id: "shown", rect: { x: 0.1, y: 0.35, w: 0.8, h: 0.05 } },
          ],
        },
      ],
    });
    // The inner list holds it whole, so the outer one's window alone.
    expect(leaves.get("row")).toMatchObject({
      clipBounds: { x: 0, y: 0.1, width: 1, height: expect.closeTo(0.4) },
      clipAnchors: { y: { x: 0.5, y: expect.closeTo(0.3) } },
    });
    expect(leaves.get("shown")!.clipBounds).toBeUndefined();
    // The inner list is cut by the outer one, not by itself.
    expect(leaves.get("inner")).toMatchObject({
      clipBounds: { x: 0, y: 0.1, width: 1, height: expect.closeTo(0.4) },
      clipAnchors: { y: { x: 0.5, y: expect.closeTo(0.3) } },
    });
    // Nothing scrolls around the outer list.
    expect(leaves.get("outer")!.clipBounds).toBeUndefined();
  });
});
