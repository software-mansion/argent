import type { FileInputSpec } from "./file-inputs";

/**
 * Former tool ids, each mapped to the id the tool has now. The tools declare
 * the same names in `ToolDefinition.aliases`, which is what the registry
 * dispatches on; this copy serves the code that compares tool ids without a
 * registry at hand: `tool:` steps in saved YAML, the tools client, the MCP
 * adapter.
 */
export const TOOL_ID_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "flow-start-recording": "e2e-start-recording",
  "flow-add-step": "e2e-add-step",
  "flow-add-echo": "e2e-add-echo",
  "flow-add-script": "e2e-add-script",
  "flow-finish-recording": "e2e-finish-recording",
  "flow-read-prerequisite": "e2e-read-prerequisite",
  "flow-execute": "e2e-execute",
  "e2e-set-env": "e2e-set-vars",
});

/** The current id of a tool named by a former id; any other id unchanged. */
export function canonicalToolId(id: string): string {
  return Object.hasOwn(TOOL_ID_ALIASES, id) ? TOOL_ID_ALIASES[id]! : id;
}

/**
 * Former param names, by the current id of the tool that takes them, each
 * mapped to the name the param has now. Every entry point of a call renames
 * them ({@link canonicalToolArgs}), so a call, a `tool:` step in saved YAML
 * and an older client may still use a former name.
 */
export const TOOL_PARAM_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> =
  Object.freeze({
    "e2e-execute": Object.freeze({ flow_path: "e2e_test_path", flow_file: "e2e_test_file" }),
    "e2e-read-prerequisite": Object.freeze({
      flow_path: "e2e_test_path",
      flow_file: "e2e_test_file",
    }),
  });

const ENV_IS_NOW_VARS =
  "`env` is now `vars`. A script gets each var as an environment variable, except a var " +
  "holding a {{secret:NAME}} or named like a host variable such as PATH: pass those through " +
  "the `env:` of the script step";

/**
 * Former param names a current one does not fully replace, by the current id of
 * the tool that took them, each with what to do instead. Every entry point of a
 * call refuses them ({@link canonicalToolArgs}), so a value is never dropped,
 * or passed on with another meaning, without a word.
 */
const REMOVED_TOOL_PARAMS: Readonly<Record<string, Readonly<Record<string, string>>>> =
  Object.freeze({
    "e2e-execute": Object.freeze({ env: ENV_IS_NOW_VARS }),
    "e2e-start-recording": Object.freeze({ env: ENV_IS_NOW_VARS }),
    "e2e-set-vars": Object.freeze({ env: ENV_IS_NOW_VARS }),
  });

/** A call that sets a param the tool no longer takes. */
export class RemovedToolParamError extends Error {
  constructor(tool: string, param: string, advice: string) {
    super(`${tool} takes no \`${param}\`: ${advice}.`);
    this.name = "RemovedToolParamError";
  }
}

/** A call that sets a param under both its former and its current name. */
export class ToolParamAliasError extends Error {
  constructor(former: string, current: string) {
    super(`Pass ${current} or its former name ${former}, not both.`);
    this.name = "ToolParamAliasError";
  }
}

/** The former param names of a tool named by any id, mapped to the current ones. */
export function toolParamAliases(tool: string): Readonly<Record<string, string>> {
  const id = canonicalToolId(tool);
  return Object.hasOwn(TOOL_PARAM_ALIASES, id) ? TOOL_PARAM_ALIASES[id]! : {};
}

/**
 * `args` of `tool` with each former param name renamed to the current one; any
 * other value unchanged. Throws {@link ToolParamAliasError} when both names are
 * set, and {@link RemovedToolParamError} for a param the tool no longer takes.
 */
export function canonicalToolArgs<T>(tool: string, args: T): T {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  const id = canonicalToolId(tool);
  const removed = Object.hasOwn(REMOVED_TOOL_PARAMS, id) ? REMOVED_TOOL_PARAMS[id]! : {};
  for (const [param, advice] of Object.entries(removed)) {
    if (record[param] !== undefined) throw new RemovedToolParamError(id, param, advice);
  }
  let out: Record<string, unknown> | undefined;
  for (const [former, current] of Object.entries(toolParamAliases(tool))) {
    if (record[former] === undefined) continue;
    if (record[current] !== undefined) throw new ToolParamAliasError(former, current);
    out ??= { ...record };
    out[current] = out[former];
    delete out[former];
  }
  return (out ?? args) as T;
}

/**
 * `specs` plus a copy of each caller-authored spec whose target has a former
 * name, under that name: a client older than the rename wraps a file argument
 * only under the name its caller wrote. A client-derived target gets no copy,
 * or an older client would derive both names.
 */
export function withFormerParamSpecs(tool: string, specs: FileInputSpec[]): FileInputSpec[] {
  const former = Object.entries(toolParamAliases(tool));
  const copies = specs.flatMap((spec) =>
    spec.path === `\${${spec.target}}`
      ? former
          .filter(([, current]) => current === spec.target)
          .map(([name]) => ({ ...spec, target: name, path: `\${${name}}` }))
      : []
  );
  return copies.length > 0 ? [...specs, ...copies] : specs;
}
