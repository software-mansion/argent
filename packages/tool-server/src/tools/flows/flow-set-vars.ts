import { z } from "zod";
import type { ToolContext, ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import {
  flowVarsProblem,
  nameRecordSchema,
  RETIRED_ENV_PARAM,
  requireRecordingSession,
  setRecordingVars,
  PROJECT_ROOT_INPUT,
  type FlowSavedTo,
} from "./flow-utils";
import type { FlowVars } from "./flow-vars";
import { resolveScriptEnv } from "./flow-script-step";

const zodSchema = z.object({
  name: z.string().describe("Test name passed to e2e-start-recording."),
  project_root: z.string().describe("Absolute project root passed to e2e-start-recording."),
  env: RETIRED_ENV_PARAM,
  vars: nameRecordSchema(z.string().nullable(), "vars").describe(
    "Var names to update. A null value removes that name. Omitted names keep their values. Use {{secret:NAME}} for credentials."
  ),
});

export const flowSetVarsTool: ToolDefinition<
  z.infer<typeof zodSchema>,
  { message: string; vars: FlowVars; savedTo: FlowSavedTo }
> = {
  id: "e2e-set-vars",
  aliases: ["e2e-set-env"],
  description: `Set or remove the default vars of an active e2e recording: the test's inputs, which steps read as \`{{var:NAME}}\`. Scripts get them as environment variables, except a var holding \`{{secret:NAME}}\` or named like a host variable (\`PATH\`, \`USER\`, ...); a script step's \`env:\` passes those. Use when several steps need a shared value, or a value a run may override with \`--var\`. Call this tool directly, not through e2e-add-step.
Returns the updated vars map with secret placeholders intact, plus savedTo. If the tool rejects an invalid value or missing secret, correct the input or define the secret and retry.`,
  zodSchema,
  fileInputs: PROJECT_ROOT_INPUT,
  interaction: {
    startedMsg: ({ params }) => `Setting vars for e2e test ${params.name}`,
    completedMsg: ({ params }) => `Set vars for e2e test ${params.name}`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to set vars for e2e test ${params.name}: ${failureSignal.error_code}`,
  },
  services: () => ({}),
  async execute(_services, params, ctx?: ToolContext) {
    const session = await requireRecordingSession(params.project_root, params.name);
    const set: FlowVars = {};
    for (const [name, value] of Object.entries(params.vars)) {
      if (value !== null) set[name] = value;
    }
    // A removal is checked for its name only.
    const problem = flowVarsProblem(
      Object.fromEntries(Object.entries(params.vars).map(([name, value]) => [name, value ?? ""]))
    );
    if (problem) throw new InvalidToolInputError(`vars ${problem}`);
    // A placeholder that cannot resolve would fail the step that uses it at replay.
    resolveScriptEnv(set, params.project_root, ctx?.clientSecrets);

    const { vars, savedTo } = await setRecordingVars(session, params.vars);
    return {
      message: `Updated vars of "${params.name}" e2e test.`,
      vars,
      savedTo,
    };
  },
};
