import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { ToolContext } from "@argent/registry";
import {
  canonicalPath,
  findProjectRoot,
  isHomeDir,
  resolveProjectRoot,
  type FlagScope,
} from "@argent/configuration-core";
import { InvalidToolInputError } from "../../utils/capability";

/** The `scope` and `project_root` params that `set-flag` and `set-config` share. */
export const scopeParams = {
  scope: z
    .enum(["global", "project"])
    .optional()
    .describe(
      '"global" (default) applies to every project of this user. "project" applies to one project, where it overrides the global value, and needs project_root.'
    ),
  project_root: z
    .string()
    .optional()
    .describe(
      'Absolute path to the calling agent\'s project root: the cwd it is working in. Only with scope "project".'
    ),
};

/**
 * Whether the agent that asked for the write works over a link, so on a
 * machine that may not be this one: for a direct call (`linked`), and for a
 * call that `e2e-execute` or the recorder makes as a step (`linkedCaller`).
 */
export function callerIsLinked(ctx: ToolContext | undefined): boolean {
  return ctx?.linked === true || ctx?.linkedCaller === true;
}

interface SettingsScope {
  scope: FlagScope;
  /** Passed to @argent/configuration-core, so a "project" write lands in the caller's project. */
  options: { cwd?: string };
  /** The project a "project" write lands in. */
  projectRoot?: string;
}

/**
 * Where a settings tool writes. The CLI takes the project from its working
 * directory; the tool-server's is the one its first client started in, so the
 * agent names the project instead.
 */
export function resolveSettingsScope(
  params: { scope?: FlagScope; project_root?: string },
  ctx: ToolContext | undefined,
  cliCommand: string
): SettingsScope {
  if ((params.scope ?? "global") === "global") {
    // The caller named a project and would get a write that reaches every one.
    if (params.project_root !== undefined) {
      throw new InvalidToolInputError(
        'project_root goes with scope "project", and this call writes globally. ' +
          'Pass scope "project" to write to that project, or leave project_root out to change the global value.'
      );
    }
    return { scope: "global", options: {} };
  }

  if (callerIsLinked(ctx)) {
    throw new InvalidToolInputError(
      'scope "project" does not work over `argent link` or ARGENT_TOOLS_URL: project_root names a folder on your machine, and the tool-server writes on its own. ' +
        `Use scope "global", or run \`${cliCommand} --scope project\` in the project.`
    );
  }
  const given = params.project_root;
  if (given === undefined || !path.isAbsolute(given)) {
    throw new InvalidToolInputError(
      'scope "project" needs project_root: the absolute path to the project root directory, the same cwd the calling agent is working in.'
    );
  }
  if (!fs.statSync(given, { throwIfNoEntry: false })?.isDirectory()) {
    throw new InvalidToolInputError(`project_root ${given} is not a directory.`);
  }
  // As the CLI does from its working directory: the nearest folder with a
  // project marker, or the folder itself when none has one.
  const projectRoot = findProjectRoot(given) ?? path.resolve(given);
  if (isHomeDir(projectRoot)) {
    throw new InvalidToolInputError(
      `project_root ${given} is not inside a project: the nearest folder with .argent, .git or package.json is the home directory, whose settings are the global ones. ` +
        'Use scope "global", or pass the root of a project.'
    );
  }
  return { scope: "project", options: { cwd: projectRoot }, projectRoot };
}

/**
 * The sentence for a "project" write this tool-server does not read back: it
 * takes project settings from the folder it started in. Undefined when the write
 * is global or lands in that folder.
 */
export function unreadProjectNote(target: SettingsScope): string | undefined {
  if (target.projectRoot === undefined) return undefined;
  const serverRoot = resolveProjectRoot(process.cwd());
  if (canonicalPath(serverRoot) === canonicalPath(target.projectRoot)) return undefined;
  return `This tool-server reads project settings from ${serverRoot}, not from ${target.projectRoot}.`;
}
