import * as p from "@clack/prompts";
import pc from "picocolors";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import { PACKAGE_NAME } from "./constants.js";
import { runShellCommand } from "./shell.js";
import { getLocalArgentBinRelPath } from "./topology.js";

// pnpm 11 made an undecided dependency build script an error, and `pnpm exec`
// and `pnpm run` repeat the install check first. One undecided script therefore
// breaks every pnpm command in the project, although the packages are on disk.
const STRICT_BUILDS_MAJOR = 11;

interface DependencyFields {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readManifest(dir: string): DependencyFields | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as DependencyFields;
  } catch {
    return null;
  }
}

function ancestorsOf(dir: string): string[] {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...ancestorsOf(parent)];
}

// Not require.resolve: a package's `exports` can hide its package.json.
function resolveDependencyDir(fromDir: string, name: string): string | null {
  for (const dir of ancestorsOf(fromDir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
  }
  return null;
}

/** Names of the packages that the project's Argent depends on, directly or not. */
function argentDependencyNames(projectRoot: string): Set<string> {
  const names = new Set<string>();
  const visited = new Set<string>();
  const queue = [resolveDependencyDir(projectRoot, PACKAGE_NAME)];
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    if (dir === null || visited.has(dir)) continue;
    visited.add(dir);
    const manifest = readManifest(dir);
    for (const name of Object.keys({
      ...manifest?.dependencies,
      ...manifest?.optionalDependencies,
    })) {
      names.add(name);
      queue.push(resolveDependencyDir(dir, name));
    }
  }
  return names;
}

// pnpm writes JSON to this .yaml file, and it can be large.
function parseModulesFile(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return parseYaml(raw);
  }
}

/** Packages whose build script pnpm skipped and nobody has allowed or denied. */
function undecidedBuilds(projectRoot: string): string[] {
  for (const dir of ancestorsOf(projectRoot)) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, "node_modules", ".modules.yaml"), "utf8");
    } catch {
      continue;
    }
    try {
      const { ignoredBuilds } = parseModulesFile(raw) as { ignoredBuilds?: unknown };
      if (!Array.isArray(ignoredBuilds)) return [];
      // "name@version(peer@version)"; a scoped name starts with its own "@".
      return [...new Set(ignoredBuilds.map((id) => String(id).replace(/(?<=.)@.*$/, "")))].sort();
    } catch {
      return [];
    }
  }
  return [];
}

function pnpmMajor(projectRoot: string): number | null {
  try {
    const version = execFileSync("pnpm", ["--version"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32",
    });
    return semver.parse(version.trim())?.major ?? null;
  } catch {
    return null;
  }
}

/**
 * Records "do not build" for Argent's own undecided dependencies, and returns
 * their names. Argent runs without those scripts, and pnpm 10 skipped them too,
 * so nothing gains the right to run code. A package that the project itself
 * declares, or that comes from elsewhere, stays the user's decision.
 */
async function denyArgentBuilds(projectRoot: string): Promise<string[]> {
  const undecided = undecidedBuilds(projectRoot);
  if (undecided.length === 0) return [];
  const fromArgent = argentDependencyNames(projectRoot);
  const manifest = readManifest(projectRoot);
  const own = {
    ...manifest?.dependencies,
    ...manifest?.devDependencies,
    ...manifest?.optionalDependencies,
  };
  const denied = undecided.filter((name) => fromArgent.has(name) && !Object.hasOwn(own, name));
  if (denied.length === 0) return [];
  try {
    await runShellCommand(
      { bin: "pnpm", args: ["approve-builds", ...denied.map((name) => `!${name}`)] },
      { cwd: projectRoot }
    );
  } catch {
    // The exec check that follows reports what is still wrong.
  }
  const remaining = new Set(undecidedBuilds(projectRoot));
  return denied.filter((name) => !remaining.has(name));
}

/**
 * Makes `pnpm exec argent` work after a local install, and says so when it does
 * not. Returns an error only when Argent itself does not start: if just the pnpm
 * command is blocked, the MCP entry still works, because it runs node directly.
 * `installError` is what pnpm's install exited with, if it failed.
 */
export async function settlePnpmInstall(
  projectRoot: string,
  installError: Error | null = null
): Promise<Error | null> {
  const major = pnpmMajor(projectRoot);
  if (major !== null && major >= STRICT_BUILDS_MAJOR) {
    const denied = await denyArgentBuilds(projectRoot);
    if (denied.length > 0) {
      p.log.info(
        `Set these Argent dependencies to ${pc.cyan("false")} under ${pc.cyan("allowBuilds")} in ` +
          `${pc.cyan("pnpm-workspace.yaml")}, so pnpm skips their build scripts: ${denied.join(", ")}.\n` +
          pc.dim(
            `Argent does not need the scripts. Commit the file, or pnpm install fails for your team.\n` +
              `For an optional native feature (Argent Cloud over QUIC), set its package to true and run pnpm rebuild <package>.`
          )
      );
    }
  } else if (installError && undecidedBuilds(projectRoot).length > 0) {
    // pnpm 10 with strictDepBuilds.
    p.log.info(
      pc.dim(
        `pnpm blocks dependency build scripts by default. ${PACKAGE_NAME} does not need them; ` +
          `run ${pc.cyan("pnpm approve-builds")} only if you want optional native features.`
      )
    );
  }

  try {
    await runShellCommand(
      { bin: "pnpm", args: ["exec", "argent", "--version"] },
      { cwd: projectRoot }
    );
    return null;
  } catch (execError) {
    const cli = getLocalArgentBinRelPath(projectRoot);
    try {
      if (cli === null) throw execError;
      await runShellCommand({ bin: "node", args: [cli, "--version"] }, { cwd: projectRoot });
    } catch (cliError) {
      return cliError instanceof Error ? cliError : new Error(String(cliError));
    }
    const undecided = undecidedBuilds(projectRoot);
    p.log.warn(
      `${pc.cyan("pnpm exec argent")} does not work in this project yet. ` +
        `Editors can still start Argent, because the MCP config does not use pnpm.\n` +
        (undecided.length > 0
          ? `pnpm stops until you allow or deny the build scripts of: ${undecided.join(", ")}.\n` +
            `Run ${pc.cyan("pnpm approve-builds")} to decide.`
          : `${execError instanceof Error ? execError.message : String(execError)}`)
    );
    return null;
  }
}
