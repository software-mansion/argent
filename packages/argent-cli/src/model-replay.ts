/**
 * `argent model replay`: turns a sequence from the model into an E2E test, and
 * the report of that test into a recording of what the app did.
 *
 * The test leaves `echo` markers in the report. They say which part of the test
 * runs, what the replay did, and what it saw, so the recording holds what the
 * app showed and not only whether a check passed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { FlowReport, StepReport } from "./e2e.js";
import { ModelError, type ModelState, type ModelTrace } from "./model-tlc.js";

/** One line of E2E test YAML, or steps that run only if a condition holds. */
type MappingStep = string | { when: string; steps: MappingStep[] };

/** Looks for one value of a variable: `await` waits for it, `when` looks once. */
interface Probe {
  when?: string;
  await?: string;
  timeout?: number;
}

interface Observed {
  default?: string;
  prepare?: MappingStep[] | ((context: { last: boolean }) => MappingStep[]);
  probes: Record<string, Probe>;
}

interface MappedAction {
  event?: (before: ModelState, after: ModelState) => Gesture;
  steps: (before: ModelState, after: ModelState) => MappingStep[];
}

/** How to do the model's actions in the app and how to read its variables. */
export interface Mapping {
  reset?: MappingStep[];
  setup: MappingStep[];
  start?: (state: ModelState) => ModelState;
  actions: Record<string, MappedAction>;
  observe: Record<string, Observed>;
  shutdown?: MappingStep[];
}

interface Gesture {
  do: string;
  value?: string;
}
interface Reading {
  see: string;
  value: string;
}
export type RecordedEvent = Gesture | Reading;

/** Where a replay ended before its last step. */
interface Stop {
  /** `prediction`: it waited for the value that the model predicts, and the app did not show it. */
  in: "reset" | "setup" | "action" | "prediction";
  /** The number of the model's action, counted from 1. */
  action?: number;
  waitedFor?: Reading;
  step: string;
  reason: string;
}

export interface Recording {
  device: string;
  /** The state that the setup brings the app to. */
  start: ModelState;
  /** Set when the replay ended early. The recording holds what came before. */
  stopped: Stop | null;
  /** What the replay did and saw, in order. `argent model validate` reads these. */
  events: RecordedEvent[];
  /** Each action of the sequence, with what the model predicts and what the app showed. */
  steps: {
    action: string;
    predicted: Record<string, string>;
    /** Null for a variable that was not read. */
    shown: Record<string, string | null>;
    /** When the result of the step was seen, in seconds after the first step started. */
    seconds: number | null;
  }[];
}

const DEFAULT_AWAIT_MS = 20_000;

/** The mapping in the model's folder: the only file there that ends in .argent.mjs. */
export function findMapping(modelDir: string): string {
  const found = fs.readdirSync(modelDir).filter((file) => file.endsWith(".argent.mjs"));
  if (found.length === 1) return path.join(modelDir, found[0]!);
  throw new ModelError(
    `${modelDir} has ${found.length === 0 ? "no file" : `${found.length} files`} ending in .argent.mjs. ` +
      "Name the mapping with --mapping <file>."
  );
}

export async function loadMapping(file: string): Promise<Mapping> {
  let loaded: { default?: Partial<Mapping> };
  try {
    loaded = (await import(pathToFileURL(file).href)) as typeof loaded;
  } catch (err) {
    throw new ModelError(`Could not load ${file}: ${err instanceof Error ? err.message : err}`);
  }
  const mapping = loaded.default;
  const missing = (["setup", "actions", "observe"] as const).filter((key) => !mapping?.[key]);
  if (missing.length > 0) {
    throw new ModelError(`The default export of ${file} has no ${missing.join(", ")}.`);
  }
  return mapping as Mapping;
}

/** A step as YAML lines. */
function toYaml(step: MappingStep, indent = "  "): string[] {
  if (typeof step === "string") return [`${indent}- ${step}`];
  return [
    `${indent}- when: { ${step.when} }`,
    `${indent}  steps:`,
    ...step.steps.flatMap((inner) => toYaml(inner, `${indent}    `)),
  ];
}

const MARK = "argent-model";
const mark = (kind: string, data: unknown): string =>
  `echo: ${JSON.stringify(`${MARK} ${kind} ${JSON.stringify(data)}`)}`;

/** The steps that save a picture of the screen. */
const picture = (name: string): string[] => [
  mark("picture", { name }),
  "{ tool: screenshot, args: { scale: 0.35 } }",
];

function readMark(step: StepReport): { kind: string; data: any } | undefined {
  if (step.kind !== "echo" || step.status !== "pass") return undefined;
  const found = /^argent-model (\w+) (.*)$/s.exec(step.message ?? "");
  return found ? { kind: found[1]!, data: JSON.parse(found[2]!) } : undefined;
}

/** The E2E test that replays a sequence, as YAML. */
export function buildReplayTest(trace: ModelTrace, mapping: Mapping, source: string): string {
  const steps: MappingStep[] = [
    mark("part", { in: "reset" }),
    ...(mapping.reset ?? []),
    mark("part", { in: "setup" }),
    ...mapping.setup,
  ];
  for (const [index, { action, before, after }] of trace.steps.entries()) {
    const number = index + 1;
    const mapped = Object.hasOwn(mapping.actions, action) ? mapping.actions[action] : undefined;
    if (!mapped) throw new ModelError(`The mapping has no entry in \`actions\` for "${action}".`);
    steps.push(mark("part", { in: "action", action: number, name: action }));
    steps.push(...mapped.steps(before, after));
    if (mapped.event) steps.push(mark("did", mapped.event(before, after)));
    // A step that waits for something gets its picture then.
    const waits = Object.entries(mapping.observe).some(
      ([variable, { probes }]) =>
        Object.hasOwn(probes, String(after[variable])) && probes[String(after[variable])]?.await
    );
    if (!waits) steps.push(...picture(`step-${number}.png`));

    for (const [variable, { prepare = [], probes }] of Object.entries(mapping.observe)) {
      const saw = (value: string) => mark("saw", { action: number, see: variable, value });
      // Wait only for what the model predicts. Anything else is looked at once.
      const predicted = String(after[variable]);
      const awaited = Object.hasOwn(probes, predicted) ? probes[predicted] : undefined;
      if (awaited?.await) {
        steps.push(
          mark("wait", { action: number, see: variable, value: predicted }),
          `await: { ${awaited.await}, timeout: ${awaited.timeout ?? DEFAULT_AWAIT_MS} }`,
          saw(predicted),
          // It can show for only a moment, so keep a picture of it.
          ...picture(`step-${number}-${variable}-${predicted.replace(/[^\w-]+/g, "_")}.png`)
        );
      }
      const last = number === trace.steps.length;
      steps.push(...(typeof prepare === "function" ? prepare({ last }) : prepare));
      for (const [value, probe] of Object.entries(probes)) {
        if (value === predicted && awaited?.await) continue;
        const condition = probe.when ?? probe.await;
        if (!condition) {
          throw new ModelError(
            `The probe for ${variable} = ${value} has no \`when\` or \`await\`.`
          );
        }
        steps.push({ when: condition, steps: [saw(value)] });
      }
    }
  }
  return [
    `# Generated by \`argent model replay\` from ${source}. Don't edit it by hand.`,
    `# Sequence: ${trace.steps.map((step) => step.action).join(", ")}.`,
    "# It waits for what the model predicts, so it passes while the bug exists.",
    "version: 3",
    "steps:",
    ...steps.flatMap((step) => toYaml(step)),
    ...(mapping.shutdown?.length
      ? ["shutdown:", ...mapping.shutdown.flatMap((step) => toYaml(step))]
      : []),
    "",
  ].join("\n");
}

/** A line to show while the test runs, for the markers that start a part of it. */
export function progressLine(step: StepReport): string | undefined {
  const found = readMark(step);
  if (found?.kind !== "part") return undefined;
  const { in: part, action, name } = found.data as { in: string; action?: number; name?: string };
  return part === "action" ? `  ${action}. ${name}` : `  ${part}`;
}

/** The screenshots of a run: the file name for each and the screenshot tool's result. */
export function screenshots(report: FlowReport): { name: string; result: unknown }[] {
  const found: { name: string; result: unknown }[] = [];
  let name: string | undefined;
  for (const step of report.steps) {
    const marked = readMark(step);
    if (marked?.kind === "picture") name = (marked.data as { name: string }).name;
    else if (name && step.tool === "screenshot") {
      if (step.status === "pass") found.push({ name, result: step.result });
      name = undefined;
    }
  }
  return found;
}

/** What the app did, from the report of the test that {@link buildReplayTest} wrote. */
export function buildRecording(report: FlowReport, trace: ModelTrace, mapping: Mapping): Recording {
  const events: RecordedEvent[] = [];
  const shown = new Map<string, string>();
  let part: { in: "reset" | "setup" | "action"; action?: number } = { in: "reset" };
  let waiting: { action: number; see: string; value: string } | undefined;
  let stopped: Stop | null = null;
  // When each action started, and when each value was seen after it.
  const started = new Map<number, number>();
  const seen = new Map<string, number>();

  for (const step of report.steps) {
    // Cleanup runs after the sequence, so it can't change what was recorded.
    if (step.shutdown) continue;
    const marked = readMark(step);
    if (marked) {
      if (marked.kind === "part") {
        part = marked.data;
        if (part.action && step.startedAt) started.set(part.action, step.startedAt);
      }
      if (marked.kind === "did") events.push(marked.data as Gesture);
      if (marked.kind === "saw") {
        const { action, see, value } = marked.data as { action: number } & Reading;
        const other = shown.get(`${action} ${see}`);
        if (other !== undefined && other !== value) {
          // The recording can't say which one the app showed.
          stopped = {
            in: "action",
            action,
            step: `reading ${see}`,
            reason:
              `it matched both ${other} and ${value}. Each probe must match only its own value. If the ` +
              "screen was still changing, wait for it with `await: { idle: true }` in `prepare`.",
          };
          break;
        }
        shown.set(`${action} ${see}`, value);
        events.push({ see, value });
        if (step.startedAt) seen.set(`${action} ${see}`, step.startedAt);
      }
      waiting = marked.kind === "wait" ? marked.data : undefined;
      continue;
    }
    if (!stopped && (step.status === "fail" || step.status === "error")) {
      // An error means that the step could not look, not that the app differed.
      const unseen = step.status === "fail" ? waiting : undefined;
      stopped = {
        in: unseen ? "prediction" : part.in,
        ...(part.action !== undefined ? { action: part.action } : {}),
        ...(unseen ? { waitedFor: { see: unseen.see, value: unseen.value } } : {}),
        step: [step.tool ?? step.kind, step.target].filter(Boolean).join(" "),
        reason: step.reason ?? step.status,
      };
    }
  }

  return {
    device: report.device,
    start: mapping.start ? mapping.start(trace.start) : trace.start,
    stopped,
    events,
    steps: trace.steps.map(({ action, before, after }, index) => {
      const entries = Object.entries(mapping.observe);
      const from = started.get(1);
      // What the step changed shows when it was done. Other values can be read earlier.
      const changed = entries
        .filter(([name]) => String(before[name]) !== String(after[name]))
        .map(([name]) => seen.get(`${index + 1} ${name}`))
        .filter((time) => time !== undefined);
      const at = changed.length > 0 ? Math.min(...changed) : started.get(index + 1);
      return {
        action,
        predicted: Object.fromEntries(entries.map(([name]) => [name, String(after[name])])),
        shown: Object.fromEntries(
          entries.map(([name, { default: fallback }]) => [
            name,
            shown.get(`${index + 1} ${name}`) ?? fallback ?? null,
          ])
        ),
        seconds: from && at ? Math.round((at - from) / 1000) : null,
      };
    }),
  };
}

/** Whether the app did something other than what the model predicts. */
export function differsFromModel(recording: Recording): boolean {
  if (recording.stopped) return recording.stopped.in === "prediction";
  return recording.steps.some(({ predicted, shown }) =>
    Object.keys(predicted).some((name) => shown[name] !== null && shown[name] !== predicted[name])
  );
}

/** The recording as text for the terminal. */
export function describeRecording(recording: Recording): string {
  const { stopped } = recording;
  const lines: string[] = [];
  for (const [index, { action, predicted, shown }] of recording.steps.entries()) {
    // A step that the replay never reached has nothing to report.
    if (stopped && (stopped.action ?? 0) <= index) break;
    const read = Object.entries(shown).map(([name, value]) => {
      if (value === null) return `${name} not read`;
      return value === predicted[name]
        ? `${name} = ${value}`
        : `${name} = ${value} (the model predicts ${predicted[name]})`;
    });
    lines.push(`  ${index + 1}. ${action}: ${read.join(", ")}`);
  }
  if (!stopped) {
    lines.push(
      differsFromModel(recording)
        ? "The app did not follow the model."
        : "The app did what the model predicts, wherever it was read."
    );
    const unread = Object.entries(recording.steps.at(-1)?.shown ?? {})
      .filter(([, value]) => value === null)
      .map(([name]) => name);
    if (unread.length > 0) {
      lines.push(
        `Warning: ${unread.join(", ")} was not read after the last action, so this recording can't ` +
          "confirm a rule about it. Check that a probe matches."
      );
    }
  } else if (stopped.waitedFor) {
    lines.push(
      `The app did not follow the model. After action ${stopped.action}, the model predicts ` +
        `${stopped.waitedFor.see} = ${stopped.waitedFor.value}, and the app did not show it: ${stopped.reason}`
    );
  } else {
    const where = stopped.in === "action" ? `action ${stopped.action}` : `the ${stopped.in}`;
    lines.push(
      `The replay stopped in ${where}, at \`${stopped.step}\`: ${stopped.reason}`,
      "This says nothing about the rule. Fix it and replay again."
    );
  }
  return lines.join("\n");
}
