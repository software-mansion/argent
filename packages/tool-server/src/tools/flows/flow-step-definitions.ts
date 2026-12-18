import {
  blockSteps,
  describeSelector,
  describeTextExpectation,
  escapeInline,
  selectorToYaml,
  SELECTOR_RELATIONS,
  SELECTOR_STATES,
  swipeByLabel,
  type FlowFile,
  type FlowSelector,
  type FlowStep,
  type GestureTarget,
  type WhenCondition,
} from "./flow-utils";
import type { TextMatchMode, WaitCondition } from "../../utils/ui-tree-match";
import type { OutputCheck } from "./flow-output";

/**
 * The UI condition shape shared by `await`, `assert` and the UI arm of a
 * `when:` guard — what the condition labels below read.
 */
interface UiCondition {
  condition: WaitCondition;
  selector: FlowSelector;
  expectedText?: string;
  textMatch?: TextMatchMode;
}

// ── Recording-summary spellings ──

// Spell selectors the way the flow FILE does (`id`, bare string for loose): the
// summary is read before hand-editing the YAML, so the spellings must agree.
//
// Key ORDER is normalised on top of that, so a selector built in memory and the
// same selector read back through `parseSelector` (whose key order is the zod
// schema's) render the same.
function yamlSelectorLabel(sel: FlowSelector): string {
  const yaml = selectorToYaml(sel);
  if (typeof yaml !== "object" || yaml === null) return escapeInline(JSON.stringify(yaml));
  const sorted = Object.fromEntries(
    Object.entries(yaml).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  return escapeInline(JSON.stringify(sorted));
}

// Render a text condition for the summary: the comparator is preserved — regex
// patterns as `matches /…/`, exact text as `== "…"`, substrings as
// `contains "…"` — and literals use JSON quoting plus `escapeInline` so
// embedded quotes and control characters stay unambiguous. A pattern's
// control characters go through `escapeInline` alone, which leaves its
// backslashes copyable.
function yamlTextConditionLabel(
  sel: FlowSelector,
  expectedText: string | undefined,
  textMatch: TextMatchMode | undefined
): string {
  const selector = yamlSelectorLabel(sel);
  const expected = expectedText ?? "";
  return textMatch === "matches"
    ? `text ${selector} matches /${escapeInline(expected)}/`
    : textMatch === "equals"
      ? `text ${selector} == ${escapeInline(JSON.stringify(expected))}`
      : `text ${selector} contains ${escapeInline(JSON.stringify(expected))}`;
}

/** `open`, `120°`. */
function foldLabel(step: Extract<FlowStep, { kind: "fold" }>): string {
  return step.posture ?? `${step.angle}°`;
}

/**
 * A system setting's value on one line: `[de-DE, en-US]`, `dark`, `true`, or
 * the raw device reading of an `{ other }` value. Escaped, since `other` is
 * device output and the rest come from the flow file.
 */
export function settingValueLabel(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(settingValueLabel).join(", ")}]`;
  if (value !== null && typeof value === "object" && "other" in value) {
    return escapeInline(String((value as { other: unknown }).other));
  }
  return escapeInline(String(value));
}

/** `appearance=dark, language=[de-DE, en-US]`, in the order written. */
function systemSettingsLabel(step: Extract<FlowStep, { kind: "system-settings" }>): string {
  return Object.entries(step.settings)
    .map(([key, v]) => `${key}=${settingValueLabel(v)}`)
    .join(", ");
}

/** A UI condition in the summary's spelling, for every step kind that carries one. */
function yamlConditionLabel(cond: UiCondition): string {
  return cond.condition === "text"
    ? yamlTextConditionLabel(cond.selector, cond.expectedText, cond.textMatch)
    : `${cond.condition} ${yamlSelectorLabel(cond.selector)}`;
}

// ── Run-report spellings ──

function selectorLabel(sel: FlowSelector): string {
  const parts: string[] = [];
  // The universal selector prints as CSS spells it, so a scope-only target
  // never renders as an empty label.
  if (sel.any) parts.push("*");
  // A report target is one line and these values are free text out of the flow
  // file, so `escapeInline` keeps a newline or an escape byte in one from
  // breaking the line or driving the terminal. `text` is JSON-quoted first —
  // the module's convention for literals (see `yamlTextConditionLabel`), and
  // alone among the own fields it carries no `key=`, `/…/` or `==` marker to
  // hold it apart from its neighbours.
  if (sel.text !== undefined) parts.push(escapeInline(JSON.stringify(sel.text)));
  if (sel.textMatches !== undefined) parts.push(`/${escapeInline(sel.textMatches)}/`);
  // An exact text prints as a text condition's `equals` does, apart from a substring.
  if (sel.textEquals !== undefined)
    parts.push(`== ${escapeInline(JSON.stringify(sel.textEquals))}`);
  if (sel.identifier) parts.push(`id=${escapeInline(sel.identifier)}`);
  if (sel.role) parts.push(`role=${escapeInline(sel.role)}`);
  for (const state of SELECTOR_STATES) {
    if (sel[state] !== undefined) parts.push(`${state}=${sel[state]}`);
  }
  if (sel.index !== undefined) parts.push(`index=${sel.index}`);
  // Each relational scope renders after the fields, parenthesized and
  // recursive, so two steps that differ only by scope don't collapse to the
  // same target label in the report — the scope shape `describeSelector` gives
  // reason strings (see `conditionLabel`). Only the shape: field ORDER is fixed
  // here and follows parsed key order there, so a selector carrying a regex
  // matcher lists it first in a target and last in a reason.
  for (const relation of SELECTOR_RELATIONS) {
    const scope = sel[relation];
    if (scope !== undefined) parts.push(`${relation} (${selectorLabel(scope)})`);
  }
  return parts.join(" ");
}

/**
 * One template for rendering an await/assert/when-guard UI condition,
 * parameterized by selector spelling — {@link selectorLabel} for report
 * targets, `describeSelector` for reason strings — so the two surfaces share
 * a single shape and cannot drift.
 */
function conditionLabel(cond: UiCondition, renderSelector: (sel: FlowSelector) => string): string {
  const sel = renderSelector(cond.selector);
  // A text condition checks expectedText against the element the selector
  // locates; the other conditions are about the selector itself.
  if (cond.condition === "text") {
    return `${sel} ${describeTextExpectation(cond.expectedText, cond.textMatch)}`;
  }
  return `${cond.condition} ${sel}`;
}

/**
 * A gesture's selector-or-point target, parameterized by selector spelling the
 * way {@link conditionLabel} is, so the two surfaces share one shape.
 */
function gestureTargetLabel(
  target: GestureTarget,
  renderSelector: (sel: FlowSelector) => string
): string {
  return "selector" in target ? renderSelector(target.selector) : `(${target.x}, ${target.y})`;
}

/**
 * Where a swipe travels and where from: the one of `direction`/`to`/`by` it
 * carries, plus its optional `from` anchor.
 *
 * Undefined only for a step carrying no travel, which `parseFlow` rejects
 * ("swipe needs exactly one of `direction`, `to`, or `by`") and nothing else
 * builds.
 */
function swipeLabel(
  step: Extract<FlowStep, { kind: "swipe" }>,
  renderSelector: (sel: FlowSelector) => string
): string | undefined {
  let travel: string;
  if (step.direction !== undefined) travel = step.direction;
  else if (step.by !== undefined) travel = `by ${swipeByLabel(step.by)}`;
  else if (step.to !== undefined) travel = `to ${gestureTargetLabel(step.to, renderSelector)}`;
  else return undefined;
  return `${travel}${step.from ? ` from ${gestureTargetLabel(step.from, renderSelector)}` : ""}`;
}

/**
 * A `when:` guard in one surface's spelling. The platform arm reads the same
 * on every surface, so only the UI arm is parameterized.
 */
function whenLabel(cond: WhenCondition, renderUi: (cond: UiCondition) => string): string {
  if (cond.kind === "platform") return `platform ${cond.platform}`;
  if (cond.kind === "output") return outputCheckLabel(cond.check);
  return renderUi(cond);
}

/** `output user.role equals "admin"`, the same on every surface. */
function outputCheckLabel(check: OutputCheck): string {
  return `output ${escapeInline(check.path)} ${check.test} ${escapeInline(JSON.stringify(check.expected))}`;
}

/** A compact rendering of a when guard for report reasons. */
export function describeWhenCondition(cond: WhenCondition): string {
  return whenLabel(cond, (ui) => conditionLabel(ui, describeSelector));
}

/**
 * A `tool:` step's `args` is the one step body the parser does not constrain, so
 * a cyclic YAML alias in a hand-edited file reaches here as a cyclic object and
 * `JSON.stringify` throws on it. Fall back to a marker, the way `parseFlow`
 * already does for the same input class (see `badEntry` in flow-utils) — the
 * summary of a recording that is otherwise fine should not fail on one
 * unrenderable step.
 */
function renderToolArgs(args: Record<string, unknown>): string {
  try {
    return escapeInline(JSON.stringify(args));
  } catch {
    return "[cyclic args]";
  }
}

/**
 * The pre-step sleep a replay performs, when the step carries one.
 *
 * A runtime check is needed because `fromYamlStep` keeps any number and any
 * string that holds one, so a hand-edited `.nan` or quoted number survives a
 * parse. The check has to be the RUNNER's, though, not a `typeof`:
 * flow-run gates on truthiness and hands the raw value to `setTimeout`
 * (`if (step.delayMs && !(await sleepOrAbort(step.delayMs, …)))`), which coerces
 * it. A quoted `delayMs: "2000"` is not a number and sleeps two real seconds;
 * `delayMs: .nan` IS a number and sleeps none. Testing `typeof` was therefore
 * wrong in both directions — silent about a delay that happens, and claiming
 * `(after NaNms)` for one that does not.
 */
function delayLabel(step: Extract<FlowStep, { kind: "tool" }>): string {
  // The runner's own gate: a falsy `delayMs` (absent, 0, NaN) is never slept.
  if (!step.delayMs) return "";
  const ms = Number(step.delayMs);
  // `setTimeout`'s accepted window, so the label describes the wait that really
  // happens. Outside it — under 1ms, above the 2³¹−1 ceiling, or NaN from a
  // non-numeric coercion — the timer fires on the next tick, so there is no
  // delay to describe. The range test covers NaN and ±Infinity on its own.
  return ms >= 1 && ms <= 2 ** 31 - 1 ? ` (after ${ms}ms)` : "";
}

/**
 * How much of a typed string the report target quotes.
 *
 * `type` text is a whole payload rather than an expectation — a pasted form
 * body, a credential written literally into the .yaml — and this target is
 * emitted on EVERY replay: stdout, `--json`, the MCP blocks handed to the
 * agent, and the appended `<argent-home>/mcp-calls.log`, which keeps up to
 * 20 MiB. Same ceiling `parseFlow` puts on the entry it echoes
 * (`MAX_ENTRY_RENDER_CHARS`); it still shows a real field entry whole.
 *
 * The recording summary keeps the text entire.
 */
const MAX_TARGET_TEXT_CHARS = 200;

function typedTextLabel(text: string): string {
  // Cut in CODE POINTS: `text.length` counts UTF-16 units, so a cut at the cap
  // can halve a surrogate pair.
  const chars = Array.from(text);
  if (chars.length <= MAX_TARGET_TEXT_CHARS) return escapeInline(JSON.stringify(text));
  // Elide before quoting, not after: a cut through the rendered form can halve
  // an escape sequence.
  const elided = chars.length - MAX_TARGET_TEXT_CHARS;
  return `${escapeInline(JSON.stringify(chars.slice(0, MAX_TARGET_TEXT_CHARS).join("")))}…(+${elided} chars)`;
}

// ── Step definitions ──

/**
 * How one flow step kind reads to a human — the recording summary and the run
 * report's target — and whether it can fail a replay on app state, owned by the
 * kind itself, the way each tool owns its log wording in `ToolDefinition.interaction`.
 *
 * Both renderers are PROPERTY types, not method shorthand: a method's
 * parameters are checked bivariantly even under `strict`, which would let an
 * entry annotated narrower than its slot — one taking a `tap` that must carry
 * `times`, say — read a field the step need not have, with a green typecheck.
 */
interface FlowStepDefinition<S extends FlowStep> {
  /**
   * The step's summary line minus the `<n>. <key>: ` prefix
   * {@link summarizeStep} adds, in the flow file's own spellings.
   */
  summary: (step: S) => string;
  /**
   * The key the flow FILE spells this kind under, when that differs from the
   * kind — `idle` is authored as `await: { idle: true }`. The summary is read
   * before hand-editing the YAML, so its prefix names the key to look for.
   */
  summaryKind?: string;
  /**
   * What the step acts on, for the runner's `StepReport.target`. Undefined for
   * a step that addresses nothing (`echo`, `wait`, `launch`, `tool`, `idle`).
   */
  target: (step: S) => string | undefined;
  /** Whether the step can fail a replay on app state, for {@link checksNothing}. */
  role: StepRole;
}

/**
 * - `check`: fails the replay when the app or the output is not as expected.
 * - `opaque`: may check something the step kind does not show (`run:`,
 *   `script:`, `tool:`).
 * - `other`: drives the device or waits, and fails only when it cannot
 *   (`await: { idle: true }` included: it waits for stillness and says nothing
 *   about what is on screen). A `when:` block's own role; its steps have theirs.
 */
type StepRole = "check" | "opaque" | "other";

/** `tap` and `long-press` address a point the same way: a selector, else raw coordinates. */
const POINT_GESTURE_STEP: FlowStepDefinition<Extract<FlowStep, { kind: "tap" | "long-press" }>> = {
  role: "other",
  // `times` (tap) and `duration` (long-press) change what replays, so a summary
  // line that drops them misdescribes the file. A step line echoes this line
  // alone rather than the growing YAML, so it is the author's only per-step
  // view of what was appended. Neither kind carries a `delayMs` (only `tool`
  // steps do), so no delayLabel here.
  //
  // Four replay-affecting fields render on neither surface — `type.submit`,
  // `await.timeout`, `idle.timeout`, `idle.stableFor` — so a summary line alone
  // does not distinguish two steps differing only in those.
  summary: (step) => {
    const target = step.selector ? yamlSelectorLabel(step.selector) : `(${step.x}, ${step.y})`;
    // Only ×2..×10 is renderable: `times: 1` is the default and never lands in
    // the file (parseTapTimes normalizes it to absent), so rendering `×1` for a
    // stray in-memory `times: 1` would describe a file that can't exist.
    const times =
      step.kind === "tap" && step.times !== undefined && step.times > 1 ? ` ×${step.times}` : "";
    // A right-click replays as a different gesture, so it renders like `times`.
    const button = step.kind === "tap" && step.button === "right" ? " (right button)" : "";
    const keys =
      step.kind === "tap" && step.modifiers !== undefined
        ? ` holding ${step.modifiers.join("+")}`
        : "";
    const held =
      step.kind === "long-press" && step.duration !== undefined ? ` for ${step.duration}ms` : "";
    return `${target}${times}${button}${keys}${held}`;
  },
  target: (step) => {
    if (step.selector) return selectorLabel(step.selector);
    if (step.x !== undefined && step.y !== undefined) return `(${step.x}, ${step.y})`;
    return undefined;
  },
};

/** `await` and `assert` differ only in how long the runner waits, never in how they read. */
const UI_CONDITION_STEP: FlowStepDefinition<Extract<FlowStep, { kind: "await" | "assert" }>> = {
  role: "check",
  summary: (step) => yamlConditionLabel(step),
  target: (step) => conditionLabel(step, selectorLabel),
};

/**
 * Keyed by {@link FlowStep} kind: a new kind is a compile error here until it
 * says how it reads on both surfaces.
 */
const FLOW_STEP_DEFINITIONS: {
  [K in FlowStep["kind"]]: FlowStepDefinition<Extract<FlowStep, { kind: K }>>;
} = {
  "tool": {
    role: "opaque",
    summary: (step) =>
      `${escapeInline(String(step.name))} ${renderToolArgs(step.args)}${delayLabel(step)}`,
    // Carries its subject in a report field of its own (`tool`) that renderers
    // print in the target's place.
    target: () => undefined,
  },
  "echo": {
    role: "other",
    summary: (step) => escapeInline(step.message),
    // As for `tool`, but the field is `message`.
    target: () => undefined,
  },
  "launch": {
    role: "other",
    summary: (step) =>
      escapeInline(typeof step.app === "string" ? step.app : JSON.stringify(step.app)),
    // A launch's app id may be per-platform (`appIdForPlatform`), and a step
    // alone does not know the run device.
    target: () => undefined,
  },
  "run": {
    role: "opaque",
    summary: (step) => escapeInline(step.flow),
    // The as-written path (control characters escaped), so a report line shows
    // what the flow references (`run ../shared/login.yaml`), not just the attribution stem.
    target: (step) => escapeInline(step.flow),
  },
  "when": {
    role: "other",
    summary: (step) => {
      // Pluralize like flow-run's skip reason so the two surfaces agree.
      const count = step.steps.length;
      const cond = whenLabel(step.condition, yamlConditionLabel);
      return `${cond} (${count} step${count === 1 ? "" : "s"})`;
    },
    target: (step) => whenLabel(step.condition, (ui) => conditionLabel(ui, selectorLabel)),
  },
  "device": {
    role: "other",
    summary: (step) => {
      const count = step.steps.length;
      return `${step.device} (${count} step${count === 1 ? "" : "s"})`;
    },
    target: (step) => step.device,
  },
  "tap": POINT_GESTURE_STEP,
  "long-press": POINT_GESTURE_STEP,
  "swipe": {
    role: "other",
    // `momentum` and `duration` change what replays, so the summary spells them
    // as it spells tap's `times`. A report target names what the step acts on,
    // so they ride the summary alone.
    summary: (step) => {
      // Present options only, so distinct gestures don't collapse into one line.
      const options = [
        ...(step.momentum === false ? ["momentum-free"] : []),
        ...(step.duration !== undefined ? [`${step.duration}ms`] : []),
      ];
      const tail = options.length > 0 ? ` (${options.join(", ")})` : "";
      // The summary runs over parsed steps only, where a travel spelling is
      // always present (see swipeLabel).
      return `${swipeLabel(step, yamlSelectorLabel)!}${tail}`;
    },
    target: (step) => swipeLabel(step, selectorLabel),
  },
  "type": {
    role: "other",
    // `clear` changes what the field holds after replay, so the summary spells
    // it the way swipe spells `momentum`.
    summary: (step) =>
      `${yamlSelectorLabel(step.into)} ← ${escapeInline(JSON.stringify(step.text))}` +
      (step.clear === true ? " (clear first)" : ""),
    // The typed text rides along, the way an await/assert target carries its
    // expectation: two steps into the same field with different text would
    // otherwise render identical targets.
    target: (step) => `into ${selectorLabel(step.into)} ← ${typedTextLabel(step.text)}`,
  },
  "await": UI_CONDITION_STEP,
  "assert": UI_CONDITION_STEP,
  "idle": {
    role: "other",
    summaryKind: "await",
    summary: () => "screen idle",
    // The report already prints the kind, and this step addresses nothing
    // beyond the screen itself: a target would render as "idle screen idle".
    target: () => undefined,
  },
  "wait": {
    role: "other",
    summary: (step) => `${step.ms}ms`,
    target: () => undefined,
  },
  "scroll-to": {
    role: "other",
    summary: (step) =>
      `${yamlSelectorLabel(step.target)} (${step.direction})` +
      (step.within ? ` within ${yamlSelectorLabel(step.within)}` : "") +
      (step.from ? ` from ${gestureTargetLabel(step.from, yamlSelectorLabel)}` : ""),
    target: (step) => {
      const dir = step.direction !== "down" ? ` (${step.direction})` : "";
      // Named the way flow-actions spells it in its own failure reason ("scroll
      // container …"), NOT as ` within (…)`: that is how `selectorLabel` renders
      // a selector's own scope, so the two would read alike while meaning
      // different things — this one anchors the gesture, that one narrows which
      // element matches. A step carrying both renders both.
      const container = step.within ? ` in scroll container (${selectorLabel(step.within)})` : "";
      const from = step.from ? ` from ${gestureTargetLabel(step.from, selectorLabel)}` : "";
      return `${selectorLabel(step.target)}${dir}${container}${from}`;
    },
  },
  "pinch": {
    role: "other",
    summary: (step) =>
      `scale ${step.scale}${step.selector ? ` on ${yamlSelectorLabel(step.selector)}` : ""}`,
    target: (step) => {
      const scale = `scale ${step.scale}`;
      return step.selector ? `${selectorLabel(step.selector)} (${scale})` : scale;
    },
  },
  "rotate": {
    role: "other",
    summary: (step) =>
      `by ${step.by}°${step.selector ? ` on ${yamlSelectorLabel(step.selector)}` : ""}`,
    target: (step) => {
      const by = `by ${step.by}°`;
      return step.selector ? `${selectorLabel(step.selector)} (${by})` : by;
    },
  },
  "fold": {
    role: "other",
    summary: foldLabel,
    target: foldLabel,
  },
  "system-settings": {
    role: "other",
    summary: systemSettingsLabel,
    target: systemSettingsLabel,
  },
  "script": {
    role: "opaque",
    // `path` is the as-written, flow-relative spelling (parseScriptPath rejects
    // absolute and drive-relative forms), so both surfaces name the file the
    // author would open. `timeout` rides the summary alone: it changes what
    // replays, the way tap's `times` does, while a report target names only
    // what the step acts on.
    summary: (step) =>
      `${escapeInline(step.path)}${step.timeout !== undefined ? ` (timeout ${step.timeout}ms)` : ""}`,
    target: (step) => escapeInline(step.path),
  },
  "output-check": {
    role: "check",
    summaryKind: "assert",
    summary: (step) => outputCheckLabel(step.check),
    target: (step) => outputCheckLabel(step.check),
  },
  "snapshot": {
    role: "check",
    // `name` interpolates raw on both surfaces. It becomes a baseline filename,
    // so `parseFlow` gates it on FLOW_NAME_PATTERN (letters, digits, `_`, `-`)
    // — and that parse is the only thing that builds a snapshot step, so no
    // quote, backslash or newline reaches here to escape.
    summary: (step) =>
      step.name +
      (step.cropOn ? ` cropOn ${yamlSelectorLabel(step.cropOn)}` : "") +
      (step.maxMismatch !== undefined ? ` maxMismatch ${step.maxMismatch}` : ""),
    target: (step) =>
      step.cropOn ? `"${step.name}" cropOn ${selectorLabel(step.cropOn)}` : `"${step.name}"`,
  },
};

/**
 * The definition for a step. A lookup through `step.kind` does not narrow the
 * step and its entry together, so the cast re-stating what the key already
 * guarantees lives here — once, rather than at every call site.
 */
function definitionOf(step: FlowStep): FlowStepDefinition<FlowStep> {
  return FLOW_STEP_DEFINITIONS[step.kind] as FlowStepDefinition<FlowStep>;
}

/** Display-only "what this step acts on" for the runner's `StepReport.target`. */
export function stepTarget(step: FlowStep): string | undefined {
  return definitionOf(step).target(step);
}

/**
 * One recorded step, rendered the way the flow FILE spells it. Shared with the
 * recorder, which echoes just the line it appended instead of the whole growing
 * file. `n` is its number, or its path in `when:` blocks, such as `4.2`.
 */
export function summarizeStep(step: FlowStep, n: number | string): string {
  const def = definitionOf(step);
  return `${n}. ${def.summaryKind ?? step.kind}: ${def.summary(step)}`;
}

/** One human-readable line per recorded step, in the flow file's own spellings. */
export function summarizeSteps(flow: FlowFile): string[] {
  return flow.steps.map((step, i) => summarizeStep(step, i + 1));
}

/** {@link summarizeStep} for the `n`th step of a `shutdown:` list. */
export function summarizeShutdownStep(step: FlowStep, n: number | string): string {
  return `shutdown ${summarizeStep(step, n)}`;
}

/**
 * Whether no step of the file, `shutdown:` and `when:` blocks included, checks
 * or may check anything: a `shutdown:` check fails the run too, and a `run:`,
 * `script:`, or `tool:` step may check what its kind does not show.
 */
export function checksNothing(flow: FlowFile): boolean {
  return !mayFail(flow.steps) && !mayFail(flow.shutdown ?? []);
}

function mayFail(steps: readonly FlowStep[]): boolean {
  return steps.some((step) => {
    const inner = blockSteps(step);
    return inner ? mayFail(inner) : definitionOf(step).role !== "other";
  });
}
