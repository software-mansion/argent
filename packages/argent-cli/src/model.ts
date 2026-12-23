/**
 * `argent model <subcommand>`: checks a TLA+ model of an app flow and compares
 * it with the app.
 *
 * `check` runs the TLA+ checker, TLC. `replay` does a sequence that TLC found
 * in the app and records what the app did. `validate` says whether the model
 * allows that, and whether the app broke a rule. The `argent-model-check` skill
 * describes the files that the commands read.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isFeatureEnabled } from "@argent/configuration-core";
import {
  createToolsClient,
  materializeArtifacts,
  type ToolsServerPaths,
} from "@argent/tools-client";
import { parseCommandArgs, UsageError, type OptionSpecs } from "./command-args.js";
import { exitAfterFlush, type FlowReport, type StepReport } from "./e2e.js";
import {
  buildRecording,
  buildReplayTest,
  describeRecording,
  differsFromModel,
  findMapping,
  loadMapping,
  progressLine,
  screenshots,
} from "./model-replay.js";
import {
  actionsThatNeverHappened,
  describeChanges,
  describeState,
  ModelError,
  readTrace,
  runTlc,
  tlcProblem,
} from "./model-tlc.js";
import { reportPage } from "./model-report-page.js";
import { collectReport } from "./model-report.js";
import { describeValidation, readRecording, validateRecording } from "./model-validate.js";

const FLAG = "model-checking";

export interface ModelCommandOptions {
  paths: ToolsServerPaths;
}

const CHECK_OPTIONS = {
  "config": { kind: "value" },
  "save-trace": { kind: "value" },
} as const satisfies OptionSpecs;

const REPLAY_OPTIONS = {
  "device": { kind: "value" },
  "mapping": { kind: "value" },
  "no-run": { kind: "boolean" },
} as const satisfies OptionSpecs;

const VALIDATE_OPTIONS = {
  rule: { kind: "value" },
} as const satisfies OptionSpecs;

const REPORT_OPTIONS = {
  output: { kind: "value" },
} as const satisfies OptionSpecs;

function printHelp(): void {
  console.log(`Usage: argent model <subcommand> [options]

Check a TLA+ model of an app flow, and compare it with the app. Experimental:
run \`argent enable ${FLAG}\` first. Needs Java 11 or later. The first run
downloads TLC, the TLA+ checker, into the Argent home.

Subcommands:
  check <Model.tla> [--config <file.cfg>] [--save-trace <file.json>]
      Check the rules that the .cfg file names. Without --config, that is the
      .cfg file with the name of the model.
        --save-trace   Save the sequence that breaks a rule, for \`replay\`
      Exits with 0 if the rules hold and 1 if one breaks.

  replay <trace.json> [--device <id>] [--mapping <file>] [--no-run]
      Do a saved sequence in the app and record what the app did. The trace is
      in a folder inside the model's folder, such as traces/. The mapping is
      the model's .argent.mjs file: how to do each action and read each value.
        --no-run       Only write the E2E test
      Exits with 0 if the app did what the model predicts, and 1 if it differed.

  validate <Trace.tla> <recording.json> [--rule <Name>]
      Check whether the model can do what the app did.
        --rule         Then check whether the app broke this rule
      Exits with 0 if the model can, and without breaking the rule. 1: the
      model can't. 3: only by breaking the rule, so the app broke it.

  report [<folder>] [--output <file.html>]
      Write one page with every bug, how the model gets there, and what the app
      did. The folder is the model's, by default the current one. It needs a
      report.mjs file with the words, and evidence/<name>/ with the files of
      each replay. The recordings are validated again.
      Exits with 0 if every bug is confirmed and 1 if one isn't.

Every subcommand exits with 2 if it could not do its work. \`replay\` and
\`validate\` write their files into out/<name>/ in the model's folder.

Example:
  argent model check Sync.tla --config NothingIsLost.cfg --save-trace traces/lost.json
  argent model replay traces/lost.json --device <udid>
  argent model validate SyncTrace.tla out/lost/recording.json --rule NothingIsLost`);
}

export async function model(argv: string[], options: ModelCommandOptions): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || argv.includes("--help") || argv.includes("-h")) return printHelp();
  if (!isFeatureEnabled(FLAG)) {
    console.error(
      `argent model is behind a feature flag. Enable it first:\n\n  argent enable ${FLAG}\n`
    );
    return exitAfterFlush(2);
  }
  try {
    switch (sub) {
      case "check":
        return await exitAfterFlush(await check(rest));
      case "replay":
        return await exitAfterFlush(await replay(rest, options));
      case "validate":
        return await exitAfterFlush(await validate(rest));
      case "report":
        return await exitAfterFlush(await report(rest));
      default:
        throw new UsageError(`Unknown subcommand "${sub}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`Error: ${err.message}. Run \`argent model --help\`.`);
    } else if (err instanceof ModelError) {
      console.error(err.message);
    } else {
      throw err;
    }
    return exitAfterFlush(2);
  }
}

/** The files a subcommand takes, as absolute paths. Each has to exist. */
function requireFiles(positionals: string[], names: string[]): string[] {
  if (positionals.length !== names.length) {
    throw new UsageError(`Expected ${names.map((name) => `<${name}>`).join(" ")}`);
  }
  return positionals.map((file) => {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new ModelError(`${file} is not a file.`);
    }
    return path.resolve(file);
  });
}

function shown(file: string): string {
  const relative = path.relative(process.cwd(), file);
  return relative.startsWith("..") ? file : relative;
}

/** The folder for everything that these commands write, which git ignores. */
function outputRoot(modelDir: string): string {
  const root = path.join(modelDir, "out");
  fs.mkdirSync(root, { recursive: true });
  const ignore = path.join(root, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  return root;
}

/** An empty folder for the files of one run. */
function outputFolder(modelDir: string, ...names: string[]): string {
  const dir = path.join(outputRoot(modelDir), ...names);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The name of a run, from a file name. It becomes a folder. */
function runName(name: string): string {
  if (!/^\w[\w.-]*$/.test(name)) {
    throw new ModelError(
      `"${name}" can't name a folder. Use letters, digits, "_", "-", and "." in the file name.`
    );
  }
  return name;
}

async function check(argv: string[]): Promise<number> {
  const { positionals, options } = parseCommandArgs(argv, CHECK_OPTIONS);
  const [module] = requireFiles(positionals, ["Model.tla"]) as [string];
  const config = (options.config as string | undefined) ?? module.replace(/\.tla$/, ".cfg");
  const [settings] = requireFiles([config], ["file.cfg"]) as [string];
  const saveTo = options["save-trace"] as string | undefined;

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "argent-model-"));
  try {
    const trace = path.join(scratch, "trace.json");
    const result = await runTlc({ module, config: settings, trace, coverage: true });
    if (result.outcome === "failed") {
      throw new ModelError(`TLC could not check the model:\n${tlcProblem(result.output)}`);
    }
    if (result.outcome === "holds") {
      const states = /(\d+) distinct states found/.exec(result.output)?.[1];
      console.log(`Every rule in ${shown(settings)} holds, in all ${states} states of the model.`);
      const never = actionsThatNeverHappened(result.output);
      if (never.length > 0) {
        console.log(
          `Warning: ${never.join(", ")} never happened, so the rules were checked without ${never.length === 1 ? "it" : "them"}.`
        );
      }
      if (saveTo) console.log(`Nothing breaks, so ${saveTo} was not written.`);
      return 0;
    }
    const { start, steps } = readTrace(trace);
    // "Invariant X is violated.", "Deadlock reached.", and so on.
    const broken = /^Error: (.*?)( by the initial state)?[.:]?$/m.exec(result.output)?.[1];
    console.log(
      steps.length === 0
        ? `${broken}. It already breaks in a start state:`
        : `${broken}. ${result.shortest ? "The shortest" : "A"} sequence that shows it:`
    );
    console.log(`  start: ${describeState(start)}`);
    for (const [index, { action, parameters, before, after }] of steps.entries()) {
      const given = Object.keys(parameters).length > 0 ? `(${describeState(parameters)})` : "";
      console.log(`  ${index + 1}. ${action}${given}: ${describeChanges(before, after)}`);
    }
    if (saveTo) {
      fs.mkdirSync(path.dirname(path.resolve(saveTo)), { recursive: true });
      fs.copyFileSync(trace, saveTo);
      console.log(`Saved the sequence to ${saveTo}`);
    }
    return 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function replay(argv: string[], { paths }: ModelCommandOptions): Promise<number> {
  const { positionals, options } = parseCommandArgs(argv, REPLAY_OPTIONS);
  const [traceFile] = requireFiles(positionals, ["trace.json"]) as [string];
  const trace = readTrace(traceFile);
  if (trace.steps.length === 0) throw new ModelError(`${shown(traceFile)} has no steps to replay.`);

  const given = options.mapping as string | undefined;
  const mappingFile = given
    ? requireFiles([given], ["mapping"])[0]!
    : findMapping(path.dirname(path.dirname(traceFile)));
  const mapping = await loadMapping(mappingFile);
  const yaml = buildReplayTest(trace, mapping, path.basename(traceFile));

  const name = runName(path.basename(traceFile, ".json"));
  const outDir = outputFolder(path.dirname(mappingFile), name);
  const test = path.join(outDir, "replay.yaml");
  fs.writeFileSync(test, yaml);
  if (options["no-run"]) {
    console.log(`Wrote ${shown(test)}\nCheck it with \`argent e2e check ${shown(test)}\`.`);
    return 0;
  }

  const report = await runTest(test, options.device as string | undefined, paths, outDir);
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  const recording = buildRecording(report, trace, mapping);
  const recordingFile = path.join(outDir, "recording.json");
  fs.writeFileSync(recordingFile, JSON.stringify(recording, null, 2) + "\n");

  console.log(describeRecording(recording));
  if (report.shutdownFailed) {
    console.log("Warning: the cleanup failed, so the app or its network can be left changed.");
  }
  console.log(`Wrote ${shown(recordingFile)}`);
  if (recording.stopped && recording.stopped.in !== "prediction") return 2;
  return differsFromModel(recording) ? 1 : 0;
}

/** Runs the test and saves its screenshots into `outDir`. */
async function runTest(
  test: string,
  device: string | undefined,
  paths: ToolsServerPaths,
  outDir: string
): Promise<FlowReport> {
  const { callTool, baseUrl } = createToolsClient({ paths });
  console.log("Replaying:");
  let report: FlowReport;
  try {
    const { data } = await callTool(
      "e2e-execute",
      {
        e2e_test_path: test,
        project_root: process.cwd(),
        prerequisiteAcknowledged: true,
        ...(device ? { device } : {}),
      },
      {
        onProgress: (event: unknown) => {
          const line = progressLine(event as StepReport);
          if (line) console.log(line);
        },
      }
    );
    report = data as FlowReport;
  } catch (err) {
    throw new ModelError(
      `The replay could not run: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!Array.isArray(report?.steps)) throw new ModelError("The replay returned no report.");

  const { url, token } = await baseUrl();
  for (const { name, result } of screenshots(report)) {
    const local = await materializeArtifacts(result, { toolsUrl: url, authToken: token });
    const image = (local.result as { image?: unknown } | null)?.image;
    if (typeof image === "string") fs.copyFileSync(image, path.join(outDir, name));
    else console.error(`warning: could not save the screenshot ${name}`);
  }
  return report;
}

async function validate(argv: string[]): Promise<number> {
  const { positionals, options } = parseCommandArgs(argv, VALIDATE_OPTIONS);
  const [spec, file] = requireFiles(positionals, ["Trace.tla", "recording.json"]) as [
    string,
    string,
  ];
  const rule = options.rule as string | undefined;
  // It becomes part of a TLA+ module and of a folder name.
  if (rule !== undefined && !/^\w+$/.test(rule)) {
    throw new UsageError(`--rule takes the name of a rule in the model, got "${rule}"`);
  }
  const recording = readRecording(file);
  const stem = path.basename(file, ".json").replace(/\.recording$/, "");
  const name = runName(stem === "recording" ? path.basename(path.dirname(file)) : stem);
  const outDir = outputFolder(path.dirname(spec), name, rule ? `validation-${rule}` : "validation");

  const result = await validateRecording({ spec, recording, outDir, ...(rule ? { rule } : {}) });
  const resultFile = path.join(outDir, "validation.json");
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2) + "\n");

  console.log(describeValidation(result, recording.events.length));
  console.log(`Wrote ${shown(resultFile)}`);
  if (!result.accepted) return 1;
  if (result.rule?.holds === null) return 2;
  return result.rule?.holds === false ? 3 : 0;
}

async function report(argv: string[]): Promise<number> {
  const { positionals, options } = parseCommandArgs(argv, REPORT_OPTIONS);
  if (positionals.length > 1) throw new UsageError("Expected one <folder>");
  const dir = path.resolve(positionals[0] ?? ".");
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ModelError(`${dir} is not a folder.`);
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "argent-model-"));
  try {
    console.log("Checking:");
    const data = await collectReport(dir, scratch, (line) => console.log(`  ${line}`));
    const given = options.output as string | undefined;
    const file = given ? path.resolve(given) : path.join(outputRoot(dir), "report.html");
    fs.writeFileSync(file, reportPage(data));
    for (const { rule, name, verdict, chart } of data.bugs) {
      console.log(`${rule} (${name}): ${verdict.confirmed ? "confirmed" : verdict.reason}`);
      for (const { step, box } of chart.unseen) {
        console.log(
          `  Warning: step ${step} is not in the chart, because \`state\` gives the same name ` +
            `before and after it: ${JSON.stringify(box)}`
        );
      }
    }
    console.log(`Wrote ${shown(file)}`);
    return data.bugs.every(({ verdict }) => verdict.confirmed) ? 0 : 1;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
