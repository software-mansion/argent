import { z } from "zod";
import {
  FAILURE_CODES,
  FailureError,
  type FileInputSpec,
  type Registry,
  type ToolDefinition,
} from "@argent/registry";
import {
  requireRecordingSession,
  deferredShutdownFirst,
  type FragmentShutdownReport,
} from "./flow-utils";
import {
  addStepLine,
  checkStepLine,
  parseStepLine,
  type StepLineParams,
  type StepLineResult,
} from "./flow-step-line";

/**
 * The tools that record a step themselves or write a flow file. A step line
 * refuses them as a `tool:` step, and so does a flow sent for upload.
 */
export const RECORDING_TOOL_IDS: ReadonlySet<string> = new Set([
  "e2e-add-echo",
  "e2e-add-script",
  "e2e-set-vars",
  "e2e-add-step",
  "e2e-start-recording",
  "e2e-finish-recording",
]);

/**
 * Over a link, the argent client sends with the call the files the step makes
 * this tool read, as a replay over the same link reads them: the recording
 * file, the fragments of `run:` steps and the e2e tests a nested `e2e-execute`
 * names, each with their own files, the file arguments of `tool:` steps, and
 * the baselines of `snapshot:` steps. The probe passes `project_root` through
 * unchanged.
 */
const fileInputs: FileInputSpec[] = [
  { target: "project_root", path: "${project_root}", kind: "probe", collect: "step" },
];

/** A removed field: the parse refuses it with `guidance`. */
function retired(guidance: string) {
  return z.never({ error: guidance }).optional().describe(`Retired: ${guidance}`);
}

const zodSchema = z.object({
  name: z.string().describe("E2E test name from `e2e-start-recording`."),
  project_root: z.string().describe("Project root from `e2e-start-recording`."),
  step: z
    .string()
    .optional()
    .describe(
      "One e2e test step as YAML, as it is under `steps:`, for example `tap: { id: save-button }`. " +
        "The runner does the step on `udid`. The step is saved only if it passes. An action whose " +
        "selector matches several elements fails, and the answer lists the matches. A saved " +
        "`snapshot:` step writes its baseline."
    ),
  udid: z.string().optional().describe("The device that the step runs on."),
  tree: z
    .boolean()
    .optional()
    .describe(
      "The e2e tree of the screen after the step. Default: after a step that passed, or that changed the screen before it failed. false: none. true: also after any failed step."
    ),
  shutdown: z
    .boolean()
    .optional()
    .describe(
      "Save the call in the shutdown list. Pending fragment cleanup runs before the call. stepCount counts shutdown entries."
    ),
  // The removed `command` form. Declared so the parse refuses them with this
  // guidance instead of stripping them and running nothing in their place.
  command: retired(
    "The `command` form is removed. Send one step as YAML in `step`, for example `tap: { id: save }`. Get ids and texts from e2e-tree. A point tap `tap: { x, y }` is the last choice."
  ),
  args: retired("Removed with `command`. Put the arguments in the `step` YAML."),
  delayMs: retired("Removed. For a pause, send a `wait: <ms>` step before this one."),
});

type Params = z.infer<typeof zodSchema>;

/** The answer of a step line, with the fragment shutdown that a shutdown call ran first. */
type AddStepResult = StepLineResult & { fragmentShutdown?: FragmentShutdownReport };

/** The input rules and the parse of a step line, checked before anything runs. */
function checkAddStepInput(params: Params): void {
  const refuse = (message: string) =>
    new FailureError(message, {
      error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
      failure_stage: "flow_add_step_line_params",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  if (params.step === undefined) throw refuse("Send `step`: one e2e test step as YAML.");
  if (!params.udid) throw refuse("A step needs `udid`: the device that the step runs on.");
  parseStepLine(params.step);
}

/** The step line of a call that sends `step`. */
function lineOf(params: Params): StepLineParams {
  return {
    udid: params.udid!,
    step: parseStepLine(params.step!),
    ...(params.shutdown !== undefined ? { shutdown: params.shutdown } : {}),
    ...(params.tree !== undefined ? { tree: params.tree } : {}),
  };
}

export function createFlowAddStepTool(registry: Registry): ToolDefinition<Params, AddStepResult> {
  const tool = deferredShutdownFirst<Params, AddStepResult>(
    {
      id: "e2e-add-step",
      description: `Run one step on \`udid\` and record it in the open e2e test named by \`name\` + \`project_root\`. Send \`step\`: one step as YAML, with ids and texts from e2e-tree. The step is saved only when it passes.
Returns { message, recorded, stepCount, savedTo, resolved, warning, tree, baselines, toolResult }. No \`recorded\` means nothing was saved and the file did not change: \`message\` gives the reason. \`resolved\` shows the element that each selector matched. \`warning\` holds the warnings of the step, such as a cut tree. \`toolResult\` is the answer of a \`tool:\` or \`system-settings:\` step. \`tree\` is the screen after the step, so an alert it opened shows there. It also comes after a failed step that changed the screen. \`baselines\` lists the snapshot baselines the saved step wrote; a write that failed is only in \`message\`.
Call recording tools, including \`e2e-add-script\`, directly.`,
      zodSchema,
      aliases: ["flow-add-step"],
      destructive: true,
      openWorld: true,
      interaction: {
        // Name the flow: recordings are concurrent, so several of these lines can
        // interleave in one log and "the recorded flow" would not say which.
        startedMsg: ({ params }) => `Adding a step to e2e test ${params.name}`,
        completedMsg: ({ params, result }) =>
          result.recorded === undefined
            ? `Recorded no step in e2e test ${params.name}`
            : `Added a step to e2e test ${params.name}`,
        failedMsg: ({ params, failureSignal }) =>
          `Failed to add a step to e2e test ${params.name}: ${failureSignal.error_code}`,
      },
      // The step RUNS here, so this call lasts as long as the step does. Without
      // it the MCP adapter capped the POST at 30s and retried the identical body
      // four more times — and every retry re-runs the action and appends another
      // step, because an aborted request still appends its first.
      longRunning: true,
      fileInputs,
      services: () => ({}),
      async execute(_services, params, ctx) {
        const session = await requireRecordingSession(params.project_root, params.name);
        return addStepLine(registry, ctx, session, lineOf(params));
      },
    },
    async (session, params, ctx) => {
      await checkStepLine(registry, ctx, session, lineOf(params));
    }
  );
  // The input rules come first, so a refused call runs nothing, not even the
  // deferred fragment shutdown of a `shutdown: true` call.
  return {
    ...tool,
    async execute(services, params, ctx) {
      checkAddStepInput(params);
      return tool.execute(services, params, ctx);
    },
  };
}
