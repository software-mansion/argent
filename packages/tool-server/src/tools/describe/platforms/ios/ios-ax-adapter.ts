import { AXDescribeElement, AXDescribeResponse } from "../../../../blueprints/ax-service";
import { DescribeFrame, DescribeNode, parseDescribeResult } from "../../contract";
import { nativeFrameToUi, uiPointToNative, uiScreenSize } from "../../../../utils/ui-orientation";
import { mapNativeTraitsToDescribeRole } from "./ios-native-adapter";

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function roundNormalized(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

// The width of a UISwitch in points: 63 from iOS 26, 51 before. A point this far
// from the row's edge is on either.
const SWITCH_WIDTH_PT = 63;
// How far the label can sit from the row's edge and still count as flush to it.
const FLUSH_PT = 2;

function containsFrame(outer: DescribeFrame, inner: DescribeFrame): boolean {
  const eps = 1e-6;
  return (
    inner.x >= outer.x - eps &&
    inner.y >= outer.y - eps &&
    inner.x + inner.width <= outer.x + outer.width + eps &&
    inner.y + inner.height <= outer.y + outer.height + eps
  );
}

function onScreen(f: DescribeFrame): boolean {
  return f.x >= 0 && f.y >= 0 && f.x + f.width <= 1 && f.y + f.height <= 1;
}

/**
 * Where to tap a switch row whose element spans its label and its switch, such as
 * a Settings or Calendar switch. The middle of that span toggles nothing. The
 * read has the row's label as a separate text element inside the row, flush to
 * one side; the switch is on the other side, in left-to-right and right-to-left
 * UIs alike. Only such a row gets a point: an on-screen switch (`toggleButton`,
 * value 0 or 1) wider than a switch, with that label as the one element inside it,
 * and room for a switch beside the label. Its frame stays as read.
 *
 * The point is half a stock switch in from the free edge. A custom toggle style
 * can draw a smaller control there with no element of its own, which the read
 * cannot tell apart, so the caller asks for points only in Apple's own apps.
 */
function switchRowTapPoint(
  el: AXDescribeElement,
  elements: readonly AXDescribeElement[],
  response: AXDescribeResponse
): { x: number; y: number } | undefined {
  const screen = response.screenFrame;
  const frame = el.frame;
  if (!screen || screen.width <= 0 || screen.height <= 0 || !frame || !el.label) return undefined;
  if (!el.traits?.includes("toggleButton") || (el.value !== "0" && el.value !== "1")) {
    return undefined;
  }
  if (!onScreen(frame)) return undefined;
  const inside = elements.filter((o) => o !== el && o.frame && containsFrame(frame, o.frame));
  const label = inside[0];
  if (inside.length !== 1 || label?.label?.trim() !== el.label.trim()) return undefined;

  // The row as the user sees it: native frames turn with a landscape UI.
  const orientation = response.interfaceOrientation;
  const row = nativeFrameToUi(frame, orientation);
  const text = nativeFrameToUi(label.frame!, orientation);
  const pt = 1 / uiScreenSize(screen, orientation).width;
  const switchWidth = SWITCH_WIDTH_PT * pt;
  if (row.width <= switchWidth) return undefined;
  const flushLeading = Math.abs(text.x - row.x) <= FLUSH_PT * pt;
  const flushTrailing = Math.abs(text.x + text.width - (row.x + row.width)) <= FLUSH_PT * pt;
  if (flushLeading === flushTrailing) return undefined;
  const free = flushLeading ? row.x + row.width - (text.x + text.width) : text.x - row.x;
  if (free < switchWidth) return undefined;
  const x = flushLeading ? row.x + row.width - switchWidth / 2 : row.x + switchWidth / 2;
  const p = uiPointToNative({ x, y: row.y + row.height / 2 }, orientation);
  return { x: roundNormalized(p.x), y: roundNormalized(p.y) };
}

export function adaptAXElement(
  el: AXDescribeElement,
  response?: AXDescribeResponse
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
  const tapPoint = response && switchRowTapPoint(el, response.elements, response);
  return {
    role: mapNativeTraitsToDescribeRole(traits),
    frame: {
      x: roundNormalized(x1),
      y: roundNormalized(y1),
      width: roundNormalized(width),
      height: roundNormalized(height),
    },
    ...(tapPoint ? { tapPoint } : {}),
    ...(onScreen(el.frame) ? {} : { screenClipped: true }),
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

/** Whether the read has a switch row that would get a tap point in Apple's own apps. */
export function hasSwitchRow(response: AXDescribeResponse): boolean {
  return response.elements.some((el) => switchRowTapPoint(el, response.elements, response));
}

/**
 * `stockSwitches`: the app in front is Apple's own, so its switch rows hold a stock
 * switch and get tap points.
 */
export function adaptAXDescribeToDescribeResult(
  response: AXDescribeResponse,
  options: { stockSwitches?: boolean } = {}
): DescribeNode {
  const children = response.elements
    .map((el) => adaptAXElement(el, options.stockSwitches ? response : undefined))
    .filter((n): n is DescribeNode => n !== null);

  return parseDescribeResult({
    role: "AXGroup",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  });
}
