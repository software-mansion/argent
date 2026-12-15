import { beforeEach, describe, expect, it } from "vitest";
import type { DescribeNode } from "../src/tools/describe/contract";
import { recordScreenChanges, resetScreenChanges } from "../src/tools/describe/changes";

function el(role: string, label: string, y: number, extra: Partial<DescribeNode> = {}) {
  return { role, label, frame: { x: 0, y, width: 1, height: 0.05 }, children: [], ...extra };
}

beforeEach(() => resetScreenChanges());

describe("describe changes", () => {
  it("has nothing to compare on a device's first describe", () => {
    expect(recordScreenChanges("d", [el("AXButton", "A", 0.1)], undefined)).toBeUndefined();
  });

  it("lists elements that came, went, or changed state, and ignores moves", () => {
    const wifiOff = el("AXSwitch", "Wi-Fi", 0.2, { value: "0" });
    recordScreenChanges(
      "d",
      [el("AXButton", "Edit", 0.1), wifiOff, el("AXStaticText", "Row", 0.3)],
      undefined
    );

    const wifiOn = el("AXSwitch", "Wi-Fi", 0.2, { value: "1" });
    const done = el("AXButton", "Done", 0.1);
    const refs = new Map([
      [wifiOn, "e2"],
      [done, "e4"],
    ]);
    const lines = recordScreenChanges("d", [done, wifiOn, el("AXStaticText", "Row", 0.6)], refs);

    expect(lines).toEqual([
      '+ [e4] AXButton "Done"',
      '~ [e2] AXSwitch "Wi-Fi" value="1" (was value="0")',
      '- AXButton "Edit"',
    ]);
  });

  it("counts look-alike elements", () => {
    recordScreenChanges("d", [el("AXButton", "Delete", 0.1)], undefined);
    const lines = recordScreenChanges(
      "d",
      [el("AXButton", "Delete", 0.1), el("AXButton", "Delete", 0.2)],
      undefined
    );
    expect(lines).toEqual(['+ AXButton "Delete"']);
  });

  it("caps a large change", () => {
    recordScreenChanges("d", [], undefined);
    const many = Array.from({ length: 30 }, (_, i) => el("AXStaticText", `Row ${i}`, i / 30));
    const lines = recordScreenChanges("d", many, undefined)!;
    expect(lines).toHaveLength(12);
    expect(lines[11]).toBe("… 19 more changes; call describe for the tree");
  });
});
