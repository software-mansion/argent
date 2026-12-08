import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import semver from "semver";
import { detectMinReleaseAgeMsForPm, fetchRegistryInfo } from "@argent/update-core";
import { NPM_REGISTRY, PACKAGE_NAME } from "./constants.js";
import type { PackageManager, ShellCommand } from "./package-manager.js";

// `argent update` with Argent already current: the Argent Cloud client that
// came with it (the `argent-cloud` dependency) can still be behind the newest
// release Argent's range admits. Reinstalling the same Argent version does not
// re-resolve its dependencies under every package manager, so each gets the
// command that does.

const ARGENT_CLOUD_PACKAGE = "argent-cloud";

export interface InstalledArgentCloud {
  /** The range Argent's manifest declares for `argent-cloud`. */
  range: string;
  /** The version installed next to Argent, or null when none resolves. */
  version: string | null;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * The `argent-cloud` that Node resolves from `packageRoot`, read from disk
 * without the require cache: the directory a package manager swaps on update
 * (pnpm's store path changes with the version) must be read anew each time.
 */
export function readInstalledArgentCloud(packageRoot: string): InstalledArgentCloud | null {
  const manifest = readJson(path.join(packageRoot, "package.json"));
  const range = (manifest?.dependencies as Record<string, unknown> | undefined)?.[
    ARGENT_CLOUD_PACKAGE
  ];
  if (typeof range !== "string" || !semver.validRange(range)) return null;

  let dir = fs.realpathSync(packageRoot);
  for (;;) {
    const candidate = path.join(dir, "node_modules", ARGENT_CLOUD_PACKAGE, "package.json");
    if (fs.existsSync(candidate)) {
      const version = readJson(fs.realpathSync(candidate))?.version;
      return { range, version: typeof version === "string" ? version : null };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { range, version: null };
    dir = parent;
  }
}

function isOldEnough(publishedAt: string, minReleaseAgeMs: number, now: number): boolean {
  if (minReleaseAgeMs <= 0) return true;
  const at = Date.parse(publishedAt);
  return Number.isFinite(at) && now - at >= minReleaseAgeMs;
}

/**
 * The newest stable release in `range`, newer than `installed`, that clears
 * the release-age policy; null when there is none.
 */
export function pickArgentCloudTarget(
  range: string,
  installed: string | null,
  times: Record<string, string>,
  minReleaseAgeMs: number,
  now: number = Date.now()
): string | null {
  let best: string | null = null;
  for (const [version, publishedAt] of Object.entries(times)) {
    // `times` also carries non-version keys ("created"/"modified").
    if (!semver.valid(version) || semver.prerelease(version)) continue;
    if (!semver.satisfies(version, range)) continue;
    if (installed !== null && semver.valid(installed) && !semver.gt(version, installed)) continue;
    if (!isOldEnough(publishedAt, minReleaseAgeMs, now)) continue;
    if (best === null || semver.gt(version, best)) best = version;
  }
  return best;
}

/**
 * The global project that lists Argent (pnpm's, Bun's or Yarn's global
 * `package.json`), found above `packageRoot`; null for npm, which keeps none.
 */
function globalManifest(packageRoot: string): Record<string, string> | null {
  let dir = path.dirname(packageRoot);
  for (;;) {
    const deps = readJson(path.join(dir, "package.json"))?.dependencies as
      Record<string, string> | undefined;
    if (deps && typeof deps[PACKAGE_NAME] === "string") return deps;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The command that brings the global install's `argent-cloud` to the newest
 * version in Argent's range while keeping Argent where it is. npm re-resolves
 * dependencies on a reinstall of the same version. pnpm, Bun and Yarn classic
 * keep their lockfile then, so they need an explicit update; Yarn clears the
 * lock entries of the exact spec Argent was added with.
 */
export function argentCloudRefreshCommand(
  pm: PackageManager,
  argentVersion: string,
  argentSpec: string | null = null
): ShellCommand {
  switch (pm) {
    case "pnpm":
      return { bin: "pnpm", args: ["update", "-g", "--depth", "Infinity", ARGENT_CLOUD_PACKAGE] };
    case "bun":
      return { bin: "bun", args: ["update", "-g", ARGENT_CLOUD_PACKAGE] };
    case "yarn":
      return {
        bin: "yarn",
        args: ["global", "upgrade", `${PACKAGE_NAME}@${argentSpec ?? argentVersion}`],
      };
    default:
      return { bin: "npm", args: ["install", "-g", `${PACKAGE_NAME}@${argentVersion}`] };
  }
}

export type ArgentCloudRefreshPlan =
  | { kind: "refresh"; installed: string | null; target: string; command: ShellCommand }
  /** An update is available, but this run cannot apply it safely. */
  | { kind: "skip"; installed: string | null; target: string; reason: string };

function pmVersion(pm: PackageManager, cwd?: string): string | null {
  try {
    const out = execFileSync(pm, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      shell: process.platform === "win32",
      timeout: 5000,
      ...(cwd ? { cwd } : {}),
    });
    return semver.coerce(out.trim())?.version ?? null;
  } catch {
    return null;
  }
}

/** Why `pm` cannot update only Argent's `argent-cloud`, or null when it can. */
function unsupportedRefresh(pm: PackageManager, packageRoot: string, cwd?: string): string | null {
  if (pm !== "pnpm" && pm !== "bun") return null;
  // Both update every `argent-cloud` in the global project, a standalone
  // install listed beside Argent included.
  if (globalManifest(packageRoot)?.[ARGENT_CLOUD_PACKAGE]) {
    return `a standalone ${ARGENT_CLOUD_PACKAGE} is installed globally with ${pm}, and ${pm} would update it too`;
  }
  const version = pmVersion(pm, cwd);
  // pnpm 11 installs each global package apart and updates top-level ones
  // only; Bun before 1.4 adds the package it updates as a direct dependency.
  if (pm === "pnpm" && (!version || semver.gte(version, "11.0.0"))) {
    return `pnpm ${version ?? "(unknown version)"} cannot update a dependency of a global package`;
  }
  if (pm === "bun" && (!version || semver.lt(version, "1.4.0"))) {
    return `Bun ${version ?? "(unknown version)"} cannot update a dependency of a global package`;
  }
  return null;
}

/**
 * What `argent update` should do about the global install's `argent-cloud`:
 * null when it is current, Argent declares no range, or the registry cannot be
 * read (a refresh is never worth failing an update for).
 */
export async function planArgentCloudRefresh(
  pm: PackageManager,
  packageRoot: string,
  argentVersion: string,
  cwd?: string
): Promise<ArgentCloudRefreshPlan | null> {
  const current = readInstalledArgentCloud(packageRoot);
  if (!current) return null;
  const info = await fetchRegistryInfo(`${NPM_REGISTRY}/${ARGENT_CLOUD_PACKAGE}`);
  if (!info) return null;
  const newest = pickArgentCloudTarget(current.range, current.version, info.times, 0);
  if (!newest) return null;
  const minReleaseAgeMs = await detectMinReleaseAgeMsForPm(pm, cwd);
  const target = pickArgentCloudTarget(current.range, current.version, info.times, minReleaseAgeMs);
  const installed = current.version;
  if (!target) return null;
  // The package manager resolves the newest version in the range itself and
  // cannot be pinned to an older one here.
  if (target !== newest) {
    return {
      kind: "skip",
      installed,
      target,
      reason: `v${newest} is still held by your minimum-release-age policy`,
    };
  }
  const unsupported = unsupportedRefresh(pm, packageRoot, cwd);
  if (unsupported) return { kind: "skip", installed, target, reason: unsupported };
  return {
    kind: "refresh",
    installed,
    target,
    command: argentCloudRefreshCommand(
      pm,
      argentVersion,
      globalManifest(packageRoot)?.[PACKAGE_NAME] ?? null
    ),
  };
}
