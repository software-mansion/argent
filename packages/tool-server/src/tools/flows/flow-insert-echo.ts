import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import {
  requireRecordingSession,
  appendStepToFlow,
  deferredShutdownFirst,
  PROJECT_ROOT_INPUT,
  type FlowSavedTo,
  type FlowStep,
  type FragmentShutdownReport,
} from "./flow-utils";
import {
  parseWhenTag,
  recordPlain,
  recordTagged,
  checkRecorderCall,
  recorderDevice,
  whenTagSchema,
} from "./flow-step-line";

const zodSchema = z.object({
  name: z
    .string()
    .describe("Name of the e2e test being recorded: the one passed to e2e-start-recording."),
  project_root: z
    .string()
    .describe(
      "Absolute path to the project root of the e2e test being recorded: the same value passed to e2e-start-recording."
    ),
  message: z.string().describe("Text the echo step prints"),
  shutdown: z
    .boolean()
    .optional()
    .describe(
      "Save the message in the shutdown list. Pending fragment cleanup runs before it. stepCount counts shutdown steps."
    ),
  when: whenTagSchema,
  udid: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Multi-device recordings: the device whose block the echo goes into, from `device_map`. Omit to save it outside the device blocks. `when` needs it."
    ),
});

type Params = z.infer<typeof zodSchema>;

interface EchoResult {
  message: string;
  stepCount: number;
  savedTo: FlowSavedTo;
  /** A step under a platform guard for another platform: it did not run. */
  warning?: string;
  fragmentShutdown?: FragmentShutdownReport;
}

export function createFlowInsertEchoTool(registry: Registry): ToolDefinition<Params, EchoResult> {
  // With `shutdown: true`, the deferred fragment shutdown runs first, as on a
  // replay: a guard the tag opens is checked on the screen it leaves.
  const tool = deferredShutdownFirst<Params, EchoResult>(
    {
      id: "e2e-add-echo",
      description: `Record an echo step in the e2e test named by \`name\` + \`project_root\`. Echo steps print a message when the e2e test is replayed, useful as labels between tool calls.
Use when you want to annotate a recorded e2e test with a human-readable label or checkpoint message; pass \`shutdown: true\` to label its shutdown steps.
Returns { message, stepCount, savedTo }. Fails if that e2e test has no recording in progress, if \`udid\` names a device the recording does not hold, or if \`when\` opens a block whose guard does not hold.`,
      zodSchema,
      fileInputs: PROJECT_ROOT_INPUT,
      aliases: ["flow-add-echo"],
      interaction: {
        // Name the flow: recordings are concurrent, so an unqualified message is ambiguous.
        startedMsg: ({ params }) => `Adding note to e2e test ${params.name}`,
        completedMsg: ({ params }) => `Added note to e2e test ${params.name}`,
        failedMsg: ({ params, failureSignal }) =>
          `Failed to add note to e2e test ${params.name}: ${failureSignal.error_code}`,
      },
      // A guard check or the deferred fragment shutdown runs on the device: a
      // retried call would save the echo twice.
      longRunning: true,
      services: () => ({}),
      async execute(_services, params, ctx) {
        const guards = params.when === undefined ? undefined : parseWhenTag(params.when);
        const session = await requireRecordingSession(params.project_root, params.name);
        const device = recorderDevice(session, params.udid);
        await checkRecorderCall(ctx, session, { udid: params.udid, guards });
        const block = params.shutdown ? "shutdown" : "steps";
        const step: FlowStep = { kind: "echo", message: params.message };
        const what = `${params.shutdown ? "Shutdown echo" : "Echo"} added to "${params.name}" e2e test`;

        if (guards) {
          const { saved, sentence, warning } = await recordTagged(
            registry,
            ctx,
            session,
            block,
            guards,
            step,
            device
          );
          return {
            message: `${what}. ${sentence}`,
            stepCount: saved.stepCount,
            savedTo: saved.savedTo,
            ...(warning ? { warning } : {}),
          };
        }
        if (session.lanes) {
          const { saved, sentence } = await recordPlain(session, block, step, device);
          return {
            message: `${what}. ${sentence}`,
            stepCount: saved.stepCount,
            savedTo: saved.savedTo,
          };
        }
        const { savedTo, stepCount } = await appendStepToFlow(session, step, block);
        return { message: what, stepCount, savedTo };
      },
    },
    // A device the recording does not hold, or a tag it would refuse, runs
    // nothing either.
    async (session, params, ctx) => {
      if (params.udid !== undefined) recorderDevice(session, params.udid);
      const guards = params.when === undefined ? undefined : parseWhenTag(params.when);
      await checkRecorderCall(ctx, session, { udid: params.udid, guards, shutdown: true });
    }
  );
  // The tag parses first, so a tag that does not parse runs nothing, not even
  // the deferred fragment shutdown.
  return {
    ...tool,
    async execute(services, params, ctx) {
      if (params.when !== undefined) parseWhenTag(params.when);
      return tool.execute(services, params, ctx);
    },
  };
}
