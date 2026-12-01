import { z } from "zod";
import type { ToolContext, ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import {
  flowVarsProblem,
  nameRecordSchema,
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
  vars: nameRecordSchema(z.string().nullable(), "vars").describe(
    "Set values by name. Use null to remove a name and `{{secret:NAME}}` for credentials."
  ),
});

export const flowSetVarsTool: ToolDefinition<
  z.infer<typeof zodSchema>,
  { message: string; vars: FlowVars; savedTo: FlowSavedTo }
> = {
  id: "e2e-set-vars",
  description: `Update the test inputs in an active e2e recording. Call directly before recording steps that use \`{{var:NAME}}\`. Saves the defaults under \`vars:\` and returns them with secret placeholders intact.`,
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
