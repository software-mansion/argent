import * as path from "node:path";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import {
  baselineKeyFor,
  canonicalToolId,
  FAILURE_CODES,
  FailureError,
  type ClientFileDirective,
  type DeviceInfo,
  type Registry,
  type ToolContext,
} from "@argent/registry";
import type { DescribeTreeData } from "../describe/contract";
import { claimKey } from "../../utils/device-claims";
import { withKeyedLock } from "../../utils/keyed-lock";
import { sleepOrAbort } from "../../utils/timing";
import {
  appendStepToFlow,
  describeSelector,
  isLinkedRecorderCall,
  isBeforeVersion3,
  keepRecordingOutput,
  parseFlow,
  recordingOutput,
  recordingSessionState,
  stepLineRan,
  validateFlow,
  type FlowFile,
  type FlowSavedTo,
  type FlowSelector,
  type FlowStep,
  type RecordedBlock,
  type RecordingSession,
} from "./flow-utils";
import { settleTree, type SelectorResolution } from "./flow-actions";
import { assertDeviceMeetsRequires, resolveFlowDevice } from "./flow-device";
import { walkSteps } from "./flow-preflight";
import {
  assertUploadSelfContained,
  restoreLaunch,
  runRecordingStep,
  SCREEN_READING_STEPS,
  type RecordingRunState,
  type StepReport,
} from "./flow-run";
import { summarizeShutdownStep, summarizeStep } from "./flow-step-definitions";
import { elementLine, renderFlowTree } from "./flow-tree-text";
import { RECORDING_TOOL_IDS } from "./flow-add-step";
import { ClientProjectAccess, clientBaselineDir, type StagedBaselineWrite } from "./project-access";
import {
  holdRecordingDevice,
  reserveRecordingDevice,
  touchRecordingDevice,
} from "./recording-device";

/** What a step line matched for one selector: `matched` is absent when nothing did. */
interface ResolvedSelector {
  /** The selector as `describeSelector` writes it. */
  selector: string;
  /** The element line of `e2e-tree`, with its frame. */
  matched?: string;
}

/** The answer of a step line. */
export interface StepLineResult {
  message: string;
  /**
   * The snapshot baselines the saved step wrote. `replaced`: a file was there
   * before, from an older take.
   */
  baselines?: { path: string; replaced: boolean }[];
  /** Over a link: the baselines the saved step wrote, for the client to write. */
  baselineWrites?: ClientFileDirective[];
  /** The saved step as the finish summary writes it. Absent when nothing was saved. */
  recorded?: string;
  stepCount?: number;
  savedTo?: FlowSavedTo;
  /** A `tool:` or `system-settings:` step: what the tool answered, also when the step failed. */
  toolResult?: unknown;
  resolved: ResolvedSelector[];
  warning?: string;
  /**
   * The `e2e-tree` text of the screen after the step: by default after a step
   * that passed, and after a failed step that changed the screen.
   */
  tree?: string;
}

export interface StepLineParams {
  udid: string;
  step: FlowStep;
  shutdown?: boolean;
  tree?: boolean;
}

/**
 * Step lines of one recording run one at a time: each starts from the run
 * state the one before it left. Keyed by the recording's flow key, apart from
 * the flow-file lock, which an append takes on its own.
 */
const stepLineLocks = new Map<string, Promise<unknown>>();

/** The wait before the tree of `tree: true`, for the screen to start a change the step caused. */
const TREE_DELAY_MS = 300;

function invalidStep(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.FLOW_FILE_INVALID,
    failure_stage: "flow_add_step_line_parse",
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

function refusedStep(message: string, stage: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

/**
 * Parse the YAML of one step, as it is under `steps:`, with the parser of an
 * e2e test file. A list of one item is that item.
 */
export function parseStepLine(text: string): FlowStep {
  let value: unknown;
  try {
    value = yamlParse(text);
  } catch (err) {
    throw invalidStep(
      `Nothing ran: the step is not valid YAML: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) {
      throw invalidStep(
        `Nothing ran. Send one step. The text holds ${value.length} ${value.length === 1 ? "step" : "steps"}.`
      );
    }
    value = value[0];
  }
  if (value === null || value === undefined) throw invalidStep("Nothing ran. Send one step.");
  let flow: FlowFile;
  try {
    // The options of `serializeFlow`: a block scalar would lose a trailing space
    // of a multi-line value's last line.
    flow = parseFlow(
      yamlStringify(
        { version: 3, steps: [value] },
        { blockQuote: false, doubleQuotedMinMultiLineLength: Infinity }
      )
    );
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).replace(
      /^Invalid e2e test file: /,
      ""
    );
    throw invalidStep(`Nothing ran: the step is not valid: ${message}`);
  }
  return flow.steps[0]!;
}

/** Why a step line cannot run as sent, or undefined. */
function stepRefusal(step: FlowStep): { message: string; stage: string } | undefined {
  for (const { step: s } of walkSteps([step])) {
    // It would write into this recording, or end it.
    if (s.kind === "tool" && RECORDING_TOOL_IDS.has(canonicalToolId(s.name))) {
      return {
        message: `Nothing ran: ${s.name} is a recording tool, so a step cannot run it. Call it directly.`,
        stage: "flow_add_step_line_recorder",
      };
    }
    // A read changes nothing, so a replay has nothing to repeat.
    if (s.kind === "tool" && canonicalToolId(s.name) === "system-settings" && !s.args?.settings) {
      return {
        message:
          "Nothing ran: a system-settings call without settings only reads them, so there is " +
          "nothing to replay. To read settings, call system-settings directly. To record a " +
          "change, send a system-settings: step.",
        stage: "flow_add_step_line_read_only",
      };
    }
  }
  return undefined;
}

/** Over a link: the files the client sent with the call, as a run of the step reads them. */
type ClientFiles = NonNullable<Parameters<typeof runRecordingStep>[2]["client"]>;

/**
 * The files of a step line over a link: those the client sent with the call,
 * anchored on the recording's real file on the client, which the client sends
 * too. A step that a replay over the link refuses is refused here, and so is
 * every step that reads project files from a client that did not send the
 * recording: an older client sends an empty list.
 */
function clientFiles(
  registry: Registry,
  ctx: ToolContext | undefined,
  session: RecordingSession,
  step: FlowStep
): ClientFiles {
  const project = new ClientProjectAccess(ctx?.fileInputs?.project_root?.members ?? {});
  const self = project.member(path.dirname(session.filePath), path.basename(session.filePath));
  const canonical = self?.canonical ?? session.filePath;
  assertUploadSelfContained(
    registry,
    { executionPrerequisite: "", steps: [step] },
    self && { project, rootCanonical: canonical },
    {
      subject: "This step",
      arrival: "it arrived over a link",
      remedy:
        "Record the e2e test on the computer that runs the tool-server, with no link and no " +
        "ARGENT_TOOLS_URL, so that the tool-server reads the files in place.",
    }
  );
  const key = baselineKeyFor(canonical, session.name);
  return { project, canonical, baselineDir: clientBaselineDir(canonical, key, self?.baselineDir) };
}

/** The flow with `step` added to `block`, for the checks a save makes. */
function withStep(flow: FlowFile, step: FlowStep, block: RecordedBlock): FlowFile {
  return block === "shutdown"
    ? { ...flow, shutdown: [...(flow.shutdown ?? []), step] }
    : { ...flow, steps: [...flow.steps, step] };
}

/**
 * The refusals of a step line that need no lock: each one runs nothing. A
 * `shutdown: true` call makes them before it runs a queued fragment shutdown.
 */
export async function checkStepLine(
  registry: Registry,
  ctx: ToolContext | undefined,
  session: RecordingSession,
  params: StepLineParams
): Promise<{ device: DeviceInfo; client?: ClientFiles }> {
  if (isBeforeVersion3(session.flow)) {
    throw invalidStep("Nothing ran. Step lines record version 3 e2e tests only.");
  }
  const refusal = stepRefusal(params.step);
  if (refusal) throw refusedStep(refusal.message, refusal.stage);
  const client = isLinkedRecorderCall(session, ctx)
    ? clientFiles(registry, ctx, session, params.step)
    : undefined;
  const device = await resolveFlowDevice(registry, ctx, { device: params.udid });
  await assertDeviceMeetsRequires(device, session.flow.requires);
  boundRun(session, device);
  return { device, ...(client && { client }) };
}

/** One device for each recording, from its start: the run state describes it. */
function boundRun(session: RecordingSession, device: DeviceInfo): RecordingRunState {
  const run = session.runner?.state;
  if (!run || claimKey(run.device.id) !== claimKey(device.id)) {
    throw refusedStep(
      run
        ? `Nothing ran. This recording runs on ${run.device.id}. Send its steps to that device.`
        : "Nothing ran. This recording has no device. Start it again with udid.",
      "flow_add_step_line_device"
    );
  }
  return run;
}

/**
 * Run one YAML step on the recording's device with the code of a replay, and
 * save it in the e2e test file only when it passes.
 */
export async function addStepLine(
  registry: Registry,
  ctx: ToolContext | undefined,
  session: RecordingSession,
  params: StepLineParams
): Promise<StepLineResult> {
  const block: RecordedBlock = params.shutdown ? "shutdown" : "steps";
  const { step } = params;
  const { device, client } = await checkStepLine(registry, ctx, session, params);

  return withKeyedLock(stepLineLocks, session.key, async () => {
    const run = boundRun(session, device);
    // Before the step runs, against the file as the step lines before this
    // one left it: a launch that the file would refuse (an e2e test with an
    // executionPrerequisite) fails here, not after the app restarted.
    validateFlow(withStep(session.flow, step, block));
    // The hold lapsed after a long pause: take the device again, unless
    // another recording took it meanwhile.
    if (!session.binding && recordingSessionState(session) === "live") {
      session.binding = reserveRecordingDevice(session.name, run.device);
    }
    // A take whose pin a cancelled call skipped pins now.
    if (session.binding && !session.binding.statusBar) {
      await holdRecordingDevice(session, { session: ctx?.session, signal: ctx?.signal });
    }
    stepLineRan(session);

    const resolutions = new Map<FlowSelector, SelectorResolution>();
    const ranAgainst = recordingOutput(session, block);
    const notes: string[] = [];
    let saved: { savedTo: FlowSavedTo; stepCount: number } | undefined;
    let writes: StagedBaselineWrite[] = [];
    const result = await runRecordingStep(registry, ctx, {
      run,
      step,
      shutdown: block === "shutdown",
      filePath: session.filePath,
      ...(client && { client }),
      display: session.name,
      projectRoot: session.projectRoot,
      fileVars: session.flow.vars ?? {},
      output: structuredClone(ranAgainst),
      onResolve: (resolution) => resolutions.set(resolution.selector, resolution),
    });
    // A long step counts as recording activity, as the call that started it.
    touchRecordingDevice(session);

    // A cancelled step may also report a failure: the cancel is the reason.
    const failed = result.aborted
      ? undefined
      : result.reports.find((r) => r.status === "fail" || r.status === "error");
    if (!failed && !result.aborted) {
      // Queued before the append, which waits for the flow-file lock: a
      // finish that holds it then runs the block, or ends the session, and
      // the append fails and runs it now. Over a link the fragment's files
      // are those of this call, so its shutdown runs at the end of the call.
      const deferred = result.deferredShutdown;
      const queued = client ? undefined : deferred;
      if (queued) (session.deferredShutdown ??= []).push(queued);
      try {
        saved = await appendStepToFlow(session, withPanelKinds(step, result.reports), block);
      } catch (err) {
        // The file has no launch: a launch sent again must not be refused.
        restoreLaunch(run, result.launch.before, result.launch.after);
        const at = queued ? (session.deferredShutdown?.indexOf(queued) ?? -1) : -1;
        if (at >= 0) session.deferredShutdown!.splice(at, 1);
        if (queued ? at >= 0 : deferred) {
          notes.push(await runFragmentShutdown(deferred!, ctx, result.output));
          if (err instanceof Error) err.message += ` ${notes.join(" ")}`;
        }
        // The device changed, so the agent must know that the step ran.
        if (err instanceof Error) {
          err.message = `The step ran and passed, but it was not recorded. ${err.message}`;
        }
        throw err;
      }
      keepRecordingOutput(session, block, result.output, ranAgainst);
      // What a replay of the saved file has seen: a failed snapshot is not in it.
      for (const [key, app] of result.snapshotChanges) run.snapshotApps.set(key, app);
      // The step is saved, so its baselines are written.
      writes = await result.baselines.apply();
      if (deferred && !queued) {
        notes.push(await runFragmentShutdown(deferred, ctx, structuredClone(result.output), true));
      }
    } else if (result.deferredShutdown) {
      // No step was saved, so a replay has no `run:` step to run it for.
      notes.push(await runFragmentShutdown(result.deferredShutdown, ctx, result.output));
    }

    // The screen after a step that passed, which may show what the step
    // opened (an alert, a sheet), and after a failed step that changed the
    // screen: the next step is written from that screen, and a replay does not
    // reach it. Otherwise on request.
    const acted = failed ? actedBeforeFailure(registry, step, result.reports, failed) : undefined;
    const tree =
      (params.tree ?? (saved !== undefined || acted !== undefined))
        ? await treeAfterStep(registry, ctx, run, result.typedSecret)
        : {};
    const warning = [...new Set(result.reports.flatMap((r) => (r.warning ? [r.warning] : [])))];
    const what = block === "shutdown" ? "shutdown step" : "step";
    const written = writes.filter(wasWritten);
    const message = saved
      ? [`Recorded ${what} ${saved.stepCount}.`, ...baselineSentences(writes, block)]
      : [
          `Not recorded: ${failed ? failureReason(failed) : "the call was cancelled"}.`,
          "The e2e test file did not change.",
          ...(acted !== undefined ? [actedNote(acted, tree.text !== undefined)] : []),
        ];
    if (tree.note) message.push(tree.note);
    return {
      message: [...message, ...notes].join(" "),
      ...(saved
        ? {
            recorded: (block === "shutdown" ? summarizeShutdownStep : summarizeStep)(
              step,
              saved.stepCount
            ),
            stepCount: saved.stepCount,
            savedTo: saved.savedTo,
          }
        : {}),
      // What a `tool:` step's tool answered: a capture start says how long it holds the device.
      // Also for a step that failed: an unmet wait names its near misses.
      ...((step.kind === "tool" || step.kind === "system-settings") &&
      result.reports[0]?.result !== undefined
        ? { toolResult: result.reports[0].result }
        : {}),
      ...(written.length > 0 ? { baselines: written } : {}),
      // Only a saved step writes: a failed one may have run a nested run that wrote.
      ...(saved && client ? baselineWrites(client.project) : {}),
      resolved: [...resolutions.values()].map((r) => resolvedEntry(r, run.device.id)),
      ...(warning.length > 0 ? { warning: warning.join(" ") } : {}),
      ...(tree.text !== undefined ? { tree: tree.text } : {}),
    };
  });
}

function wasWritten(
  write: StagedBaselineWrite
): write is Extract<StagedBaselineWrite, { replaced: boolean }> {
  return !("error" in write);
}

/** What the message of a saved step says about the baselines its snapshots wrote. */
function baselineSentences(writes: StagedBaselineWrite[], block: RecordedBlock): string[] {
  const names = (list: StagedBaselineWrite[]) => list.map((w) => path.basename(w.path)).join(", ");
  const sentences: string[] = [];
  const ok = writes.filter(wasWritten);
  for (const [replaced, verb] of [
    [false, "written"],
    [true, "updated"],
  ] as const) {
    const these = ok.filter((w) => w.replaced === replaced);
    if (these.length > 0) {
      sentences.push(`${these.length === 1 ? "Baseline" : "Baselines"} ${verb}: ${names(these)}.`);
    }
  }
  if (ok.length > 0) {
    sentences.push(
      ok.length === 1
        ? "Examine the image before you commit it."
        : "Examine the images before you commit them."
    );
  }
  const failed = writes.flatMap((w) => ("error" in w ? [w] : []));
  for (const w of failed) {
    sentences.push(`Baseline not written: ${path.basename(w.path)} (${w.error}).`);
  }
  if (failed.length > 0) {
    sentences.push(
      "The step is saved, so a replay fails on it until the file exists. Fix the cause, then " +
        `send the snapshot step again${block === "shutdown" ? " with shutdown: true" : ""}, ` +
        "which writes the file, or replay the e2e test once with " +
        "updateBaselines (--update-baselines)."
    );
  }
  return sentences;
}

/**
 * The reason of a failed report, as one clause. A remedy that says to run the
 * e2e test again says to send the step again: the recording runs one step. A
 * server stop ends the recording, and a selector's text stays as it is.
 */
function failureReason(report: StepReport): string {
  const reason = report.reason ?? `the ${report.kind} step failed`;
  return (
    reason
      // A quoted text, or a `=/regex/` of a selector.
      .split(/("(?:[^"\\]|\\.)*"|=\/(?:[^/\\]|\\.)*\/)/)
      .map((part, i) =>
        i % 2 === 1
          ? part
          : part
              .replace(
                /(`argent server stop`, then) run the e2e test again\b/g,
                "$1 record the e2e test again"
              )
              .replace(/\b([Rr])un the e2e test again\b/g, (_, r: string) =>
                r === "R" ? "Send the step again" : "send the step again"
              )
      )
      .join("")
      .replace(/[.\s]+$/, "")
  );
}

/**
 * What a failed step changed, and when, or undefined when it changed nothing.
 * A `when:` or `run:` step with other steps that acted ran a part of them:
 * before the failed one, or after it in a shutdown, which runs on past a
 * failure.
 */
function actedBeforeFailure(
  registry: Registry,
  step: FlowStep,
  reports: StepReport[],
  failed: StepReport
): string | undefined {
  if (step.kind === "when" || step.kind === "run") {
    const acted = (r: StepReport) =>
      r.acted !== undefined ||
      (r.status === "pass" &&
        // The markers of `when:` and `run:` steps run no step of their own.
        r.kind !== "when" &&
        r.kind !== "run" &&
        r.kind !== "output-check" &&
        !SCREEN_READING_STEPS.has(r.kind) &&
        !(r.kind === "tool" && r.tool !== undefined && registry.getTool(r.tool)?.readOnly));
    const at = reports.indexOf(failed);
    if (reports.slice(0, at).some(acted)) return "ran a part of its steps before it failed";
    if (reports.slice(at + 1).some(acted)) return "ran a part of its steps after it failed";
  }
  return failed.acted === undefined ? undefined : `${failed.acted} before it failed`;
}

function actedNote(acted: string, withTree: boolean): string {
  return (
    `The step ${acted}, and the e2e test file does not have this change.` +
    (withTree ? " The tree shows the screen now." : "") +
    " Before the next step, bring back the screen that the e2e test file expects with direct " +
    "tool calls, not e2e-add-step: a step you send is saved."
  );
}

function resolvedEntry(r: SelectorResolution, deviceId: string): ResolvedSelector {
  return {
    selector: describeSelector(r.selector),
    ...(r.node ? { matched: elementLine(r.data, deviceId, r.node) } : {}),
  };
}

function baselineWrites(project: ClientProjectAccess): { baselineWrites?: ClientFileDirective[] } {
  const directives = project.baselineDirectives();
  return directives.length > 0 ? { baselineWrites: directives } : {};
}

/**
 * Run a fragment shutdown now, and say so: no saved `run:` step keeps it, or,
 * over a link, the step is `saved` and the fragment's files are only those of
 * this call.
 */
async function runFragmentShutdown(
  run: NonNullable<RecordingSession["deferredShutdown"]>[number],
  ctx: ToolContext | undefined,
  output: Record<string, unknown>,
  saved = false
): Promise<string> {
  const steps: object[] = [];
  await run(ctx, { doc: output }, steps).catch(() => undefined);
  const ok = !steps.some((s) =>
    ["fail", "error"].includes((s as { status?: string }).status ?? "")
  );
  // Nothing keeps the rest for later: the call ran the block as its last chance.
  if (ctx?.signal?.aborted) {
    return (
      `The call was cancelled while the shutdown: of the fragment ran, so a part of it may not ` +
      `have run. Undo what the fragment changed with direct tool calls, not e2e-add-step.` +
      (saved ? " A replay runs it at the end of the e2e test." : "")
    );
  }
  const outcome = ok ? "it passed" : "a step failed";
  return saved
    ? `The shutdown: of the fragment ran at the end of this call (${outcome}), because over a ` +
        `link its files came with this call only. A replay runs it at the end of the e2e test.`
    : `No step was recorded, so the shutdown: of the fragment ran now (${outcome}), ` +
        `and the device is as it would be after a replay of it.`;
}

/**
 * The `e2e-tree` text of the screen after a step: read after a short wait,
 * then settled as the runner settles a tree before an action.
 */
async function treeAfterStep(
  registry: Registry,
  ctx: ToolContext | undefined,
  run: RecordingRunState,
  typedSecret: boolean
): Promise<{ text?: string; note?: string }> {
  if (typedSecret) return { note: "No tree: the step types a secret." };
  const signal = ctx?.signal;
  if (!(await sleepOrAbort(TREE_DELAY_MS, signal))) return {};
  let data: DescribeTreeData | undefined;
  try {
    data = await settleTree({
      registry,
      ctx,
      device: run.device,
      signal,
      treeTarget: run.treeTarget,
      treeOutage: run.treeOutage,
      lastRead: run.lastRead,
    });
  } catch (err) {
    return { note: `No tree: ${err instanceof Error ? err.message : String(err)}` };
  }
  return data ? { text: renderFlowTree(data, run.device.id) } : {};
}

/**
 * The step with the panel kind of each `file-panel` stub in it, also in a
 * `when:` block. The reports name the stubs in the order of the steps; when a
 * block did not run, their count differs and the step stays as it is. So does
 * a step with a `run:` inside.
 */
function withPanelKinds(step: FlowStep, reports: StepReport[]): FlowStep {
  const ran = reports.filter((r) => r.kind === "tool" && r.tool === "file-panel");
  const stubs: FlowStep[] = [];
  let nestedRun = false;
  const walk = (s: FlowStep) => {
    if (s.kind === "tool" && s.name === "file-panel") stubs.push(s);
    if (s.kind === "run") nestedRun = true;
    if (s.kind === "when") s.steps.forEach(walk);
  };
  walk(step);
  // A `run:` inside reports the stubs of its test too, so the order says nothing.
  if (nestedRun || stubs.length === 0 || stubs.length !== ran.length) return step;
  const map = (s: FlowStep): FlowStep => {
    if (s.kind === "when") return { ...s, steps: s.steps.map(map) };
    if (s.kind !== "tool" || s.name !== "file-panel") return s;
    const report = ran[stubs.indexOf(s)]!;
    return {
      ...s,
      args: withRecordedPanelKind(
        s.name,
        s.args,
        report.result,
        // A `{{...}}` action is saved as written; the stub is what ran.
        (report.args as { action?: unknown } | undefined)?.action ?? s.args.action
      ),
    };
  };
  return map(step);
}

/**
 * The args of a recorded `file-panel` stub, with the panel kind the call used.
 * Without `panelKind` the tool infers the kind from the file system: one path
 * that does not exist yet is a save panel's file. The answer writes that file,
 * so a replay would infer an open panel, and the save panel would stay open.
 */
function withRecordedPanelKind(
  command: string,
  args: Record<string, unknown>,
  toolResult: unknown,
  // The action that ran: a recorded `action: "{{output:...}}"` is still a stub.
  ranAction: unknown
): Record<string, unknown> {
  if (command !== "file-panel" || ranAction !== "stub" || args.panelKind !== undefined) {
    return args;
  }
  const panelKind = (toolResult as { panelKind?: unknown } | null)?.panelKind;
  return panelKind === "open" || panelKind === "save" ? { ...args, panelKind } : args;
}
