import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import semver from "semver";
import {
  ARGENT_DEV_CLOUD_BIN_ENV,
  isArgentCloudUnsupportedHere,
  resolveArgentCloudClient,
} from "@argent/configuration-core";
import {
  detectMinReleaseAgeMsForPm,
  fetchRegistryInfo,
  fetchRegistryDocument,
} from "@argent/update-core";
import { NPM_REGISTRY, PACKAGE_NAME } from "./constants.js";
import { ownsGlobalInstall, type PackageManager, type ShellCommand } from "./package-manager.js";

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
/**
 * What else the refresh command changes, for the prompt: npm and Yarn reach
 * the client only by reinstalling Argent itself.
 */
export function argentCloudRefreshSideEffect(
  pm: PackageManager,
  argentVersion: string
): string | null {
  switch (pm) {
    case "npm":
      return `npm reinstalls Argent v${argentVersion} to do this, which also updates Argent's other dependencies to the newest releases their ranges allow.`;
    case "yarn":
      return "Yarn upgrades Argent to do this, which also updates Argent's other dependencies to the newest releases their ranges allow, and can update dependencies that other global packages share with Argent.";
    default:
      return null;
  }
}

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

/** Why an available client update is not applied, for telemetry. */
type ArgentCloudSkipReason =
  | "release_age"
  | "package_manager"
  | "standalone_client"
  | "not_from_registry"
  | "registry_unreachable";

/** Why a run left the client alone, the plan's reasons and the run's own. */
export type ArgentCloudRefreshSkip = ArgentCloudSkipReason | "unwritable_prefix" | "no_terminal";

/** What a run did about an available client update. */
export type ArgentCloudRefreshOutcome =
  "updated" | "not_landed" | "declined" | "skipped" | "stop_failed";

export type ArgentCloudRefreshPlan =
  | { kind: "refresh"; installed: string | null; target: string; command: ShellCommand }
  /**
   * An update is available, but this run cannot apply it safely. `quiet` when
   * the user can do nothing about it, so a run says nothing.
   */
  | {
      kind: "skip";
      installed: string | null;
      target: string;
      reason: string;
      why: ArgentCloudSkipReason;
      quiet?: boolean;
    };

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

type Unsupported = { reason: string; why: ArgentCloudSkipReason; quiet?: boolean };

/** Why `pm` cannot update only Argent's `argent-cloud`, or null when it can. */
function unsupportedRefresh(
  pm: PackageManager,
  packageRoot: string,
  cwd?: string
): Unsupported | null {
  if (pm !== "pnpm" && pm !== "bun") return null;
  // Both update every `argent-cloud` in the global project, a standalone
  // install listed beside Argent included.
  if (globalManifest(packageRoot)?.[ARGENT_CLOUD_PACKAGE]) {
    return {
      reason: `a standalone ${ARGENT_CLOUD_PACKAGE} is installed globally with ${pm}, and ${pm} would update it too`,
      why: "standalone_client",
    };
  }
  const version = pmVersion(pm, cwd);
  // pnpm 11 installs each global package apart and updates top-level ones
  // only; Bun before 1.4 adds the package it updates as a direct dependency.
  // Nothing to do about pnpm 11 but wait for the next Argent release, which
  // brings the newest client: no line on every run.
  if (pm === "pnpm" && (!version || semver.gte(version, "11.0.0"))) {
    return {
      reason: `pnpm ${version ?? "(unknown version)"} cannot update a dependency of a global package`,
      why: "package_manager",
      quiet: true,
    };
  }
  if (pm === "bun" && (!version || semver.lt(version, "1.4.0"))) {
    return {
      reason: `Bun ${version ?? "(unknown version)"} cannot update a dependency of a global package; Bun 1.4 or later can`,
      why: "package_manager",
    };
  }
  return null;
}

function isRegistrySpec(spec: string): boolean {
  return spec.length > 0 && !spec.includes(":") && !spec.includes("/");
}

const sameDeps = (a: unknown, b: unknown): boolean =>
  JSON.stringify(Object.entries((a as Record<string, string>) ?? {}).sort()) ===
  JSON.stringify(Object.entries((b as Record<string, string>) ?? {}).sort());

/**
 * Why the global install of Argent may not be the published release, or null
 * when it is: npm and Yarn reinstall Argent itself from the registry on the
 * way, which would replace a linked checkout or a local tarball. Linked
 * checkouts are told apart as automatic updates tell them apart. npm keeps no
 * record of a tarball install, so its manifest is compared with the published
 * one of that version.
 */
async function notFromRegistry(
  pm: PackageManager,
  packageRoot: string,
  argentVersion: string
): Promise<Unsupported | null> {
  const notRegistry = (reason: string): Unsupported => ({ reason, why: "not_from_registry" });
  if (!ownsGlobalInstall(pm, packageRoot)) {
    return notRegistry(
      `this Argent is not a ${pm} global install from the npm registry (a linked checkout, for example), and a client update must not replace it`
    );
  }
  if (pm !== "npm") {
    const spec = globalManifest(packageRoot)?.[PACKAGE_NAME];
    return spec === undefined || isRegistrySpec(spec)
      ? null
      : notRegistry(
          `Argent was installed from ${spec}, not from the npm registry, and a client update must not replace it`
        );
  }
  const installed = readJson(path.join(packageRoot, "package.json"));
  const published = await fetchRegistryDocument(
    `${NPM_REGISTRY}/${PACKAGE_NAME.replace("/", "%2f")}/${argentVersion}`
  );
  const manifest = published.status === "ok" ? (published.json as Record<string, unknown>) : null;
  // A 200 that is not this version's manifest (an error document, a proxy's
  // page) says nothing about the install either.
  if (
    published.status === "failed" ||
    (published.status === "ok" &&
      (!manifest ||
        typeof manifest !== "object" ||
        Array.isArray(manifest) ||
        manifest.name !== PACKAGE_NAME ||
        manifest.version !== argentVersion))
  ) {
    // Not a verdict on the install: the check could not be made this time.
    return {
      reason: `the npm registry did not answer, so Argent could not check that this Argent v${argentVersion} is the published one. Run \`argent update\` again later`,
      why: "registry_unreachable",
    };
  }
  if (!manifest) {
    return notRegistry(
      `Argent v${argentVersion} is not published on the npm registry, so it was installed from somewhere else`
    );
  }
  if (
    !installed ||
    !sameDeps(installed.dependencies, manifest.dependencies) ||
    !sameDeps(installed.optionalDependencies, manifest.optionalDependencies)
  ) {
    return notRegistry(
      `this Argent v${argentVersion} does not match the published one (a local tarball, for example), and the client update would replace it with the published one`
    );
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
  // No client can run here (Windows, an Intel Mac, Rosetta, musl, an old
  // glibc): nothing to offer, however new a release is.
  const client = await resolveArgentCloudClient({
    ...process.env,
    [ARGENT_DEV_CLOUD_BIN_ENV]: undefined,
  });
  if (!client.ok && isArgentCloudUnsupportedHere(client.code)) return null;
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
      why: "release_age",
    };
  }
  const unsupported = unsupportedRefresh(pm, packageRoot, cwd);
  if (unsupported) return { kind: "skip", installed, target, ...unsupported };
  const elsewhere = await notFromRegistry(pm, packageRoot, argentVersion);
  if (elsewhere) return { kind: "skip", installed, target, ...elsewhere };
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
