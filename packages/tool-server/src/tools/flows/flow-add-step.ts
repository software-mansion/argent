import { z } from "zod";
import { type FileInputSpec, type Registry, type ToolDefinition } from "@argent/registry";
import {
  requireRecordingSession,
  deferredShutdownFirst,
  type FragmentShutdownReport,
} from "./flow-utils";
import {
  addStepLine,
  checkRecorderCall,
  checkStepLine,
  parseStepLine,
  parseWhenTag,
  whenTagSchema,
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
    .describe(
      "One YAML entry, e.g. `tap: { id: save }`, `await: { visible: { id: saved } }`, or " +
        "`{ tool: keyboard, args: { key: enter } }`. Omit the device in `args`. " +
        "Use `when` to guard one step. A full `when:` entry needs sibling `steps:`."
    ),
  when: whenTagSchema,
  udid: z
    .string()
    .min(1)
    .describe(
      "The device the step acts on: the one from `e2e-start-recording`, or a device of its `device_map`."
    ),
  tree: z
    .boolean()
    .optional()
    .describe(
      "Return the runner tree after saved steps and failures that may have changed the screen (default). Use false to skip or true to include other failures. Non-script steps with secret placeholders, including via vars, suppress the tree."
    ),
  shutdown: z
    .boolean()
    .optional()
    .describe(
      "Append to the shutdown list and count its steps in stepCount. Pending fragment cleanup runs before the step."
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

/** The step line of a call. */
function lineOf(params: Params): StepLineParams {
  return {
    udid: params.udid,
    step: parseStepLine(params.step),
    ...(params.when !== undefined ? { when: parseWhenTag(params.when) } : {}),
    ...(params.shutdown !== undefined ? { shutdown: params.shutdown } : {}),
    ...(params.tree !== undefined ? { tree: params.tree } : {}),
  };
}

export function createFlowAddStepTool(registry: Registry): ToolDefinition<Params, AddStepResult> {
  const tool = deferredShutdownFirst<Params, AddStepResult>(
    {
      id: "e2e-add-step",
      description: `Run one YAML step. Use when adding a live action or check to an open recording. Choose selectors from \`e2e-tree\` or the last step's tree. Call recorder tools such as \`e2e-add-script\` directly.<flag:macos-apps> Record Mac Open and Save dialogs with \`tool: file-panel\`.</flag:macos-apps>
Returns selector matches in \`resolved\`, ambiguity details in \`message\`, and any \`warning\`, \`tree\`, or \`toolResult\`. Check \`savedTo\` for the file write and \`baselines\` or \`message\` for snapshot writes.
Fails if no recording is open for this name and project. Without \`recorded\`, nothing was saved even if the device changed.`,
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
      const line = lineOf(params);
      const { device } = await checkStepLine(registry, ctx, session, line);
      await checkRecorderCall(ctx, session, {
        udid: device.id,
        guards: line.when,
        step: line.step,
        shutdown: true,
      });
    }
  );
  // The step parses first, so a step that does not parse runs nothing, not
  // even the deferred fragment shutdown of a `shutdown: true` call.
  return {
    ...tool,
    async execute(services, params, ctx) {
      parseStepLine(params.step);
      if (params.when !== undefined) parseWhenTag(params.when);
      return tool.execute(services, params, ctx);
    },
  };
}
