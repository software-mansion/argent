/**
 * `argent model report`: one HTML page with every bug that the model found, how
 * the model gets there, and how the app did the same. The report file of the
 * model (`report.mjs`) has the words. Everything else is checked here again:
 * a bug counts as confirmed only if its recording breaks the rule and the
 * recording of its control keeps it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { buildChart, drawChart, modelGraph, type Chart, type ChartView } from "./model-chart.js";
import { findMapping, loadMapping, type Mapping, type Recording } from "./model-replay.js";
import { ModelError, readTrace, type ModelTrace } from "./model-tlc.js";
import { readRecording, validateRecording } from "./model-validate.js";

/** What the report file says about one bug. */
interface BugText extends Partial<ChartView> {
  /** The ID of the rule in rules.md. */
  rule: string;
  /** The sequence: traces/<name>.json, Replay-<name>.cfg, and evidence/<name>/. */
  name: string;
  control?: string;
  /** What goes wrong, in one sentence. */
  title: string;
  cause: string;
  code?: string[];
  /** How the replay shows the bug, when the last picture can't. */
  proof?: string;
  forced?: string;
  likelihood?: string;
}

interface ReportFile extends ChartView {
  title: string;
  bugs: BugText[];
}

export interface Rule {
  id: string;
  sentence: string;
  source: string;
  name: string;
  result: string;
}

export interface RulesFile {
  rules: Rule[];
  leftOut: string[];
  commit: string | null;
}

export interface TimelineStep {
  number: number;
  text: string;
  /** Whether the replay did it, or it happened by itself. */
  gesture: boolean;
  seconds: number | null;
  /** The app after the step, as a data URL. Null when nothing new shows. */
  picture: string | null;
}

export interface Bug extends BugText {
  ruleText: Rule;
  verdict: { confirmed: boolean; reason: string };
  /** The chart as SVG. */
  drawing: string;
  chart: Chart;
  steps: TimelineStep[];
  controlSteps: TimelineStep[];
  /** What was read after each step: the model's value and the app's. */
  readings: Recording["steps"];
}

export interface ReportData {
  title: string;
  rules: RulesFile;
  bugs: Bug[];
}

/** Reads the parts of rules.md that the report shows. */
export function readRules(text: string): RulesFile {
  const rules = [...text.matchAll(/^### (R\d+): (.+)\n([\s\S]*?)(?=^#|$(?![\s\S]))/gm)].map(
    ([, id, sentence, body]): Rule => {
      const field = (name: string) =>
        new RegExp(`^- ${name}: (.+)$`, "m").exec(body!)?.[1]?.trim() ?? "";
      return {
        id: id!,
        sentence: sentence!.trim(),
        source: field("Source"),
        name: field("In the model").replace(/`/g, ""),
        result: field("Result"),
      };
    }
  );
  const leftOut = /^## Left out\n([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(text)?.[1] ?? "";
  return {
    rules,
    leftOut: [...leftOut.matchAll(/^- (.+)$/gm)].map(([, item]) => item!),
    commit: /^Commit: `?([^`\n]+)`?/m.exec(text)?.[1] ?? null,
  };
}

async function loadReportFile(file: string): Promise<ReportFile> {
  if (!fs.existsSync(file)) {
    throw new ModelError(
      `${file} does not exist. It has the words of the report. The argent-model-check skill describes it.`
    );
  }
  let report: Partial<ReportFile> | undefined;
  try {
    report = ((await import(pathToFileURL(file).href)) as { default?: Partial<ReportFile> })
      .default;
  } catch (err) {
    throw new ModelError(`Could not load ${file}: ${err instanceof Error ? err.message : err}`);
  }
  const missing = (["title", "state", "step", "bugs"] as const).filter((key) => !report?.[key]);
  if (missing.length > 0) {
    throw new ModelError(`The default export of ${file} has no ${missing.join(", ")}.`);
  }
  for (const [index, bug] of report!.bugs!.entries()) {
    const absent = (["rule", "name", "title", "cause"] as const).filter((key) => !bug[key]);
    if (absent.length > 0) {
      throw new ModelError(`Bug ${index + 1} in ${file} has no ${absent.join(", ")}.`);
    }
  }
  return report as ReportFile;
}

/** The trace spec in the model's folder, or null when it has none. */
function findTraceSpec(dir: string): string | null {
  const found = fs.readdirSync(dir).filter((file) => file.endsWith("Trace.tla"));
  if (found.length > 1)
    throw new ModelError(`${dir} has ${found.length} files ending in Trace.tla.`);
  return found[0] ? path.join(dir, found[0]) : null;
}

/**
 * The picture of a step, or null when it looks the same as the one before it.
 * When a step waited for several values, the picture of one that it changed says
 * the most.
 */
function pictureOf(
  dir: string,
  number: number,
  changed: string[],
  seen: { last?: string }
): string | null {
  const names = fs
    .readdirSync(dir)
    .filter((name) => new RegExp(`^step-${number}(-.*)?\\.png$`).test(name))
    .sort(
      (a, b) => fs.statSync(path.join(dir, a)).mtimeMs - fs.statSync(path.join(dir, b)).mtimeMs
    );
  const name =
    names.find((each) =>
      changed.some((variable) => each.startsWith(`step-${number}-${variable}-`))
    ) ?? names.at(-1);
  if (!name) return null;
  const data = fs.readFileSync(path.join(dir, name));
  const hash = createHash("sha256").update(data).digest("hex");
  if (hash === seen.last) return null;
  seen.last = hash;
  return `data:image/png;base64,${data.toString("base64")}`;
}

function timeline(
  trace: ModelTrace,
  view: ChartView,
  mapping: Mapping | null,
  evidence: { dir: string; recording: Recording } | null
): TimelineStep[] {
  const seen = {};
  return trace.steps.map(({ action, before, after }, index) => ({
    number: index + 1,
    text: view.step(action, before, after) ?? action,
    gesture: mapping?.actions[action]?.event !== undefined,
    seconds: evidence?.recording.steps[index]?.seconds ?? null,
    picture: evidence
      ? pictureOf(
          evidence.dir,
          index + 1,
          Object.keys(after).filter((name) => String(before[name]) !== String(after[name])),
          seen
        )
      : null,
  }));
}

/** Checks every bug again and collects what the page shows. */
export async function collectReport(
  dir: string,
  scratch: string,
  progress: (line: string) => void
): Promise<ReportData> {
  const file = (...names: string[]) => path.join(dir, ...names);
  const need = (...names: string[]) => {
    if (!fs.existsSync(file(...names))) throw new ModelError(`${file(...names)} does not exist.`);
    return file(...names);
  };
  const text = await loadReportFile(file("report.mjs"));
  const rules = readRules(fs.readFileSync(need("rules.md"), "utf8"));
  const spec = findTraceSpec(dir);
  const mapping = fs.readdirSync(dir).some((name) => name.endsWith(".argent.mjs"))
    ? await loadMapping(findMapping(dir))
    : null;

  /** The recording of a sequence and whether the rule holds in it. */
  const check = async (name: string, rule: string) => {
    const evidenceDir = file("evidence", name);
    const recordingFile = path.join(evidenceDir, "recording.json");
    if (!spec || !fs.existsSync(recordingFile)) return null;
    const outDir = path.join(scratch, name);
    fs.mkdirSync(outDir, { recursive: true });
    const result = await validateRecording({
      spec,
      recording: readRecording(recordingFile),
      outDir,
      rule,
    });
    const recording = JSON.parse(fs.readFileSync(recordingFile, "utf8")) as Recording;
    return { dir: evidenceDir, recording, result };
  };

  const bugs: Bug[] = [];
  for (const [index, bug] of text.bugs.entries()) {
    const ruleText = rules.rules.find(({ id }) => id === bug.rule);
    if (!ruleText?.name) {
      throw new ModelError(`rules.md has no rule ${bug.rule} with its name in the model.`);
    }
    progress(`${bug.rule}: ${bug.name}`);
    const view: ChartView = { state: bug.state ?? text.state, step: bug.step ?? text.step };
    const trace = readTrace(need("traces", `${bug.name}.json`));
    const control = bug.control ? readTrace(need("traces", `${bug.control}.json`)) : null;
    const graphDir = path.join(scratch, `chart-${index}`);
    fs.mkdirSync(graphDir);
    const graph = await modelGraph({
      module: need("Replay.tla"),
      config: need(`Replay-${bug.name}.cfg`),
      rule: ruleText.name,
      variables: Object.keys(trace.start),
      scratch: graphDir,
    });
    const chart = buildChart(graph, view, trace, control);

    const evidence = await check(bug.name, ruleText.name);
    const controlEvidence = bug.control ? await check(bug.control, ruleText.name) : null;
    const { result } = evidence ?? {};
    const reason = !evidence
      ? "It was not replayed in the app."
      : !result!.accepted
        ? "The model can't explain what the app did, so the model is wrong somewhere."
        : result!.rule?.holds !== false
          ? "The recording doesn't show that the app broke the rule."
          : !controlEvidence
            ? "There is no recording of a control, in which the rule holds."
            : controlEvidence.result.rule?.holds !== true
              ? "The rule doesn't hold in the recording of the control either."
              : "";
    bugs.push({
      ...bug,
      ruleText,
      verdict: { confirmed: reason === "", reason },
      drawing: drawChart(chart, `chart-${index}`, `How the model breaks ${bug.rule}: ${bug.title}`),
      chart,
      steps: timeline(trace, view, mapping, evidence),
      controlSteps: control ? timeline(control, view, mapping, controlEvidence) : [],
      readings: evidence?.recording.steps ?? [],
    });
  }
  return { title: text.title, rules, bugs };
}
