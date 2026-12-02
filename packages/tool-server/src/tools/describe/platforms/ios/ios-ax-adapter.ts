import {
  AXDescribeElement,
  AXDescribeResponse,
  AXTreeResponse,
} from "../../../../blueprints/ax-service";
import { DescribeFrame, DescribeNode, parseDescribeResult } from "../../contract";
import { mapNativeTraitsToDescribeRole } from "./ios-native-adapter";

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function roundNormalized(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

// XCUIElementType.switch.
const SWITCH_ELEMENT_TYPE = 40;

/** A toggle whose switch is a separate, smaller element inside it. */
interface ToggleSwitch {
  label?: string;
  identifier?: string;
  frame: DescribeFrame;
  /** The center of the switch. */
  tapPoint: { x: number; y: number };
}

function centerOf(f: DescribeFrame): { x: number; y: number } {
  return { x: f.x + f.width / 2, y: f.y + f.height / 2 };
}

// The switch can overhang the toggle's frame by a point or two, so its center is
// what has to be inside.
function holdsPoint(f: DescribeFrame, p: { x: number; y: number }): boolean {
  return p.x > f.x && p.x < f.x + f.width && p.y > f.y && p.y < f.y + f.height;
}

/**
 * A SwiftUI `Toggle`, as in the Settings app from iOS 27, is one element that spans
 * its label and its switch, and its activation point is the middle of that span. A
 * touch there toggles nothing. The `tree` read shows the switch as an unlabeled
 * switch element inside the toggle, framed where it is drawn, on either side in a
 * right-to-left UI. A toggle without exactly one such switch gets no tap point.
 */
function findToggleSwitches(tree: AXTreeResponse): ToggleSwitch[] {
  const switchesOf = new Map<number, DescribeFrame[]>();
  const byIndex = new Map(tree.nodes.map((node) => [node.index, node]));
  for (const node of tree.nodes) {
    if (node.parentIndex === undefined || !node.frame || node.label) continue;
    if (node.elementType !== SWITCH_ELEMENT_TYPE || !node.traits?.includes("toggleButton")) {
      continue;
    }
    const parent = byIndex.get(node.parentIndex);
    if (!parent?.frame || !parent.traits?.includes("toggleButton")) continue;
    const smaller = node.frame.width * node.frame.height < parent.frame.width * parent.frame.height;
    if (!smaller || !holdsPoint(parent.frame, centerOf(node.frame))) continue;
    switchesOf.set(node.parentIndex, [...(switchesOf.get(node.parentIndex) ?? []), node.frame]);
  }
  const toggles: ToggleSwitch[] = [];
  for (const [index, frames] of switchesOf) {
    const parent = byIndex.get(index)!;
    if (frames.length !== 1) continue;
    const sw = frames[0]!;
    toggles.push({
      label: parent.label,
      identifier: parent.identifier,
      frame: parent.frame!,
      tapPoint: centerOf(sw),
    });
  }
  return toggles;
}

// The two reads frame the same element apart by float noise only.
const SAME_FRAME_EPS = 0.002;

function sameFrame(a: DescribeFrame, b: DescribeFrame): boolean {
  return (
    Math.abs(a.x - b.x) <= SAME_FRAME_EPS &&
    Math.abs(a.y - b.y) <= SAME_FRAME_EPS &&
    Math.abs(a.width - b.width) <= SAME_FRAME_EPS &&
    Math.abs(a.height - b.height) <= SAME_FRAME_EPS
  );
}

function toggleTapPoint(
  el: AXDescribeElement,
  toggles: readonly ToggleSwitch[]
): { x: number; y: number } | undefined {
  if (!el.frame || !el.traits?.includes("toggleButton")) return undefined;
  const matches = toggles.filter(
    (t) => t.label === el.label && t.identifier === el.identifier && sameFrame(t.frame, el.frame!)
  );
  if (matches.length !== 1) return undefined;
  const p = matches[0]!.tapPoint;
  return { x: roundNormalized(clamp01(p.x)), y: roundNormalized(clamp01(p.y)) };
}

export function adaptAXElement(
  el: AXDescribeElement,
  toggles: readonly ToggleSwitch[] = []
): DescribeNode | null {
  if (!el.frame) return null;
  const x1 = clamp01(el.frame.x);
  const y1 = clamp01(el.frame.y);
  const x2 = clamp01(el.frame.x + el.frame.width);
  const y2 = clamp01(el.frame.y + el.frame.height);
  const width = x2 - x1;
  const height = y2 - y1;
  if (width <= 0 || height <= 0) return null;

  const traits = el.traits ?? [];
  const tapPoint = toggleTapPoint(el, toggles);
  return {
    role: mapNativeTraitsToDescribeRole(traits),
    frame: {
      x: roundNormalized(x1),
      y: roundNormalized(y1),
      width: roundNormalized(width),
      height: roundNormalized(height),
    },
    ...(tapPoint ? { tapPoint } : {}),
    children: [],
    label: el.label,
    hint: el.hint,
    value: el.value,
    identifier: el.identifier,
    // The text input that has the keyboard.
    ...(traits.includes("isEditing") ? { focused: true } : {}),
    ...(traits.includes("notEnabled") ? { disabled: true } : {}),
    ...(traits.includes("selected") ? { selected: true } : {}),
  };
}

/** Whether a read has a toggle that `tree` may show the switch of. */
export function hasToggle(response: AXDescribeResponse): boolean {
  return response.elements.some((el) => el.traits?.includes("toggleButton"));
}

/** `tree`, read beside `response`, gives each toggle with a separate switch its tap point. */
export function adaptAXDescribeToDescribeResult(
  response: AXDescribeResponse,
  tree?: AXTreeResponse
): DescribeNode {
  const toggles = tree ? findToggleSwitches(tree) : [];
  const children = response.elements
    .map((el) => adaptAXElement(el, toggles))
    .filter((n): n is DescribeNode => n !== null);

  return parseDescribeResult({
    role: "AXGroup",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  });
}
