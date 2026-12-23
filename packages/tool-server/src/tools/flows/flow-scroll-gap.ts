import type { DescribeFrame, DescribeNode } from "../describe/contract";
import { boundingFrame, isShown, nodeText } from "../../utils/ui-tree-match";

// How far apart two reads of the same place can be.
const SAME_PLACE = 0.005;
// Fewer labels than this in the same places can be chance: rows repeat texts.
const MIN_KEPT = 3;
// Fewer labels than this that should still show say too little to call a gap.
const MIN_EXPECTED = 4;

/** The scrolled part of the screen, and the axis it scrolls along. */
export interface ScrollWindow {
  frames: DescribeFrame[];
  vertical: boolean;
}

interface Span {
  start: number;
  end: number;
}

interface Label extends Span {
  text: string;
  across: number;
}

function spanOf(frame: DescribeFrame, vertical: boolean): Span {
  return vertical
    ? { start: frame.y, end: frame.y + frame.height }
    : { start: frame.x, end: frame.x + frame.width };
}

function windowSpan({ frames, vertical }: ScrollWindow): Span {
  const { start, end } = spanOf(boundingFrame(frames)!, vertical);
  return { start: Math.max(0, start), end: Math.min(1, end) };
}

function labelsIn(root: DescribeNode, vertical: boolean, window: Span): Label[] {
  const labels: Label[] = [];
  const walk = (node: DescribeNode): void => {
    const span = spanOf(node.frame, vertical);
    const text = nodeText(node).trim();
    const inside = span.end > window.start + SAME_PLACE && span.start < window.end - SAME_PLACE;
    if (text && inside && isShown(node)) {
      labels.push({ ...span, text, across: vertical ? node.frame.x : node.frame.y });
    }
    node.children.forEach(walk);
  };
  walk(root);
  return labels;
}

/** The labels that still show whole once the content moved by `shift`. */
function labelsStaying(labels: Label[], shift: number, window: Span): Label[] {
  return labels.filter(
    ({ start, end }) =>
      start - shift >= window.start - SAME_PLACE && end - shift <= window.end + SAME_PLACE
  );
}

/** By either edge: the window can cut the other one in one of the reads. */
function movedBy(shift: number, before: Label, after: Label): boolean {
  return (
    Math.abs(before.start - shift - after.start) <= SAME_PLACE ||
    Math.abs(before.end - shift - after.end) <= SAME_PLACE
  );
}

/**
 * How far the content moved between two reads, positive toward the end of the
 * list. Undefined when no single distance puts at least half of the labels it
 * keeps in the window, and {@link MIN_KEPT} of them, where the second read has
 * them.
 */
export function contentShift(
  before: DescribeNode,
  after: DescribeNode,
  scrolled: ScrollWindow
): number | undefined {
  const window = windowSpan(scrolled);
  const old = labelsIn(before, scrolled.vertical, window);
  const byText = new Map<string, Label[]>();
  for (const label of labelsIn(after, scrolled.vertical, window)) {
    byText.set(label.text, [...(byText.get(label.text) ?? []), label]);
  }
  const placesOf = ({ text, across }: Label): Label[] =>
    (byText.get(text) ?? []).filter((place) => Math.abs(place.across - across) <= SAME_PLACE);

  const shifts = new Map<number, number>();
  for (const label of old) {
    for (const place of placesOf(label)) {
      for (const shift of [label.start - place.start, label.end - place.end]) {
        shifts.set(Math.round(shift / SAME_PLACE), shift);
      }
    }
  }
  return [...shifts.values()].find((shift) => {
    const staying = labelsStaying(old, shift, window);
    const kept = staying.filter((label) =>
      placesOf(label).some((place) => movedBy(shift, label, place))
    );
    return kept.length >= MIN_KEPT && kept.length * 2 >= staying.length;
  });
}

/**
 * Whether a swipe that should move the content by `travel` (positive toward the
 * end of the list) carried it past content no read has seen: labels that should
 * still show are all gone. False when too few labels should still show, as with
 * rows taller than the screen or rows with no labels.
 */
export function skippedContent(
  before: DescribeNode,
  after: DescribeNode,
  scrolled: ScrollWindow,
  travel: number
): boolean {
  const window = windowSpan(scrolled);
  const old = labelsIn(before, scrolled.vertical, window);
  if (labelsStaying(old, travel, window).length < MIN_EXPECTED) return false;
  return contentShift(before, after, scrolled) === undefined;
}
