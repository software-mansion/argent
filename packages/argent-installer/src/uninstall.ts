import * as p from "@clack/prompts";
import pc from "picocolors";
import { parse as parseYaml } from "yaml";
import * as fs from "node:fs";
import * as path from "node:path";
import { init as telemetryInit, track, resetLocalTelemetryState } from "@argent/telemetry";
import { FAILURE_CODES, type FailureSignal } from "@argent/registry";
import {
  ALL_ADAPTERS,
  findRetiredRulesAndAgents,
  findUnusableArgentConfigs,
  getManagedContentTargets,
  removeCodexRules,
  type ManagedContentTarget,
} from "./mcp-configs.js";
import { errorMessage } from "./config-failures.js";
import { cleanupRetiredFiles, formatRetiredCleanup } from "./retired-files.js";
import {
  AGENTS_DIR,
  detectGlobalPackageManager,
  detectProjectPackageManager,
  formatShellCommand,
  getRemainingGlobalBinaryPath,
  getGloballyInstalledPackageRoot,
  globalCommandOptions,
  globalUninstallCommand,
  localUninstallCommand,
  isDeclaredLocally,
  isArgentOnPath,
  isGloballyInstalled,
  LEGACY_ARGENT_SKILL_NAMES,
  probeLocalInstall,
  resolveInstallMode,
  removeInstallRecord,
  removePath,
  resolveProjectRoot,
  RULES_DIR,
  SKILLS_DIR,
  type InstallMode,
  type ShellCommand,
} from "./utils.js";
import { execShellCommandSync } from "./shell.js";
import { yarnClassicNote } from "./package-manager.js";
import { cliRecordPath, removeCliRecordFor } from "./cli-record.js";
import { parseTargetFlags, decideInstallTargets, promptInstallTargets } from "./install-targets.js";
import { MCP_SERVER_KEY, PACKAGE_NAME } from "./constants.js";
import { killToolServerForInstallDir } from "@argent/tools-client";
import { finalizeTelemetry } from "./telemetry-finalize.js";

type InstallerFailureSignal = FailureSignal & { failure_area: "installer" };

const UNINSTALL_TOOLSERVER_STOP_FAILED: InstallerFailureSignal = {
  error_code: FAILURE_CODES.UNINSTALL_TOOLSERVER_STOP_FAILED,
  failure_stage: "installer_uninstall_toolserver_stop",
  failure_area: "installer",
  error_kind: "subprocess",
};

const UNINSTALL_PACKAGE_ACTION_FAILED: InstallerFailureSignal = {
  error_code: FAILURE_CODES.UNINSTALL_PACKAGE_ACTION_FAILED,
  failure_stage: "installer_uninstall_package_action",
  failure_area: "installer",
  error_kind: "subprocess",
};

// Terminal event for an otherwise unclassified throw, so the buffered
// cli_uninstall_start still gets flushed.
const UNINSTALL_UNCLASSIFIED_FAILED: InstallerFailureSignal = {
  error_code: FAILURE_CODES.UNINSTALL_UNCLASSIFIED_FAILED,
  failure_stage: "installer_uninstall_unclassified",
  failure_area: "installer",
  error_kind: "unknown",
};

interface BundledContentRemoval {
  removedPaths: string[];
  removedRoot: boolean;
}

interface SkillsLockCleanup {
  removedSkills: string[];
  removedFile: boolean;
}

function removeDirIfEmpty(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) return false;
    if (!fs.statSync(dirPath).isDirectory()) return false;
    if (fs.readdirSync(dirPath).length > 0) return false;
    fs.rmdirSync(dirPath);
    return true;
  } catch {
    return false;
  }
}

function collectBundledPaths(sourceDir: string): {
  files: string[];
  directories: string[];
} {
  const files: string[] = [];
  const directories: string[] = [];

  function walk(currentDir: string, relativeDir = ""): void {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const relativePath = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
      const absolutePath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        walk(absolutePath, relativePath);
        directories.push(relativePath);
      } else {
        files.push(relativePath);
      }
    }
  }

  walk(sourceDir);
  return { files, directories };
}

export function removeBundledContent(sourceDir: string, targetDir: string): BundledContentRemoval {
  if (!fs.existsSync(sourceDir) || !fs.existsSync(targetDir)) {
    return { removedPaths: [], removedRoot: false };
  }

  const { files, directories } = collectBundledPaths(sourceDir);
  const removedPaths: string[] = [];

  for (const relativePath of files) {
    const targetPath = path.join(targetDir, relativePath);
    try {
      // lstat, not existsSync: a link to another managed target (e.g.
      // .opencode/agents/x.md -> ../../.claude/agents/x.md) dangles once that
      // target is cleaned first, and existsSync would report it missing.
      const entry = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!entry || entry.isDirectory()) continue;
      removePath(targetPath);
      removedPaths.push(relativePath);
    } catch {
      // non-fatal
    }
  }

  directories.sort(
    (a, b) => b.split(path.sep).length - a.split(path.sep).length || b.length - a.length
  );

  for (const relativePath of directories) {
    const targetPath = path.join(targetDir, relativePath);
    try {
      if (!fs.existsSync(targetPath)) continue;
      if (!fs.statSync(targetPath).isDirectory()) continue;
      if (fs.readdirSync(targetPath).length > 0) continue;
      fs.rmdirSync(targetPath);
    } catch {
      // non-fatal
    }
  }

  let removedRoot = false;
  try {
    if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
      if (fs.readdirSync(targetDir).length === 0) {
        fs.rmdirSync(targetDir);
        removedRoot = true;
      }
    }
  } catch {
    // non-fatal
  }

  if (removedRoot) {
    removeDirIfEmpty(path.dirname(targetDir));
  }

  return { removedPaths, removedRoot };
}

function readBundledSkillName(skillFilePath: string, fallbackName: string): string {
  try {
    const content = fs.readFileSync(skillFilePath, "utf8");
    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
    if (!frontmatter) return fallbackName;
    // Full YAML parse: the value may be quoted, escaped, or trailed by a `#` comment.
    const data = parseYaml(frontmatter) as { name?: unknown } | null;
    const name = data?.name;
    return typeof name === "string" && name.trim() ? name.trim() : fallbackName;
  } catch {
    return fallbackName;
  }
}

export function getBundledSkillNames(skillsDir: string): string[] {
  if (!fs.existsSync(skillsDir)) return [];

  const skillNames: string[] = [];

  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillFilePath = path.join(skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillFilePath)) continue;
    skillNames.push(readBundledSkillName(skillFilePath, entry.name));
  }

  return [...new Set(skillNames)].sort();
}

export function removeBundledSkillInstalls(
  skillNames: string[],
  targetDir: string
): BundledContentRemoval {
  if (!fs.existsSync(targetDir)) {
    return { removedPaths: [], removedRoot: false };
  }

  const removedPaths: string[] = [];

  for (const skillName of skillNames) {
    const targetPath = path.join(targetDir, skillName);
    try {
      // Not gated on existsSync: an editor dir holds symlinks into
      // .agents/skills, which this run has already emptied, so the links are
      // dangling. existsSync follows the link and reports them missing;
      // removePath looks at the link itself.
      if (removePath(targetPath)) removedPaths.push(skillName);
    } catch {
      // non-fatal
    }
  }

  const removedRoot = removeDirIfEmpty(targetDir);
  if (removedRoot) {
    removeDirIfEmpty(path.dirname(targetDir));
  }

  return { removedPaths, removedRoot };
}

export function cleanupSkillsLockFile(lockPath: string, skillNames: string[]): SkillsLockCleanup {
  if (!fs.existsSync(lockPath)) {
    return { removedSkills: [], removedFile: false };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
  } catch {
    return { removedSkills: [], removedFile: false };
  }

  const entries = parsed.skills as Record<string, unknown> | undefined;
  if (!entries) {
    return { removedSkills: [], removedFile: false };
  }

  const removedSkills: string[] = [];
  for (const skillName of skillNames) {
    if (!(skillName in entries)) continue;
    delete entries[skillName];
    removedSkills.push(skillName);
  }

  if (removedSkills.length === 0) {
    return { removedSkills: [], removedFile: false };
  }

  if (Object.keys(entries).length === 0) {
    delete parsed.skills;
  } else {
    parsed.skills = entries;
  }

  const otherKeys = Object.keys(parsed).filter((key) => key !== "version" && key !== "skills");
  const hasSkills = Boolean(
    parsed.skills &&
    typeof parsed.skills === "object" &&
    Object.keys(parsed.skills as Record<string, unknown>).length > 0
  );

  if (!hasSkills && otherKeys.length === 0) {
    fs.rmSync(lockPath, { force: true });
    return { removedSkills, removedFile: true };
  }

  fs.writeFileSync(lockPath, JSON.stringify(parsed, null, 2) + "\n");
  return { removedSkills, removedFile: false };
}

function cleanupBundledSkills(skillNames: string[], targets: ManagedContentTarget[]): string[] {
  const results: string[] = [];

  for (const { targetPath, label } of targets) {
    try {
      const { removedPaths, removedRoot } = removeBundledSkillInstalls(skillNames, targetPath);
      if (removedPaths.length === 0 && !removedRoot) continue;

      const itemsLabel = removedPaths.length === 1 ? "skill entry" : "skill entries";
      const rootLabel = removedRoot ? " and removed the now-empty directory" : "";
      results.push(
        `${pc.green("+")} Removed ${removedPaths.length} Argent ${itemsLabel} from ${label}${rootLabel}`
      );
    } catch (err) {
      results.push(`${pc.red("x")} Could not clean ${label}: ${err}`);
    }
  }

  return results;
}

function cleanupBundledTargets(
  sourceDir: string,
  targets: ManagedContentTarget[],
  contentLabel: string
): string[] {
  const results: string[] = [];

  for (const { targetPath, label } of targets) {
    try {
      const { removedPaths, removedRoot } = removeBundledContent(sourceDir, targetPath);
      if (removedPaths.length === 0 && !removedRoot) continue;

      const itemsLabel =
        removedPaths.length === 1 ? `${contentLabel} file` : `${contentLabel} files`;
      const rootLabel = removedRoot ? " and removed the now-empty directory" : "";
      results.push(
        `${pc.green("+")} Removed ${removedPaths.length} Argent ${itemsLabel} from ${label}${rootLabel}`
      );
    } catch (err) {
      results.push(`${pc.red("x")} Could not clean ${label}: ${err}`);
    }
  }

  return results;
}

export async function uninstall(args: string[]): Promise<void> {
  const nonInteractive = args.includes("--yes") || args.includes("-y");

  telemetryInit("installer");
  track("installation:cli_uninstall_start", {});

  let telemetryFinalized = false;
  // Set inside the try once the project root is known; reported on the terminal
  // event so the funnel splits by install mode.
  let installMode: InstallMode = "global";
  const finalizeUninstallTelemetry = async (
    hasPrunedContent: boolean,
    hasUninstalledPackage: boolean,
    failureSignal?: InstallerFailureSignal
  ): Promise<void> => {
    if (telemetryFinalized) return;
    telemetryFinalized = true;
    await finalizeTelemetry(() => {
      track("installation:cli_uninstall_complete", {
        has_pruned_content: hasPrunedContent,
        has_uninstalled_package: hasUninstalledPackage,
        install_mode: installMode,
        ...(failureSignal ?? {}),
      });
    });
  };

  // Declared before the try so the catch can report what actually completed.
  let shouldPrune = nonInteractive;
  let hasPrunedContent = false;
  let hasUninstalledPackage = false;
  let hasUninstalledGlobalPackage = false;

  try {
    p.intro(pc.bgRed(pc.white(" argent uninstall ")));

    if (!nonInteractive) {
      p.log.message(pc.dim("  Press y for yes, n for no, enter to confirm."));

      const proceed = await p.confirm({
        message: "Remove argent configuration from this workspace?",
        initialValue: true,
      });

      if (p.isCancel(proceed) || !proceed) {
        await finalizeUninstallTelemetry(false, false);
        p.cancel("Uninstall cancelled.");
        process.exit(0);
      }
    }

    const projectRoot = resolveProjectRoot(process.cwd());
    installMode = resolveInstallMode(projectRoot);

    // Decided before anything is mutated, so an invalid flag or a cancelled
    // coexistence prompt aborts cleanly.
    const uninstallLocalProbe = probeLocalInstall(projectRoot);
    const globalPresent = isGloballyInstalled();
    const localPresent = installMode === "local" && uninstallLocalProbe.installed;
    const targetFlags = parseTargetFlags(args);
    // Default to the install that is actually PRESENT: a local-mode record whose
    // devDependency isn't materialized (fresh clone) must not shadow a present
    // global install. When both coexist non-interactively only the local devDep
    // goes — the global install is shared with other projects, so removing it
    // needs an explicit --global.
    const defaultUninstallTarget: InstallMode = localPresent
      ? "local"
      : globalPresent
        ? "global"
        : installMode;
    const targetDecision = decideInstallTargets({
      globalPresent,
      localPresent,
      defaultTarget: defaultUninstallTarget,
      flags: targetFlags,
      nonInteractive,
      nonInteractiveBothDefault: ["local"],
    });

    let removeTargets: InstallMode[] = [];
    // A --global/--local flag or the coexistence multiselect IS the confirmation;
    // a lone auto-selected install still gets the per-install confirm below.
    let removePreconfirmed = targetFlags.global || targetFlags.local;
    if (targetDecision.kind === "prompt") {
      const picked = await promptInstallTargets("remove");
      if (picked === "cancel") {
        await finalizeUninstallTelemetry(false, false);
        p.cancel("Uninstall cancelled.");
        process.exit(0);
      }
      removeTargets = picked;
      removePreconfirmed = true;
    } else {
      removeTargets = targetDecision.targets;
    }

    // Clean every scope EXCEPT those keeping a RETAINED install wired up: while
    // argent is on PATH and the global is not being removed, its global-scope
    // entries stay (and, in global mode, the project-scope ones too — those run
    // the bare `argent` command); a local-mode project keeps its project-scope
    // entries (committed team files) unless the local install itself is being
    // removed.
    const scopesToClean = new Set<"local" | "global">(["local", "global"]);
    if (isArgentOnPath() && !removeTargets.includes("global")) {
      scopesToClean.delete("global");
      if (installMode === "global") scopesToClean.delete("local");
    }
    if (installMode === "local" && !removeTargets.includes("local")) {
      scopesToClean.delete("local");
    }

    const results: string[] = [];
    const notRemoved = findUnusableArgentConfigs(ALL_ADAPTERS, projectRoot)
      .filter(({ scope }) => scopesToClean.has(scope === "project" ? "local" : "global"))
      .map(({ adapter, configPath, problem }) => ({
        configPath,
        line: `${adapter.name}: ${configPath}: ${problem}`,
      }));
    const unusablePaths = new Set(notRemoved.map(({ configPath }) => configPath));

    p.log.step(pc.bold("Removing MCP server entries..."));

    for (const adapter of ALL_ADAPTERS) {
      const scopedPaths: Array<["local" | "global", string | null]> = [
        ["local", adapter.projectPath(projectRoot)],
        ["global", adapter.globalPath()],
      ];
      for (const [scope, configPath] of scopedPaths) {
        if (!scopesToClean.has(scope)) continue;
        if (!configPath || unusablePaths.has(configPath)) continue;
        try {
          const removed = adapter.remove(configPath);
          if (removed) {
            results.push(`${pc.green("+")} Removed from ${adapter.name} ${pc.dim(configPath)}`);
          }
        } catch (err) {
          // Readable here, or it would be in unusablePaths. Without the key it
          // is a broken file argent never wrote to.
          if (fs.readFileSync(configPath, "utf8").includes(MCP_SERVER_KEY)) {
            notRemoved.push({ configPath, line: `${adapter.name}: ${errorMessage(err)}` });
          }
        }
      }
    }

    for (const adapter of ALL_ADAPTERS) {
      if (!adapter.removeAllowlist) continue;
      for (const s of ["local", "global"] as const) {
        if (!scopesToClean.has(s)) continue;
        try {
          if (adapter.removeAllowlist(projectRoot, s)) {
            results.push(`${pc.green("+")} Removed ${adapter.name} allowlist ${pc.dim(`(${s})`)}`);
          }
        } catch {
          // non-fatal
        }
      }
    }

    if (results.length > 0) {
      p.note(results.join("\n"), "MCP Entries Removed");
    } else {
      p.log.info(pc.dim("No MCP entries found to remove."));
    }
    if (notRemoved.length > 0) {
      p.log.warn(
        `Argent could not edit these configs. If they have an ${pc.cyan(MCP_SERVER_KEY)} entry, remove it by hand:\n` +
          notRemoved.map(({ line }) => `  ${line}`).join("\n")
      );
    }

    if (!nonInteractive) {
      p.log.message(pc.dim("  Press y for yes, n for no, enter to confirm."));

      const pruneChoice = await p.confirm({
        message: "Also remove Argent-owned skills, rules, and agents?",
        initialValue: true,
      });

      if (!p.isCancel(pruneChoice)) {
        shouldPrune = pruneChoice as boolean;
      }
    }

    if (shouldPrune) {
      const pruneResults: string[] = [];
      // Same scoping as the entry removal: a retained install's scope is left alone.
      const emptyTargets = {
        skillTargets: [],
        ruleTargets: [],
        agentTargets: [],
        codexConfigTargets: [],
        skillsLockTargets: [],
      };
      const localTargets = scopesToClean.has("local")
        ? getManagedContentTargets(ALL_ADAPTERS, projectRoot, "local")
        : emptyTargets;
      const globalTargets = scopesToClean.has("global")
        ? getManagedContentTargets(ALL_ADAPTERS, projectRoot, "global")
        : emptyTargets;

      // Legacy names too: an update that dropped a renamed skill can leave its
      // dir behind untracked.
      const argentSkillNames = [
        ...new Set([...getBundledSkillNames(SKILLS_DIR), ...LEGACY_ARGENT_SKILL_NAMES]),
      ].sort();
      pruneResults.push(
        ...cleanupBundledSkills(argentSkillNames, [
          ...localTargets.skillTargets,
          ...globalTargets.skillTargets,
        ])
      );

      for (const { targetPath, label } of [
        ...localTargets.skillsLockTargets,
        ...globalTargets.skillsLockTargets,
      ]) {
        try {
          const { removedSkills, removedFile } = cleanupSkillsLockFile(
            targetPath,
            argentSkillNames
          );
          if (removedSkills.length === 0 && !removedFile) continue;

          const itemsLabel = removedSkills.length === 1 ? "skill" : "skills";
          const fileLabel = removedFile ? " and removed the now-empty lockfile" : "";
          pruneResults.push(
            `${pc.green("+")} Removed ${removedSkills.length} Argent ${itemsLabel} from ${label}${fileLabel}`
          );
        } catch (err) {
          pruneResults.push(`${pc.red("x")} Could not clean ${label}: ${err}`);
        }
      }

      // Before the bundled content: a retired file left in place would keep its
      // target dir from emptying. The prune prompt above already asked.
      const retired = await cleanupRetiredFiles(
        findRetiredRulesAndAgents(
          [...scopesToClean].map((scope) => ({ adapters: ALL_ADAPTERS, scope })),
          projectRoot,
          RULES_DIR,
          AGENTS_DIR
        ),
        { ask: false }
      );
      // removeBundledContent prunes the parent along with an emptied root.
      for (const root of retired.removedRoots) removeDirIfEmpty(path.dirname(root));
      const retiredLines = formatRetiredCleanup(retired);
      pruneResults.push(...retiredLines.removed.map((line) => `${pc.green("+")} ${line}`));
      // Shown, but not pruned content.
      const retiredKept = retiredLines.kept.map((line) => `  ${line}`);

      const bundledTargets: Array<{
        sourceDir: string;
        targets: ManagedContentTarget[];
        contentLabel: string;
      }> = [
        {
          sourceDir: AGENTS_DIR,
          targets: [...localTargets.agentTargets, ...globalTargets.agentTargets],
          contentLabel: "agent",
        },
        {
          sourceDir: RULES_DIR,
          targets: [...localTargets.ruleTargets, ...globalTargets.ruleTargets],
          contentLabel: "rule",
        },
      ];

      for (const { sourceDir, targets, contentLabel } of bundledTargets) {
        try {
          pruneResults.push(...cleanupBundledTargets(sourceDir, targets, contentLabel));
        } catch {
          // non-fatal
        }
      }

      // Codex: remove argent rules from developer_instructions in config.toml
      for (const { targetPath, label } of [
        ...localTargets.codexConfigTargets,
        ...globalTargets.codexConfigTargets,
      ]) {
        try {
          if (removeCodexRules(targetPath)) {
            pruneResults.push(`${pc.green("+")} Removed argent rules from ${label}`);
          }
        } catch (err) {
          pruneResults.push(`${pc.red("x")} Could not clean ${label}: ${err}`);
        }
      }

      // Not on a --global-only uninstall of a local-mode project: the record must
      // keep steering update/uninstall at the retained devDependency.
      if (scopesToClean.has("local")) {
        try {
          if (removeInstallRecord(projectRoot)) {
            pruneResults.push(`${pc.green("+")} Removed .argent/install.json`);
          }
        } catch (err) {
          pruneResults.push(`${pc.red("x")} Could not remove .argent/install.json: ${err}`);
        }
      }

      if (pruneResults.length > 0) {
        p.note([...pruneResults, ...retiredKept].join("\n"), "Pruned Argent Content");
      } else {
        if (retiredKept.length > 0) p.note(retiredKept.join("\n"), "Files Argent No Longer Ships");
        p.log.info(pc.dim("No Argent-owned skills, rules, or agents found to remove."));
      }
      hasPrunedContent = pruneResults.length > 0;
    } else {
      p.log.info(pc.dim("Kept Argent-owned skills, rules, and agents."));
    }

    // Scoped to the target(s) chosen above: a local-mode uninstall never touches
    // the shared GLOBAL install unless explicitly asked. Tool-server teardown is
    // likewise per-install — the other install's server may be serving another
    // editor session.

    interface RemovableInstall {
      kind: "local" | "global";
      cmd: ShellCommand;
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      prompt: string;
      // Default when auto-selected: a local devDep is likely meant to go, a shared
      // global install is not.
      defaultRemove: boolean;
      // Tool-server teardown scope. Null when unresolvable (Yarn PnP), which
      // skips the kill.
      installDir: string | null;
    }

    const buildRemovable = (kind: InstallMode): RemovableInstall | null => {
      if (kind === "local") {
        // PnP-aware: a Yarn PnP project has no node_modules but still declares the
        // devDependency.
        if (!uninstallLocalProbe.installed) return null;
        // Resolvable is not enough: a hoisted transitive dep or workspace symlink
        // is not this project's install — removing it would rewrite a
        // manifest/lockfile the user never opted into and prune a copy other
        // packages depend on.
        if (installMode !== "local" && !isDeclaredLocally(projectRoot)) {
          p.log.info(
            pc.dim(
              `${PACKAGE_NAME} is resolvable from this project but not declared in its ` +
                `package.json — skipping the local package removal.`
            )
          );
          return null;
        }
        return {
          kind: "local",
          cmd: localUninstallCommand(detectProjectPackageManager(projectRoot), PACKAGE_NAME),
          cwd: projectRoot,
          prompt: `Remove the local ${PACKAGE_NAME} devDependency from this project?`,
          defaultRemove: true,
          installDir: uninstallLocalProbe.packageDir,
        };
      }
      if (!globalPresent) return null;
      const pm = detectGlobalPackageManager();
      return {
        kind: "global",
        cmd: globalUninstallCommand(pm, PACKAGE_NAME),
        ...globalCommandOptions(pm),
        prompt: `Uninstall the global ${PACKAGE_NAME} package?`,
        defaultRemove: false,
        installDir: getGloballyInstalledPackageRoot(),
      };
    };

    const removables = removeTargets
      .map((t) => buildRemovable(t))
      .filter((r): r is RemovableInstall => r !== null);

    if (removables.length === 0) {
      // The probe is PATH/node_modules based, so an install under a different
      // toolchain is intentionally left untouched.
      p.log.info(
        pc.dim(
          `Skipped package removal: no matching ${PACKAGE_NAME} install detected. ` +
            `If it is installed elsewhere, remove it manually.`
        )
      );
    }

    // One install failing still leaves the other target to remove.
    let packageFailed = false;
    for (const removable of removables) {
      let shouldRemove = nonInteractive || removePreconfirmed;
      if (!nonInteractive && !removePreconfirmed) {
        p.log.message(pc.dim("  Press y for yes, n for no, enter to confirm."));
        const choice = await p.confirm({
          message: removable.prompt,
          initialValue: removable.defaultRemove,
        });
        shouldRemove = p.isCancel(choice) ? false : (choice as boolean);
      }
      if (!shouldRemove) continue;

      try {
        if (removable.installDir) await killToolServerForInstallDir(removable.installDir);
      } catch (err) {
        p.log.error(`Could not stop the running tool server: ${err}`);
        await finalizeUninstallTelemetry(
          hasPrunedContent,
          hasUninstalledPackage,
          UNINSTALL_TOOLSERVER_STOP_FAILED
        );
        throw err;
      }

      p.log.info(`Running: ${pc.dim(formatShellCommand(removable.cmd))}`);
      try {
        execShellCommandSync(removable.cmd, { cwd: removable.cwd, env: removable.env });
        // The owner is read from the layout, which can misjudge, and the wrong
        // manager exits 0 and leaves the package.
        const leftover = removable.kind === "global" ? getRemainingGlobalBinaryPath() : null;
        // A second global can stay on PATH after this one is gone.
        const removed =
          !leftover || (removable.installDir !== null && !fs.existsSync(removable.installDir));
        if (removed) hasUninstalledPackage = true;

        /**
         * Only when the record points inside the install just removed. The
         * two modes coexist and orphaning a record that names a surviving
         * install would break provider CLI discovery for no reason.
         */
        if (removed && removeCliRecordFor(removable.installDir)) {
          p.log.info(pc.dim(`Removed ${cliRecordPath()} (provider CLI discovery record).`));
        }
        if (leftover) {
          throw new Error(
            `${leftover} is still on PATH. Remove it with the package manager that installed it.`
          );
        }
        p.log.success(`Removed ${removable.kind} package.`);
        if (removable.kind === "global") hasUninstalledGlobalPackage = true;

        // Must go with the install even when pruning was declined, or a stale
        // mode:"local" record keeps `update`/`uninstall` targeting a gone devDependency.
        if (removable.kind === "local" && removeInstallRecord(projectRoot)) {
          p.log.info(pc.dim("Removed .argent/install.json (local mode marker)."));
        }
      } catch (err) {
        p.log.error(`${removable.kind} uninstall failed: ${err}`);
        const note = yarnClassicNote(removable.cmd);
        if (note) p.log.info(`Run ${pc.cyan(formatShellCommand(removable.cmd))}${note}.`);
        packageFailed = true;
      }
    }

    if (packageFailed) {
      await finalizeUninstallTelemetry(
        hasPrunedContent,
        hasUninstalledPackage,
        UNINSTALL_PACKAGE_ACTION_FAILED
      );
      process.exitCode = 1;
      return;
    }

    await finalizeUninstallTelemetry(hasPrunedContent, hasUninstalledPackage);
    // Only once no global install is left behind: clearing machine-wide state out
    // from under an installation the user kept would be wrong.
    if (hasUninstalledGlobalPackage || (hasUninstalledPackage && !isArgentOnPath())) {
      try {
        await resetLocalTelemetryState();
      } catch {
        /* swallow — uninstall must succeed even if the reset fails */
      }
    }

    p.outro(pc.green("argent has been removed."));
  } catch (err) {
    await finalizeUninstallTelemetry(
      hasPrunedContent,
      hasUninstalledPackage,
      UNINSTALL_UNCLASSIFIED_FAILED
    );
    throw err;
  }
}
