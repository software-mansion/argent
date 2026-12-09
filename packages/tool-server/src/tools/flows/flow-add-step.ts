import { z } from "zod";
import { stringify as yamlStringify } from "yaml";
import * as path from "node:path";
import {
  canonicalToolId,
  FAILURE_CODES,
  FailureError,
  type FileInputSpec,
  type Registry,
  type ToolDefinition,
} from "@argent/registry";
import {
  requireRecordingSession,
  authoringPlatform,
  systemSettingsStepFromArgs,
  STEP_DIRECTIVE_KEYS,
  deferredShutdownFirst,
  type FragmentShutdownReport,
} from "./flow-utils";
import { resolveDevice } from "../../utils/device-info";
import { MACOS_MODIFIERS } from "../../utils/macos-modifiers";
import { stripDeviceKeys } from "./flow-device";
import {
  addStepLine,
  checkStepLine,
  parseStepLine,
  type StepLineParams,
  type StepLineResult,
} from "./flow-step-line";

// `resolveDevice` classifies the id by shape and never throws, so no guard.
// The AUTHORING platform: a remote simulator is an iOS simulator reached over a
// tunnel, and its `launch:` entry is the iOS one.
function platformOf(udid: unknown): string | undefined {
  return typeof udid === "string" ? authoringPlatform(resolveDevice(udid).platform) : undefined;
}

/**
 * The tools that record a step themselves or write a flow file. A step line
 * and a replayed flow refuse them as a `tool:` step.
 */
export const RECORDING_TOOL_IDS: ReadonlySet<string> = new Set([
  "e2e-add-echo",
  "e2e-add-script",
  "e2e-set-vars",
  "e2e-add-step",
  "e2e-start-recording",
  "e2e-finish-recording",
]);

/** The tool a `run:` step replaces. */
const RUN_TARGET_COMMAND = "e2e-execute";

const SYSTEM_SETTINGS_TOOL_ID = "system-settings";

/** `value` as one line of YAML flow style. */
function flowYaml(value: unknown): string {
  return yamlStringify(value, { collectionStyle: "flow", lineWidth: 0 }).trim();
}

/**
 * The refusal of the removed `command` form, with the step line that does what
 * the call asked for. Nothing has run. The schema no longer lists `command`,
 * `args` and `delayMs`, so they arrive unchecked.
 */
function commandRefusal(registry: Registry, params: Params): string {
  const head = "The `command` form is removed. Nothing ran.";
  const send = `${head} Send the step as YAML in \`step\``;
  if (typeof params.command !== "string") return `${send}. Get ids and texts from e2e-tree.`;
  const command = canonicalToolId(params.command);
  if (RECORDING_TOOL_IDS.has(command) && command !== "e2e-add-step") {
    return `${head} \`${command}\` is a recording tool: call it directly.`;
  }
  const given = params.args;
  let parsed: unknown;
  if (given === undefined || given === "") parsed = {};
  else if (typeof given === "string") {
    try {
      parsed = JSON.parse(given);
    } catch {
      // Not JSON: the step line has no args.
    }
  }
  const raw =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const args = raw ? stripDeviceKeys(raw) : undefined;
  const { delayMs } = params;
  const pause =
    typeof delayMs === "number" && Number.isInteger(delayMs) && delayMs >= 0
      ? ` Send a "wait: ${delayMs}" step before it for the pause.`
      : "";
  // The device may come as the top-level `udid` instead of in `args`.
  const withDevice = raw && params.udid !== undefined ? { udid: params.udid, ...raw } : raw;
  if (command === "gesture-tap") return `${send}. ${tapAdvice(withDevice ?? {})}${pause}`;
  if (command === SYSTEM_SETTINGS_TOOL_ID && args !== undefined && args.settings === undefined) {
    return `${head} A read of system settings is not recorded: call system-settings directly.`;
  }
  if (command === "e2e-add-step") return `${send}. Get ids and texts from e2e-tree.`;
  const line = commandLine(registry, params, command, withDevice, args);
  return `${send}, for example: step: ${JSON.stringify(line)}.${pause} Get ids and texts from e2e-tree.`;
}

/** The step line of a `command` call other than a tap. */
function commandLine(
  registry: Registry,
  params: Params,
  command: string,
  raw: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined
): string {
  // Other args (an Android activity, vars) keep the call a `tool:` step.
  const only = (...keys: string[]) => Object.keys(args ?? {}).every((k) => keys.includes(k));
  if (
    command === "restart-app" &&
    typeof args?.bundleId === "string" &&
    only("bundleId", "launchArgs")
  ) {
    const app = args.bundleId;
    const given = args.launchArgs;
    if (given === undefined || (Array.isArray(given) && given.length === 0)) {
      // A replay picks a Mac app from the `macos` key.
      return platformOf(raw?.udid) === "macos"
        ? `launch: ${flowYaml({ macos: app })}`
        : `launch: ${flowYaml(app)}`;
    }
    const platform = platformOf(raw?.udid);
    const strings = Array.isArray(given) && given.every((a) => typeof a === "string");
    if (strings && (platform === "ios" || platform === "macos")) {
      return `launch: ${flowYaml({ [platform]: { app, args: given } })}`;
    }
  }
  if (
    command === RUN_TARGET_COMMAND &&
    typeof args?.name === "string" &&
    only("name", "project_root") &&
    (typeof args.project_root !== "string" ||
      path.resolve(args.project_root) === path.resolve(params.project_root))
  ) {
    return `run: ${flowYaml(`${args.name}.yaml`)}`;
  }
  if (command === "snapshot") {
    return `snapshot: ${typeof args?.name === "string" ? flowYaml(args.name) : "<name>"}`;
  }
  const settings = command === SYSTEM_SETTINGS_TOOL_ID && args && systemSettingsStepFromArgs(args);
  if (settings && settings.kind === "system-settings") {
    return `system-settings: ${flowYaml(settings.settings)}`;
  }
  // A directive that is not a tool has a step of its own.
  if (registry.getTool(command) === undefined && STEP_DIRECTIVE_KEYS.includes(command)) {
    return `${command}: ...`;
  }
  return flowYaml(
    args && Object.keys(args).length > 0 ? { tool: command, args } : { tool: command }
  );
}

/** A `command: gesture-tap` call: a selector first, the point as the last choice. */
function tapAdvice(args: Record<string, unknown>): string {
  const cc = args.clickCount;
  const modifiers = Array.isArray(args.modifiers)
    ? MACOS_MODIFIERS.filter((m) => (args.modifiers as unknown[]).includes(m))
    : [];
  const options = {
    ...(args.button === "right" ? { button: "right" } : {}),
    ...(typeof cc === "number" && Number.isInteger(cc) && cc >= 2 && cc <= 10 ? { times: cc } : {}),
    ...(modifiers.length > 0 ? { modifiers } : {}),
  };
  // `{ button: right }` without its braces.
  const more = Object.keys(options).length > 0 ? `, ${flowYaml(options).slice(2, -2)}` : "";
  const tap = (on: string): string =>
    more === "" ? `tap: { ${on} }` : `tap: { on: { ${on} }${more} }`;
  const advice = `Read e2e-tree and send \`${tap("id: ...")}\` or \`${tap("text: ...")}\`.`;
  const { x, y } = args;
  if (typeof x !== "number" || typeof y !== "number") return advice;
  return `${advice} A point tap (\`${tap(`x: ${x}, y: ${y}`)}\`) is the last choice.`;
}

/**
 * Over a link, the argent client sends with the call the files the one
 * recorded step makes this tool read, as a replay over the same link reads
 * them: the file arguments of the step, the flow a nested `flow-execute` names
 * with that flow's own files, and the recording file and the sibling the
 * recorder checks a nested flow against. The probe passes `project_root`
 * through unchanged.
 */
const fileInputs: FileInputSpec[] = [
  { target: "project_root", path: "${project_root}", kind: "probe", collect: "step" },
];

const zodSchema = z
  .object({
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
  })
  // An older client still sends the removed `command`, `args` and `delayMs`.
  // Kept, not stripped, so the call gets their refusal.
  .passthrough();

type Params = z.infer<typeof zodSchema>;

/** The answer of a step line, with the fragment shutdown that a shutdown call ran first. */
type AddStepResult = StepLineResult & { fragmentShutdown?: FragmentShutdownReport };

/** The input rules and the parse of a step line, checked before anything runs. */
function checkAddStepInput(registry: Registry, params: Params): void {
  const refuse = (message: string) =>
    new FailureError(message, {
      error_code: FAILURE_CODES.TOOL_INPUT_INVALID,
      failure_stage: "flow_add_step_line_params",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  // The `command` form is removed, also for the first call of a recording.
  if (params.command !== undefined) throw refuse(commandRefusal(registry, params));
  if (params.step === undefined) throw refuse("Send `step`: one e2e test step as YAML.");
  if (params.args !== undefined || params.delayMs !== undefined) {
    throw refuse(
      "`args` and `delayMs` are removed. For a pause, send a `wait: <ms>` step before this one."
    );
  }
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
      checkAddStepInput(registry, params);
      return tool.execute(services, params, ctx);
    },
  };
}
