export type Frame = number[];

export type CapturedElement = {
  role: string;
  label?: string;
  value?: string;
  id?: string;
  frame: Frame;
};

export type SelectorField = "text" | "id";

export type StepSelector = {
  field: SelectorField;
  value: string;
  before: string;
  after: string;
};

export type MatchPreview = {
  highlighted: CapturedElement[];
  summary: string;
};

const SELECTOR_PATTERN = /\{ (text|id): ([^,{}]+?) \}/;
const CONDITION_PATTERN = /^- (?:await|assert): \{ (visible|hidden|exists|text):/;
const TEXT_EQUALS_PATTERN = /equals: ([^,{}]+?) \}/;
const ACTION_KINDS = new Set(["tap", "type", "long-press", "swipe", "scroll-to"]);

export function findSelector(line: string): StepSelector | undefined {
  const match = SELECTOR_PATTERN.exec(line);
  if (!match) {
    return undefined;
  }
  const valueStart = match.index + match[0].indexOf(match[2]);
  return {
    field: match[1] as SelectorField,
    value: match[2],
    before: line.slice(0, valueStart),
    after: line.slice(valueStart + match[2].length),
  };
}

function includesIgnoringCase(haystack: string | undefined, needle: string): boolean {
  return Boolean(haystack) && haystack!.toLowerCase().includes(needle.toLowerCase());
}

function equalsIgnoringCase(actual: string | undefined, expected: string): boolean {
  return (actual ?? "").toLowerCase() === expected.toLowerCase();
}

function matchesElement(element: CapturedElement, field: SelectorField, value: string): boolean {
  if (field === "id") {
    return equalsIgnoringCase(element.id, value);
  }
  return includesIgnoringCase(element.label, value) || includesIgnoringCase(element.value, value);
}

function isExact(element: CapturedElement, field: SelectorField, value: string): boolean {
  if (field === "id") {
    return equalsIgnoringCase(element.id, value);
  }
  return equalsIgnoringCase(element.label, value) || equalsIgnoringCase(element.value, value);
}

function isVisible(element: CapturedElement): boolean {
  return element.frame[2] > 0 && element.frame[3] > 0;
}

function area(element: CapturedElement): number {
  return element.frame[2] * element.frame[3];
}

function readingOrder(a: CapturedElement, b: CapturedElement): number {
  return a.frame[1] - b.frame[1] || a.frame[0] - b.frame[0];
}

function mostSpecific(
  matches: CapturedElement[],
  field: SelectorField,
  value: string
): CapturedElement {
  return [...matches].sort(
    (a, b) =>
      Number(isExact(b, field, value)) - Number(isExact(a, field, value)) ||
      area(a) - area(b) ||
      readingOrder(a, b)
  )[0];
}

function describeElement(element: CapturedElement): string {
  const text = element.label ?? element.value;
  if (text) {
    return `${element.role} “${text}”`;
  }
  return element.id ? `${element.role} with id “${element.id}”` : element.role;
}

function elementText(element: CapturedElement): string {
  return [element.label, element.value].filter(Boolean).join(" ");
}

function previewAction(
  visible: CapturedElement[],
  field: SelectorField,
  value: string
): MatchPreview {
  const chosen = mostSpecific(visible, field, value);
  const summary =
    visible.length === 1
      ? `Matches ${describeElement(chosen)}.`
      : `Matches ${visible.length} elements. An action picks the most specific one: ${describeElement(chosen)}.`;
  return { highlighted: [chosen], summary };
}

function textVerdict(text: string, expected: string | undefined): string {
  if (expected === undefined) {
    return "";
  }
  return equalsIgnoringCase(text, expected)
    ? " The check holds."
    : ` The check does not hold: it wants “${expected}”.`;
}

function previewTextCondition(line: string, visible: CapturedElement[]): MatchPreview {
  const target = [...visible].sort(readingOrder)[0];
  const text = elementText(target);
  const verdict = textVerdict(text, TEXT_EQUALS_PATTERN.exec(line)?.[1]);
  return {
    highlighted: [target],
    summary: `Reads “${text}” from ${describeElement(target)}.${verdict}`,
  };
}

function previewVisibility(condition: string, visible: CapturedElement[]): MatchPreview {
  const count =
    visible.length === 1 ? "1 visible element matches" : `${visible.length} visible elements match`;
  const holds = condition === "hidden" ? "The check does not hold." : "The check holds.";
  return { highlighted: visible, summary: `${count}. ${holds}` };
}

function previewNoMatch(kind: string, condition: string | undefined): MatchPreview {
  if (condition === "hidden") {
    return { highlighted: [], summary: "No visible element matches. The check holds." };
  }
  const outcome = ACTION_KINDS.has(kind)
    ? "The step has no element to act on."
    : "The check does not hold.";
  return { highlighted: [], summary: `No element matches. ${outcome}` };
}

export function previewMatch(
  kind: string,
  line: string,
  field: SelectorField,
  value: string,
  elements: CapturedElement[]
): MatchPreview {
  const trimmed = value.trim();
  if (!trimmed) {
    return { highlighted: [], summary: "Enter a value to match." };
  }
  const matches = elements.filter((element) => matchesElement(element, field, trimmed));
  const visible = matches.filter(isVisible);
  const condition = CONDITION_PATTERN.exec(line)?.[1];
  if (condition === "exists" && matches.length > 0) {
    return { highlighted: visible, summary: `${matches.length} elements match. The check holds.` };
  }
  if (visible.length === 0) {
    return previewNoMatch(kind, condition);
  }
  if (ACTION_KINDS.has(kind)) {
    return previewAction(visible, field, trimmed);
  }
  if (condition === "text") {
    return previewTextCondition(line, visible);
  }
  return previewVisibility(condition ?? "visible", visible);
}
