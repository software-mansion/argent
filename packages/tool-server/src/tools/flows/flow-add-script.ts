import { z } from "zod";
import * as nodePath from "node:path";
import {
  canonicalFlowPath,
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  wrapFailure,
  type Registry,
  type ToolDefinition,
} from "@argent/registry";
import * as fs from "node:fs/promises";
import {
  appendStepToFlow,
  countStepsOnDisk,
  nameRecordSchema,
  scriptEnvProblem,
  parseFlow,
  isLinkedRecorderCall,
  parseScriptPath,
  parseScriptTimeout,
  deferredShutdownFirst,
  type FragmentShutdownReport,
  keepRecordingOutput,
  recordedCount,
  recordingOutput,
  recordingSessionState,
  PROJECT_ROOT_INPUT,
  requireRecordingSession,
  type FlowSavedTo,
  type FlowStep,
  type RecordedBlock,
  type RecordingSession,
} from "./flow-utils";
import { runFlowScriptStep, type ScriptRan } from "./flow-script-step";
import { InvalidToolInputError } from "../../utils/capability";
import { utf8SafeCut } from "./script/flow-script-executor";
import type { FlowVars } from "./flow-vars";
import { summarizeShutdownStep, summarizeStep } from "./flow-step-definitions";
import { resolveDevice } from "../../utils/device-info";
import {
  landedSentence,
  parseWhenTag,
  placeTaggedStep,
  recordedNumber,
  checkRecorderCall,
  recorderDevice,
  savedSentence,
  whenTagSchema,
  type TaggedPlacement,
} from "./flow-step-line";
import { wrapInBlocks } from "./flow-when-tag";

const OUTPUT_RENDER_LIMIT_BYTES = 64 * 1024;

interface FlowAddScriptResult {
  message: string;
  /** `skip`: a platform guard for another platform kept the script from running; it is saved. */
  status: "pass" | "fail" | "error" | "skip";
  reason?: string;
  log?: string;
  logTruncated?: true;
  durationMs?: number;
  /**
   * The document the script returned, as JSON text. Present only on a pass.
   *
   * Text rather than the parsed object: the client deep-walks every tool result
   * for `__argentClientFile` directives and `__argentArtifact` handles, both
   * matched on shape alone, and a script's document is the one part of a result
   * this server does not author.
   */
  outputJson?: string;
  outputTruncated?: true;
  stepCount: number;
  recorded?: string;
  savedTo?: FlowSavedTo;
  /** A shutdown call: the deferred shutdown of the recorded `run:` fragments, run before it. */
  fragmentShutdown?: FragmentShutdownReport;
  /** The script did not run: a platform guard for another platform. */
  warning?: string;
}

/**
 * Steps in the recording, counted off the file — as {@link appendStepToFlow}
 * counts them on the success path. The session's in-memory copy only catches up
 * on each append, so a hand-edit made mid-recording would otherwise make the two
 * paths report counts of two different things.
 *
 * A file that will not read or parse leaves only that in-memory copy, which is a
 * count of a third thing again: the steps as of the last append. The number
 * still comes back, since nothing else in the answer depends on it, but it says
 * where it came from — the sibling recorder qualifies the same state the same
 * way, and a bare number here would be the one writer that does not.
 */
async function recordedStepCount(
  session: RecordingSession,
  block: RecordedBlock
): Promise<{ stepCount: number; note?: string }> {
  const onDisk = await countStepsOnDisk(session.filePath, block);
  if (onDisk !== undefined) return { stepCount: onDisk };
  return {
    stepCount: recordedCount(session.flow, block),
    note: `Could not verify stepCount from ${session.filePath}.`,
  };
}

/**
 * Read off the file, where a hand edit made mid-recording is what the next
 * append keeps. A file that does not read or parse could not take the step, so
 * the call stops before the script runs; an edit made while the script runs is
 * still reported by the append, with the framing its failure path gives.
 */
async function recordedFileVars(session: RecordingSession): Promise<FlowVars | undefined> {
  try {
    return parseFlow(await fs.readFile(session.filePath, "utf8")).vars;
  } catch (err) {
    throw wrapFailure(
      err,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_add_script_read",
        failure_area: "tool_server",
        error_kind: "validation",
      },
      `${session.filePath} did not read, so it cannot take a step. Nothing ran and no step was ` +
        `recorded. Fix the file and retry. ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * How a failed call opens, and what it asks the author to do next. The two are
 * written as one entry because the lead may claim no more than the move below
 * it: an agent reads the first clause and stops, so a headline saying the
 * script could not be run answers "is there state to check?" with a no that the
 * rest of the same message then takes back.
 */
const FAILED_CALL: Record<ScriptRan, { lead: string; nextMove: string; leftBehind: string }> = {
  yes: {
    lead: "failed",
    nextMove: "Check or restore its changes before you retry.",
    leftBehind: "Check or restore its changes.",
  },
  no: {
    lead: "did not run",
    nextMove: "Fix the reason before you retry.",
    leftBehind: "Nothing ran.",
  },
  unknown: {
    lead: "may have run",
    nextMove: "Check its changes before you retry.",
    leftBehind: "Check its changes.",
  },
};

function renderOutput(output: Record<string, unknown>): {
  outputJson: string;
  outputTruncated?: true;
} {
  const encoded = JSON.stringify(output);
  const bytes = Buffer.from(encoded, "utf8");
  if (bytes.length <= OUTPUT_RENDER_LIMIT_BYTES) return { outputJson: encoded };
  const kept = bytes.subarray(0, utf8SafeCut(bytes, OUTPUT_RENDER_LIMIT_BYTES));
  return { outputJson: kept.toString("utf8"), outputTruncated: true };
}

const zodSchema = z.object({
  name: z.string().describe("E2E test name from `e2e-start-recording`."),
  project_root: z.string().describe("Project root from `e2e-start-recording`."),
  path: z.string().describe("Script path (.mjs/.mts/.js/.ts) relative to the test YAML."),
  timeout: z.number().optional().describe("Timeout in ms (default 30000, min 100)."),
  env: nameRecordSchema(z.string(), "env")
    .optional()
    .describe(
      "Environment values for this script. Override same-name vars. Supports `{{secret:NAME}}`, `{{var:NAME}}`, and `{{output:PATH}}`."
    ),
  shutdown: z
    .boolean()
    .optional()
    .describe(
      "Save the script in the shutdown list. Pending fragment cleanup runs before the script. The script's output reaches only later shutdown steps. stepCount counts shutdown steps."
    ),
  udid: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Recording device from `list-devices`, read by the script as ARGENT_DEVICE_ID/_PLATFORM/_KIND as on a replay. Omit for a test with no device. In a multi-device recording, the script goes into this device's block; omit to save it outside the device blocks. `when` needs it there."
    ),
  when: whenTagSchema,
});

export const createFlowAddScriptTool = (
  registry: Registry
): ToolDefinition<z.infer<typeof zodSchema>, FlowAddScriptResult> =>
  deferredShutdownFirst(
    {
      id: "e2e-add-script",
      description: `Run a local JS/TS script and record it as a \`script:\` step (requires no \`argent link\` / \`ARGENT_TOOLS_URL\`).
Use when the user requests a local script in an open recording (output is available to later steps via \`{{output:PATH}}\`).
Returns \`{ status, reason?, outputJson?, stepCount, recorded? }\`. A failed script returns \`status: "fail"\` or \`"error"\` without recording (check \`reason\` and affected state before retrying). Fails on invalid input, no open recording, recording over a link, or a \`when\` block whose guard does not hold.`,
      zodSchema,
      destructive: true,
      openWorld: true,
      fileInputs: PROJECT_ROOT_INPUT,
      aliases: ["flow-add-script"],
      interaction: {
        startedMsg: ({ params }) => `Running script for e2e test ${params.name}`,
        completedMsg: ({ params, result }) =>
          result.status === "pass" || result.status === "skip"
            ? `Added script step to e2e test ${params.name}`
            : `Script for e2e test ${params.name} failed; nothing recorded`,
        failedMsg: ({ params, failureSignal }) =>
          `Failed to add script step to e2e test ${params.name}: ${failureSignal.error_code}`,
      },
      // A script's default limit is 30s and its host cap five minutes, against the
      // MCP adapter's 30s per-request fetch budget. Without this the adapter aborts
      // a slow call and RETRIES it, re-running a script whose whole purpose is a
      // side effect. It also keeps the server's idle timer warm for the call's
      // duration, so auto-shutdown cannot reap the host mid-script.
      //
      // The flag only skips the adapter's own abort timer; its retry loop is
      // untouched, so a call that fails some other way is still re-POSTed.
      longRunning: true,
      services: () => ({}),
      async execute(_services, params, ctx) {
        const guards = params.when === undefined ? undefined : parseWhenTag(params.when);
        const session = await requireRecordingSession(params.project_root, params.name);
        const block: RecordedBlock = params.shutdown ? "shutdown" : "steps";

        // A replay over a link refuses every `script:` step, so a recording over
        // one must not run or record one either.
        if (isLinkedRecorderCall(session, ctx)) {
          throw new FailureError(
            `Cannot add a script step to e2e test "${params.name}": the recording is over a link ` +
              `(argent link or ARGENT_TOOLS_URL), and an e2e test cannot run script steps over a link. ` +
              `Nothing ran and no step was recorded. To record a script step, record the e2e test on ` +
              `the computer that runs the tool-server, with no link and no ARGENT_TOOLS_URL.`,
            {
              error_code: FAILURE_CODES.FLOW_FILE_INVALID,
              failure_stage: "flow_add_script_client_mode",
              failure_area: "tool_server",
              error_kind: "validation",
            }
          );
        }

        // Validated by the flow parser's own helpers, against the entry they would
        // read out of YAML: a path this tool accepts is a path parseFlow accepts,
        // and a rejection reads the same as in a hand-written flow.
        const entry = {
          script: {
            path: params.path,
            ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
            ...(params.env !== undefined ? { env: params.env } : {}),
          },
        };
        const envProblem = params.env === undefined ? undefined : scriptEnvProblem(params.env);
        if (envProblem) throw new InvalidToolInputError(`env ${envProblem}`);
        const step: Extract<FlowStep, { kind: "script" }> = {
          kind: "script",
          path: parseScriptPath(entry, params.path),
          ...(params.timeout !== undefined
            ? { timeout: parseScriptTimeout(entry, params.timeout) }
            : {}),
          ...(params.env && Object.keys(params.env).length > 0 ? { env: params.env } : {}),
        };

        const flowDir = nodePath.dirname(await canonicalFlowPath(session.filePath));

        // In a multi-device recording, the device whose block the script goes
        // into: the one of `udid`, or none, outside the blocks. A one-device
        // recording checks a tag on its device.
        const device = session.lanes
          ? params.udid === undefined
            ? undefined
            : recorderDevice(session, params.udid)
          : recorderDevice(session, undefined);
        await checkRecorderCall(ctx, session, { udid: params.udid, guards });
        const placement = { block, device: session.lanes ? device?.name : undefined };
        // The block the script goes in, with the guards of a block it opens
        // checked before it runs: a guard that does not hold throws, and nothing ran.
        const tagged: TaggedPlacement | undefined = guards
          ? await placeTaggedStep(registry, ctx, session, block, guards, device)
          : undefined;
        const saved = tagged ? wrapInBlocks(tagged.plan.open, [step])[0]! : step;
        if (tagged?.notRun) {
          const appended = await appendStepToFlow(session, saved, block, {
            ...tagged.plan,
            device: placement.device,
          });
          return {
            status: "skip",
            message:
              `Added ${params.shutdown ? "shutdown " : ""}script step to "${params.name}" e2e ` +
              `test. ${landedSentence(appended, { ...placement, plan: tagged.plan }, guards)}. ` +
              `The script did not run: see warning.`,
            stepCount: appended.stepCount,
            recorded: (params.shutdown ? summarizeShutdownStep : summarizeStep)(
              step,
              recordedNumber(appended, tagged.plan)
            ),
            savedTo: appended.savedTo,
            warning: tagged.notRun,
          };
        }

        // Run BEFORE taking the flow-file lock: a script may run for minutes, and
        // appendStepToFlow holds a per-key lock that would block every other call on
        // this recording for that whole duration.
        //
        // No `logBudget`: the run-scoped allowance would silently truncate a late
        // script's logs during authoring. The per-step limit still applies.
        //
        // The test's vars: as they stand, under the step's own env: what a
        // replay without run values gives the step.
        //
        // `udid` stays out of the recorded step: a replay hands the script the
        // device of that run instead.
        const vars = await recordedFileVars(session);
        const ranAgainst = recordingOutput(session, block);
        const { outcome, result, ran } = await runFlowScriptStep({
          flowDir,
          step,
          projectRoot: params.project_root,
          ...(params.udid !== undefined ? { device: resolveDevice(params.udid) } : {}),
          ...(vars ? { vars } : {}),
          output: ranAgainst,
          ...(ctx?.clientSecrets ? { clientSecrets: ctx.clientSecrets } : {}),
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
        });

        const common = {
          status: outcome.status,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          ...(outcome.scriptLog !== undefined ? { log: outcome.scriptLog } : {}),
          ...(outcome.scriptLogTruncated ? { logTruncated: true as const } : {}),
          ...(result ? { durationMs: result.durationMs } : {}),
        };

        if (outcome.status !== "pass") {
          const { lead, nextMove, leftBehind } = FAILED_CALL[ran];
          // The script ran outside the flow-file lock, so the recording this call
          // resolved up front may have been finished or restarted in that window —
          // the same race `appendStepToFlow` catches for a script that PASSED. This
          // exit writes nothing and so never reaches that guard, and both claims it
          // would otherwise make are then about a file another take owns: that the
          // flow is as it was, and the count read back off it. Say what is true
          // instead, and do not send the author back to a key that is no longer
          // theirs — the retry `nextMove` invites appends into the take that
          // replaced it. Split the two losses the way the guard does: a restart put
          // a live take on the key, a finish left it free with a finished flow on
          // disk, and only the first makes the file another take's.
          const state = recordingSessionState(session);
          if (state !== "live") {
            const lost =
              state === "restarted"
                ? `Recording "${params.name}" was replaced.`
                : `Recording "${params.name}" ended.`;
            return {
              ...common,
              message:
                `Script "${step.path}" ${lead}; no step was recorded. ${lost} ${leftBehind} ` +
                `Use a new e2e test name because e2e-start-recording overwrites the existing file. ` +
                `stepCount is from the ended recording.`,
              stepCount: recordedCount(session.flow, block),
            };
          }
          const { stepCount, note } = await recordedStepCount(session, block);
          return {
            ...common,
            message:
              `Script "${step.path}" ${lead}; no step was recorded. ${nextMove}` +
              (note ? ` ${note}` : ""),
            stepCount,
          };
        }

        let appended: Awaited<ReturnType<typeof appendStepToFlow>>;
        try {
          appended = await appendStepToFlow(session, saved, block, {
            ...tagged?.plan,
            device: placement.device,
          });
        } catch (err) {
          // A host-mode append re-parses the WHOLE file before it pushes, so the
          // scan that refuses an output reference judges the steps already in it as
          // well — and a mid-recording hand edit is a supported way for one of those
          // to carry one. A `script` step spells none of the fields that scan reads,
          // so a refusal on this path is never about the step just run: saying
          // "recording it failed" would send the author back over the one call that
          // did nothing wrong, and never name the edit that has to be undone.
          const refusedAnEarlierStep =
            getFailureSignal(err)?.failure_stage === "flow_output_reference";
          throw wrapFailure(
            err,
            {
              error_code: FAILURE_CODES.FLOW_FILE_WRITE_FAILED,
              failure_stage: "flow_add_script_append",
              failure_area: "tool_server",
              error_kind: "unknown",
            },
            `Script "${step.path}" passed, but the step was not recorded. ` +
              (refusedAnEarlierStep
                ? `Fix the existing step named below in ${session.filePath}. `
                : "Check the script's changes before you retry. ") +
              `${err instanceof Error ? err.message : String(err)}`
          );
        }

        const { savedTo, stepCount } = appended;
        if (result?.output) keepRecordingOutput(session, block, result.output, ranAgainst);
        const rendered = result?.output ? renderOutput(result.output) : undefined;
        return {
          ...common,
          message:
            `Added ${params.shutdown ? "shutdown " : ""}script step to "${params.name}" e2e test.` +
            (tagged || session.lanes
              ? ` ${savedSentence(appended, { ...placement, plan: tagged?.plan }, guards)}`
              : ""),
          ...(rendered ?? {}),
          stepCount,
          recorded: (params.shutdown ? summarizeShutdownStep : summarizeStep)(
            step,
            recordedNumber(appended, tagged?.plan)
          ),
          savedTo,
        };
      },
    },
    // A tag that does not parse, or a call the multi-device recording would
    // refuse, runs nothing, not even the deferred fragment shutdown of a
    // `shutdown: true` call.
    async (session, params, ctx) => {
      const guards = params.when === undefined ? undefined : parseWhenTag(params.when);
      await checkRecorderCall(ctx, session, { udid: params.udid, guards, shutdown: true });
    }
  );
