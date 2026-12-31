import * as fsp from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  E2E_DIR,
  E2E_DIRS,
  FAILURE_CODES,
  FLOW_NAME_PATTERN,
  SELECTABLE_PLATFORMS,
  TOOL_FILE_EXTENSIONS,
  e2eShadowWarning,
  resolveE2eFile,
} from "@argent/registry";
import {
  createToolsClient,
  getResolvedToolsUrl,
  isArtifactHandle,
  materializeArtifacts,
  ToolInvocationError,
  type MaterializeContext,
  type ToolsClient,
  type ToolsServerPaths,
} from "@argent/tools-client";
import {
  isFeatureEnabled,
  SECRET_PLACEHOLDER_RE,
  secretsFileSource,
} from "@argent/configuration-core";
import { FlagParseException } from "./flag-parser.js";
import { parseCommandArgs, UsageError, type OptionSpecs } from "./command-args.js";
import {
  SUITE_CONFIG_FILE,
  planDirectoryRun,
  unlistedWarning,
  type RunPlanEntry,
  type Suite,
} from "./e2e-suite.js";

export interface E2eCommandOptions {
  paths: ToolsServerPaths;
}

/** @deprecated Use {@link E2eCommandOptions}. */
export type FlowCommandOptions = E2eCommandOptions;

export interface StepReport {
  index: number;
  kind: string;
  status: "pass" | "fail" | "skip" | "error";
  reason?: string;
  /** Set by the tool-server on a step that PASSED in a way that weakens it as proof. */
  warning?: string;
  tool?: string;
  /** Tool result for `tool` steps; a nested run's report for `e2e-execute`. */
  result?: unknown;
  /** The e2e test the step belongs to; differs from the report's on a fragment's steps. */
  e2eTest?: string;
  /** The `e2eTest` of a tool-server that predates that field. */
  flow?: string;
  message?: string;
  /** Human-readable step target (selector / snapshot name). */
  target?: string;
  /**
   * Nesting depth: absent/0 at top level, +1 inside each nesting step (`when:`
   * guarded steps, `run:` fragment steps). Renderers indent by it.
   */
  depth?: number;
  /** Baseline key stem, on artifact-bearing snapshot steps. */
  snapshotKey?: string;
  /** Set beside `snapshotKey` when a remote simulator took the capture; a local run shares that key. */
  snapshotRemote?: boolean;
  /**
   * Step artifacts keyed by role: baseline/current/diff on a snapshot step,
   * `screen` on a failed step that flow-run screenshotted. Arrives as
   * artifact handles; by render time each is a string — a durable local copy
   * for what `--output` exports, otherwise the handle's
   * server-side hostPath/filename — or null when a download failed.
   */
  artifacts?: Record<string, unknown>;
  scriptLog?: string;
  scriptLogTruncated?: boolean;
  durationMs?: number;
  /** When the step started, in epoch ms; absent from a tool-server that predates it. */
  startedAt?: number;
  /** The step is from a `shutdown:` block, which runs after the test's steps. */
  shutdown?: boolean;
  /** The device name (a key of the report's `devices`) of the `device:` block the step ran in. */
  device?: string;
}

export interface FlowReport {
  e2eTest?: string;
  /** The `e2eTest` of a tool-server that predates that field. */
  flow?: string;
  /** Empty on a multi-device run, which names its devices in `devices`. */
  device: string;
  /** A multi-device run's devices: test file name -> device id. */
  devices?: Record<string, string>;
  executionPrerequisite?: string;
  ok: boolean;
  /** A `shutdown:` step failed, so the run cleaned up only partly. */
  shutdownFailed?: boolean;
  passed: number;
  failed: number;
  skipped: number;
  errored: number;
  steps: StepReport[];
  startedAt?: number;
  durationMs?: number;
}

const STATUS_GLYPH: Record<StepReport["status"], string> = {
  pass: "✓",
  fail: "✗",
  error: "✗",
  skip: "·",
};

/**
 * Display cap on the nesting indent, not a producer bound: the tool-server's
 * run-chain and block-nesting limits accumulate, so legitimate depth can exceed
 * it and such steps keep the maximum indent. Depth also arrives over the wire,
 * so the clamp doubles as a guard against a server driving `repeat()` with a
 * huge or negative count.
 */
const MAX_RENDER_DEPTH = 20;

/** Indent for a step's depth, applied to the label so the glyph/number columns stay aligned. */
function stepIndent(depth: number | undefined): string {
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth <= 0) return "";
  return "  ".repeat(Math.min(depth, MAX_RENDER_DEPTH));
}

function durationSuffix(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return ` (${(tenths / 10).toFixed(1)}s)`;
  const seconds = Math.round(ms / 1000);
  return ` (${Math.floor(seconds / 60)}m ${seconds % 60}s)`;
}

/**
 * Whether the help lists `macos` under --platform: the flag is on, and a Mac
 * can run the test. That is this host, or the tool-server that `argent link`
 * or ARGENT_TOOLS_URL names, which can be a Mac when this host is not. Help
 * reads the link (one local file, no network) and does not contact that
 * tool-server, so a linked CLI lists `macos` whatever the remote host is.
 */
async function offersMacosPlatform(): Promise<boolean> {
  if (!isFeatureEnabled("macos-apps")) return false;
  if (process.platform === "darwin") return true;
  try {
    return (await getResolvedToolsUrl()).url !== null;
  } catch {
    return false;
  }
}

async function printHelp(toStderr = false): Promise<void> {
  const print = toStderr ? console.error : console.log;
  const offersMacos = await offersMacosPlatform();
  const platforms = SELECTABLE_PLATFORMS.filter((p) => p !== "macos" || offersMacos);
  print(`Usage: argent e2e <subcommand> [options]

Run a YAML e2e test without an LLM in the loop. \`run\` takes any of these forms:

  a name   An e2e test saved under .argent/e2e or .argent/flows, resolved
           from the current directory. "checkout" runs
           .argent/e2e/checkout.yaml, or .argent/flows/checkout.yaml when only
           that one exists
  a path   Any .yaml file on the local filesystem, resolved from the current
           directory. It must not contain ".." segments (pass the resolved
           path instead); a path is what reaches e2e tests kept elsewhere, and
           what \`argent e2e list\` prints for nested ones
  a dir    The e2e tests in that directory, in no guaranteed order. To set
           the order, add an optional suite.config.yaml file (see below)

For a name and for a file path alike, the
filename (minus .yaml) names the run's report and artifacts, so it must
contain only letters, numbers, "_", or "-" — the same charset a name must
match. A test is standalone when it starts with \`launch\`, after only \`echo\`,
\`script\`, output \`assert\`, and \`system-settings\` steps, or a \`when\` block
with a platform or output guard that holds only those.
Other tests are fragments and use the device's current state. Exception: a fragment whose first step \`run:\`s a chromium standalone
test boots that test's app before step 1 — when that launch is unambiguously
chromium (a lone \`{ chromium: ... }\` target, --platform chromium, or a
\`requires:\` block that allows only chromium); a multi-platform launch
auto-detects a device instead. Pass --device to attach to
a running instance.

A directory run prints only the steps that need attention (each failure, each
warning, and each script step's output), then its outcome. After the last test
it lists every failed test with its reason and a command that re-runs it,
then a final summary; --recursive walks subdirectories too
(__baselines__, node_modules and dot-directories other than .argent are
skipped). A directory run and list skip a YAML file that is not an e2e test.
A test that fails its steps keeps the batch running, as does one the
server rejects up front — an invalid file, or a device it cannot resolve. A
transport failure, a rejection the server does not mark as validation, or a
reply that is not a report stops the batch and counts the remaining tests
skipped.

A directory that holds a suite.config.yaml file is a suite: its tests run in
the order of its \`tests:\` list, or in file name order without one, and a failed
test skips the later tests of the suite unless the file sets
\`continueOnFailure: true\`. A test file that the \`tests:\` list does not name
does not run. list prints the tests of a suite in run order. It leaves out a
test file that the \`tests:\` list does not name and the tests of a suite with
an invalid suite.config.yaml file, and names them on stderr; list --json keeps
those tests and gives each a warning code.

A test can declare a \`requires:\` block (platform, runtimeKind) that names the
targets it supports. A directory run skips each test whose requirements the
target does not meet, so the same directory runs on each platform without a
separate list of tests. A single-test run fails instead. A directory run where
no test ran exits 2. A multi-device test declares a \`devices:\` map of names
to such requirements instead, and is skipped the same way when a name finds no
device.

The CLI sends a run to its tool-server: the local one that starts
automatically, or the one that \`argent link\` or ARGENT_TOOLS_URL names. Over
a link, the CLI uploads these files and writes the new baselines that the run
returns:
  - the e2e test file and the run: fragments that it reaches
  - each e2e test that a tool: e2e-execute step names with name (a nested test)
  - the snapshot baselines of each run
  - each file that a tool: step takes as a file argument by an absolute path,
    if it ends in one of ${TOOL_FILE_EXTENSIONS.join(", ")}
The tool-server rejects the test before the first step when the test, a
fragment or a nested test has one of these steps:
  - a script: step
  - a tool: e2e-execute step that does not name its test with name and an
    absolute project_root that has no .. segment
  - a tool: step that records an e2e test
  - a tool: step that takes a directory, an app or an output directory
  - a tool: step whose tool builds a file path from several arguments
  - a tool: step that names a relative path or a file with another extension
Without a link, all step kinds run.

Subcommands:
  run <test|test.yaml|dir>   Run a saved e2e test by name, a YAML file by path,
                             or the tests in a directory, and report pass/fail
                             (exit reflects result)
  list [dir] [-r] [--json]   List runnable YAML paths in dir (-r: also in its
                             subdirectories), or in .argent/e2e and
                             .argent/flows (legacy) with notes on stderr.
                             --json prints { "e2eTests": [...] } instead, with
                             path and an optional warning, suite, and the
                             test's requires or devices map per entry, plus
                             name, legacy and shadowedBy when no dir is given
  check <test|test.yaml> [--var NAME=value ...] [--json]
                             Check an e2e test without a device and without
                             running a step: parse it, apply the checks \`run\`
                             makes before the first step, and check tool names,
                             tool arguments, script files and var references,
                             also in the run: fragments and e2e-execute tests
                             its steps reach. --var sets the vars \`run\` would
                             get. Reports every step that does not parse; a
                             file with such a step gets no other check.
                             Prints each problem on stderr and exits 1 when it
                             finds one.
                             --json prints { "ok", "e2eTests": [...] } instead,
                             with path, ok and problems (file, at, code,
                             message) per test

Options (run):
  --device <id>          Device id to run against (auto-detected when omitted).
                         For a test with a devices: map, repeat
                         --device name=id to bind its names; an unbound
                         name is auto-detected. A directory run sends each
                         such test the bindings of its own names, and a
                         plain id only to the other tests; a name no test
                         declares is refused
  --platform <p>         ${platforms.join(" | ")} — narrow
                         auto-detection (ios never picks a remote simulator)
  --update-baselines     Write/refresh screenshot baselines instead of diffing,
                         also those of tests that tool: e2e-execute steps run,
                         unless such a step sets updateBaselines
  --var NAME=value       Set a test input for this run. Repeat for more names.
                         Use {{secret:NAME}} for credentials.
  --secrets-file <path>  Read {{secret:NAME}} values from this dotenv file
                         first, ahead of ARGENT_SECRET_* and the default
                         secrets files, which still supply the other names.
                         Only ARGENT_SECRET_<NAME> keys count. Over
                         argent link its values are sent even without
                         forward-secrets
  --output <dir>         Also write failed snapshot images (baseline/current/diff)
                         and failed-step screenshots (step-<n>-screen.png)
                         under <dir>/<test>/ — a stable path for CI artifact
                         upload; a directory run keys nested tests as
                         <dir>/<subdir>/<test>/. A different test file with the
                         same filename sharing <dir> exports to <test>-<pathhash>/
                         instead (with a warning), so no test's evidence is
                         overwritten
  -r, --recursive        With a directory path, also run tests in subdirectories
  --json                 Print the test's JSON report, or a directory run's JSON
                         aggregate
  --json-stream          Print each step and the final report as NDJSON (single
                         test only, never with --json)
  --help, -h             Show this help
  --                     End of options — only needed for a test whose name
                         starts with "-" (\`argent e2e run -- -nightly\`)

Examples:
  argent e2e run checkout --platform ios
  argent e2e run .argent/e2e/checkout.yaml --output e2e-artifacts --json
  argent e2e run ~/shared-e2e/checkout.yaml --device <UDID> --update-baselines
  argent e2e run .argent/e2e --recursive
  argent e2e run checkout --var API_URL=https://staging.example.com
  argent e2e run login --var PASSWORD='{{secret:ALICE_PASSWORD}}'
  argent e2e run login --secrets-file /tmp/run-42.env
  argent e2e check checkout
  argent e2e check checkout --var API_URL=https://staging.example.com
`);
}

// --help/-h never reach this parser: e2e() intercepts them first.
const RUN_OPTIONS = {
  "update-baselines": { kind: "boolean" },
  "json": { kind: "boolean" },
  "json-stream": { kind: "boolean" },
  "recursive": { kind: "boolean", alias: "r" },
  "device": { kind: "value", repeatable: true },
  // The tool-server's schema rejection carries no error_kind, so in a directory
  // run it would stop the whole batch.
  "platform": { kind: "value", choices: SELECTABLE_PLATFORMS },
  "output": { kind: "value" },
  "var": { kind: "value", repeatable: true },
  "secrets-file": { kind: "value" },
} as const satisfies OptionSpecs;

const LIST_OPTIONS = {
  json: { kind: "boolean" },
  recursive: { kind: "boolean", alias: "r" },
} as const satisfies OptionSpecs;

const CHECK_OPTIONS = {
  json: { kind: "boolean" },
  var: { kind: "value", repeatable: true },
} as const satisfies OptionSpecs;

export function parseRunArgs(argv: string[]): {
  /**
   * The positional argument exactly as supplied. Which of name, YAML path, or
   * directory it is, is resolveFlowRef's and the directory stat's call; this
   * parser never inspects it.
   */
  flowRef?: string;
  device?: string;
  /** `--device name=id` values: a multi-device test's name -> device id. */
  deviceMap?: Record<string, string>;
  platform?: string;
  output?: string;
  /** `--var NAME=value`, in order; a later value for a name wins. */
  vars?: Record<string, string>;
  /** `--secrets-file`, as an absolute path. */
  secretsFile?: string;
  updateBaselines: boolean;
  recursive: boolean;
  json: boolean;
  jsonStream: boolean;
} {
  let parsed: ReturnType<typeof parseCommandArgs>;
  try {
    parsed = parseCommandArgs(argv, RUN_OPTIONS);
  } catch (err) {
    // flow's callers classify bad input by this exception; keep that contract.
    if (err instanceof UsageError) throw new FlagParseException(err.message);
    throw err;
  }
  const { positionals, options } = parsed;
  // The parser honors `--` as end of options: the flow-name charset admits a
  // leading "-", so `-dash` is a legal saved-flow name that every argv parser
  // reads as a flag; without the marker such a flow would be addressable by
  // path only.
  if (positionals.length > 1) {
    throw new FlagParseException(
      `unexpected argument ${JSON.stringify(positionals[1])}; e2e run accepts one e2e test name, YAML file path, or directory path`
    );
  }
  const out: ReturnType<typeof parseRunArgs> = {
    updateBaselines: options["update-baselines"] === true,
    recursive: options.recursive === true,
    json: options.json === true,
    jsonStream: options["json-stream"] === true,
  };
  // Their reads are truthy-guarded, so "" would be silently dropped.
  for (const name of ["output", "secrets-file"] as const) {
    if (options[name] === "") throw new FlagParseException(`--${name} requires a value`);
  }
  if ((options.device as string[] | undefined)?.includes("")) {
    throw new FlagParseException("--device requires a value");
  }
  if (positionals[0] !== undefined) out.flowRef = positionals[0];
  if (options.device !== undefined) {
    Object.assign(out, parseDeviceFlags(options.device as string[]));
  }
  if (options.platform !== undefined) out.platform = options.platform as string;
  if (options.output !== undefined) out.output = options.output as string;
  if (options.var !== undefined) out.vars = parseVarFlags(options.var as string[]);
  if (options["secrets-file"] !== undefined) {
    out.secretsFile = path.resolve(options["secrets-file"] as string);
  }
  if (out.json && out.jsonStream) {
    throw new FlagParseException("--json and --json-stream cannot be combined");
  }
  return out;
}

const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A name in a test's `devices:` map, as the tool-server accepts it. */
const DEVICE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * `--device` values: one plain device id, and any number of `name=id` bindings
 * for a multi-device test. Which of them fits the test is the tool-server's
 * call; only input no test could take is refused here.
 */
function parseDeviceFlags(values: readonly string[]): {
  device?: string;
  deviceMap?: Record<string, string>;
} {
  let device: string | undefined;
  const deviceMap: Record<string, string> = {};
  for (const entry of values) {
    const eq = entry.indexOf("=");
    if (eq === -1) {
      if (device !== undefined) {
        throw new FlagParseException(
          `--device takes one device id, got ${JSON.stringify(device)} and ${JSON.stringify(entry)}; bind the devices of a multi-device test with --device name=id`
        );
      }
      device = entry;
      continue;
    }
    const name = entry.slice(0, eq);
    const id = entry.slice(eq + 1);
    if (!DEVICE_NAME_RE.test(name) || id === "") {
      throw new FlagParseException(
        `--device takes a device id or name=id, with a name of letters, digits, _ and -, starting with a letter; got ${JSON.stringify(entry)}`
      );
    }
    if (Object.hasOwn(deviceMap, name)) {
      throw new FlagParseException(`--device binds ${JSON.stringify(name)} more than once`);
    }
    deviceMap[name] = id;
  }
  return {
    ...(device !== undefined && { device }),
    ...(Object.keys(deviceMap).length > 0 && { deviceMap }),
  };
}

/**
 * Checked here rather than left to the tool-server, which would refuse the
 * same input once per test of a directory run.
 */
function parseVarFlags(values: readonly string[]): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const entry of values) {
    const eq = entry.indexOf("=");
    const name = eq === -1 ? entry : entry.slice(0, eq);
    if (eq === -1 || !VAR_NAME_RE.test(name) || name === "__proto__") {
      throw new FlagParseException(
        `--var takes NAME=value with a name of letters, digits and _, not starting with a digit; got ${JSON.stringify(entry)}`
      );
    }
    const value = entry.slice(eq + 1);
    // The tool-server's rule (flowVarsProblem), checked once rather than once
    // per test of a directory run.
    if (value.replace(SECRET_PLACEHOLDER_RE, "").includes("{{")) {
      throw new FlagParseException(
        `--var ${name} takes only literal text and {{secret:NAME}} placeholders, not another reference; got ${JSON.stringify(value)}`
      );
    }
    // Deleted first, so a repeated flag moves to the end: on Windows the server
    // folds names case-insensitively in map order, and `--var MODE=a --var
    // mode=b --var MODE=c` must end on the last flag given.
    delete vars[name];
    vars[name] = value;
  }
  return vars;
}

/**
 * Render an echo step. Echo is narration, not a pass/fail step: one that RAN
 * prints as a plain `› message` with no index or glyph, while a SKIPPED one
 * carries the skip glyph and its reason so it cannot read as having run.
 * Returns undefined when there is no message.
 */
/** Printed once, above the first `shutdown:` step of a report. */
const SHUTDOWN_HEADER = "  shutdown:";

export function renderEchoLine(s: StepReport): string | undefined {
  if (!s.message) return undefined;
  const indent = stepIndent(s.depth);
  if (s.status === "skip") {
    const reason = s.reason ? ` — ${s.reason}` : "";
    return `  ${STATUS_GLYPH.skip} ${indent}› ${s.message}${reason}`;
  }
  return `  ${indent}› ${s.message}`;
}

/** The e2e test a report or step names, from whichever field its tool-server sent. */
function e2eTestOf(r: { e2eTest?: string; flow?: string }): string | undefined {
  return r.e2eTest ?? r.flow;
}

/**
 * Where a report ran: its device id, or a multi-device run's `name: id` pairs.
 * Empty when the run needed no device.
 */
function reportDevices(report: FlowReport): string {
  const devices = report.devices;
  if (typeof devices === "object" && devices !== null) {
    const pairs = Object.entries(devices)
      .filter(([, id]) => typeof id === "string")
      .map(([name, id]) => `${name}: ${id}`);
    if (pairs.length > 0) return pairs.join(", ");
  }
  return report.device;
}

/**
 * `withDevice` names the device a step of a multi-device run ran on, for the
 * failure views that print the step without its `device` block marker above it.
 */
function stepLabel(s: StepReport, topFlow: string | undefined, withDevice = false): string {
  const owner = e2eTestOf(s);
  const where = owner && owner !== topFlow ? ` [${owner}]` : "";
  const what = s.tool ?? s.target;
  const on =
    withDevice && typeof s.device === "string" && s.kind !== "device" ? ` on ${s.device}` : "";
  return `${what ? `${s.kind} ${what}` : s.kind}${where}${on}`;
}

export function renderStepLine(
  s: StepReport,
  n: number,
  topFlow: string | undefined,
  withDevice = false
): string {
  // A reason can quote a multi-line error (a YAML code frame, a child's
  // stderr): its later lines go under the step, not to column 0.
  const [head, ...more] = s.reason ? String(s.reason).split("\n") : [];
  const reason = head !== undefined ? ` — ${head}` : "";
  const glyph = s.status === "pass" && s.warning ? "⚠" : STATUS_GLYPH[s.status];
  const line = `  ${glyph} ${String(n).padStart(2)} ${stepIndent(s.depth)}${stepLabel(s, topFlow, withDevice)}${durationSuffix(s.durationMs)}${reason}`;
  return [line, ...more.map((text) => renderUnderStepLine(s, n, text))].join("\n");
}

/**
 * A line printed under a step (warning, artifact path), padded to the width of
 * renderStepLine's `  ✓ NN ` prefix — which grows past step 99 — plus the
 * step's depth indent. Shared by the buffered and live renderers.
 */
export function renderUnderStepLine(s: StepReport, n: number, text: string): string {
  return `${" ".repeat(5 + Math.max(2, String(n).length))}${stepIndent(s.depth)}${text}`;
}

export function renderScriptLogLines(s: StepReport, n: number): string[] {
  const log = typeof s.scriptLog === "string" ? s.scriptLog : "";
  const lines: string[] = [];
  if (log) {
    const body = log.endsWith("\n") ? log.slice(0, -1) : log;
    for (const line of body.split("\n")) lines.push(renderUnderStepLine(s, n, `│ ${line}`));
  }
  if (s.scriptLogTruncated === true) {
    lines.push(renderUnderStepLine(s, n, "│ … output truncated"));
  }
  return lines;
}

export function renderSummary(report: FlowReport, opts: { withDevice?: boolean } = {}): string {
  const warnings = report.steps.filter((s) => s.warning).length;
  const warningsNote = warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : "";
  // The live renderer prints its header before the device is resolved, so its
  // summary carries the device instead — the one the run STARTED on: a chromium
  // run can move onto runner-booted instances (each move marked on its launch
  // step's reason), so "on <id>" would blame the wrong instance for steps after
  // a move. Empty when the flow needed no device.
  const devices = opts.withDevice ? reportDevices(report) : "";
  const where = devices ? ` (started on ${devices})` : "";
  // Four zeros on a passing run read as though nothing happened: narration is
  // not counted, so a flow of only narration counts nothing. Only on a pass.
  const nothingCounted =
    report.ok && report.passed + report.failed + report.errored + report.skipped === 0;
  const note = nothingCounted ? " (no test steps)" : "";
  return `${report.ok ? "PASS" : "FAIL"}${where} — ${report.passed} passed, ${report.failed} failed, ${report.errored} errored, ${report.skipped} skipped${warningsNote}${note}${durationSuffix(report.durationMs)}`;
}

/**
 * Artifact paths for the live renderer, which prints step lines before any
 * path exists (paths are materialized only from the final report). Labeled by
 * step number since they no longer sit under their step line.
 */
export function renderArtifactLines(report: FlowReport): string[] {
  const lines: string[] = [];
  let n = 0;
  for (const s of report.steps) {
    if (s.kind === "echo") continue;
    n++;
    if (!s.artifacts || typeof s.artifacts !== "object") continue;
    const entries = Object.entries(s.artifacts).filter(([, v]) => typeof v === "string");
    if (entries.length === 0) continue;
    lines.push(`  ${s.kind} (step ${n}):`);
    for (const [k, v] of entries) lines.push(`       ${k}: ${v}`);
  }
  return lines;
}

/**
 * Batch mode prints only what needs attention: each fail/error step with its
 * under-lines, numbered by walking the full step list so the numbers match a
 * single-mode rerun of the same flow.
 *
 * A PASSING step carrying a warning needs attention too: renderSummary counts
 * every warning whatever its status, so skipping those printed "1 warning" with
 * the text nowhere on screen.
 *
 * A PASSING script step's log is the same case: it is the step's only output,
 * every other report surface prints it whatever the status, and a seed script
 * that ran here is what explains a later step that failed.
 *
 * So is the note such a step carries in `reason` — the host lowered the time
 * limit the flow declared, or ran the script somewhere other than the
 * project_root it was handed. Nothing else on the line reports that, and a
 * script that writes nothing has no log to carry it in either: the flow ran
 * under bounds it never asked for and the batch said only PASS. Restricted to
 * `script`, because a passing `when` guard, snapshot or chromium launch also
 * sets `reason`, and those narrate a result the summary already counts.
 */
export function renderFailedSteps(report: FlowReport): string[] {
  const lines: string[] = [];
  let n = 0;
  let inShutdown = false;
  for (const s of report.steps) {
    if (s.kind === "echo") continue;
    n++;
    const scriptLog = renderScriptLogLines(s, n);
    const scriptNote = s.kind === "script" && Boolean(s.reason);
    if (
      s.status !== "fail" &&
      s.status !== "error" &&
      !s.warning &&
      !scriptNote &&
      scriptLog.length === 0
    ) {
      continue;
    }
    if (s.shutdown === true && !inShutdown) {
      inShutdown = true;
      lines.push(SHUTDOWN_HEADER);
    }
    lines.push(renderStepLine(s, n, e2eTestOf(report), true));
    if (s.warning) lines.push(renderUnderStepLine(s, n, `⚠ ${s.warning}`));
    lines.push(...scriptLog);
    if (s.artifacts && typeof s.artifacts === "object") {
      for (const [k, v] of Object.entries(s.artifacts)) {
        if (typeof v === "string") lines.push(renderUnderStepLine(s, n, `${k}: ${v}`));
      }
    }
  }
  return lines;
}

/** Flow-level verdict of a directory run, mirroring renderSummary's shape. */
export function renderBatchSummary(
  counts: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
  },
  durationMs?: number
): string {
  const verdict = counts.failed > 0 ? "FAIL" : counts.passed === 0 ? "NONE RAN" : "PASS";
  return `${verdict} — ${counts.total} e2e test${counts.total === 1 ? "" : "s"}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped${durationSuffix(durationMs)}`;
}

interface FailedFlow {
  path?: string;
  headline: string;
  detail?: string;
  rerun?: string;
}

/**
 * Why a report failed: its first failing step, numbered as renderFailedSteps
 * numbers it so the recap, the per-flow block, and a single rerun agree, else
 * the baselines this client could not write. A failing step's detail names
 * those baselines too. The reason is wire data, so it is stringified the way
 * renderStepLine's template does rather than trusted to be a string.
 */
export function summarizeFailure(report: FlowReport): Pick<FailedFlow, "headline" | "detail"> {
  const unwritten = unwrittenBaselines(report);
  const failing: { s: StepReport; n: number }[] = [];
  let n = 0;
  for (const s of report.steps) {
    if (s.kind === "echo") continue;
    n++;
    if (s.status === "fail" || s.status === "error") failing.push({ s, n });
  }
  const first = failing[0];
  if (first) {
    const label = (f: { s: StepReport; n: number }) =>
      `step ${f.n} ${stepLabel(f.s, e2eTestOf(report), true)}`;
    const lines = first.s.reason ? [String(first.s.reason)] : [];
    for (const line of unwritten) lines.push(`baseline not written: ${line}`);
    // The steps' own failure leads; a cleanup that failed after it is a second
    // thing to know, since it may have left state behind for the next run.
    const shutdown = failing.find((f) => f.s.shutdown === true);
    if (shutdown && shutdown !== first) {
      const reason = shutdown.s.reason ? ` — ${String(shutdown.s.reason)}` : "";
      lines.push(`shutdown did not finish: ${label(shutdown)}${reason}`);
    }
    const detail = lines.length ? lines.join("\n") : undefined;
    const headline =
      first.s.shutdown === true ? `shutdown did not finish: ${label(first)}` : label(first);
    return { headline, detail };
  }
  if (unwritten.length) return { headline: "baselines not written", detail: unwritten.join("\n") };
  return { headline: "failed with no failing step" };
}

function renderFailedFlow(f: FailedFlow): string[] {
  const lines = [`  ${STATUS_GLYPH.fail} ${f.path ? `${f.path} › ` : ""}${f.headline}`];
  for (const line of f.detail?.split("\n") ?? []) if (line) lines.push(`    ${line}`);
  if (f.rerun) lines.push(`    re-run: ${f.rerun}`);
  return lines;
}

export function renderSingleFailure(report: FlowReport): string[] {
  return report.ok ? [] : ["", ...renderFailedFlow(summarizeFailure(report))];
}

export function renderFailedFlows(failed: readonly FailedFlow[]): string[] {
  if (failed.length === 0) return [];
  return [
    "",
    `Failed e2e tests (${failed.length})`,
    ...failed.flatMap((f) => ["", ...renderFailedFlow(f)]),
  ];
}

/**
 * Names spliced into artifact-export destinations. Re-checked here because the
 * destination root is an operator-chosen filesystem path (`--output`): the
 * snapshot key arrives over the wire, so a buggy or malicious server must not
 * steer the copy outside that directory, while the flow stem is derived
 * CLI-side from the resolved YAML path (never from the wire report's `flow`
 * field) and re-validated so the export stays contained even when called
 * outside the CLI's own pre-validated path.
 */
const SAFE_ARTIFACT_NAME = FLOW_NAME_PATTERN;

/** The filename stem becomes the runner's internal flow/report name. */
const SAFE_FLOW_NAME = FLOW_NAME_PATTERN;

/**
 * Charset every POSIX shell passes through unquoted (shlex.quote's set).
 * Anything outside it — a space above all — would be word-split or interpreted
 * if pasted into a terminal. A leading "=" is excluded too: zsh (the macOS
 * default shell) expands `=name` to the path of the command `name`.
 */
const SHELL_SAFE_ARG = /^(?!=)[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quote an argument for splicing into a printed `argent e2e run …` command —
 * a "Did you mean" hint or a batch `re-run:` line — whose whole value is being
 * copy-pasteable. Single quotes are the one POSIX form with no further escapes
 * inside; an all-safe argument stays bare so the command reads like what the
 * user typed.
 */
function shellQuoteArg(arg: string): string {
  if (SHELL_SAFE_ARG.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function optionSafePath(p: string): string {
  return p.startsWith("-") ? `.${path.sep}${p}` : p;
}

/**
 * The command that runs one flow of a directory run alone, from the same
 * working directory, with the same --device, --platform, --update-baselines, --var and
 * --secrets-file, and an --output that exports to the directory the batch exported that flow
 * to. A flow outside that directory keeps its absolute path, since `run`
 * refuses ".." segments, and a path with a leading "-" gets "./" so the parser
 * does not read it as an option.
 */
function rerunCommand(
  flowPath: string,
  rel: string,
  projectRoot: string,
  args: Pick<
    ReturnType<typeof parseRunArgs>,
    "device" | "deviceMap" | "platform" | "output" | "updateBaselines" | "vars" | "secretsFile"
  >
): string {
  const pathArg = (p: string) => shellQuoteArg(optionSafePath(p));
  const fromCwd = path.relative(projectRoot, flowPath) || ".";
  const shown =
    path.isAbsolute(fromCwd) || fromCwd.split(/[\\/]+/).includes("..") ? flowPath : fromCwd;
  // `run` reads a bare word as a saved test name, not as a directory.
  const parts = [
    "argent e2e run",
    pathArg(SAFE_FLOW_NAME.test(shown) ? `.${path.sep}${shown}` : shown),
  ];
  if (args.device) parts.push("--device", shellQuoteArg(args.device));
  for (const [name, id] of Object.entries(args.deviceMap ?? {})) {
    parts.push("--device", shellQuoteArg(`${name}=${id}`));
  }
  if (args.platform) parts.push("--platform", shellQuoteArg(args.platform));
  if (args.updateBaselines) parts.push("--update-baselines");
  if (args.output) parts.push("--output", pathArg(path.join(args.output, path.dirname(rel))));
  for (const [name, value] of Object.entries(args.vars ?? {})) {
    parts.push("--var", shellQuoteArg(`${name}=${value}`));
  }
  if (args.secretsFile) parts.push("--secrets-file", pathArg(args.secretsFile));
  return parts.join(" ");
}

/**
 * Marker dropped inside each per-flow export directory, recording the resolved
 * YAML path whose run produced it. Two different files can share a filename
 * stem while a CI suite funnels every run into one `--output` dir, so the
 * marker is how a later invocation — a separate process with no memory of
 * earlier runs — tells "my own previous run, overwrite in place" apart from "a
 * different flow's evidence, keep out". Creating this file with O_EXCL is also
 * the act of claiming (see takeExportDir).
 */
const EXPORT_SOURCE_MARKER = ".argent-e2e-source";

/**
 * The marker an older CLI writes instead. A directory holding only this one
 * still belongs to the YAML path it names, so a re-run after upgrading lands
 * back in its own directory rather than stepping past it.
 */
const LEGACY_EXPORT_SOURCE_MARKER = ".argent-flow-source";

/**
 * An O_EXCL create publishes the marker's path one syscall before its contents,
 * so a reader inside that window sees an existing but empty file — the only way
 * a freshly written marker reads as empty. Concluding "names nobody" there
 * would send a concurrent run of the *same* flow off to a hash-suffixed sibling
 * for no reason, so an empty read is retried a handful of times before the
 * marker is written off as illegible.
 */
const MARKER_READ_RETRIES = 4;
const MARKER_READ_DELAY_MS = 5;

/**
 * Read a directory's ownership marker, the legacy one when the current one is
 * unreadable: the resolved flow path that claimed it, `undefined` when there is
 * no readable marker file (an absent directory included — the caller tells
 * those apart), or null when the file names nobody.
 */
async function readExportMarker(dir: string): Promise<string | null | undefined> {
  const owner = await readMarkerFile(path.join(dir, EXPORT_SOURCE_MARKER));
  return owner !== undefined
    ? owner
    : await readMarkerFile(path.join(dir, LEGACY_EXPORT_SOURCE_MARKER));
}

async function readMarkerFile(marker: string): Promise<string | null | undefined> {
  for (let attempt = 0; ; attempt++) {
    let owner: string;
    try {
      owner = (await fsp.readFile(marker, "utf8")).trim();
    } catch {
      return undefined;
    }
    if (owner) return owner;
    if (attempt === MARKER_READ_RETRIES) return null;
    await new Promise((resolve) => setTimeout(resolve, MARKER_READ_DELAY_MS));
  }
}

/**
 * How a candidate export directory related to this flow at the instant it was
 * read: free to claim (absent, or pre-created but empty — `mkdir -p` before the
 * run is an ordinary CI step), already this flow's own (the marker names
 * `flowPath`), or foreign — owned by a different YAML path (`owner` is that
 * path) or holding content that proves no owner (`owner` is null: operator
 * files, an illegible marker, or a directory that cannot even be listed, where
 * emptiness can't be proven). One classifier serves the stem directory and
 * every hash-suffixed fallback alike, so the two can never drift apart in what
 * they refuse to overwrite. "free" is a snapshot, never a reservation: two
 * processes reading at the same instant both get it, so taking the directory is
 * a second, atomic step (takeExportDir) and only its verdict is binding.
 */
type ExportDirClaim =
  { state: "free" } | { state: "mine" } | { state: "foreign"; owner: string | null };

async function classifyExportDir(dir: string, flowPath: string): Promise<ExportDirClaim> {
  let owner = await readExportMarker(dir); // null = has content but proves no owner
  if (owner === undefined) {
    try {
      if ((await fsp.readdir(dir)).length === 0) {
        return { state: "free" }; // pre-created but empty — nothing to protect
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { state: "free" };
      }
      // Unlistable (permissions, or a plain file squatting on the name):
      // emptiness can't be proven, so fall through to the foreign path.
    }
    owner = null;
  }
  // Identity is the resolved path string, so two symlink spellings of one file
  // split into two directories — a redirect, not a loss.
  return owner === flowPath ? { state: "mine" } : { state: "foreign", owner };
}

/** The clause explaining why a candidate directory could not be taken. */
function occupiedBy(owner: string | null): string {
  return owner === null
    ? "already holds files from an unknown source"
    : `already holds artifacts from ${owner}`;
}

/**
 * Take `dir` for `flowPath`. Creating the marker with O_EXCL *is* the claim, so
 * however many processes race for one directory, exactly one wins the create.
 * Returns null once the directory is this flow's (it then exists and holds the
 * marker), or the clause explaining why it isn't.
 *
 * Classification alone cannot decide this: between `classifyExportDir` reading
 * "free" and the first artifact landing there sits a window in which another
 * process classifies the same directory "free" too, and both write into it. The
 * loser's bytes end up under the winner's marker, which is worse than a plain
 * overwrite: a later, perfectly ordinary run of the flow the marker names
 * classifies that directory "mine" and overwrites it without a warning,
 * destroying evidence it never produced.
 *
 * EEXIST means the create lost — either to a racing process or to this flow's
 * own marker from an earlier run (the expected `mine` path) — so judge the
 * marker that is actually there now.
 *
 * Any other error (unwritable directory, full or read-only filesystem) leaves
 * the claim unproven, and an unproven claim must never be written into: it is
 * reported like an occupant so the caller steps past to a candidate it can
 * actually take.
 */
async function takeExportDir(dir: string, flowPath: string): Promise<string | null> {
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, EXPORT_SOURCE_MARKER), `${flowPath}\n`, { flag: "wx" });
    return null; // won the create
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      return `could not be claimed (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  // undefined = the marker vanished under us, or `dir` is a plain file (what
  // made mkdir itself EEXIST): unprovable either way, so foreign.
  const owner = await readExportMarker(dir);
  return owner === flowPath ? null : occupiedBy(owner ?? null);
}

/**
 * Claim the subdirectory under `--output` for this flow's artifacts and return
 * its name, or null when nothing can be claimed without destroying someone
 * else's. The filename stem when it is free or already claimed by this same
 * YAML file; otherwise `<stem>-<prefix>`, where the prefix is a growing slice
 * (8, then 16, … up to all 64 hex chars) of the sha256 of the resolved flow
 * path. Every candidate — fallbacks included — passes the same occupancy check
 * (classifyExportDir) and is then taken atomically (takeExportDir): a foreign
 * directory, or one another process wins first, is stepped past to the next
 * longer prefix, never written into. On return the chosen directory exists and
 * holds this flow's marker, so the caller only has to copy. The ladder is a
 * pure function of the flow path, so a re-run lands back in the directory its
 * previous run claimed — unless an earlier rung's foreign occupant was deleted
 * in between, in which case the re-run claims that now-free rung and its old
 * directory goes stale (a redirect, never an overwrite). Two distinct paths can
 * never share the full 64-char hash, so escalation terminates without
 * randomness; if even that directory cannot be taken, returns null after a
 * warning, because losing one export beats destroying another flow's evidence.
 * Both name forms are single FLOW_NAME_PATTERN-charset segments, so containment
 * under outputDir is preserved for every candidate. Creating is the whole point
 * (the marker *is* the claim), so this must be reached only once a byte is
 * certain to be copied — see the lazy claim in exportFailureArtifacts.
 */
async function claimExportDirName(
  outputDir: string,
  flowPath: string,
  stem: string
): Promise<string | null> {
  const hash = createHash("sha256").update(flowPath).digest("hex");
  const candidates = [stem];
  for (let len = 8; len <= hash.length; len += 8) {
    candidates.push(`${stem}-${hash.slice(0, len)}`);
  }
  const avoided: { dir: string; reason: string }[] = [];
  for (const name of candidates) {
    const dir = path.join(outputDir, name);
    const claim = await classifyExportDir(dir, flowPath);
    // Reading "free"/"mine" only earns the right to *try* the atomic take;
    // losing it reads exactly like a foreign verdict, so both escalate — and
    // warn — through the same path.
    const reason =
      claim.state === "foreign" ? occupiedBy(claim.owner) : await takeExportDir(dir, flowPath);
    if (reason !== null) {
      avoided.push({ dir, reason });
      continue;
    }
    // Warn only once the real destination is known, so every line names both
    // the directory being avoided and where the artifacts actually land.
    for (const entry of avoided) {
      console.error(
        `warning: ${entry.dir} ${entry.reason}; writing this e2e test's artifacts to ` +
          `${dir} so neither set is overwritten`
      );
    }
    return name;
  }
  console.error(
    `warning: not exporting artifacts for ${flowPath}: no candidate directory from ` +
      `${avoided[0].dir} through ${avoided[avoided.length - 1].dir} could be claimed without ` +
      `overwriting other files; leaving this run's artifact paths in place so nothing is overwritten`
  );
  return null;
}

/**
 * Copy each failed step's artifacts into a durable, globbable location —
 * `<outputDir>/<flow>/<key>-<role>.png`, where `<flow>` is the YAML filename
 * stem (derived from the CLI-resolved `flowPath`, never from the wire report)
 * and `<key>` is the snapshot's baseline key, so a run that hits several
 * flows/snapshots can't clobber itself. A remote simulator's capture lands at
 * `<key>-remote-<role>.png`, because its key is the one a local run of the same
 * device class reports. The `screen` screenshot flow-run attaches to any other
 * failed or errored step lands at `step-<n>-screen.png`, `<n>` being the step
 * number the report prints (renderFailedSteps). Stems are unique only per directory, so
 * when a different flow file already owns `<flow>/` (see EXPORT_SOURCE_MARKER)
 * this run lands in the deterministic `<flow>-<pathhash>/` instead, and when
 * nothing at all can be claimed the export is skipped with a warning rather
 * than ever overwriting (claimExportDirName). The destination is claimed
 * atomically before a single byte is copied — and never earlier, so a run that
 * copies nothing leaves `--output` exactly as it was.
 *
 * NOT fixed, by design: two parallel runs of the *same* flow file into one
 * `--output` still overwrite each other's identical-key artifacts, since one
 * file's runs are indistinguishable to a separate process.
 *
 * This is the only place the CLI needs artifact bytes, so materialization
 * happens here, scoped to each exported step's artifacts. Rewrites each
 * copied role's path in the report so the renderers and `--json` print the
 * durable location instead of a temp path. Failure-only: a clean pass carries
 * no artifacts, and a seeded baseline is already durable under
 * `__baselines__/`. Best-effort per file — a copy error warns on stderr and
 * leaves the source path in place; artifact export must never change a run's
 * verdict. Names that fail `SAFE_ARTIFACT_NAME` are skipped before any
 * materialization, so nothing is downloaded for a step that won't be written.
 */
export async function exportFailureArtifacts(
  report: FlowReport,
  outputDir: string,
  flowPath: string,
  ctx: MaterializeContext
): Promise<void> {
  const stem = path.basename(flowPath, ".yaml");
  if (!SAFE_ARTIFACT_NAME.test(stem)) {
    console.error(
      `warning: skipping artifact export for unsafe e2e test filename ${JSON.stringify(stem)}`
    );
    return;
  }
  // Claimed lazily, at the first byte actually about to be copied, because
  // nothing earlier proves a byte will land at all: no failed step, no
  // usable key, an empty artifacts object, or every role null after a failed
  // download. Claiming for any of them would leave a directory and a marker
  // behind for a run holding no artifacts — and the marker is not inert: it
  // makes the stem foreign to every *other* flow file from then on. Claiming
  // late is exactly as race-free: the atomicity is O_EXCL's, not the
  // ordering's, and the marker still precedes the first byte.
  let dir: string | null = null;
  // Numbered as renderFailedSteps numbers steps, so `step-<n>-screen.png`
  // names the step the report prints as step n.
  let n = 0;
  for (const s of report.steps) {
    if (s.kind !== "echo") n++;
    if (!s.artifacts) continue;
    let artifacts: Record<string, unknown>;
    let fileName: (role: string) => string;
    if (s.kind === "snapshot" && s.status === "fail") {
      // Key first: keyFromBaselinePath needs the original baseline path, not a
      // materialized rewrite. The pattern check also hardens that fallback, whose
      // basename can still be ".." for a path ending in "/..".
      const key = s.snapshotKey ?? keyFromBaselinePath(s.artifacts);
      if (!key || !SAFE_ARTIFACT_NAME.test(key)) continue;
      artifacts = s.artifacts;
      // A remote simulator reports the key a local run of the same device class
      // does, so its files carry a marker. Without it, a local run and a remote
      // run exported into one --output overwrite each other's evidence.
      const remote = s.snapshotRemote === true ? "-remote" : "";
      fileName = (role) => `${key}${remote}-${role}.png`;
    } else if ((s.status === "fail" || s.status === "error") && s.artifacts.screen != null) {
      // The screenshot flow-run attaches to a failed leaf step.
      artifacts = { screen: s.artifacts.screen };
      fileName = () => `step-${n}-screen.png`;
    } else {
      continue;
    }
    // Materialize only this step's exported artifacts — never the whole report.
    const { result } = await materializeArtifacts(artifacts, ctx);
    Object.assign(s.artifacts, result);
    for (const [role, value] of Object.entries(result as Record<string, unknown>)) {
      if (typeof value !== "string") continue; // null = failed materialization
      if (dir === null) {
        const dirName = await claimExportDirName(outputDir, flowPath, stem);
        if (dirName === null) return; // warned already; sources stay in place, verdict unchanged
        // Nothing below re-creates the directory: if it is deleted mid-run the
        // copies fail and warn, rather than resurrecting it unmarked for the
        // next run to redirect away from.
        dir = path.join(outputDir, dirName);
      }
      const dest = path.join(dir, fileName(role));
      // Even if the key and stem patterns are ever weakened, the copy stays
      // inside --output. Also covers `role`, the remaining server-supplied piece
      // of the destination. It judges the real destination, so it can only run
      // after the claim: a `role` hostile enough to escape is the single way a
      // claim can still precede zero bytes.
      const rel = path.relative(outputDir, dest);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      try {
        await fsp.copyFile(value, dest);
        s.artifacts[role] = dest;
      } catch (err) {
        console.error(
          `warning: could not write ${dest}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }
}

/**
 * Fallback when the report carries no `snapshotKey`: the baseline artifact is
 * the baseline file itself (or a download named after it), so its basename IS
 * the key.
 */
function keyFromBaselinePath(artifacts: Record<string, unknown>): string | null {
  const baseline = artifacts.baseline;
  if (typeof baseline !== "string") return null;
  return path.basename(baseline).replace(/\.png$/, "");
}

/**
 * Rewrite any artifact handle left in the report to a printable string — the
 * tool-server's hostPath, or the bare filename — with zero fetches: the CLI
 * renders artifact paths as text only, so downloading the bytes just to print a
 * path would be pure waste against a remote tool-server. The renderers and
 * `--json` filter on `typeof v === "string"`, so a raw handle object would
 * vanish from the output. Runs after the optional `--output` export, which has
 * already replaced the exported handles with durable local copies.
 */
function resolveArtifactDisplayPaths(report: FlowReport): void {
  for (const s of report.steps) {
    if (!s.artifacts || typeof s.artifacts !== "object") continue;
    for (const [role, value] of Object.entries(s.artifacts)) {
      if (isArtifactHandle(value)) s.artifacts[role] = value.hostPath ?? value.filename;
    }
  }
}

/**
 * Flush stdout/stderr, then exit with `code`.
 *
 * `console.log` is synchronous only when stdout is a file or a TTY. On a pipe —
 * every CI capture — writes are asynchronous, and a bare `process.exit()` right
 * after printing a large report tears the process down with everything beyond
 * the OS pipe buffer still queued inside Node, truncating a big `--json` report
 * mid-string. Stream writes complete in FIFO order, so waiting on a zero-length
 * sentinel write guarantees every previously queued chunk reached the fd first.
 *
 * This cannot hang: it waits only on the std streams' own write queues, never
 * on other open handles (tool-server sockets, timers) — and a
 * destroyed/EPIPE'd stream still invokes its write callback.
 */
export function exitAfterFlush(
  code: number,
  streams: NodeJS.WritableStream[] = [process.stdout, process.stderr]
): Promise<never> {
  return Promise.all(
    streams.map((s) => new Promise<void>((resolve) => s.write("", () => resolve())))
  ).then(() => process.exit(code));
}

export function renderReport(report: FlowReport): string {
  const lines: string[] = [];
  const devices = reportDevices(report);
  lines.push(`E2E test "${e2eTestOf(report)}"${devices ? ` on ${devices}` : ""}`);
  if (report.executionPrerequisite) {
    lines.push(`  assumes: ${report.executionPrerequisite}`);
  }
  // Number only real steps so echo narration doesn't leave gaps in the sequence.
  let n = 0;
  let inShutdown = false;
  for (const s of report.steps) {
    if (s.shutdown === true && !inShutdown) {
      inShutdown = true;
      lines.push(SHUTDOWN_HEADER);
    }
    if (s.kind === "echo") {
      const line = renderEchoLine(s);
      if (line) lines.push(line);
      continue;
    }
    n++;
    lines.push(renderStepLine(s, n, e2eTestOf(report)));
    if (s.warning) lines.push(renderUnderStepLine(s, n, `⚠ ${s.warning}`));
    lines.push(...renderScriptLogLines(s, n));
    if (s.artifacts && typeof s.artifacts === "object") {
      for (const [k, v] of Object.entries(s.artifacts)) {
        if (typeof v === "string") lines.push(renderUnderStepLine(s, n, `${k}: ${v}`));
      }
    }
  }
  lines.push(...renderSingleFailure(report));
  lines.push(`\n${renderSummary(report)}`);
  return lines.join("\n");
}

/**
 * `flow run`'s filesystem acceptance test — stat (following symlinks, as run
 * does) plus a readability probe — so `list` never advertises a path `run`
 * rejects. Any failure (broken symlink, race, EACCES) just omits the entry.
 */
async function isRunnableFlowFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
    await fsp.access(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

type E2eFileWarning = "syntax-error" | "empty";

const E2E_FILE_WARNING_TEXT: Record<E2eFileWarning, string> = {
  "syntax-error": "has a YAML syntax error",
  "empty": "is empty",
};

/** A test file's top-level `requires` and `devices`, each only when it is a map. */
interface E2eTestTargets {
  requires?: Record<string, unknown>;
  devices?: Record<string, unknown>;
}

function yamlMap(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * `shape` is "ok" for an object with a top-level `steps` key or a newer integer
 * `version`, and for an unreadable file.
 * An empty file and a syntax error in a file with `steps` or a top-level `version:`
 * are kept with a warning. Everything else is "skip". A kept test also carries
 * its top-level `requires` and `devices` maps.
 */
async function checkE2eTestShape(
  filePath: string
): Promise<{ shape: "skip" | "ok" | E2eFileWarning } & E2eTestTargets> {
  let content: string;
  try {
    content = (await fsp.readFile(filePath, "utf8")).trim();
  } catch {
    return { shape: "ok" };
  }
  if (content.length === 0) return { shape: "empty" };
  // Avoids parsing large unrelated YAML, such as a lockfile.
  if (!content.includes("steps") && !/^version:/m.test(content)) return { shape: "skip" };
  let parsed: unknown;
  try {
    parsed = parseYaml(content, { logLevel: "error" });
  } catch {
    return { shape: "syntax-error" };
  }
  if (typeof parsed !== "object" || parsed === null) return { shape: "skip" };
  const { version, requires, devices } = parsed as Record<string, unknown>;
  if (!(Number.isInteger(version) && Number(version) > 1) && !("steps" in parsed)) {
    return { shape: "skip" };
  }
  const requiresMap = yamlMap(requires);
  const devicesMap = yamlMap(devices);
  return {
    shape: "ok",
    ...(requiresMap && { requires: requiresMap }),
    ...(devicesMap && { devices: devicesMap }),
  };
}

/**
 * The YAML path an `e2e run` argument addresses: a saved test's name becomes
 * `.argent/e2e/<name>.yaml`, or `.argent/flows/<name>.yaml` when only that one
 * exists (the shared resolver's order, so the CLI and the tool-server pick the
 * same file); anything else is already a path and is handed back untouched.
 * `shadowed` names a legacy file of the same name that the pick hides.
 *
 * The two forms cannot collide. A name is exactly what SAFE_FLOW_NAME accepts —
 * a charset with no separator and no dot, so a name can carry no directory and
 * no extension — while a runnable path must end in `.yaml`. The token that
 * looks ambiguous, `checkout.yaml`, carries an extension and is therefore a
 * path; it does NOT fall back to the e2e test directories.
 *
 * Deciding the form lexically rather than by probing the filesystem is
 * deliberate: an argument's meaning must not depend on which files happen to
 * exist, or a stray `./checkout.yaml` appearing next to a CI checkout would
 * silently re-point a `run checkout` that had been reading `.argent/e2e` for
 * months. Only a name probes, and only among the e2e test directories.
 *
 * What contains the join is the charset itself, not the guards downstream: no
 * string SAFE_FLOW_NAME admits can carry a separator or a dot. The rewrite is
 * nevertheless relative and placed before all of them, so a name takes no
 * shortcut past a check a typed-out path faces — the ones that bite being the
 * filesystem ones (the file must exist, and its basename must appear in the
 * directory listing byte-for-byte).
 *
 * Relative also keeps downstream messages quoting something the user can paste
 * back, and leaves `path.resolve(projectRoot, …)` landing on the very same
 * absolute file the spelled-out path resolves to — which keys the report,
 * `__baselines__/`, and the `--output` export directory, so `run checkout` and
 * `run .argent/e2e/checkout.yaml` are one run under one identity.
 *
 * One name shape the CLI cannot address, though the contract admits it: a
 * leading "-" makes the token a flag to any argv parser, so `-dash` is
 * reachable only as `-- -dash` or by path.
 */
async function resolveFlowRef(
  ref: string,
  projectRoot: string
): Promise<{ suppliedPath: string; fromName: boolean; shadowed?: string }> {
  if (!SAFE_FLOW_NAME.test(ref)) return { suppliedPath: ref, fromName: false };
  const picked = await resolveE2eFile(projectRoot, ref);
  return {
    suppliedPath: path.relative(projectRoot, picked.path),
    fromName: true,
    ...(picked.shadowed === undefined
      ? {}
      : { shadowed: path.relative(projectRoot, picked.shadowed) }),
  };
}

/**
 * Recovery for a path that named nothing while an e2e test of that very stem
 * IS saved — `argent e2e run checkout.yaml` typed at the project root, where
 * the file actually lives a directory down. An implicit fallback into the e2e
 * test directories would make an argument's meaning depend on which files
 * exist (see resolveFlowRef), so it stays refused and only the message
 * improves.
 *
 * The name it suggests comes from the directory listing, never from the user's
 * spelling: a stat-based probe would match `Checkout.yaml` against an on-disk
 * `checkout.yaml` on a case-insensitive filesystem and hand back a command
 * `run` itself then refuses at its byte-exact spelling check. An entry whose
 * own stem the name contract refuses (`Upper.YAML`) is no hint at all — it
 * needs a rename — and the runnability probe still runs, so the hint can never
 * name something `run` would reject downstream. A name that clears
 * SAFE_FLOW_NAME is inside SHELL_SAFE_ARG, so it needs no quoting. The
 * directories are searched in lookup order, so the hinted name runs the file
 * the hint names.
 *
 * Empty when the missing path already points inside an e2e test directory: a
 * same-stem sibling elsewhere in the tree is a different test, not the one
 * they asked for.
 */
async function savedFlowHint(
  sub: "run" | "check",
  projectRoot: string,
  missingPath: string
): Promise<string> {
  const dirs = E2E_DIRS.map((rel) => ({ rel, abs: path.resolve(projectRoot, rel) }));
  for (const { abs } of dirs) {
    const within = path.relative(abs, missingPath);
    if (!within.startsWith("..") && !path.isAbsolute(within)) return "";
  }
  const wanted = `${path.basename(missingPath, ".yaml")}.yaml`;
  for (const { rel, abs } of dirs) {
    const entries = await fsp.readdir(abs).catch(() => null);
    if (entries === null) continue;
    const actual = entries.includes(wanted)
      ? wanted
      : entries.find((name) => name.toLowerCase() === wanted.toLowerCase());
    if (actual === undefined) continue;
    const name = path.basename(actual, ".yaml");
    if (!SAFE_FLOW_NAME.test(name)) return "";
    if (!(await isRunnableFlowFile(path.join(abs, actual)))) return "";
    return (
      `\nAn e2e test named "${name}" is saved under ${rel} — ` +
      `did you mean: argent e2e ${sub} ${name}`
    );
  }
  return "";
}

/** What an `e2e run` or `e2e check` argument names once its path guards pass, or why not (exit 2). */
type E2eTarget =
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string; name: string }
  | { kind: "refused"; message: string };

/**
 * The path guards of `run` and `check`, for the path {@link resolveFlowRef}
 * made of `ref`. `sub` names the subcommand in the recovery hints.
 */
async function resolveE2eTarget(
  sub: "run" | "check",
  ref: string,
  { suppliedPath, fromName }: { suppliedPath: string; fromName: boolean },
  projectRoot: string,
  recursive: boolean
): Promise<E2eTarget> {
  const refuse = (message: string): E2eTarget => ({ kind: "refused", message });
  // path.resolve collapses ".." lexically, without consulting symlinks, so a
  // ".." following a symlinked directory would make the CLI stat and run a
  // different file than the one the kernel opens for this string. Rejected
  // before path.resolve — same predicate as the tool-server's flow_path_dotdot
  // guard, and ordered before the extension/stem arms the way the server orders
  // it, so the dishonest-path cause wins over a basename complaint. The hint
  // realpath's the parent directory (that is where ".." and symlinks interact)
  // but keeps the supplied basename: realpath'ing the final component would
  // rewrite a symlinked flow to its target's name, and the basename is the
  // flow's identity (report name, __baselines__/ key, --output dir), so the
  // hint would quietly rename the run. A basename of ".." or "." names no flow
  // file and gets the generic recovery.
  if (suppliedPath.split(/[\\/]+/).includes("..")) {
    let recovery = "Pass the fully resolved path to the e2e test's YAML.";
    const suppliedBase = path.basename(suppliedPath);
    if (suppliedBase !== ".." && suppliedBase !== ".") {
      try {
        const resolved = path.join(await fsp.realpath(path.dirname(suppliedPath)), suppliedBase);
        // The reassembled path must itself be kernel-reachable — a hint
        // naming nothing on disk is worse than the generic line.
        await fsp.stat(resolved);
        recovery = `Did you mean: argent e2e ${sub} ${shellQuoteArg(resolved)}`;
      } catch {
        // Parent unresolvable, or nothing at the reassembled path.
      }
    }
    return refuse(
      `E2E test path must not contain ".." segments — they are collapsed without following symlinks, ` +
        `so the path can name a different file than the one your shell opens: ${suppliedPath}\n` +
        recovery
    );
  }
  const resolvedPath = path.resolve(projectRoot, suppliedPath);
  // Stat-first so a directory named `foo.yaml` still batches; on a failed stat
  // without -r, fall through so the single-file messages stay identical. A name
  // is not exempt: resolveFlowRef has already made it a path, and one dispatch
  // for both spellings is what keeps them one run under one identity.
  let isDirectory = false;
  try {
    isDirectory = (await fsp.stat(resolvedPath)).isDirectory();
  } catch {
    // Only a spelled-out path can be missing a directory the user meant; for a
    // name, "directory not found" would quote a path they never typed, so that
    // form falls through instead.
    if (recursive && !fromName) {
      return refuse(`E2E test directory not found: ${resolvedPath}`);
    }
  }
  if (isDirectory) return { kind: "directory", path: resolvedPath };
  if (recursive) {
    return refuse(
      fromName
        ? `e2e ${sub} --recursive requires a directory path; "${ref}" is a saved test's name, ` +
            `which always addresses the single file ${suppliedPath}.`
        : `e2e ${sub} --recursive requires a directory path: ${suppliedPath}`
    );
  }
  // A trailing separator asserts the path names a directory; the honest case
  // already went to the directory dispatch above. From here the path is a
  // file's, so the kernel would refuse to open "ok.yaml/" (ENOTDIR), yet
  // path.resolve drops the separator lexically — without this guard the CLI
  // would stat and run a file its own argument does not name. Same
  // dishonest-path class as the ".." guard above, and like it ordered before
  // the extension/stem arms. Ordered after that guard because its recovery (a
  // fully resolved path) also cures a trailing separator, while stripping here
  // would leave the ".." standing and demand a second correction.
  const separatorTrimmedPath = suppliedPath.replace(/[\\/]+$/, "");
  if (separatorTrimmedPath !== suppliedPath && separatorTrimmedPath !== "") {
    // Trimming "checkout/" leaves a token that now reads as a saved-flow name,
    // and offering it bare would hand back a command for a DIFFERENT file —
    // `.argent/flows/checkout.yaml` rather than the `./checkout` this argument
    // names. Keep the hint in the form the argument was written in.
    const hint = SAFE_FLOW_NAME.test(separatorTrimmedPath)
      ? `.${path.sep}${separatorTrimmedPath}`
      : separatorTrimmedPath;
    return refuse(
      `E2E test path must not end in a path separator — the separator claims a directory, ` +
        `which the kernel would refuse to open as a file, so the CLI would ${sub} a file ` +
        `this string does not name: ${suppliedPath}\n` +
        `Did you mean: argent e2e ${sub} ${shellQuoteArg(hint)}`
    );
  }
  if (path.extname(suppliedPath) !== ".yaml") {
    // A valid name never reaches here — resolveFlowRef already rewrote it to a
    // .yaml path — so a token still carrying neither a separator nor an
    // extension is a name the charset refused. Complain about the name it was
    // meant to be, not about a ".yaml" suffix the user never intended to type.
    // The bare ".yaml" arm goes first: naming the missing stem is the more
    // precise of the two complaints.
    const looksLikeName =
      !suppliedPath.includes("/") &&
      !suppliedPath.includes("\\") &&
      path.extname(suppliedPath) === "";
    if (path.basename(suppliedPath).toLowerCase() === ".yaml") {
      // path.extname treats a bare ".yaml" as an extensionless dotfile, so name the missing stem.
      return refuse(
        `E2E test filename must have a non-empty name containing only letters, numbers, "_", or "-": ${suppliedPath}`
      );
    }
    if (looksLikeName) {
      return refuse(
        `E2E test name must contain only letters, numbers, "_", or "-": ${suppliedPath}\n` +
          `Names ${sub} \`${E2E_DIRS.map((dir) => `${dir}/<name>.yaml`).join("` or `")}\`; pass a path ending in .yaml to ${sub} an e2e test file kept elsewhere.`
      );
    }
    if (path.extname(suppliedPath).toLowerCase() === ".yaml") {
      // On case-insensitive filesystems the path looks valid to the user, so name the real problem.
      return refuse(
        `E2E test extension must be lowercase .yaml, not ${path.extname(suppliedPath)}: ${suppliedPath}`
      );
    }
    return refuse(`E2E test path must end in .yaml: ${suppliedPath}`);
  }

  const flowName = path.basename(suppliedPath, ".yaml");
  if (!SAFE_FLOW_NAME.test(flowName)) {
    return refuse(
      `E2E test filename must have a non-empty name containing only letters, numbers, "_", or "-": ${suppliedPath}`
    );
  }

  const flowPath = resolvedPath;
  try {
    const stat = await fsp.stat(flowPath);
    if (!stat.isFile()) {
      return refuse(`E2E test path is not a file: ${flowPath}`);
    }
    await fsp.access(flowPath, fsConstants.R_OK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const detail = code === "ENOENT" ? "E2E test file not found" : "Could not read e2e test file";
    // Each form misses for its own reason. A name is the one form whose file
    // the user never spelled out, so the resolved path plus `flow list` settles
    // whether the flow is missing or the lookup went somewhere unexpected. A
    // path that missed may instead be a saved flow the operator addressed as if
    // it sat in the current directory — say so when it is.
    let recovery = "";
    if (code === "ENOENT") {
      recovery = fromName
        ? `\nNo e2e test named "${ref}" is saved in ${E2E_DIRS.join(" or ")} — run \`argent e2e list\` to see the saved tests.`
        : await savedFlowHint(sub, projectRoot, flowPath);
    }
    return refuse(`${detail}: ${flowPath}${recovery}`);
  }

  // The stat above matched the basename by the filesystem's rules, which on a
  // case-insensitive filesystem finds a file really named "Upper.YAML" for
  // "upper.yaml" — every name guard above would then have validated a spelling
  // that exists nowhere on disk, and the flow name that keys the report,
  // __baselines__/, and --output would be one no file carries. readdir, not
  // realpath: realpath rewrites a symlinked flow to its target's name, and
  // `run` deliberately accepts a symlink under the link's own name. The
  // basename is pure ASCII by this point (stem charset + ".yaml"), so
  // Unicode-normalizing filesystems cannot make the comparison lie. A readdir
  // failure (an execute-only parent directory lets stat through while refusing
  // the listing) skips the check rather than refusing a file the exact-named
  // contract may well be honoring.
  const suppliedBase = path.basename(flowPath);
  const siblings = await fsp.readdir(path.dirname(flowPath)).catch(() => null);
  if (siblings !== null && !siblings.includes(suppliedBase)) {
    const actual = siblings.find((name) => name.toLowerCase() === suppliedBase.toLowerCase());
    // Hint the real name only when `run` would accept it (a stem-case slip like
    // Checkout.yaml); an invalid real name (Upper.YAML) needs a rename, and
    // suggesting a command that will itself be refused helps no one.
    const actualRunnable =
      actual !== undefined &&
      path.extname(actual) === ".yaml" &&
      SAFE_FLOW_NAME.test(path.basename(actual, ".yaml"));
    // Answer in the form the operator used: someone who typed a name gets the
    // name that works, not a path into a directory they never spelled out. The
    // name is inside SHELL_SAFE_ARG by the check above, so it needs no quoting.
    const recovery = actualRunnable
      ? fromName
        ? `Did you mean: argent e2e ${sub} ${path.basename(actual!, ".yaml")}`
        : `Did you mean: argent e2e ${sub} ${shellQuoteArg(path.join(path.dirname(suppliedPath), actual!))}`
      : actual !== undefined
        ? `Rename ${actual} to ${suppliedBase} to ${sub} it — e2e test files must be lowercase .yaml.`
        : "Pass the e2e test file's name exactly as it appears on disk.";
    return refuse(
      `E2E test path must name the file as it appears on disk — this filesystem matched ` +
        `${JSON.stringify(suppliedBase)} case-insensitively` +
        `${actual !== undefined ? ` to ${JSON.stringify(actual)}` : ""}, so the test name ` +
        `(which keys the report, __baselines__/, and --output) would be one no file carries: ` +
        `${suppliedPath}\n${recovery}`
    );
  }

  return { kind: "file", path: flowPath, name: flowName };
}

type E2eFileEntry = { path: string; warning?: E2eFileWarning } & E2eTestTargets;

/**
 * Runnable e2e tests and suite manifests under `dir`, sorted by path relative
 * to it. Used by both `list` and a directory `run`. The recursive walk skips
 * `__baselines__`, dot-directories other than `.argent`, node_modules and
 * directory symlinks below `dir`.
 */
async function collectFlowFiles(
  dir: string,
  recursive: boolean
): Promise<{ files: E2eFileEntry[]; manifests: string[] }> {
  const found: E2eFileEntry[] = [];
  const manifests: string[] = [];
  const walk = async (current: string, rel: string): Promise<void> => {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const entryRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (
          recursive &&
          entry.name !== "__baselines__" &&
          entry.name !== "node_modules" &&
          (entry.name === ".argent" || !entry.name.startsWith("."))
        ) {
          // An unreadable subtree is skipped so the rest of the walk still
          // runs; only the top-level readdir failure aborts discovery.
          await walk(path.join(current, entry.name), entryRel).catch(() => {});
        }
        continue;
      }
      if (entry.name === SUITE_CONFIG_FILE) {
        manifests.push(entryRel);
        continue;
      }
      if (!entry.name.endsWith(".yaml")) continue;
      if (!SAFE_FLOW_NAME.test(path.basename(entry.name, ".yaml"))) continue;
      const filePath = path.join(current, entry.name);
      if (!(await isRunnableFlowFile(filePath))) continue;
      const { shape, ...targets } = await checkE2eTestShape(filePath);
      if (shape === "skip") continue;
      found.push({ path: entryRel, ...(shape !== "ok" && { warning: shape }), ...targets });
    }
  };
  await walk(dir, "");
  return {
    files: found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    manifests: manifests.sort(),
  };
}

/**
 * One run payload builder so single and batch runs cannot drift. A tool-server
 * that predates `e2e-execute` lists only `flow-execute`; the tools-client sends
 * the call there, so this CLI still works over a link to it.
 */
const RUN_TOOL_ID = "e2e-execute";

function buildRunPayload(
  flowPath: string,
  projectRoot: string,
  args: ReturnType<typeof parseRunArgs>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    e2e_test_path: flowPath,
    project_root: projectRoot,
    // Headless runs never block on the LLM prerequisite handshake.
    prerequisiteAcknowledged: true,
  };
  if (args.device) payload.device = args.device;
  if (args.deviceMap) payload.device_map = args.deviceMap;
  if (args.platform) payload.platform = args.platform;
  if (args.updateBaselines) payload.updateBaselines = true;
  if (args.vars) payload.vars = args.vars;
  return payload;
}

/** One NDJSON record — exactly one line. */
function writeJsonStreamRecord(record: Record<string, unknown>): void {
  console.log(JSON.stringify(record));
}

/**
 * A run whose routed tool-server never answered. Nothing ran, so it is a setup
 * error like the other can't-run exits, not a run error.
 */
class ToolServerUnreachableError extends Error {
  readonly errorCode = "TOOL_SERVER_UNREACHABLE";
  readonly errorKind = "network";
}

/** The stdout verdict for a ToolServerUnreachableError, in either runner. */
const UNREACHABLE_VERDICT = "not run (tool-server unreachable)";

/**
 * The fetch failures that end a request before a connection opens, by the
 * code on the error's `cause`, with the words the message gives each one.
 */
const CONNECT_FAILURES = new Map([
  ["ECONNREFUSED", "connection refused"],
  ["ENOTFOUND", "host not found"],
  ["EAI_AGAIN", "host not found"],
  ["ETIMEDOUT", "timed out"],
  ["UND_ERR_CONNECT_TIMEOUT", "timed out"],
  ["EHOSTUNREACH", "host unreachable"],
  ["ENETUNREACH", "host unreachable"],
]);

/**
 * `err` restated for the operator when it is a failed connect to the
 * tool-server that ARGENT_TOOLS_URL or `argent link` names; undefined
 * otherwise. ETIMEDOUT and the unreachable codes can also end an open
 * socket, where the run may have started, so a cause with a syscall other
 * than connect or DNS stays a run error. undici's connect timeout and a
 * dual-stack AggregateError carry no syscall. Routing is read only here,
 * after the failure, so no validation path waits on it.
 */
async function toolServerUnreachable(
  err: unknown
): Promise<ToolServerUnreachableError | undefined> {
  if (!(err instanceof TypeError)) return undefined;
  const cause = err.cause as { code?: unknown; syscall?: unknown } | undefined;
  const reason = typeof cause?.code === "string" ? CONNECT_FAILURES.get(cause.code) : undefined;
  const syscall = cause?.syscall;
  if (!reason || (syscall !== undefined && syscall !== "connect" && syscall !== "getaddrinfo")) {
    return undefined;
  }
  const routing = await getResolvedToolsUrl();
  if (routing.source === "none") return undefined;
  // With ARGENT_TOOLS_URL set over a link file, unsetting only the env var
  // routes through the link instead, so the recovery names both steps.
  const recovery =
    routing.source === "link"
      ? "Start the tool-server on the linked machine, or run `argent unlink`."
      : routing.shadowedLink
        ? "Start that tool-server, or unset ARGENT_TOOLS_URL and run `argent unlink` to use " +
          `the local one. A link to ${routing.shadowedLink.url} is also configured and ` +
          "takes over once the env var is unset."
        : "Start that tool-server, or unset ARGENT_TOOLS_URL to use the local one.";
  const setBy = routing.source === "env" ? "ARGENT_TOOLS_URL" : "argent link";
  return new ToolServerUnreachableError(
    `Could not reach the tool-server at ${routing.url} (set by ${setBy}): ${reason}.\n${recovery}`
  );
}

/** A failure's machine-readable half, under the names JSON output carries it by. */
function failureSignal(err: unknown): { error_code?: string; error_kind?: string } {
  if (!(err instanceof ToolInvocationError) && !(err instanceof ToolServerUnreachableError)) {
    return {};
  }
  return {
    ...(err.errorCode ? { error_code: err.errorCode } : {}),
    ...(err.errorKind ? { error_kind: err.errorKind } : {}),
  };
}

/**
 * A failure that produced no report, as the one record every machine mode
 * carries it by: --json-stream writes it on stdout, --json on stderr, so one
 * reader parses both.
 */
function errorRecord(
  err: unknown,
  message = err instanceof Error ? err.message : String(err)
): Record<string, unknown> {
  return { event: "error", error: message, ...failureSignal(err) };
}

/** Mirror a tool invocation failure without putting human text on stdout. */
function writeJsonStreamError(err: unknown): void {
  writeJsonStreamRecord(errorRecord(err));
}

/**
 * The tools client for a run. Under --json stderr carries one JSON object per
 * line, so the client's diagnostics go there as warning records, not prose.
 */
function runToolsClient(
  args: ReturnType<typeof parseRunArgs>,
  options: E2eCommandOptions
): ToolsClient {
  return createToolsClient({
    paths: options.paths,
    ...(args.secretsFile !== undefined ? { secretsFile: args.secretsFile } : {}),
    ...(args.json
      ? {
          onDiagnostic: (message: string) =>
            console.error(JSON.stringify({ event: "warning", warning: message })),
        }
      : {}),
  });
}

/** Save the recordings of passed, failed, and nested steps. A lost file is only a warning. */
async function saveAudioRecordings(
  steps: readonly StepReport[],
  baseUrl: ToolsClient["baseUrl"]
): Promise<void> {
  for (const step of steps) {
    const output = step?.result as { path?: unknown; steps?: unknown } | null | undefined;
    if (!output || typeof output !== "object") continue;
    if (Array.isArray(output.steps)) await saveAudioRecordings(output.steps, baseUrl);
    if (step.tool !== "audio-record-stop" || !isArtifactHandle(output.path)) continue;
    const { url, token } = await baseUrl();
    const { result } = await materializeArtifacts(output.path, { toolsUrl: url, authToken: token });
    if (typeof result !== "string") {
      console.error(`warning: could not save ${output.path.filename}`);
      continue;
    }
    output.path = result;
    step.artifacts = { ...step.artifacts, audio: result };
  }
}

/**
 * Durable diff output: copy failed-step images out of the tool-server's
 * cache before any renderer prints paths, so every output mode shows the
 * durable location. baseUrl is resolved lazily so a run without --output or a
 * recording makes no extra round-trip. Whatever handles remain print as
 * server-side paths.
 */
async function exportAndResolveArtifacts(
  report: FlowReport,
  outputDir: string | undefined,
  flowPath: string,
  baseUrl: ToolsClient["baseUrl"]
): Promise<void> {
  if (outputDir) {
    const { url, token } = await baseUrl();
    await exportFailureArtifacts(report, outputDir, flowPath, { toolsUrl: url, authToken: token });
  }
  await saveAudioRecordings(report.steps, baseUrl);
  resolveArtifactDisplayPaths(report);
}

/**
 * Why a flow the server rejected never ran, for the stdout ledger either
 * runner keeps. `error_kind: "validation"` marks any rejection scoped to the
 * one call, so it says nothing about the flow file — device resolution rejects
 * that way too (nothing matched the run, or several did and none was singled
 * out), and blaming perfectly good YAML on a simulator nobody started sends the
 * reader to the wrong file. Only a code whose subject IS the file licenses
 * "invalid e2e test"; an unrecognized one stays neutral and leaves the reason to
 * the stderr line beside it.
 */
function rejectionVerdict(code: string | undefined): string {
  switch (code) {
    case FAILURE_CODES.FLOW_FILE_INVALID:
    case FAILURE_CODES.FLOW_ENTRY_UNRECOGNIZED:
    case FAILURE_CODES.FLOW_E2E_HAS_PREREQUISITE:
      return "not run (invalid e2e test)";
    case FAILURE_CODES.FLOW_FILE_NEWER_VERSION:
      return "not run (needs a newer Argent)";
    case FAILURE_CODES.FLOW_DEVICE_RESOLUTION:
      return "not run (no device resolved)";
    case FAILURE_CODES.FLOW_REQUIREMENTS_UNMET:
      return "not run (requires not met)";
    case FAILURE_CODES.FLOW_RECORDING_OPEN:
      return "not run (recording open)";
    case FAILURE_CODES.FILE_INPUT_UPLOAD_FAILED:
      return "not run (upload failed)";
    default:
      return "not run (rejected)";
  }
}

/**
 * The warnings carried in `tool:` step results, at any depth: a nested
 * `e2e-execute name: X` that read .argent/e2e over a shadowed .argent/flows
 * file says so only in its result. No renderer reads results, so the run
 * prints these the way it prints its own shadow warning (see printWarnings).
 */
function nestedStepWarnings(steps: readonly StepReport[], into = new Set<string>()): string[] {
  for (const s of steps) {
    if (!s || typeof s.result !== "object" || s.result === null) continue;
    const { warning, steps: inner } = s.result as { warning?: unknown; steps?: unknown };
    if (typeof warning === "string" && warning !== s.warning) into.add(warning);
    if (Array.isArray(inner)) nestedStepWarnings(inner as StepReport[], into);
  }
  return [...into];
}

/** Stderr warning lines: a JSON record each under --json, prose otherwise. */
function printWarnings(warnings: readonly string[], json: boolean): void {
  for (const warning of warnings) {
    console.error(json ? JSON.stringify({ event: "warning", warning }) : `warning: ${warning}`);
  }
}

/**
 * Whether a wire value is a report the renderers can walk. They run past the
 * try on both runners, so a value this admits and they then throw on takes
 * down the whole ledger rather than one line of it — hence the elements are
 * checked too. A non-array `steps` throws on `for (… of report.steps)` and a
 * nullish element on the first field read off it; a primitive element throws
 * nowhere, which is worse — the verdict is the report's own `ok`, so `ok: true`
 * exits 0 over steps no renderer can read: renderReport prints a line of
 * `undefined` fields for each, and the batch's renderFailedSteps prints none.
 */
function isFlowReport(data: unknown): data is FlowReport {
  const steps = (data as FlowReport | undefined)?.steps;
  return Array.isArray(steps) && steps.every((step) => !!step && typeof step === "object");
}

/**
 * The baselines a run over a link returned that this client could not write,
 * as `<path>: <reason>`: the tools client leaves `{ path, error }` in place of
 * each one. They fail the run, whose report passed on baselines that are not
 * on disk.
 */
function unwrittenBaselines(report: FlowReport): string[] {
  const writes = (report as { baselineWrites?: unknown }).baselineWrites;
  if (!Array.isArray(writes)) return [];
  return writes.flatMap((write: unknown) => {
    const { path: file, error } = (write ?? {}) as { path?: unknown; error?: unknown };
    return typeof file === "string" && typeof error === "string" ? [`${file}: ${error}`] : [];
  });
}

/**
 * One flow's outcome in a directory run — also the --json aggregate entry. The
 * failure signal keeps --json-stream's spelling, so one consumer reads both;
 * `error` is prose assembled per failure, never a classification.
 */
interface BatchFlowResult {
  path: string;
  status: "pass" | "fail" | "skip";
  report?: FlowReport;
  error?: string;
  error_code?: string;
  error_kind?: string;
  /** Why a skipped test did not run; absent when the batch stopped. */
  reason?: string;
}

/** One `[i/n]` entry of a directory run. */
type BatchEntry =
  | { kind: "test"; path: string; suite?: Suite; invalidManifest?: string }
  | Extract<RunPlanEntry, { kind: "invalid-suite" }>;

const CHECK_TOOL_ID = "e2e-check";

/** One problem `argent e2e check` reports; `code` is the failure code `argent e2e run` would give. */
interface CheckProblem {
  file: string;
  /** The steps from the test to the problem: each level's number, `shutdown` for the `shutdown:` list, and what it holds (`run`, `e2e`, `when`). */
  at?: ({ step: number; shutdown?: boolean } & Record<string, string | number | boolean>)[];
  code?: string;
  message: string;
}

/** `at` as text, for example `step 7 > run: login.yaml: step 2`. */
function positionText(at: NonNullable<CheckProblem["at"]>): string {
  return at
    .map(({ step, shutdown, ...holds }) => {
      const position = `${shutdown === true ? "shutdown step" : "step"} ${step}`;
      const [kind, value] = Object.entries(holds)[0] ?? [];
      if (kind === undefined) return position;
      return `${position} > ${kind}${value === true ? "" : `: ${value}`}`;
    })
    .join(": ");
}

const INVALID_SUITE_SIGNAL = {
  error_code: FAILURE_CODES.FLOW_FILE_INVALID,
  error_kind: "validation",
};

/**
 * A directory run's flags for one of its tests: a multi-device test (one with
 * a top-level `devices:` map, whose names are `declared`) gets the `name=id`
 * bindings of its own names, a one-device test the plain device id, so one
 * command line serves tests with different names.
 */
function deviceArgsFor(
  args: ReturnType<typeof parseRunArgs>,
  declared: readonly string[] | undefined
): ReturnType<typeof parseRunArgs> {
  const { device, deviceMap, ...rest } = args;
  if (declared) {
    const own = Object.entries(deviceMap ?? {}).filter(([name]) => declared.includes(name));
    return own.length > 0 ? { ...rest, deviceMap: Object.fromEntries(own) } : rest;
  }
  return device !== undefined ? { ...rest, device } : rest;
}

/**
 * Run the discovered flows in `dir` sequentially. Prints each flow's failing
 * steps and warnings, then its outcome (no live step lines), then a flow-level
 * summary; a flow failing its steps — or one the tool-server rejects up front
 * (a bad YAML, an unparseable step, a device it cannot resolve, a refused
 * upload of one of its files) — lets the batch continue, while a transport
 * throw, a rejection the server does not mark as validation, or a reply that
 * is not a report stops it and counts the remaining flows skipped. The run
 * order and the suites come from planDirectoryRun.
 */
async function runFlowDirectory(
  dir: string,
  args: ReturnType<typeof parseRunArgs>,
  projectRoot: string,
  options: E2eCommandOptions
): Promise<void> {
  // Under --json stdout holds the aggregate alone, so each failure goes to
  // stderr as the record --json-stream would carry, never as prose.
  const printError = (message: string, err: unknown = message): void => {
    console.error(args.json ? JSON.stringify(errorRecord(err, message)) : message);
  };
  // Discovery fails before any call, so there is no aggregate to print, and
  // stdout stays empty rather than holding prose where a document is due.
  const reject = (message: string): Promise<never> => {
    printError(message);
    return exitAfterFlush(2);
  };
  let found: Awaited<ReturnType<typeof collectFlowFiles>>;
  try {
    found = await collectFlowFiles(dir, args.recursive);
  } catch {
    return reject(`Could not read e2e test directory: ${dir}`);
  }
  const plan = await planDirectoryRun(
    dir,
    found.files.map((file) => file.path),
    found.manifests
  );
  if (plan.entries.length === 0) {
    return reject(
      `No e2e tests found in ${dir}` +
        (args.recursive ? "" : "\nPass -r/--recursive to include subdirectories.")
    );
  }
  printWarnings(
    plan.unlisted.map((file) => unlistedWarning(file.path, file.suite.manifest)),
    args.json
  );
  const declaredNames = new Map(
    found.files.flatMap((file) => (file.devices ? [[file.path, Object.keys(file.devices)]] : []))
  );
  const runOrder = plan.entries.flatMap<BatchEntry>((entry) =>
    entry.kind === "test"
      ? [entry]
      : [
          entry,
          ...entry.tests.map((rel) => ({
            kind: "test" as const,
            path: rel,
            invalidManifest: entry.manifest,
          })),
        ]
  );
  // deviceArgsFor drops a binding no test declares, so a misspelled name
  // would otherwise leave its device auto-picked and the run green. A test this
  // CLI cannot read may declare any name: the run then goes ahead and reports it.
  const knownNames = new Set([...declaredNames.values()].flat());
  const unreadable = found.files.some((file) => file.warning === "syntax-error");
  const unmatched = Object.entries(args.deviceMap ?? {}).filter(([name]) => !knownNames.has(name));
  if (unmatched.length > 0 && !unreadable) {
    const flags = unmatched.map(([name, id]) => `--device ${name}=${id}`).join(", ");
    const verb = unmatched.length === 1 ? "names" : "name";
    return reject(
      knownNames.size > 0
        ? `${flags} ${verb} no device of the multi-device e2e tests in ${dir}. Their devices: ${[...knownNames].sort().join(", ")}.`
        : `${flags} ${verb} no device: no e2e test in ${dir} declares a devices: map.`
    );
  }
  // A plain id goes only to one-device tests; with none to take it, it would be dropped.
  const tests = runOrder.filter((entry) => entry.kind === "test");
  if (
    args.device !== undefined &&
    !unreadable &&
    tests.length > 0 &&
    tests.every((entry) => declaredNames.has(entry.path))
  ) {
    return reject(
      `--device ${args.device} goes to one-device e2e tests, and every e2e test in ${dir} declares a devices: map. ` +
        "Bind each of their names with --device <name>=<id>."
    );
  }

  const { callTool, baseUrl } = runToolsClient(args, options);

  const outputBase = args.output ? path.resolve(args.output) : undefined;
  const results: BatchFlowResult[] = [];
  const failures: FailedFlow[] = [];
  const batchStartedAt = Date.now();
  // The first failed test of each suite, whose later tests then do not run.
  const failedInSuite = new Map<Suite, string>();
  const recordRun = (result: BatchFlowResult, suite: Suite | undefined): void => {
    results.push(result);
    if (result.status === "fail" && suite && !suite.continueOnFailure) {
      failedInSuite.set(suite, result.path);
    }
  };
  const skip = (rel: string, outcome: string, reason?: string): void => {
    results.push({ path: rel, status: "skip", ...(reason !== undefined && { reason }) });
    if (!args.json) {
      console.log(
        `  ${STATUS_GLYPH.skip} ${outcome}${reason === undefined ? "" : `\n    ${reason}`}`
      );
    }
  };
  // A validation rejection is scoped to the one call, so the batch keeps
  // going. Anything the server does not mark that way — another kind, or none
  // at all — stops it, as does a transport throw: each remaining flow would
  // burn a run against the same wall.
  let stopped = false;
  // An unreachable tool-server stops the batch as a setup error (exit 2): the
  // flows after it would fail to connect the same way.
  let unreachable = false;
  for (const [i, entry] of runOrder.entries()) {
    const rel = entry.kind === "test" ? entry.path : entry.manifest;
    if (!args.json) console.log(`[${i + 1}/${runOrder.length}] ${rel}`);
    if (entry.kind === "invalid-suite") {
      const verdict = "not run (invalid suite config)";
      if (!args.json) console.log(`  ${STATUS_GLYPH.error} ${verdict}`);
      console.error(
        args.json
          ? JSON.stringify({ event: "error", error: entry.message, ...INVALID_SUITE_SIGNAL })
          : entry.message
      );
      results.push({ path: rel, status: "fail", error: entry.message, ...INVALID_SUITE_SIGNAL });
      failures.push({
        path: rel,
        headline: verdict,
        detail: entry.message,
        rerun: rerunCommand(path.join(dir, entry.dir), rel, projectRoot, {
          ...args,
          // Only the bindings its own tests declare: the re-run refuses the rest.
          deviceMap: Object.fromEntries(
            Object.entries(args.deviceMap ?? {}).filter(([name]) =>
              entry.tests.some((file) => declaredNames.get(file)?.includes(name))
            )
          ),
        }),
      });
      continue;
    }
    if (stopped) {
      skip(rel, "not run (batch stopped)");
      continue;
    }
    if (entry.invalidManifest !== undefined) {
      skip(rel, "skipped (invalid suite config)", `invalid suite config: ${entry.invalidManifest}`);
      continue;
    }
    const failedEarlier = entry.suite && failedInSuite.get(entry.suite);
    if (failedEarlier !== undefined) {
      skip(rel, "skipped (earlier test failed)", `earlier test failed: ${failedEarlier}`);
      continue;
    }
    const flowPath = path.join(dir, rel);
    const testArgs = deviceArgsFor(args, declaredNames.get(rel));
    const rerun = rerunCommand(flowPath, rel, projectRoot, testArgs);
    let report: FlowReport | undefined;
    try {
      // No onProgress: batch output is failures-only, never live step lines.
      const resp = await callTool(RUN_TOOL_ID, buildRunPayload(flowPath, projectRoot, testArgs));
      if (isFlowReport(resp.data)) report = resp.data;
    } catch (thrown) {
      const unreachableErr = await toolServerUnreachable(thrown);
      const err = unreachableErr ?? thrown;
      const message = err instanceof Error ? err.message : String(err);
      const toolErr = err instanceof ToolInvocationError ? err : undefined;
      if (toolErr?.errorCode === FAILURE_CODES.FLOW_REQUIREMENTS_UNMET) {
        // A skip is an outcome, not a tool error, so drop the tool-server's `[Tool:<id>] ` prefix.
        skip(rel, "skipped (requires not met)", message.replace(/^\[Tool:[^\]]+\] /, ""));
        continue;
      }
      const rejectedThisFlowOnly = toolErr?.errorKind === "validation";
      const verdict = unreachableErr
        ? UNREACHABLE_VERDICT
        : rejectedThisFlowOnly
          ? rejectionVerdict(toolErr?.errorCode)
          : "did not finish (run error)";
      // A verdict on stdout for every entry, next to the `[i/n]` header stdout
      // already carries. The detail goes to stderr, so without this line a
      // redirected stdout log shows this flow's header followed by the next
      // flow's — an entry that reads as if it never ran, while the final tally
      // still counts it failed and names nothing. Verdict before detail, as the
      // single-flow runner prints them, so a merged log reads the same way.
      if (!args.json) console.log(`  ${STATUS_GLYPH.error} ${verdict}`);
      printError(message, err);
      recordRun({ path: rel, status: "fail", error: message, ...failureSignal(err) }, entry.suite);
      failures.push({ path: rel, headline: verdict, detail: message, rerun });
      if (!rejectedThisFlowOnly) stopped = true;
      if (unreachableErr) unreachable = true;
      continue;
    }
    if (!report) {
      const message = `"${rel}" did not produce a run report.`;
      const verdict = "did not finish (no run report)";
      if (!args.json) console.log(`  ${STATUS_GLYPH.error} ${verdict}`);
      printError(message);
      recordRun({ path: rel, status: "fail", error: message }, entry.suite);
      failures.push({ path: rel, headline: verdict, detail: message, rerun });
      stopped = true;
      continue;
    }
    printWarnings(nestedStepWarnings(report.steps), args.json);
    // Key exports by the flow's subdirectory so recursive same-stem flows
    // cannot clobber each other (exportFailureArtifacts keys by stem only).
    await exportAndResolveArtifacts(
      report,
      outputBase ? path.join(outputBase, path.dirname(rel)) : undefined,
      flowPath,
      baseUrl
    );
    recordRun({ path: rel, status: report.ok ? "pass" : "fail", report }, entry.suite);
    if (!report.ok) failures.push({ path: rel, ...summarizeFailure(report), rerun });
    if (!args.json) {
      for (const line of renderFailedSteps(report)) console.log(line);
      console.log(`  ${renderSummary(report, { withDevice: true })}`);
    }
  }

  const counts = {
    total: results.length,
    passed: results.filter((r) => r.status === "pass").length,
    failed: results.filter((r) => r.status === "fail").length,
    skipped: results.filter((r) => r.status === "skip").length,
  };
  const durationMs = Date.now() - batchStartedAt;
  // All tests skipped is as likely a wrong target or a mistyped `requires:` as intended.
  const noneRan = counts.passed === 0 && counts.failed === 0;
  if (args.json) {
    console.log(
      JSON.stringify(
        // `flows` is the deprecated spelling of `e2eTests`.
        {
          ok: counts.failed === 0 && !noneRan,
          ...counts,
          durationMs,
          e2eTests: results,
          flows: results,
        },
        null,
        2
      )
    );
  } else {
    for (const line of renderFailedFlows(failures)) console.log(line);
    console.log(`\n${renderBatchSummary(counts, durationMs)}`);
    if (noneRan) console.error(`No e2e test in ${dir} ran on the selected target.`);
  }
  return exitAfterFlush(unreachable || noneRan ? 2 : counts.failed === 0 ? 0 : 1);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** `e2e check`: the problems `e2e run` would refuse a test for before it touches a device. */
async function e2eCheck(argv: string[], options: E2eCommandOptions): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    await printHelp();
    return;
  }
  let ref: string;
  let json: boolean;
  let vars: Record<string, string> | undefined;
  try {
    const parsed = parseCommandArgs(argv, CHECK_OPTIONS);
    if (parsed.positionals.length > 1) {
      throw new UsageError(
        `unexpected argument ${JSON.stringify(parsed.positionals[1])}; e2e check takes one e2e test name or YAML file path`
      );
    }
    if (!parsed.positionals[0]) {
      throw new UsageError(
        "argent e2e check <test|test.yaml> requires an e2e test name or a YAML file path."
      );
    }
    ref = parsed.positionals[0];
    json = parsed.options.json === true;
    if (parsed.options.var !== undefined) vars = parseVarFlags(parsed.options.var as string[]);
  } catch (err) {
    if (!(err instanceof UsageError) && !(err instanceof FlagParseException)) throw err;
    console.error(
      argv.some((tok) => tok === "--json" || tok.startsWith("--json="))
        ? JSON.stringify(errorRecord(err.message))
        : `Error: ${err.message}\nRun \`argent e2e --help\`.`
    );
    return exitAfterFlush(2);
  }
  const fail = (message: string, err: unknown = message): Promise<never> => {
    console.error(json ? JSON.stringify(errorRecord(err, message)) : message);
    return exitAfterFlush(2);
  };

  const projectRoot = process.cwd();
  const { suppliedPath, fromName, shadowed } = await resolveFlowRef(ref, projectRoot);
  if (shadowed !== undefined) printWarnings([e2eShadowWarning(suppliedPath, shadowed)], json);
  const target = await resolveE2eTarget(
    "check",
    ref,
    { suppliedPath, fromName },
    projectRoot,
    false
  );
  if (target.kind === "refused") return fail(target.message);
  if (target.kind === "directory") {
    return fail(
      `e2e check takes an e2e test name or a YAML file path, not a directory: ${suppliedPath}`
    );
  }

  const client = createToolsClient({ paths: options.paths });
  const toolError = async (err: unknown): Promise<never> => {
    const unreachable = await toolServerUnreachable(err);
    if (unreachable) return fail(unreachable.message, unreachable);
    return fail(err instanceof Error ? err.message : String(err), err);
  };
  try {
    if ((await client.fetchTool(CHECK_TOOL_ID)) === null) {
      return fail(
        `The tool-server has no ${CHECK_TOOL_ID} tool, because it runs an older Argent version. ` +
          "Restart the local tool-server, or update Argent on the linked one."
      );
    }
  } catch (err) {
    return toolError(err);
  }
  let problems: CheckProblem[];
  try {
    const resp = await client.callTool(CHECK_TOOL_ID, {
      e2e_test_path: target.path,
      project_root: projectRoot,
      ...(vars !== undefined && { vars }),
    });
    const found = (resp.data as { problems: Omit<CheckProblem, "file">[] }).problems;
    problems = found.map((problem) => ({ file: suppliedPath, ...problem }));
  } catch (err) {
    // A refusal of the test, for example a mis-cased file name, as `run` treats it.
    if (!(err instanceof ToolInvocationError) || err.errorKind !== "validation") {
      return toolError(err);
    }
    problems = [
      {
        file: suppliedPath,
        ...(err.errorCode !== undefined && { code: err.errorCode }),
        message: err.message.replace(/^\[Tool:[^\]]+\] /, ""),
      },
    ];
  }

  if (json) {
    const ok = problems.length === 0;
    console.log(JSON.stringify({ ok, e2eTests: [{ path: suppliedPath, ok, problems }] }, null, 2));
  } else {
    for (const problem of problems) {
      console.error(
        `${problem.file}: ${problem.at === undefined ? "" : `${positionText(problem.at)}: `}${problem.message}`
      );
    }
    console.log(
      problems.length === 0
        ? "OK: no problems in 1 e2e test"
        : `${plural(problems.length, "error")} in 1 of 1 e2e test`
    );
  }
  return exitAfterFlush(problems.length === 0 ? 0 : 1);
}

export async function e2e(argv: string[], options: E2eCommandOptions): Promise<void> {
  const [sub, ...rest] = argv;

  if (!sub || sub === "--help" || sub === "-h") {
    await printHelp();
    return;
  }

  const flagGiven = (flag: string): boolean =>
    rest.some((tok) => tok === flag || tok.startsWith(`${flag}=`));

  if (sub === "list") {
    if (rest.includes("--help") || rest.includes("-h")) {
      await printHelp();
      return;
    }
    let json: boolean;
    let listDir: string | undefined;
    let recursive: boolean;
    try {
      const parsed = parseCommandArgs(rest, LIST_OPTIONS);
      if (parsed.positionals.length > 1) {
        throw new UsageError(
          `unexpected argument ${JSON.stringify(parsed.positionals[1])}; e2e list takes at most one directory path`
        );
      }
      json = parsed.options.json === true;
      listDir = parsed.positionals[0];
      if (listDir === "") throw new UsageError("e2e list requires a non-empty directory path");
      recursive = parsed.options.recursive === true;
      if (recursive && listDir === undefined) {
        throw new UsageError("e2e list --recursive requires a directory path");
      }
    } catch (err) {
      if (!(err instanceof UsageError)) throw err;
      console.error(
        flagGiven("--json")
          ? JSON.stringify(errorRecord(err.message))
          : `Error: ${err.message}\nRun \`argent e2e --help\`.`
      );
      return exitAfterFlush(2);
    }
    const listFail = (message: string): Promise<never> => {
      console.error(json ? JSON.stringify(errorRecord(message)) : message);
      return exitAfterFlush(2);
    };
    if (listDir?.split(/[\\/]+/).includes("..")) {
      return listFail(
        `E2E test directory must not contain ".." segments - they are collapsed without following symlinks, ` +
          `so the path can name a different directory than the one your shell opens: ${listDir}\n` +
          "Pass the fully resolved path to the directory."
      );
    }
    type ListEntry = {
      path: string;
      name?: string;
      legacy?: boolean;
      shadowedBy?: string;
      suite?: string;
      warning?: E2eFileWarning | "invalid-suite-config" | "not-in-suite";
    } & E2eTestTargets;
    // Plain mode leaves out of stdout the tests a suite config keeps from running.
    const rows: { entry: ListEntry; listed: boolean; notes: string[] }[] = [];
    const byName = new Map<string, string>();
    let anyDir = false;
    const dirs = listDir === undefined ? E2E_DIRS : [listDir];
    for (const dir of dirs) {
      let found: Awaited<ReturnType<typeof collectFlowFiles>>;
      try {
        found = await collectFlowFiles(path.resolve(dir), listDir === undefined || recursive);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (listDir === undefined && (code === "ENOENT" || code === "ENOTDIR")) continue;
        return listFail(
          code === "ENOENT"
            ? `E2E test directory not found: ${dir}`
            : code === "ENOTDIR"
              ? `E2E test path is not a directory: ${dir}`
              : `Could not read e2e test directory: ${dir}`
        );
      }
      anyDir = true;
      const files = new Map(found.files.map((file) => [file.path, file]));
      const plan = await planDirectoryRun(
        path.resolve(dir),
        found.files.map((file) => file.path),
        found.manifests
      );
      const show = (rel: string): string => optionSafePath(path.join(dir, rel));
      const add = (
        rel: string,
        inSuite: boolean,
        notRun?: { warning: "invalid-suite-config" | "not-in-suite"; notes: string[] }
      ): void => {
        const shown = show(rel);
        const file = files.get(rel);
        const fileWarning = file?.warning;
        const warning = notRun?.warning ?? fileWarning;
        let entry: ListEntry;
        if (listDir !== undefined) {
          entry = { path: shown };
        } else {
          // Only a file directly in the directory is reachable by name.
          const name = path.dirname(rel) === "." ? path.basename(rel, ".yaml") : undefined;
          const shadowedBy = name === undefined ? undefined : byName.get(name);
          if (name !== undefined && shadowedBy === undefined) byName.set(name, shown);
          entry = {
            path: shown,
            ...(name !== undefined && { name }),
            legacy: dir !== E2E_DIR,
            ...(shadowedBy !== undefined && { shadowedBy }),
          };
        }
        if (inSuite) entry.suite = optionSafePath(path.dirname(path.join(dir, rel)));
        if (warning !== undefined) entry.warning = warning;
        if (file?.requires) entry.requires = file.requires;
        if (file?.devices) entry.devices = file.devices;
        const notes = notRun?.notes ?? [
          ...(entry.shadowedBy === undefined
            ? []
            : [`warning: ${shown} is shadowed by ${entry.shadowedBy} when run by name`]),
          ...(fileWarning === undefined
            ? []
            : [`warning: ${shown} ${E2E_FILE_WARNING_TEXT[fileWarning]}`]),
        ];
        rows.push({ entry, listed: notRun === undefined, notes });
      };
      for (const [i, entry] of plan.entries.entries()) {
        if (entry.kind === "invalid-suite") {
          const manifest = show(entry.manifest);
          if (entry.tests.length === 0) {
            // With no test to carry the warning, the manifest gets its own entry.
            rows.push({
              entry: {
                path: manifest,
                ...(listDir === undefined && { legacy: dir !== E2E_DIR }),
                suite: show(entry.dir),
                warning: "invalid-suite-config",
              },
              listed: false,
              notes: [`warning: ${manifest}: ${entry.error}`],
            });
          }
          for (const [j, rel] of entry.tests.entries()) {
            add(rel, true, {
              warning: "invalid-suite-config",
              notes: [
                ...(j === 0 ? [`warning: ${manifest}: ${entry.error}`] : []),
                `  not listed: ${show(rel)}`,
              ],
            });
          }
          continue;
        }
        add(entry.path, entry.suite !== undefined);
        const next = plan.entries[i + 1];
        if (entry.suite === undefined || (next?.kind === "test" && next.suite === entry.suite)) {
          continue;
        }
        for (const file of plan.unlisted.filter((f) => f.suite === entry.suite)) {
          add(file.path, true, {
            warning: "not-in-suite",
            notes: [`warning: ${unlistedWarning(show(file.path), show(file.suite.manifest))}`],
          });
        }
      }
    }
    if (json) {
      const doc = {
        e2eTests: rows.map((row) => row.entry),
        ...(!anyDir && { warning: "no-e2e-directory" }),
      };
      console.log(JSON.stringify(doc, null, 2));
      return;
    }
    const listed = rows.filter((row) => row.listed).map((row) => row.entry);
    if (!anyDir) {
      console.error(
        `warning: no ${E2E_DIRS.join(" or ")} directory in the current working directory`
      );
    } else if (rows.length === 0) {
      // Stdout stays empty so `list | xargs -n1 run` runs nothing.
      console.error(
        `No e2e tests found in ${listDir ?? E2E_DIRS.join(" or ")}` +
          (listDir === undefined || recursive
            ? ""
            : "\nPass -r/--recursive to include subdirectories.")
      );
    } else {
      // Bare paths on stdout so `list | xargs -n1 run` works; notes go to stderr.
      if (listed.length > 0) console.log(listed.map((entry) => entry.path).join("\n"));
      for (const note of rows.flatMap((row) => row.notes)) console.error(note);
      const legacyCount = listed.filter((entry) => entry.legacy).length;
      if (legacyCount > 0) {
        console.error(
          `note: ${legacyCount} test${legacyCount === 1 ? "" : "s"} listed from .argent/flows (legacy); move ${legacyCount === 1 ? "it" : "them"} to .argent/e2e`
        );
      }
    }
    return;
  }

  if (sub === "check") return e2eCheck(rest, options);

  if (sub !== "run") {
    console.error(`Unknown e2e subcommand "${sub}". Run \`argent e2e --help\`.`);
    return exitAfterFlush(2);
  }

  // The output mode is read off raw argv, since parsing can fail on a later
  // token. Once streaming is requested stdout belongs exclusively to NDJSON,
  // so help goes to stderr as the diagnostic it is. --json reads stderr as
  // records, so a usage error there is the record alone, with no help.
  const jsonStream = flagGiven("--json-stream");
  const json = !jsonStream && flagGiven("--json");
  // Checked before parseRunArgs so --help wins even when it trails a
  // value-taking flag (`--device --help` would otherwise throw "requires a
  // value" instead of printing help).
  if (rest.includes("--help") || rest.includes("-h")) {
    await printHelp(jsonStream);
    return;
  }
  const usageError = async (message: string, prose: string): Promise<never> => {
    if (json) {
      console.error(JSON.stringify(errorRecord(message)));
      return exitAfterFlush(2);
    }
    if (jsonStream) writeJsonStreamError(message);
    console.error(prose);
    await printHelp(jsonStream);
    return exitAfterFlush(2);
  };
  let args: ReturnType<typeof parseRunArgs>;
  try {
    args = parseRunArgs(rest);
  } catch (err) {
    if (err instanceof FlagParseException) {
      return usageError(err.message, `Error: ${err.message}\n`);
    }
    throw err;
  }
  if (!args.flowRef) {
    const message =
      "argent e2e run <test|test.yaml|dir> requires an e2e test name, a YAML file path, or a directory path.";
    return usageError(message, message);
  }

  // A failure with no report. --json-stream mirrors it on stdout as a record
  // and keeps the human line on stderr; --json owns stdout for the report
  // alone, so its stderr carries the same record instead of prose, and one
  // reader parses both modes.
  const fail = (message: string, code: number, err: unknown = message): Promise<never> => {
    if (jsonStream) writeJsonStreamError(err);
    console.error(args.json ? JSON.stringify(errorRecord(err, message)) : message);
    return exitAfterFlush(code);
  };

  // Read once up front, so a typo stops the run before any device work; each
  // call reads the file again, as it does the default sources.
  if (args.secretsFile !== undefined) {
    try {
      secretsFileSource(args.secretsFile);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), 2, err);
    }
  }

  const projectRoot = process.cwd();
  // From here a name is indistinguishable from a path the user typed: one set
  // of guards, one resolved identity, one run (see resolveFlowRef). `fromName`
  // survives only to aim the not-found recovery, since a name resolves
  // somewhere the user never spelled out.
  const { suppliedPath, fromName, shadowed } = await resolveFlowRef(args.flowRef, projectRoot);
  if (shadowed !== undefined) {
    printWarnings([e2eShadowWarning(suppliedPath, shadowed)], args.json);
  }
  const target = await resolveE2eTarget(
    "run",
    args.flowRef,
    { suppliedPath, fromName },
    projectRoot,
    args.recursive
  );
  if (target.kind === "refused") return fail(target.message, 2);
  if (target.kind === "directory") {
    if (args.jsonStream) {
      return fail("--json-stream supports a single e2e test; directory runs are not supported.", 2);
    }
    return runFlowDirectory(target.path, args, projectRoot, options);
  }
  const { path: flowPath, name: flowName } = target;

  const { callTool, baseUrl } = runToolsClient(args, options);

  const payload = buildRunPayload(flowPath, projectRoot, args);

  // Live rendering: each step line prints the moment the step completes. When
  // no progress events fire, `liveSteps` stays zero and the buffered renderer
  // below owns the whole report.
  let liveSteps = 0;
  let liveIndex = 0;
  let liveShutdown = false;
  const onStepReport = (event: unknown): void => {
    const s = event as StepReport;
    if (args.jsonStream) {
      writeJsonStreamRecord({ event: "progress", data: s });
      return;
    }
    if (liveSteps === 0) console.log(`E2E test "${flowName}"`);
    liveSteps++;
    if (s.shutdown === true && !liveShutdown) {
      liveShutdown = true;
      console.log(SHUTDOWN_HEADER);
    }
    if (s.kind === "echo") {
      const line = renderEchoLine(s);
      if (line) console.log(line);
      return;
    }
    liveIndex++;
    console.log(renderStepLine(s, liveIndex, flowName));
    if (s.warning) console.log(renderUnderStepLine(s, liveIndex, `⚠ ${s.warning}`));
    for (const line of renderScriptLogLines(s, liveIndex)) console.log(line);
  };

  let report: FlowReport;
  try {
    const resp = await callTool(
      RUN_TOOL_ID,
      payload,
      args.json ? undefined : { onProgress: onStepReport }
    );
    // Deliberately NOT materialized here: the CLI prints artifact paths as text
    // and renders no images, so deep-walking the report would download every
    // tool-step screenshot and all three PNGs of each failed snapshot just to
    // show a path. Only what --output copies is fetched, below.
    report = resp.data as FlowReport;
  } catch (err) {
    const unreachableErr = await toolServerUnreachable(err);
    // The same stdout verdict a directory run gives every entry. Live step
    // lines make the gap worse here: the last thing a redirected log holds is
    // a passing step, so a run that died reads as one that passed and got cut
    // off. The header is the flow's name, printed by the first step event or
    // here when the run failed before any of them. Streaming mode owns stdout,
    // so no prose verdict there either.
    if (!args.json && !args.jsonStream) {
      if (liveSteps === 0) console.log(`E2E test "${flowName}"`);
      console.log(
        `  ${STATUS_GLYPH.error} ` +
          (unreachableErr
            ? UNREACHABLE_VERDICT
            : err instanceof ToolInvocationError && err.errorKind === "validation"
              ? rejectionVerdict(err.errorCode)
              : "did not finish (run error)")
      );
    }
    if (unreachableErr) return fail(unreachableErr.message, 2, unreachableErr);
    return fail(err instanceof Error ? err.message : String(err), 1, err);
  }

  if (!isFlowReport(report)) {
    if (!args.json && !args.jsonStream) {
      if (liveSteps === 0) console.log(`E2E test "${flowName}"`);
      console.log(`  ${STATUS_GLYPH.error} did not finish (no run report)`);
    }
    return fail(`"${flowName}" did not produce a run report.`, 2);
  }
  printWarnings(nestedStepWarnings(report.steps), args.json);

  try {
    await exportAndResolveArtifacts(
      report,
      args.output ? path.resolve(args.output) : undefined,
      flowPath,
      baseUrl
    );
  } catch (err) {
    if (!args.jsonStream) throw err;
    return fail(err instanceof Error ? err.message : String(err), 2, err);
  }

  if (args.jsonStream) {
    writeJsonStreamRecord({ event: "result", data: report });
  } else if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (liveSteps > 0) {
    // Steps already printed live — emit only what the final report knows: the
    // prerequisite note, materialized artifact paths, and the summary.
    if (report.executionPrerequisite) console.log(`  assumes: ${report.executionPrerequisite}`);
    for (const line of renderArtifactLines(report)) console.log(line);
    for (const line of renderSingleFailure(report)) console.log(line);
    console.log(`\n${renderSummary(report, { withDevice: true })}`);
  } else {
    console.log(renderReport(report));
  }
  return exitAfterFlush(report.ok ? 0 : 1);
}
