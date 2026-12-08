import * as path from "node:path";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import {
  canonicalToolId,
  FAILURE_CODES,
  FailureError,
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
  isVersion1,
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
  runRecordingStep,
  SCREEN_READING_STEPS,
  type RecordingRunState,
  type StepReport,
} from "./flow-run";
import { summarizeShutdownStep, summarizeStep } from "./flow-step-definitions";
import { elementLine, renderFlowTree } from "./flow-tree-text";
import { toolStepUploadIssue } from "./flow-tool-inputs";
import { RECORDING_TOOL_IDS } from "./flow-add-step";
import type { StagedBaselineWrite } from "./project-access";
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
  /** The saved step as the finish summary writes it. Absent when nothing was saved. */
  recorded?: string;
  stepCount?: number;
  savedTo?: FlowSavedTo;
  /** A saved `tool:` step: what the tool answered. */
  toolResult?: unknown;
  /**
   * The snapshot baselines the saved step wrote. `replaced`: a file was there
   * before, from an older take.
   */
  baselines?: { path: string; replaced: boolean }[];
  resolved: ResolvedSelector[];
  warning?: string;
  /**
   * The `e2e-tree` text of the screen after the step: with `tree: true`, and
   * after a failed step that changed the screen.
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
    flow = parseFlow(yamlStringify({ version: 2, steps: [value] }));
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
function stepRefusal(
  registry: Registry,
  step: FlowStep,
  linked: boolean
): { message: string; stage: string } | undefined {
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
    if (
      linked &&
      (s.kind === "run" ||
        s.kind === "script" ||
        s.kind === "snapshot" ||
        (s.kind === "tool" && toolStepUploadIssue(registry, s.name, s.args ?? {}, false)))
    ) {
      return {
        message:
          "Nothing ran: over a link, a step line cannot use project files. Record this step " +
          "without a link.",
        stage: "flow_add_step_line_link",
      };
    }
  }
  return undefined;
}

/** The flow with `step` added to `block`, for the checks a save makes. */
function withStep(flow: FlowFile, step: FlowStep, block: RecordedBlock): FlowFile {
  return block === "shutdown"
    ? { ...flow, shutdown: [...(flow.shutdown ?? []), step] }
    : { ...flow, steps: [...flow.steps, step] };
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
  if (isVersion1(session.flow)) {
    throw invalidStep("Nothing ran. Step lines record version 2 e2e tests only.");
  }
  const linked = isLinkedRecorderCall(session, ctx);
  const refusal = stepRefusal(registry, step, linked);
  if (refusal) throw refusedStep(refusal.message, refusal.stage);
  // Before the step runs: a launch that the file would refuse (an e2e test
  // with an executionPrerequisite) fails here, not after the app restarted.
  validateFlow(withStep(session.flow, step, block));

  const device = await resolveFlowDevice(registry, ctx, { device: params.udid });
  await assertDeviceMeetsRequires(device, session.flow.requires);

  return withKeyedLock(stepLineLocks, session.key, async () => {
    // One device for each recording, from its start: the run state describes it.
    const run = session.runner?.state;
    if (!run || claimKey(run.device.id) !== claimKey(device.id)) {
      throw refusedStep(
        run
          ? `Nothing ran. This recording runs on ${run.device.id}. Send its steps to that device.`
          : "Nothing ran. This recording has no device. Start it again with udid.",
        "flow_add_step_line_device"
      );
    }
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
    const result = await runRecordingStep(registry, ctx, {
      run,
      step,
      shutdown: block === "shutdown",
      filePath: session.filePath,
      linked,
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
    const notes: string[] = [];
    let saved: { savedTo: FlowSavedTo; stepCount: number } | undefined;
    let writes: StagedBaselineWrite[] = [];
    if (!failed && !result.aborted) {
      // Queued before the append, which waits for the flow-file lock: a
      // finish that holds it then runs the block, or ends the session, and
      // the append fails and runs it now.
      const deferred = result.deferredShutdown;
      if (deferred) (session.deferredShutdown ??= []).push(deferred);
      try {
        saved = await appendStepToFlow(
          session,
          step.kind === "tool"
            ? {
                ...step,
                args: withRecordedPanelKind(
                  step.name,
                  step.args,
                  result.reports[0]?.result,
                  // A `{{...}}` action is saved as written; the stub is what ran.
                  (result.reports[0]?.args as { action?: unknown } | undefined)?.action ??
                    step.args.action
                ),
              }
            : step,
          block
        );
      } catch (err) {
        const at = deferred ? (session.deferredShutdown?.indexOf(deferred) ?? -1) : -1;
        if (at >= 0) {
          session.deferredShutdown!.splice(at, 1);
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
      // The step is saved, so its baselines are written, and a later
      // snapshot with the same key compares with them.
      writes = await result.baselines.apply();
      for (const write of writes) {
        if (wasWritten(write)) run.snapshotKeys.add(path.basename(write.path, ".png"));
      }
    } else if (result.deferredShutdown) {
      // No step was saved, so a replay has no `run:` step to run it for.
      notes.push(await runFragmentShutdown(result.deferredShutdown, ctx, result.output));
    }

    // A failed step that changed the screen returns the tree: the next step
    // is written from that screen, and a replay does not reach it.
    const acted = failed ? actedBeforeFailure(registry, step, result.reports, failed) : undefined;
    const tree =
      params.tree || acted !== undefined
        ? await treeAfterStep(registry, ctx, run, result.typedSecret)
        : {};
    const warning = [...new Set(result.reports.flatMap((r) => (r.warning ? [r.warning] : [])))];
    const what = block === "shutdown" ? "shutdown step" : "step";
    const written = writes.filter(wasWritten);
    const message = saved
      ? [`Recorded ${what} ${saved.stepCount}.`, ...baselineSentences(writes)]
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
      ...(saved && step.kind === "tool" ? { toolResult: result.reports[0]?.result } : {}),
      ...(written.length > 0 ? { baselines: written } : {}),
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
function baselineSentences(writes: StagedBaselineWrite[]): string[] {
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
  for (const w of writes) {
    if (!wasWritten(w)) {
      sentences.push(`Baseline not written: ${path.basename(w.path)} (${w.error}).`);
    }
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
 * What a failed step changed before it failed, or undefined when it changed
 * nothing. A `when:` or `run:` step whose steps acted before the failed one
 * ran a part of them.
 */
function actedBeforeFailure(
  registry: Registry,
  step: FlowStep,
  reports: StepReport[],
  failed: StepReport
): string | undefined {
  if (step.kind === "when" || step.kind === "run") {
    const before = reports.slice(0, reports.indexOf(failed));
    const acted = before.some(
      (r) =>
        r.status === "pass" &&
        // The markers of `when:` and `run:` steps run no step of their own.
        r.kind !== "when" &&
        r.kind !== "run" &&
        r.kind !== "output-check" &&
        !SCREEN_READING_STEPS.has(r.kind) &&
        !(r.kind === "tool" && r.tool !== undefined && registry.getTool(r.tool)?.readOnly)
    );
    if (acted) return "ran a part of its steps";
  }
  return failed.acted;
}

function actedNote(acted: string, withTree: boolean): string {
  return (
    `The step ${acted} before it failed, and the e2e test file does not have this change.` +
    (withTree ? " The tree shows the screen now." : "") +
    " Before the next step, send a step that brings back the screen that the e2e test file " +
    "expects (for example a scroll-to in the other direction, or a launch)."
  );
}

function resolvedEntry(r: SelectorResolution, deviceId: string): ResolvedSelector {
  return {
    selector: describeSelector(r.selector),
    ...(r.node ? { matched: elementLine(r.data, deviceId, r.node) } : {}),
  };
}

/** Run a fragment shutdown that no saved `run:` step keeps, and say so. */
async function runFragmentShutdown(
  run: NonNullable<RecordingSession["deferredShutdown"]>[number],
  ctx: ToolContext | undefined,
  output: Record<string, unknown>
): Promise<string> {
  const steps: object[] = [];
  await run(ctx, { doc: output }, steps).catch(() => undefined);
  const ok = !steps.some((s) =>
    ["fail", "error"].includes((s as { status?: string }).status ?? "")
  );
  return (
    `No step was recorded, so the shutdown: of the fragment ran now (${ok ? "it passed" : "a step failed"}), ` +
    `and the device is as it would be after a replay of it.`
  );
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
 * The args of a recorded `file-panel` stub, with the panel kind the call used.
 * Without `panelKind` the tool infers the kind from the file system: one path
 * that does not exist yet is a save panel's file. The answer writes that file,
 * so a replay would infer an open panel, and the save panel would stay open.
 */
export function withRecordedPanelKind(
  command: string,
  args: Record<string, unknown>,
  toolResult: unknown,
  // The action that ran: a recorded `action: "{{output:...}}"` is still a stub.
  ranAction: unknown = args.action
): Record<string, unknown> {
  if (command !== "file-panel" || ranAction !== "stub" || args.panelKind !== undefined) {
    return args;
  }
  const panelKind = (toolResult as { panelKind?: unknown } | null)?.panelKind;
  return panelKind === "open" || panelKind === "save" ? { ...args, panelKind } : args;
}
