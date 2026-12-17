import { describe, it, expect } from "vitest";
import {
  MAX_UNCHANGED_IN_A_ROW,
  UNCHANGED_MAX_AGE_MS,
  createTreeMemory,
  formatTreeDiff,
  treeChangesHeader,
  treeDiffHeader,
  treeIdLine,
  unchangedTreeNote,
} from "../src/unchanged-tree.js";
import { describedTree } from "@argent/tools-client";

const TREE_A = "button Done (0.1,0.2,0.3,0.1)";
const TREE_B = "button Save (0.1,0.2,0.3,0.1)";
const LONG_TREE = [
  "Source: ax-service",
  "Mode: flat",
  "",
  "ROOT  AXApplication (0.000,0.000,1.000,1.000)",
  ...Array.from(
    { length: 20 },
    (_, i) => `  AXButton "Row ${i}" (0.000,${(i * 0.04).toFixed(3)},1.000,0.040)`
  ),
].join("\n");
const MINUTE = 60_000;

function memoryWithClock() {
  const clock = { now: 1_000 };
  return { clock, trees: createTreeMemory(() => clock.now, "t") };
}

const full = (id: string, tree: string) => `${treeIdLine(id)}\n${tree}`;

/** A describe read whose fingerprint is its tree, with changes against `since`. */
const read = (tree: string, changes?: string[], since?: string) => ({
  fingerprint: tree,
  changes,
  changesSince: since,
});

describe("createTreeMemory", () => {
  it("sends the first tree of a device in full, under its id", () => {
    const { trees } = memoryWithClock();

    expect(trees.afterAction("u", TREE_A, "gesture-tap")).toEqual({
      text: "Tree id: t-1\nbutton Done (0.1,0.2,0.3,0.1)",
      mode: "full",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
    });
  });

  it("sends a note for an identical tree, naming the full one by id and by tool", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");

    const second = trees.afterAction("u", TREE_A, "await-ui-element");

    expect(second).toEqual({
      text: unchangedTreeNote("t-1", "gesture-tap"),
      mode: "unchanged",
      identical: true,
      unchangedFromPrevious: true,
      note: true,
    });
    expect(second.text).not.toContain(TREE_A);
  });

  it("sends describe's changes under a new id that names the tree they change", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "gesture-tap", read(LONG_TREE));
    const toggled = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');
    const changes = ['~ [e3] AXButton "Row 2" value="on" (was no value or state)'];

    expect(
      trees.afterAction("u", toggled, "gesture-tap", read(toggled, changes, LONG_TREE))
    ).toEqual({
      mode: "changes",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
      text: `${treeChangesHeader("t-2", "t-1")}\n${changes[0]}`,
    });
    expect(trees.afterAction("u", toggled, "await-ui-element").text).toBe(
      unchangedTreeNote("t-2", "gesture-tap")
    );
  });

  it("chains changes, so turning a switch back off is a change too", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "describe", read(LONG_TREE));
    const toggled = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');

    trees.afterAction(
      "u",
      toggled,
      "gesture-tap",
      read(toggled, ['~ AXButton "Row 2" value="on"'], LONG_TREE)
    );
    const back = trees.afterAction(
      "u",
      LONG_TREE,
      "gesture-tap",
      read(LONG_TREE, ['~ AXButton "Row 2" (was value="on")'], toggled)
    );

    expect(back.mode).toBe("changes");
    expect(back.identical).toBe(false);
    expect(back.text).toBe(
      `${treeChangesHeader("t-3", "t-2")}\n~ AXButton "Row 2" (was value="on")`
    );
  });

  it.each([
    ["were capped", ['+ AXButton "A"', "… 30 more changes; call describe for the tree"]],
    [
      "leave moved elements out",
      ['+ AXButton "A"', "… 3 elements moved; call describe for their places"],
    ],
    [
      "leave other details out",
      ['~ AXButton "A" [focused]', "… other details changed; call describe for them"],
    ],
    ["are missing", undefined],
    ["are empty", []],
  ])("sends a line diff when describe's changes %s", (_case, changes) => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "gesture-tap", read(LONG_TREE));
    const toggled = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');

    expect(
      trees.afterAction("u", toggled, "gesture-tap", read(toggled, changes, LONG_TREE))
    ).toEqual({
      mode: "diff",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
      text: [
        treeDiffHeader("t-2", "t-1"),
        '    AXButton "Row 1" (0.000,0.040,1.000,0.040)',
        '-   AXButton "Row 2" (0.000,0.080,1.000,0.040)',
        '+   AXButton "Row 2" value="on" (0.000,0.080,1.000,0.040)',
        '    AXButton "Row 3" (0.000,0.120,1.000,0.040)',
      ].join("\n"),
    });
  });

  it("sends a line diff when describe's changes compare against another tree", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "gesture-tap", read(LONG_TREE));
    const toggled = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');

    const result = trees.afterAction(
      "u",
      toggled,
      "gesture-tap",
      read(toggled, ['~ AXButton "Row 2" value="on"'], "a read this memory did not send")
    );
    expect(result.mode).toBe("diff");
    expect(result.text).toContain('+   AXButton "Row 2" value="on"');
  });

  it("sends a line diff when a later hint line changed", () => {
    const { trees } = memoryWithClock();
    const hinted = `Hint: one\ntwo\n${LONG_TREE}`;
    trees.afterAction("u", hinted, "gesture-tap", read(LONG_TREE));
    const toggled = `Hint: one\nthree\n${LONG_TREE.replace('"Row 2"', '"Row 2" value="on"')}`;

    const result = trees.afterAction(
      "u",
      toggled,
      "gesture-tap",
      read(toggled, ["~ Row 2"], LONG_TREE)
    );
    expect(result.mode).toBe("diff");
  });

  it("sends changes against a tree from the agent's own describe", () => {
    const { trees } = memoryWithClock();
    expect(trees.sent("u", LONG_TREE, "describe", LONG_TREE)).toBe("t-1");
    const toggled = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');

    expect(
      trees.afterAction("u", toggled, "gesture-tap", read(toggled, ["~ Row 2"], LONG_TREE)).text
    ).toBe(`${treeChangesHeader("t-2", "t-1")}\n~ Row 2`);
  });

  it("sends the full tree when the changes are nearly as long as it", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap", read(TREE_A));

    expect(
      trees.afterAction(
        "u",
        TREE_B,
        "gesture-tap",
        read(TREE_B, ['+ button "Save"', '- button "Done"'], TREE_A)
      ).text
    ).toBe(full("t-2", TREE_B));
  });

  it("reports unchangedFromPrevious when an action right after changes produces the same tree", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "describe", read(LONG_TREE));

    const edited = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');
    const step1 = trees.afterAction(
      "u",
      edited,
      "gesture-tap",
      read(edited, ['~ AXButton "Row 2" value="on"'], LONG_TREE)
    );
    expect(step1.unchangedFromPrevious).toBe(false);

    const step2 = trees.afterAction("u", edited, "gesture-tap", read(edited, [], edited));
    expect(step2.mode).toBe("unchanged");
    expect(step2.unchangedFromPrevious).toBe(true);
  });

  it("counts changes, diffs, and unchanged notes together toward the consecutive cap", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "gesture-tap", read(LONG_TREE));
    const edited1 = LONG_TREE.replace('"Row 2"', '"Row 2" value="on"');
    const edited2 = edited1.replace('"Row 5"', '"Row 5" value="on"');

    expect(trees.afterAction("u", LONG_TREE, "await-ui-element").mode).toBe("unchanged");
    expect(
      trees.afterAction("u", edited1, "gesture-tap", read(edited1, ["~ Row 2"], LONG_TREE)).mode
    ).toBe("changes");
    expect(trees.afterAction("u", edited2, "gesture-tap").mode).toBe("diff");
    // Fourth non-full result in a row refreshes the full tree under a new id.
    const refreshed = trees.afterAction("u", edited2, "gesture-tap");
    expect(refreshed.mode).toBe("full");
    expect(refreshed.text).toBe(full("t-4", edited2));
  });

  it("falls back to the full tree when most of the tree changed", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "gesture-tap");

    const navigated = LONG_TREE.replaceAll("Row ", "Setting ");
    const result = trees.afterAction("u", navigated, "gesture-tap");
    expect(result).toEqual({
      mode: "full",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
      text: full("t-2", navigated),
    });
  });

  it("falls back to the full tree when Source or Mode header changes", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", LONG_TREE, "gesture-tap");

    const otherSource = LONG_TREE.replace("Source: ax-service", "Source: native-devtools");
    expect(trees.afterAction("u", otherSource, "gesture-tap").mode).toBe("full");
  });

  it("sends a changed tree in full under a new id when the diff is not short enough", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");

    expect(trees.afterAction("u", TREE_B, "keyboard").text).toBe(full("t-2", TREE_B));
    expect(trees.afterAction("u", TREE_B, "gesture-tap").text).toBe(
      unchangedTreeNote("t-2", "keyboard")
    );
    // The tree before the change is no longer the one the agent reads frames from.
    expect(trees.afterAction("u", TREE_A, "gesture-tap").text).toBe(full("t-3", TREE_A));
  });

  it("keeps the trees of two devices apart, and never gives two trees one id", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("ios", TREE_A, "gesture-tap");

    expect(trees.afterAction("android", TREE_A, "gesture-tap").text).toBe(full("t-2", TREE_A));
    expect(trees.afterAction("ios", TREE_A, "gesture-tap").text).toBe(
      unchangedTreeNote("t-1", "gesture-tap")
    );
    expect(trees.afterAction("android", TREE_A, "gesture-tap").text).toBe(
      unchangedTreeNote("t-2", "gesture-tap")
    );
  });

  it("gives the ids of two processes different tags", () => {
    const ids = new Set(
      Array.from({ length: 20 }, () => createTreeMemory().sent("u", TREE_A, "describe"))
    );

    expect(ids.size).toBeGreaterThan(1);
    for (const id of ids) expect(id).toMatch(/^[0-9a-z]{3}-1$/);
  });

  it("compares with the tree of the agent's own describe call", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");
    expect(trees.sent("u", TREE_B, "mcp__argent__describe")).toBe("t-2");

    expect(trees.afterAction("u", TREE_A, "gesture-tap").text).toBe(full("t-3", TREE_A));
    expect(trees.sent("u", TREE_B, "mcp__argent__describe")).toBe("t-4");
    expect(trees.afterAction("u", TREE_B, "gesture-tap").text).toBe(
      unchangedTreeNote("t-4", "describe")
    );
  });

  it("starts the count and the age again from a describe call that returns the same tree", () => {
    const { clock, trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");
    for (let i = 0; i < 3; i++) trees.afterAction("u", TREE_A, "await-ui-element");
    clock.now += 4 * MINUTE;

    trees.sent("u", TREE_A, "describe");
    clock.now += 4 * MINUTE;

    for (let i = 0; i < 3; i++) {
      expect(trees.afterAction("u", TREE_A, "await-ui-element").text).toBe(
        unchangedTreeNote("t-2", "describe")
      );
    }
  });

  it("sends the tree again after three notes in a row", () => {
    expect(MAX_UNCHANGED_IN_A_ROW).toBe(3);
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");

    const notes = [1, 2, 3, 4, 5, 6, 7, 8].map(
      () => trees.afterAction("u", TREE_A, "await-ui-element").note
    );

    // The fourth and the eighth are full trees: the count starts again from each.
    expect(notes).toEqual([true, true, true, false, true, true, true, false]);
  });

  it("reports a tree sent again in full as identical", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");
    for (let i = 0; i < 3; i++) trees.afterAction("u", TREE_A, "await-ui-element");

    expect(trees.afterAction("u", TREE_A, "gesture-swipe")).toEqual({
      text: full("t-2", TREE_A),
      mode: "full",
      identical: true,
      unchangedFromPrevious: true,
      note: false,
    });
    expect(trees.afterAction("u", TREE_B, "gesture-swipe")).toEqual({
      text: full("t-3", TREE_B),
      mode: "full",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
    });
  });

  it("sends the tree again once the last full one is more than five minutes old", () => {
    expect(UNCHANGED_MAX_AGE_MS).toBe(5 * MINUTE);
    const { clock, trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");

    clock.now += 5 * MINUTE;
    expect(trees.afterAction("u", TREE_A, "gesture-tap").note).toBe(true);
    clock.now += 1;
    expect(trees.afterAction("u", TREE_A, "gesture-tap")).toEqual({
      text: full("t-2", TREE_A),
      mode: "full",
      identical: true,
      unchangedFromPrevious: true,
      note: false,
    });
  });

  it("measures the age from the tree sent again, not from the first one", () => {
    const { clock, trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");
    clock.now += 5 * MINUTE + 1;
    trees.afterAction("u", TREE_A, "gesture-tap");

    clock.now += 5 * MINUTE;
    expect(trees.afterAction("u", TREE_A, "gesture-tap").text).toBe(
      unchangedTreeNote("t-2", "gesture-tap")
    );
  });

  it("sends the tree in full after the device is forgotten", () => {
    const { trees } = memoryWithClock();
    trees.afterAction("u", TREE_A, "gesture-tap");
    trees.afterAction("other", TREE_A, "gesture-tap");

    trees.forget("u");

    expect(trees.afterAction("u", TREE_A, "gesture-tap")).toEqual({
      text: full("t-3", TREE_A),
      mode: "full",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
    });
    expect(trees.afterAction("other", TREE_A, "gesture-tap").note).toBe(true);
  });

  it("sends a tree in full when only describe's hint differs", () => {
    const { trees } = memoryWithClock();
    const plain = describedTree({ description: LONG_TREE })!;
    const hinted = describedTree({ description: LONG_TREE, hint: "The display is suspended." })!;
    trees.afterAction("u", plain, "gesture-tap");

    expect(trees.afterAction("u", hinted, "gesture-tap")).toEqual({
      mode: "full",
      identical: false,
      unchangedFromPrevious: true,
      note: false,
      text: `Tree id: t-2\nHint: The display is suspended.\n${LONG_TREE}`,
    });
    expect(trees.afterAction("u", plain, "gesture-tap").mode).toBe("full");
  });
});

describe("formatTreeDiff", () => {
  it("never reports TV focus moves between identically named tiles as unchanged, and shows context", () => {
    const shortBefore = [
      "Row 1:",
      "  Alpha",
      "  Bravo",
      "→ See all",
      "Row 2:",
      "  Charlie",
      "  Delta",
      "  See all",
    ].join("\n");
    const shortAfter = shortBefore
      .replace("→ See all", "  See all")
      .replace("  Delta\n  See all", "  Delta\n→ See all");
    const { trees } = memoryWithClock();
    trees.sent("tv", shortBefore, "describe");
    // Even on a tiny 2-row TV tree, focus moving between two "See all" items must never collapse to unchanged.
    expect(trees.afterAction("tv", shortAfter, "tv-remote")).toEqual({
      mode: "full",
      identical: false,
      unchangedFromPrevious: false,
      note: false,
      text: full("t-2", shortAfter),
    });

    const longBefore = [
      shortBefore,
      ...Array.from(
        { length: 12 },
        (_, i) => `Row ${i + 3}:\n  Featured Episode ${i + 3} — Season 1\n  Trending Now ${i + 3}`
      ),
    ].join("\n");
    const longAfter = longBefore
      .replace("→ See all", "  See all")
      .replace("  Delta\n  See all", "  Delta\n→ See all");

    expect(formatTreeDiff(longBefore, longAfter)).toBe(
      [
        "    Bravo",
        "- → See all",
        "+   See all",
        "  Row 2:",
        "...",
        "    Delta",
        "-   See all",
        "+ → See all",
        "  Row 3:",
      ].join("\n")
    );
  });

  it("detects pure line reordering such as swapped DOM siblings", () => {
    const lines = Array.from(
      { length: 20 },
      (_, i) => `  button "Item ${i}" (0.000,${(i * 0.04).toFixed(3)},1.000,0.040)`
    );
    const before = lines.join("\n");
    const swapped = [...lines];
    [swapped[5], swapped[6]] = [swapped[6]!, swapped[5]!];

    const diff = formatTreeDiff(before, swapped.join("\n"));
    expect(diff).toContain('-   button "Item 5"');
    expect(diff).toContain('+   button "Item 5"');
  });

  it("counts repeated lines by multiset multiplicity with surrounding context", () => {
    const dup = "  AXImage (0.000,0.000,0.100,0.100)";
    const before = `${LONG_TREE}\n${dup}\n${dup}`;
    const after = `${LONG_TREE}\n${dup}`;

    expect(formatTreeDiff(before, after)).toBe(`  ${dup}\n- ${dup}`);
    expect(formatTreeDiff(after, before)).toBe(`  ${dup}\n+ ${dup}`);
  });

  it("finds no diff when only a single trailing newline differs", () => {
    expect(formatTreeDiff(LONG_TREE, `${LONG_TREE}\n`)).toBeNull();
  });

  it("lists refs that changed on unchanged lines in one line", () => {
    const post = (likes: string, reply: string, like: string) =>
      [
        `  AXStaticText "${likes}" @(0.3,0.22)`,
        `  [${reply}] AXButton "Reply" @(0.3,0.25)`,
        `  [${like}] AXButton "Like" @(0.6,0.25)`,
      ].join("\n");
    const before = `${LONG_TREE}\n${post("3 likes", "e5", "e6")}`;
    const after = `${LONG_TREE}\n${post("4 likes", "e9", "e10")}`;

    expect(formatTreeDiff(before, after)).toBe(
      [
        `  ${LONG_TREE.split("\n").at(-1)}`,
        '-   AXStaticText "3 likes" @(0.3,0.22)',
        '+   AXStaticText "4 likes" @(0.3,0.22)',
        '    [e9] AXButton "Reply" @(0.3,0.25)',
        "~ refs renumbered: e5 -> e9, e6 -> e10",
      ].join("\n")
    );
  });
});

describe("unchangedTreeNote", () => {
  it("identifies the earlier tree, notes that action effects may be hidden, and gives the fallback", () => {
    const note = unchangedTreeNote("k3x-7", "gesture-tap");
    expect(note).toContain("k3x-7");
    expect(note).toContain("gesture-tap");
    expect(note).toMatch(/effects.*tree/i);
    expect(note).toContain("describe");
  });
});
