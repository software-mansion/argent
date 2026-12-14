import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import {
  FLAG_REGISTRY,
  getFlagDefinition,
  getFlagsPath,
  isFeatureEnabled,
  readFlags,
  resolveProjectRoot,
  setFlag,
  unsetFlag,
  type FlagScope,
} from "@argent/configuration-core";
import { InvalidToolInputError } from "../../utils/capability";
import {
  callerIsLinked,
  resolveSettingsScope,
  scopeParams,
  unreadProjectNote,
} from "./settings-scope";

const zodSchema = z.object({
  // Not an enum: the names include platforms the tool list keeps out of sight
  // while their flags are off (harmonyos, macos-apps). A wrong name gets the list.
  name: z
    .string()
    .describe(
      "Flag name, as a skill, a tool response or the user gives it. A name that does not exist returns the names that do."
    ),
  enabled: z.boolean().describe("true turns the flag on, false turns it off."),
  ...scopeParams,
});

/** Throws unless an agent may set the flag `name`. */
function assertSettable(name: string): void {
  const def = getFlagDefinition(name);
  if (def?.cliOnly) {
    throw new InvalidToolInputError(
      `Only the user changes "${name}", with \`argent enable ${name}\` or \`argent disable ${name}\`. Do not work around it.`
    );
  }
  if (!def) {
    const names = FLAG_REGISTRY.filter((flag) => !flag.cliOnly).map((flag) => flag.name);
    throw new InvalidToolInputError(`No flag is named "${name}". Flags: ${names.join(", ")}.`);
  }
}

type Params = z.infer<typeof zodSchema>;

interface SetFlagResult {
  name: string;
  enabled: boolean;
  scope: FlagScope;
  /** The flags file of the scope. */
  file: string;
  /**
   * What this tool-server reads after the write: its own project file, then the
   * global one, then the default. For a flag the client reads, what a client
   * reads in the project of the write.
   */
  effective: boolean;
  message: string;
}

const onOff = (value: boolean) => (value ? "on" : "off");

/**
 * What decides the value this tool-server reads for `name`, or, with `cwd`,
 * the value read in that project.
 */
function effectiveSource(name: string, options: { cwd?: string } = {}): string {
  for (const scope of ["project", "global"] as const) {
    const stored = readFlags(scope, options);
    if (Object.hasOwn(stored, name)) {
      const whose = options.cwd === undefined ? "its" : "the";
      const owner = scope === "project" ? `${whose} project flags file` : "the global flags file";
      return `${owner} ${getFlagsPath(scope, options)} sets it to ${stored[name]}`;
    }
  }
  return `it is ${onOff(getFlagDefinition(name)?.defaultEnabled ?? false)} by default`;
}

export const setFlagTool: ToolDefinition<Params, SetFlagResult> = {
  id: "set-flag",
  description: `Turn an Argent feature flag on or off, as \`argent enable\` and \`argent disable\` do. Use when a skill or a tool response names a flag, or the user asks for what one controls.
Returns { name, enabled, scope, file, effective, message }. effective is what this tool-server reads now. When it differs from enabled, message says what decides it: tell the user.`,
  zodSchema,
  searchHint: "enable disable turn on off feature flag setting watermark",
  // Overwrites or removes a stored flag, a global one for every project.
  destructive: true,
  interaction: {
    startedMsg: ({ params }) => `Turning ${onOff(params.enabled)} flag ${params.name}`,
    completedMsg: ({ params }) => `Turned ${onOff(params.enabled)} flag ${params.name}`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to turn ${onOff(params.enabled)} flag ${params.name}: ${failureSignal.error_code}`,
  },
  services: () => ({}),
  async execute(_services, params, ctx) {
    const { name, enabled } = params;
    assertSettable(name);
    const command = `argent ${enabled ? "enable" : "disable"} ${name}`;
    const def = getFlagDefinition(name);
    // The MCP server reads these flags once, when it starts.
    const readAtMcpStart = def?.readByClient === true;
    // The caller's client read the flag and sent its value, which wins over the
    // files of this machine in each of its calls.
    const sentByCaller = def?.perCaller === true && Object.hasOwn(ctx?.clientFlags ?? {}, name);
    // Either way the files of the client's machine decide, and a linked
    // tool-server writes on another: nothing would read the value.
    const readByClient = readAtMcpStart || sentByCaller;
    if (readByClient && callerIsLinked(ctx)) {
      const reader = readAtMcpStart ? "Argent's MCP server" : "the Argent client";
      throw new InvalidToolInputError(
        `"${name}" is read on the user's machine, by ${reader}, and over \`argent link\` or ARGENT_TOOLS_URL this tool writes on the machine of the tool-server. ` +
          `Ask the user to run \`${command}${params.scope === "project" ? " --scope project" : ""}\` on their machine.`
      );
    }
    const target = resolveSettingsScope(params, ctx, command);
    const { scope, options } = target;
    const file = getFlagsPath(scope, options);

    // As the CLI does: an opt-out flag keeps an explicit `false`, since removing
    // the entry would return it to its on default; an opt-in flag loses its entry.
    let stored = true;
    if (enabled || def?.defaultEnabled) {
      setFlag(name, enabled, scope, options);
    } else {
      stored = unsetFlag(name, scope, options);
    }

    const where = target.projectRoot ? `the project ${target.projectRoot}` : "global";
    const sentences = [
      stored
        ? `Turned ${onOff(enabled)} "${name}" (${where}) in ${file}.`
        : `"${name}" was not set (${where}), so nothing changed in ${file}.`,
    ];
    // The client reads its flag in the project it works in, the one the agent
    // named: where this tool-server started says nothing about that.
    const effective = isFeatureEnabled(name, readByClient ? options : {});
    if (effective !== enabled && readByClient) {
      const root = target.projectRoot ?? resolveProjectRoot(process.cwd());
      sentences.push(
        `In ${root}, "${name}" is still ${onOff(effective)}: ${effectiveSource(name, { cwd: root })}.`
      );
    } else if (effective !== enabled) {
      const unread = unreadProjectNote(target);
      sentences.push(
        unread
          ? `${unread} It still reads "${name}" as ${onOff(effective)}.`
          : `This tool-server still reads "${name}" as ${onOff(effective)}: ${effectiveSource(name)}.`
      );
    }
    if (readAtMcpStart) {
      sentences.push(
        `Argent's MCP server reads "${name}" when it starts: the change applies after the user reconnects that server or starts a new session.`
      );
    }
    if (callerIsLinked(ctx)) {
      sentences.push("The file is on the machine of the linked tool-server.");
    }

    return { name, enabled, scope, file, effective, message: sentences.join(" ") };
  },
};
