import { AXDescribeElement, AXDescribeResponse } from "../../../../blueprints/ax-service";
import { DescribeFrame, DescribeNode, parseDescribeResult } from "../../contract";
import { uiEdgeToNative } from "../../../../utils/ui-orientation";
import { mapNativeTraitsToDescribeRole } from "./ios-native-adapter";

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function roundNormalized(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

/** What the response says about the space its frames are in. */
type AXFrameSpace = Pick<AXDescribeResponse, "screenFrame" | "interfaceOrientation">;

// The width of a UISwitch in points: 63 from iOS 26, 51 before. A strip this
// wide at the trailing edge holds either one.
const SWITCH_WIDTH_PT = 63;

/**
 * A SwiftUI `Toggle` (the Settings app from iOS 27) is one accessibility element
 * that spans its label and its switch, and its activation point is the middle of
 * that span. A touch there lands between the label and the switch and toggles
 * nothing; only the switch at the trailing edge takes the touch. So a toggle wider
 * than a switch is cut to the switch-wide strip at its trailing edge, and the
 * frame's center is on the switch. A toggle that is all control (a button-style
 * toggle) takes the touch there too. Frames are in the portrait-native space,
 * so the UI's trailing (right) edge is found through the orientation. A
 * right-to-left UI puts the switch at the other edge, which this does not handle.
 */
function switchFrame(frame: DescribeFrame, space: AXFrameSpace): DescribeFrame {
  const screen = space.screenFrame;
  if (!screen || screen.width <= 0 || screen.height <= 0) return frame;
  const edge = uiEdgeToNative("right", space.interfaceOrientation ?? "portrait");
  if (edge === "left" || edge === "right") {
    const width = SWITCH_WIDTH_PT / screen.width;
    if (frame.width <= width) return frame;
    const x = edge === "right" ? frame.x + frame.width - width : frame.x;
    return { ...frame, x, width };
  }
  const height = SWITCH_WIDTH_PT / screen.height;
  if (frame.height <= height) return frame;
  const y = edge === "bottom" ? frame.y + frame.height - height : frame.y;
  return { ...frame, y, height };
}

export function adaptAXElement(
  el: AXDescribeElement,
  space: AXFrameSpace = {}
): DescribeNode | null {
  if (!el.frame) return null;
  const x1 = clamp01(el.frame.x);
  const y1 = clamp01(el.frame.y);
  const x2 = clamp01(el.frame.x + el.frame.width);
  const y2 = clamp01(el.frame.y + el.frame.height);
  if (x2 - x1 <= 0 || y2 - y1 <= 0) return null;

  const traits = el.traits ?? [];
  const clamped = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  const frame = traits.includes("toggleButton") ? switchFrame(clamped, space) : clamped;
  return {
    role: mapNativeTraitsToDescribeRole(traits),
    frame: {
      x: roundNormalized(frame.x),
      y: roundNormalized(frame.y),
      width: roundNormalized(frame.width),
      height: roundNormalized(frame.height),
    },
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

export function adaptAXDescribeToDescribeResult(response: AXDescribeResponse): DescribeNode {
  const children = response.elements
    .map((el) => adaptAXElement(el, response))
    .filter((n): n is DescribeNode => n !== null);

  return parseDescribeResult({
    role: "AXGroup",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  });
}
