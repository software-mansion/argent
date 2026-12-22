import * as path from "node:path";
import { parse as yamlParse, stringify as yamlStringify } from "yaml";
import { z } from "zod";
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
import { withKeyedLock } from "../../utils/keyed-lock";
import { claimKey, deviceClaims, type EndCall } from "../../utils/device-claims";
import { sleepOrAbort } from "../../utils/timing";
import {
  MAX_BLOCK_DEPTH,
  appendStepToFlow,
  authoringPlatform,
  deferredShutdownBlocked,
  keepDeferredShutdown,
  describeSelector,
  referenceSource,
  escapeInline,
  isLinkedRecorderCall,
  isBeforeVersion3,
  keepRecordingOutput,
  parseFlow,
  placeStep,
  placementList,
  recordedFlow,
  recordingDeviceOf,
  recordingDevices,
  recordingOutput,
  recordingSessionState,
  stepLineRan,
  validateFlow,
  type FlowFile,
  type FlowSavedTo,
  type FlowSelector,
  type FlowStep,
  type RecordedBlock,
  type RecordingDevice,
  type RecordingSession,
  type WhenCondition,
} from "./flow-utils";
import { settleTree, type SelectorResolution } from "./flow-actions";
import { assertDeviceMeetsRequires, resolveFlowDevice, stripDeviceKeys } from "./flow-device";
import { DEVICE_BIND_KEYS } from "./flow-device-keys";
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
  ownRecordingDevice,
  reserveRecordingDevice,
  touchRecordingDevice,
} from "./recording-device";
import {
  assertGuardsCanHold,
  guardLabel,
  guardOutcome,
  landedAt,
  landedInDevice,
  notRunGuard,
  notRunNote,
  opensWhileHeld,
  otherPlatform,
  planTag,
  wrapInBlocks,
  type TagPlan,
} from "./flow-when-tag";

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
  /** The `when` tag: the guards of the block the step belongs to, outermost first. */
  when?: WhenCondition[];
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
  if (typeof value === "object" && Object.hasOwn(value, "device")) {
    throw refusedStep(
      "Nothing ran: a step line cannot hold a device: block. Send each step of it on its own, " +
        "with the udid of its device: the recorder writes the device: blocks.",
      "flow_add_step_line_device_block"
    );
  }
  return parseStepValue(value, "the step");
}

/**
 * Parse the `when` tag of a recording tool: one guard, spelled as it is under
 * `when:` in a file, such as `visible: { text: Got it }`, or a list of guards,
 * outermost first. A list may also come as one YAML string.
 */
export function parseWhenTag(tag: string | readonly string[]): WhenCondition[] {
  const read = (text: string): unknown => {
    try {
      return yamlParse(text);
    } catch (err) {
      throw invalidStep(
        `Nothing ran: the when tag is not valid YAML: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };
  const value = typeof tag === "string" ? read(tag) : tag;
  const guards = Array.isArray(value)
    ? value.map((g: unknown) => (typeof g === "string" ? read(g) : g))
    : [value];
  if (guards.length === 0) throw invalidStep("Nothing ran: the when tag is an empty list.");
  // Each guard is one level of blocks: refused here, before a `shutdown: true`
  // call runs the deferred fragment shutdown.
  if (guards.length > MAX_BLOCK_DEPTH) {
    throw invalidStep(
      `Nothing ran: the when tag lists ${guards.length} guards, more than the ` +
        `${MAX_BLOCK_DEPTH} levels of when: blocks an e2e test file allows.`
    );
  }
  return guards.map((guard) => {
    const block = parseStepValue({ when: guard, steps: [{ echo: "-" }] }, "the when tag");
    return (block as Extract<FlowStep, { kind: "when" }>).condition;
  });
}

/** Parse one step entry, already read from YAML, with the parser of an e2e test file. */
function parseStepValue(value: unknown, what: string): FlowStep {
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
    throw invalidStep(
      `Nothing ran: ${what} is not valid: ${message}\n` +
        'For examples, call `get-skill` with `{"name":"argent-create-e2e","reference":"references/e2e-yaml.md"}`.'
    );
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
  boundRun(session, device.id);
  return { device, ...(client && { client }) };
}

/** How many levels of `when:` blocks `steps` nest. */
function whenDepth(steps: readonly FlowStep[]): number {
  return Math.max(0, ...steps.map((s) => (s.kind === "when" ? 1 + whenDepth(s.steps) : 0)));
}

/** The guards of every `when:` block in `steps`, nested ones included. */
function whenGuards(steps: readonly FlowStep[]): WhenCondition[] {
  return steps.flatMap((step) =>
    step.kind === "when" ? [step.condition, ...whenGuards(step.steps)] : []
  );
}

/** The `tool:` steps of `step`, in its `when:` blocks too. */
function toolSteps(step: FlowStep): Extract<FlowStep, { kind: "tool" }>[] {
  if (step.kind === "tool") return [step];
  return step.kind === "when" ? step.steps.flatMap(toolSteps) : [];
}

/** `step` without the device ids its `tool:` steps name: a replay binds the device of the block. */
function withoutDeviceIds(step: FlowStep): FlowStep {
  if (step.kind === "tool") return { ...step, args: stripDeviceKeys(step.args) };
  return step.kind === "when" ? { ...step, steps: step.steps.map(withoutDeviceIds) } : step;
}

const NEEDS_UDID =
  "Nothing ran. A when tag in a multi-device recording needs the udid of the device whose block the step goes into.";

/**
 * The checks of a multi-device recorder call that need no device action, run
 * before anything, the deferred fragment shutdown of a `shutdown: true` call
 * included: the device `udid` names, a `when` tag's need for one, a platform
 * guard that device can never meet, in the tag or in a `when:` block of
 * `step`, and the depth of the blocks the tag and `step` open in its device
 * block. Devices whose holds lapsed are taken back first, or the call is
 * refused. A `shutdown: true` call is refused while a device with a kept
 * fragment shutdown is another recording's or session's, and the shutdown
 * stays kept. A one-device recording checks nothing here.
 */
export async function checkRecorderCall(
  ctx: ToolContext | undefined,
  session: RecordingSession,
  call: {
    udid?: string;
    guards?: readonly WhenCondition[];
    step?: FlowStep;
    shutdown?: boolean;
  }
): Promise<void> {
  if (!session.lanes) return;
  const device = call.udid === undefined ? undefined : boundRun(session, call.udid);
  if (call.guards && !device?.name) throw refusedStep(NEEDS_UDID, "flow_when_tag_device");
  for (const tool of call.step && device?.name ? toolSteps(call.step) : []) {
    for (const key of DEVICE_BIND_KEYS) {
      const id = tool.args[key];
      const other =
        typeof id === "string"
          ? [...session.lanes.values()].find(
              (lane) =>
                lane !== device!.holder && claimKey(lane.runner.state.device.id) === claimKey(id)
            )
          : undefined;
      if (other) {
        throw refusedStep(
          `Nothing ran: args.${key} of ${tool.name} names ${other.name}, but a step acts on the ` +
            `device of its block, here ${device!.name}. Send the step with the udid of ${other.name}.`,
          "flow_step_device_arg"
        );
      }
    }
  }
  // The guards of the tag, and of a `when:` block written in a step line.
  const guards = [...(call.guards ?? []), ...(call.step ? whenGuards([call.step]) : [])];
  if (device?.name && guards.length > 0) {
    assertGuardsCanHold(await recordedFlow(session), device.name, guards);
  }
  // The device block is a level too, as the parser counts it.
  const inStep = call.step ? whenDepth([call.step]) : 0;
  if ((call.guards?.length ?? 0) + inStep >= MAX_BLOCK_DEPTH) {
    throw refusedStep(
      inStep === 0
        ? `Nothing ran: inside its device block, a when tag takes at most ${MAX_BLOCK_DEPTH - 1} guards.`
        : `Nothing ran: inside its device block, the when tag's guards and the step's when: ` +
            `blocks nest at most ${MAX_BLOCK_DEPTH - 1} levels.`,
      "flow_when_tag_depth"
    );
  }
  if (device || call.shutdown) await retakeDevices(session, device?.holder, ctx);
  if (call.shutdown) {
    for (const run of session.deferredShutdown ?? []) {
      const why = await deferredShutdownBlocked(session, run, ctx?.session);
      if (why) {
        throw refusedStep(
          `Nothing ran. The kept shutdown: of a fragment runs on ${why}. Send the call again ` +
            `once it is free.`,
          "flow_fragment_shutdown_device"
        );
      }
    }
  }
}

/**
 * Takes back the devices whose holds lapsed after a long pause, unless another
 * recording or session took one meanwhile: `holder`'s first, whose refusal
 * refuses the call before any other device is taken, then in a multi-device
 * recording every other one, since a later step on it needs it too. The call's
 * session claims each other one, as the start claimed it. Each is owned at
 * once, so the finish releases it. A take whose pin a cancelled call skipped
 * pins now.
 */
export async function retakeDevices(
  session: RecordingSession,
  holder: RecordingDevice | undefined,
  ctx: ToolContext | undefined
): Promise<void> {
  const retaken: RecordingDevice[] = [];
  const claims: EndCall[] = [];
  try {
    const others = recordingDevices(session).filter((d) => d !== holder);
    for (const d of holder ? [holder, ...others] : others) {
      if (d.binding || !d.runner || recordingSessionState(session) !== "live") continue;
      const id = d.runner.state.device.id;
      if (d !== holder) {
        // The call claims only the device it names: another session's device stays its own.
        if (ctx?.session !== undefined) {
          const claim = await deviceClaims.claim(ctx.session, [claimKey(id)]);
          if (!claim.ok) continue;
          claims.push(claim.done);
        } else if (await deviceClaims.ownerOf(claimKey(id), undefined)) {
          continue;
        }
        if (d.binding || recordingSessionState(session) !== "live") continue;
      }
      try {
        d.binding = reserveRecordingDevice(session.name, d.runner.state.device);
      } catch (err) {
        // Another device's step says so when it is sent.
        if (d === holder) throw err;
        continue;
      }
      ownRecordingDevice(d);
      touchRecordingDevice(d);
      retaken.push(d);
    }
    await Promise.all(
      (holder ? [holder, ...retaken] : retaken)
        .filter((d, i, all) => all.indexOf(d) === i && d.binding && !d.binding.statusBar)
        .map((d) => holdRecordingDevice(d, { session: ctx?.session, signal: ctx?.signal }))
    );
  } finally {
    // The recording's hold keeps each claim past this call.
    for (const done of claims) done(false, undefined, false);
  }
}

/** A device of a recording that a call names: its run state and, in a multi-device recording, its name. */
export interface BoundDevice {
  holder: RecordingDevice;
  run: RecordingRunState;
  name?: string;
}

/** One device for each recording, or one for each name of a multi-device one, from its start. */
function boundRun(session: RecordingSession, deviceId: string): BoundDevice {
  const bound = recordingDeviceOf(session, deviceId);
  const run = bound?.device.runner?.state;
  if (!bound || !run) {
    const lanes = session.lanes && [...session.lanes.values()];
    const run = session.runner?.state;
    throw refusedStep(
      lanes
        ? `Nothing ran. This recording runs on ${lanes
            .map((lane) => `${lane.name} (${lane.runner.state.device.id})`)
            .join(", ")}. Send each step with the udid of the device it acts on.`
        : run
          ? `Nothing ran. This recording runs on ${run.device.id}. Send its steps to that device.`
          : "Nothing ran. This recording has no device. Start it again with udid.",
      "flow_add_step_line_device"
    );
  }
  return { holder: bound.device, run, ...(bound.name !== undefined && { name: bound.name }) };
}

/**
 * The device a recorder call without a step line names: the one of `udid`,
 * or none for a call without one in a multi-device recording, which saves at
 * the top level. A one-device recording takes its device either way.
 */
export function recorderDevice(
  session: RecordingSession,
  udid: string | undefined
): BoundDevice | undefined {
  if (udid !== undefined) return boundRun(session, udid);
  const run = session.runner?.state;
  return !session.lanes && run ? { holder: session, run } : undefined;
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
  const { device, client } = await checkStepLine(registry, ctx, session, params);

  return withKeyedLock(stepLineLocks, session.key, async () => {
    const { holder, run, name } = boundRun(session, device.id);
    await checkRecorderCall(ctx, session, {
      udid: device.id,
      guards: params.when,
      step: params.step,
    });
    // The file names no device: a step acts on the device of its block.
    const line = session.lanes ? withoutDeviceIds(params.step) : params.step;
    const platform = authoringPlatform(run.device.platform);
    // A tagged step reads its block off the file, where the step lines before
    // it left it.
    const flow = params.when ? await recordedFlow(session) : session.flow;
    const plan = params.when ? planTag(flow, block, params.when, name) : undefined;
    const at: Placement = { block, plan, device: name };
    // The step that runs and is saved: in the blocks it opens, whose guards
    // the run checks, as a replay does.
    const step = plan ? wrapInBlocks(plan.open, [line])[0]! : line;
    // Before the step runs, against the file as the step lines before this
    // one left it: a launch that the file would refuse (an e2e test with an
    // executionPrerequisite) fails here, not after the app restarted.
    validateFlow(placeStep(flow, step, { block, ...plan, device: name }).flow);
    const otherGuard = plan && notRunGuard(plan, platform);
    if (otherGuard) return saveNotRun(session, line, step, { ...at, plan }, platform);
    await retakeDevices(session, holder, ctx);
    stepLineRan(holder);

    const resolutions = new Map<FlowSelector, SelectorResolution>();
    const ranAgainst = recordingOutput(session, block);
    const notes: string[] = [];
    let saved: SavedStep | undefined;
    let writes: StagedBaselineWrite[] = [];
    const result = await runRecordingStep(registry, ctx, {
      run,
      step,
      shutdown: block === "shutdown",
      filePath: session.filePath,
      ...(client && { client }),
      display: session.name,
      projectRoot: session.projectRoot,
      // The file as this step reads it: a tagged step reads it off the disk.
      fileVars: flow.vars ?? {},
      output: structuredClone(ranAgainst),
      onResolve: (resolution) => resolutions.set(resolution.selector, resolution),
    });
    // A long step counts as recording activity, as the call that started it.
    touchRecordingDevice(holder);

    // A cancelled step may also report a failure: the cancel is the reason.
    const failed = result.aborted
      ? undefined
      : result.reports.find((r) => r.status === "fail" || r.status === "error");
    // A `when:` block whose guard did not hold ran none of its steps, so it
    // is not saved: only a platform guard for another platform may skip one.
    const guards =
      failed || result.aborted
        ? undefined
        : guardOutcome(step, result.reports, session.name, platform);
    const unheld = guards?.unheld;
    if (unheld) restoreLaunch(run, result.launch.before, result.launch.after);
    if (!failed && !result.aborted && !unheld) {
      // Queued before the append, which waits for the flow-file lock: a
      // finish that holds it then runs the block, or ends the session, and
      // the append fails and runs it now. Over a link the fragment's files
      // are those of this call, so its shutdown runs at the end of the call.
      const deferred = result.deferredShutdown;
      const queued = client ? undefined : deferred;
      if (queued) keepDeferredShutdown(session, queued, holder);
      // An action's selector with `index` that matched one element is saved
      // without the index (see `indexNotNeeded`).
      // The answer's `resolved` shows the selector as saved, also when it took
      // a var's value (a copy of the step's selector).
      for (const r of resolutions.values()) {
        if (!r.indexNotNeeded) continue;
        delete referenceSource(r.selector).index;
        delete r.selector.index;
      }
      try {
        saved = await appendStepToFlow(session, withPanelKinds(step, result.reports), block, {
          ...plan,
          device: name,
        });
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
    const stopped = failed ?? unheld?.report;
    const acted = stopped
      ? actedBeforeFailure(
          registry,
          step,
          result.reports,
          stopped,
          failed ? "failed" : "was refused"
        )
      : undefined;
    const tree =
      (params.tree ?? (saved !== undefined || acted !== undefined))
        ? await treeAfterStep(registry, ctx, run, result.typedSecret)
        : {};
    // A guard and its step with the same text give the same note once.
    const partNotes = saved
      ? [...resolutions.values()].flatMap((r) => [partTextNote(r), indexNote(r)])
      : [];
    const warning = [
      ...new Set(
        [...result.reports.map((r) => r.warning), ...partNotes].filter(
          (w): w is string => w !== undefined
        )
      ),
    ];
    if (saved && guards?.notRun.length) {
      warning.push(
        notRunNote(
          guards.notRun.map((b) => b.condition),
          platform
        )
      );
    }
    const written = writes.filter(wasWritten);
    const message = saved
      ? [savedSentence(saved, at, params.when), ...baselineSentences(writes, block)]
      : [
          `Not recorded${name === undefined ? "" : ` on ${name}`}: ${
            failed
              ? failureReason(failed)
              : unheld
                ? unheldReason(unheld.block, plan, step)
                : "the call was cancelled"
          }.`,
          "The e2e test file did not change.",
          ...(acted !== undefined ? [actedNote(acted, tree.text !== undefined)] : []),
        ];
    if (tree.note) message.push(tree.note);
    return {
      message: [...message, ...notes].join(" "),
      ...(saved ? recordedFields(line, saved, at) : {}),
      // What a `tool:` step's tool answered: a capture start says how long it holds the device.
      // Also for a step that failed: an unmet wait names its near misses.
      // The step's report follows the markers of the blocks its tag opened.
      ...((params.step.kind === "tool" || params.step.kind === "system-settings") &&
      result.reports[plan?.open.length ?? 0]?.result !== undefined
        ? { toolResult: result.reports[plan?.open.length ?? 0]!.result }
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
  failed: StepReport,
  verb: "failed" | "was refused"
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
    if (reports.slice(0, at).some(acted)) return `ran a part of its steps before it ${verb}`;
    if (reports.slice(at + 1).some(acted)) return `ran a part of its steps after it ${verb}`;
  }
  return failed.acted === undefined ? undefined : `${failed.acted} before it ${verb}`;
}

/** Where a saved step went, after the save. */
export interface SavedStep {
  savedTo: FlowSavedTo;
  stepCount: number;
  /** The 1-based path of the saved entry ({@link placeStep}). */
  position: number[];
  /** The step opened a new `device:` block. */
  openedDevice: boolean;
  flow: FlowFile;
}

/**
 * Where a recorder saved a step: the list, the `when` tag's plan, and in a
 * multi-device recording the name of the device whose `device:` block it
 * went into.
 */
export interface Placement {
  block: RecordedBlock;
  plan?: TagPlan;
  device?: string;
}

/**
 * The path of the step the agent sent, in the saved file: inside each block
 * its tag opened, as their first step.
 */
function sentAt(saved: SavedStep, plan: TagPlan | undefined): number[] {
  return [...saved.position, ...(plan?.open ?? []).map(() => 1)];
}

/** The number of a saved step, or its path in `device:` and `when:` blocks, as the summary writes it. */
export function recordedNumber(saved: SavedStep, plan: TagPlan | undefined): number | string {
  const at = sentAt(saved, plan);
  return at.length === 1 ? at[0]! : at.join(".");
}

/** The `recorded`, `stepCount`, and `savedTo` of a saved step line. */
function recordedFields(
  sent: FlowStep,
  saved: SavedStep,
  { block, plan }: Placement
): Pick<StepLineResult, "recorded" | "stepCount" | "savedTo"> {
  return {
    recorded: (block === "shutdown" ? summarizeShutdownStep : summarizeStep)(
      sent,
      recordedNumber(saved, plan)
    ),
    stepCount: saved.stepCount,
    savedTo: saved.savedTo,
  };
}

/**
 * Where a saved step landed: `Recorded step 2 of when block 4 (...)`, or
 * `Recorded step 3 of device block 2 (bob)`, with no period. A step that
 * opened its device block says so.
 */
export function landedSentence(
  saved: SavedStep,
  { block, plan, device }: Placement,
  tag: readonly WhenCondition[] | undefined
): string {
  const what = block === "shutdown" ? "shutdown " : "";
  const at = sentAt(saved, plan);
  return device === undefined
    ? `Recorded ${what}${landedAt(at, tag?.at(-1))}`
    : `Recorded ${what}${landedInDevice(at, device, tag?.at(-1))}` +
        (saved.openedDevice ? ", a new device block" : "");
}

/**
 * The first sentence of a saved step line's answer: the block the step landed
 * in, and whether its guard was checked. An untagged step after a block says
 * so, since a step meant for the block needs the tag. A step that opened a
 * `device:` block says so.
 */
export function savedSentence(
  saved: SavedStep,
  placement: Placement,
  tag: readonly WhenCondition[] | undefined
): string {
  const { block, plan, device } = placement;
  const where = landedSentence(saved, placement, tag);
  if (!plan) {
    const list = placementList(saved.flow, block, device);
    const n = saved.position.at(-1)!;
    const before = list[n - 2];
    const prefix = device === undefined ? "" : `${saved.position[0]}.`;
    return before?.kind === "when"
      ? `${where}, after when block ${prefix}${n - 1} (${guardLabel(before.condition)}).`
      : `${where}.`;
  }
  if (plan.open.length === 0) {
    return plan.into.length === 1
      ? `${where}. It joined the block without a guard check.`
      : `${where}. It joined ${plan.into.length} nested blocks without a guard check.`;
  }
  const opened =
    plan.open.length === 1
      ? "the block: its guard held"
      : `${plan.open.length} nested blocks: their guards held`;
  if (plan.into.length === 0) return `${where}. It opened ${opened}.`;
  const joined = plan.into.length === 1 ? "the outer block" : `${plan.into.length} outer blocks`;
  return `${where}. It joined ${joined} without a guard check and opened ${opened}.`;
}

/** The blocks a tag opened around the step, outermost first: the step's outer `n` levels. */
function openedBlocks(step: FlowStep, n: number): FlowStep[] {
  const blocks: FlowStep[] = [];
  for (let s = step; blocks.length < n && s.kind === "when"; s = s.steps[0]!) blocks.push(s);
  return blocks;
}

/** Why a step line whose `when:` guard did not hold was not saved. */
function unheldReason(
  block: Extract<FlowStep, { kind: "when" }>,
  plan: TagPlan | undefined,
  step: FlowStep
): string {
  const label = guardLabel(block.condition);
  // A block the tag opened: the step itself never ran.
  return openedBlocks(step, plan?.open.length ?? 0).includes(block)
    ? `the guard ${label} does not hold, so the step did not run. ${opensWhileHeld(block.condition)}`
    : `the guard ${label} of a when: block in the step does not hold, so its steps did not ` +
        `run, and a when: block is saved only when they ran. To record a guarded step, send ` +
        `it with the when tag while its guard holds`;
}

/**
 * Save a tagged step that a platform guard for another platform keeps from
 * running on this device: the file checks of any step, and no run.
 */
async function saveNotRun(
  session: RecordingSession,
  sent: FlowStep,
  step: FlowStep,
  placement: Placement & { plan: TagPlan },
  platform: string
): Promise<StepLineResult> {
  const { block, plan, device } = placement;
  const saved = await appendStepToFlow(session, step, block, { ...plan, device });
  const chain = [...plan.into, ...plan.open];
  const note = notRunNote(
    chain.filter((g) => otherPlatform(g, platform)),
    platform
  );
  return {
    message: `${landedSentence(saved, placement, chain)}. It did not run: see warning.`,
    ...recordedFields(sent, saved, placement),
    resolved: [],
    warning: note,
  };
}

function actedNote(acted: string, withTree: boolean): string {
  return (
    `The step ${acted}, and the e2e test file does not have this change.` +
    (withTree ? " The tree shows the screen now." : "") +
    " Before the next step, bring back the screen that the e2e test file expects with direct " +
    "tool calls, not e2e-add-step: a step you send is saved."
  );
}

/**
 * A saved `visible` or `exists` check whose plain text named only a part of
 * the text it matched: it also passes on the longer text ("Follow" on
 * "Following"), so name the exact form.
 */
function partTextNote(r: SelectorResolution): string | undefined {
  if (r.partText === undefined || r.selector.text === undefined) return undefined;
  const text = escapeInline(JSON.stringify(r.selector.text));
  // The advice keeps a var the file holds: `equals` takes one too.
  const written = escapeInline(JSON.stringify(referenceSource(r.selector).text));
  return (
    `text ${text} matched only a part of "${escapeInline(r.partText)}"; to match the whole ` +
    `text, use text: { equals: ${written} }.`
  );
}

/** A saved action whose selector's `index` was not needed: one element matched. */
function indexNote(r: SelectorResolution): string | undefined {
  if (!r.indexNotNeeded) return undefined;
  const { index: _index, ...rest } = r.selector;
  return (
    `${describeSelector(rest)} matches one element, so index was not needed. ` +
    "The step was saved without it."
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

/** Where a recorder that runs its step apart from the replay engine saves a tagged step. */
export interface TaggedPlacement {
  plan: TagPlan;
  /** The sentence for a step that a platform guard for another platform keeps from running. */
  notRun?: string;
}

/**
 * Where a script tagged `guards` goes. A block it opens has its guards checked
 * first, by the replay engine: a `when:` block of no steps, run on the
 * recording's device, or in a multi-device recording on `device`. Throws when
 * such a guard does not hold, and nothing ran. In the step-line lock, so the
 * block it reads stays the last while it is checked. The script runs after the
 * lock is released: the save refuses a block another call opened meanwhile
 * ({@link placeStep}).
 */
export async function placeTaggedStep(
  registry: Registry,
  ctx: ToolContext | undefined,
  session: RecordingSession,
  block: RecordedBlock,
  guards: readonly WhenCondition[],
  device: BoundDevice | undefined
): Promise<TaggedPlacement> {
  return withKeyedLock(stepLineLocks, session.key, () =>
    checkTag(registry, ctx, session, block, guards, device)
  );
}

/** {@link placeTaggedStep} without the lock: the caller holds it. */
async function checkTag(
  registry: Registry,
  ctx: ToolContext | undefined,
  session: RecordingSession,
  block: RecordedBlock,
  guards: readonly WhenCondition[],
  device: BoundDevice | undefined
): Promise<TaggedPlacement> {
  const run = device?.run;
  if (!device || !run) {
    throw refusedStep(
      session.lanes
        ? NEEDS_UDID
        : "Nothing ran. This recording has no device to check the when guard on. Start it again with udid.",
      "flow_when_tag_device"
    );
  }
  const platform = authoringPlatform(run.device.platform);
  const flow = await recordedFlow(session);
  const plan = planTag(flow, block, guards, device.name);
  const other = [...plan.into, ...plan.open].filter((g) => otherPlatform(g, platform));
  if (other.length > 0) return { plan, notRun: notRunNote(other, platform) };
  if (plan.open.length === 0) return { plan };
  stepLineRan(device.holder);
  const probe = wrapInBlocks(plan.open, [])[0]!;
  const result = await runRecordingStep(registry, ctx, {
    run,
    step: probe,
    shutdown: block === "shutdown",
    filePath: session.filePath,
    display: session.name,
    projectRoot: session.projectRoot,
    fileVars: flow.vars ?? {},
    output: structuredClone(recordingOutput(session, block)),
  });
  touchRecordingDevice(device.holder);
  if (result.aborted) {
    throw refusedStep("Nothing ran: the call was cancelled.", "flow_when_tag_guard");
  }
  const failed = result.reports.find((r) => r.status === "fail" || r.status === "error");
  if (failed) {
    throw refusedStep(
      `Nothing ran: the when guard could not be checked: ${failureReason(failed)}.`,
      "flow_when_tag_guard"
    );
  }
  const unheld = guardOutcome(probe, result.reports, session.name, platform).unheld;
  if (unheld) {
    throw refusedStep(
      `Nothing ran: the guard ${guardLabel(unheld.block.condition)} does not hold. ` +
        `${opensWhileHeld(unheld.block.condition)}.`,
      "flow_when_tag_guard"
    );
  }
  return { plan };
}

/** The `when` tag of the recording tools, as a zod field. */
export const whenTagSchema = z
  .union([z.string(), z.array(z.string()).min(1)])
  .optional()
  .describe(
    "YAML guard such as `visible: { text: Got it }`, or nested guards outermost first, e.g. " +
      '`["platform: ios", "visible: { text: Allow }"]`. Repeat on consecutive steps to join the same block ' +
      "without rechecking. New guards must hold now. A guard for another platform saves the step without running it, " +
      "unless `devices:` rules that platform out for the device. " +
      "Shorten the list to exit inner blocks or omit to exit all."
  );

/**
 * Save an echo `step` under the `when` tag `guards`, checked as in
 * {@link placeTaggedStep}: the block it landed in, and a warning when a
 * platform guard for another platform keeps it from running. The check and
 * the save share the step-line lock, so a step line sent alongside sees the
 * echo's block.
 */
export async function recordTagged(
  registry: Registry,
  ctx: ToolContext | undefined,
  session: RecordingSession,
  block: RecordedBlock,
  guards: readonly WhenCondition[],
  step: FlowStep,
  device: BoundDevice | undefined
): Promise<{ saved: SavedStep; sentence: string; warning?: string }> {
  return withKeyedLock(stepLineLocks, session.key, async () => {
    const { plan, notRun } = await checkTag(registry, ctx, session, block, guards, device);
    const placement: Placement = { block, plan, device: device?.name };
    const saved = await appendStepToFlow(session, wrapInBlocks(plan.open, [step])[0]!, block, {
      ...plan,
      device: device?.name,
    });
    return notRun
      ? {
          saved,
          sentence: `${landedSentence(saved, placement, guards)}. It did not run: see warning.`,
          warning: notRun,
        }
      : { saved, sentence: savedSentence(saved, placement, guards) };
  });
}

/**
 * Save an untagged step of a recorder that runs no step line, such as an
 * echo: into the `device:` block of `device` in a multi-device recording, at
 * the top level otherwise. Returns where it landed.
 */
export async function recordPlain(
  session: RecordingSession,
  block: RecordedBlock,
  step: FlowStep,
  device: BoundDevice | undefined
): Promise<{ saved: SavedStep; sentence: string }> {
  const placement: Placement = { block, device: device?.name };
  const saved = await appendStepToFlow(session, step, block, { device: device?.name });
  return { saved, sentence: savedSentence(saved, placement, undefined) };
}
