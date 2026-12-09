import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import {
  CONFIG_SCHEMA,
  ConfigScopeError,
  ConfigValidationError,
  coerceCliValue,
  configFilePath,
  getConfigDefinition,
  getConfigValueAtScope,
  getConfigValueByKey,
  setConfigValue,
  unsetConfigValue,
  type FlagScope,
} from "@argent/configuration-core";
import { InvalidToolInputError } from "../../utils/capability";
import { resolveSettingsScope, scopeParams, unreadProjectNote } from "./settings-scope";

const SETTABLE_KEYS = CONFIG_SCHEMA.filter((def) => !def.cliOnly && !def.manageCommand).map(
  (def) => def.key
);

/** Why the user, not an agent, changes `key`; undefined for a key this tool sets or does not know. */
function userOnlyRefusal(key: unknown): string | undefined {
  const def = typeof key === "string" ? getConfigDefinition(key) : undefined;
  if (def?.manageCommand) {
    return `Only the user changes "${def.key}", with \`${def.manageCommand}\`. Do not work around it.`;
  }
  if (def?.cliOnly) {
    return `Only the user changes "${def.key}", with \`argent config set ${def.key} <value>\`. Do not work around it.`;
  }
  return undefined;
}

// The tool-server applies these once, at start. The CLI says the same after `argent config set`.
const APPLIED_AT_START = new Set(["android.adbServerPort"]);

const zodSchema = z
  .object({
    key: z
      // The default message lists the keys; a key left out on purpose says why.
      .enum(SETTABLE_KEYS, { error: (issue) => userOnlyRefusal(issue.input) })
      .describe("Configuration key."),
    value: z
      .string()
      .optional()
      .describe(
        'New value as text: a path or name as is, a number as "5038", a boolean as "true", a list as a JSON array such as ["~/DeviceSets/ci"].'
      ),
    unset: z
      .boolean()
      .optional()
      .describe(
        "true removes the value stored at the scope, so the other scope or the default applies. Not with value."
      ),
    ...scopeParams,
  })
  .superRefine((params, ctx) => {
    if ((params.unset === true) === (params.value !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Pass either value or unset: true, not both and not neither.",
        path: [],
      });
    }
  });

type Params = z.infer<typeof zodSchema>;

interface SetConfigResult {
  key: string;
  scope: FlagScope;
  /** What the scope stores after the call, as normalized on write; null when it stores nothing. */
  value: unknown;
  /** The config file of the scope. */
  file: string;
  /** What this tool-server reads after the call: its project and global values merged, then the default; null when unset. */
  effective: unknown;
  message: string;
}

const show = (value: unknown) =>
  value === null || value === undefined
    ? "(unset)"
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

export const setConfigTool: ToolDefinition<Params, SetConfigResult> = {
  id: "set-config",
  description: `Set or remove an Argent configuration value, as \`argent config set\` and \`argent config unset\` do. Use when a skill or a tool response names a key, or the user asks for what one controls. Pass value, or unset: true.
Returns { key, scope, value, file, effective, message }. value is what the scope stores now. effective is what this tool-server reads now, after it merges the project and global values. When they differ, message says so: tell the user.`,
  zodSchema,
  searchHint: "config configuration set unset android sdk root adb port recordings directory",
  interaction: {
    startedMsg: ({ params }) => `Changing configuration ${params.key}`,
    completedMsg: ({ params }) => `Changed configuration ${params.key}`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to change configuration ${params.key}: ${failureSignal.error_code}`,
  },
  services: () => ({}),
  async execute(_services, params, ctx) {
    const { key } = params;
    const unset = params.unset === true;
    const target = resolveSettingsScope(
      params,
      ctx,
      unset ? `argent config unset ${key}` : `argent config set ${key} <value>`
    );
    const { scope, options } = target;
    const file = configFilePath(scope, options);
    const where = target.projectRoot ? `the project ${target.projectRoot}` : "global";

    const sentences: string[] = [];
    try {
      if (unset) {
        const removed = unsetConfigValue(key, scope, options);
        sentences.push(
          removed
            ? `Removed ${key} (${where}) from ${file}.`
            : `${key} was not set (${where}), so nothing changed in ${file}.`
        );
      } else {
        // The same reading of the text as the CLI's, so "5038" and "true" keep their types.
        const stored = setConfigValue(key, coerceCliValue(params.value!), scope, options);
        sentences.push(`Set ${key} = ${show(stored)} (${where}) in ${file}.`);
      }
    } catch (err) {
      // The caller's value or scope, not a fault of the tool-server.
      if (err instanceof ConfigValidationError) {
        throw new InvalidToolInputError(
          err.example ? `${err.message} Example: ${err.example}` : err.message
        );
      }
      if (err instanceof ConfigScopeError) throw new InvalidToolInputError(err.message);
      throw err;
    }

    const value = getConfigValueAtScope(key, scope, options) ?? null;
    const effective = getConfigValueByKey(key) ?? null;
    const unread = unreadProjectNote(target);
    if (unread) {
      sentences.push(`${unread} It reads ${key} as ${show(effective)}.`);
    } else if (JSON.stringify(effective) !== JSON.stringify(value)) {
      sentences.push(
        `This tool-server reads ${key} as ${show(effective)}, after it merges the project and global values and the default.`
      );
    }
    if (APPLIED_AT_START.has(key)) {
      sentences.push(
        `The tool-server applies ${key} only when it starts. \`argent server stop\` stops it for every session, and the next tool call starts it again: ask the user first.`
      );
    }
    if (ctx?.linked) sentences.push("The file is on the machine of the linked tool-server.");

    return { key, scope, value, file, effective, message: sentences.join(" ") };
  },
};
