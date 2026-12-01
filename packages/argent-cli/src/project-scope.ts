import * as path from "node:path";
import {
  argentHomeDir,
  canonicalPath,
  findProjectRoot,
  isHomeDir,
  type FlagScope,
} from "@argent/configuration-core";

/**
 * Warns when "project" resolves somewhere surprising: to the home directory
 * (`~/.argent` is itself a project marker, and there the project file is the
 * default home's global one), or to the bare cwd because no marker was found. Must run BEFORE
 * the write: a project-scope write creates `.argent` in the resolved root,
 * hiding the no-marker case afterwards. `file` is the project-scope file the
 * command writes.
 */
export function degenerateProjectScopeWarning(scope: FlagScope, file: string): string | null {
  if (scope !== "project") return null;
  if (isHomeDir(path.dirname(path.dirname(file)))) {
    const name = path.basename(file, ".json");
    const writes =
      canonicalPath(path.dirname(file)) === canonicalPath(argentHomeDir())
        ? `the GLOBAL ${name} file (${file})`
        : `${file}, the global ${name} file of the default Argent home ` +
          `(the global one of ARGENT_HOME_DIR is ${path.join(argentHomeDir(), path.basename(file))})`;
    return (
      `WARNING: no project found between ${process.cwd()} and your home directory — ` +
      `"project" scope resolved to the home directory, so this writes ${writes}.`
    );
  }
  if (findProjectRoot(process.cwd()) === null) {
    return (
      `WARNING: no project markers (.argent, .git, package.json) found above ` +
      `${process.cwd()} — treating it as the project root and creating ${file}.`
    );
  }
  return null;
}
