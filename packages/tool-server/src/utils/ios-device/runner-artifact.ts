import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { FAILURE_CODES, subprocessFailureMetadata, withFailureSignal } from "@argent/registry";
import { withKeyedLock } from "../keyed-lock";
import { parseProvisioningProfile } from "./provisioning-profiles";
import {
  isDeviceOutsideProfileFailure,
  resolveSigningHint,
  type RunnerSigningConfig,
} from "./runner-signing";
import { argentHomeDir } from "@argent/configuration-core";

/**
 * Build the on-device runner and cache the build under one stamped dir.
 */

const execFileAsync = promisify(execFile);

const PROJECT_SUFFIX = "ios-device-runner/ArgentRunner/ArgentRunner.xcodeproj";

/**
 * Locate the runner Xcode project.
 */
export function resolveRunnerProjectPath(): string {
  // Packaged tool-server copies the project next to the bundle.
  // Outside the bundle, set ARGENT_IOS_RUNNER_PROJECT.
  const override = process.env.ARGENT_IOS_RUNNER_PROJECT;

  if (override) {
    return override;
  }

  const candidate = path.resolve(__dirname, PROJECT_SUFFIX);

  if (fs.existsSync(candidate)) {
    return candidate;
  }

  throw withFailureSignal(
    new Error(
      `Could not locate the ios-device-runner Xcode project (looked at ` +
        `${candidate}). Set ARGENT_IOS_RUNNER_PROJECT to the ` +
        `ArgentRunner.xcodeproj path.`
    ),
    {
      error_code: FAILURE_CODES.IOS_DEVICE_RUNNER_NOT_READY,
      failure_stage: "ios_device_runner_project_resolve",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

/**
 * Local Xcode and SwiftPM state, build output and Finder metadata. Never part
 * of the fingerprint. `build` (Legacy) and `Build` (Custom, relative to
 * workspace) are what those build locations in Xcode's settings left next to
 * the project before the build pinned its location, and what building the
 * project in Xcode still leaves there.
 *
 * The bundler skips the same names when it copies this tree into the package
 * (`IOS_RUNNER_SKIP_NAMES` in `packages/argent/scripts/bundle-tools.cjs`): what
 * is not hashed must not ship. A test in `packages/argent` holds the two lists
 * equal.
 */
const FINGERPRINT_NOISE = new Set([
  "xcuserdata",
  "DerivedData",
  "build",
  "Build",
  ".build",
  ".swiftpm",
  ".DS_Store",
]);

/** Hash every regular file under the project root for the cache key. */
async function fingerprintRunnerSources(projectPath: string): Promise<string> {
  const root = path.dirname(projectPath);
  const hash = createHash("sha256");

  // Hashing is order-sensitive. Sort files for a stable digest.
  const walk = async (dir: string): Promise<void> => {
    const entries = (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    );

    for (const entry of entries) {
      if (FINGERPRINT_NOISE.has(entry.name)) {
        continue;
      }

      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const content = await fsp.readFile(full);

        // Skip mtime. Pack and npm install restamp files and would bust the cache.
        hash.update(`${path.relative(root, full)}|${content.length}\n`);
        hash.update(content);
      }
    }
  };

  await walk(root);

  return hash.digest("hex");
}

async function xcodeVersionFingerprint(): Promise<string> {
  try {
    const { stdout } = await execFileAsync("xcodebuild", ["-version"], { timeout: 20_000 });
    return stdout.trim().replace(/\n/g, " ");
  } catch {
    return "unknown-xcode";
  }
}

export interface RunnerArtifact {
  xctestrunPath: string;
  derivedDataPath: string;
  fromCache: boolean;
}

function derivedRoot(): string {
  return path.join(argentHomeDir(), "ios-device-runner", "derived");
}

/**
 * One directory per team: phones can sign under different teams, and a build
 * under one team must not replace the build another phone is running from.
 */
function derivedDirForTeam(teamId: string): string {
  return path.join(derivedRoot(), teamId);
}

/**
 * Stamp written after a successful build. Cache hits require a matching stamp.
 */
const CACHE_KEY_FILE = ".argent-cache-key";

/** Team ids are ten uppercase letters and digits. */
const TEAM_DIRECTORY_RE = /^[A-Z0-9]{10}$/;

/**
 * Earlier versions built directly in the derived root, and a build that failed
 * there left no stamp. Only team directories belong in the root now, so anything
 * else is such a build and only takes up disk space.
 */
async function removeBuildSharedByAllTeams(currentTeamId: string): Promise<void> {
  const root = derivedRoot();
  const entries = await fsp.readdir(root).catch(() => [] as string[]);

  await Promise.all(
    entries
      .filter((entry) => entry !== currentTeamId && !TEAM_DIRECTORY_RE.test(entry))
      .map((entry) => fsp.rm(path.join(root, entry), { recursive: true, force: true }))
  );
}

/** Where a runner build keeps its products. */
function runnerProductsDir(derivedDataPath: string): string {
  return path.join(derivedDataPath, "Build", "Products");
}

/**
 * Find the base device .xctestrun under a derived-data dir.
 */
function findBaseXctestrun(derivedDataPath: string): string | null {
  const productsDir = runnerProductsDir(derivedDataPath);

  if (!fs.existsSync(productsDir)) {
    return null;
  }

  const candidates = fs.readdirSync(productsDir).filter((name) => {
    return name.endsWith(".xctestrun") && name.includes("iphoneos");
  });

  if (candidates.length === 0) {
    return null;
  }

  return path.join(productsDir, candidates.sort()[0]!);
}

/** The xcodebuild lines worth reading out of a failed build. */
export function xcodebuildFailureSummary(output: string): string {
  // Prefer unique `error:` lines. xcodebuild repeats each error per target.
  // Fall back to the tail when no error line exists.
  const lines = output.split("\n");
  const errors = [...new Set(lines.filter((line) => /(^|\s)error: /.test(line)))];

  if (errors.length > 0) {
    return errors
      .slice(0, 8)
      .map((line) => line.trim())
      .join("\n");
  }

  return lines.slice(-15).join("\n").trim();
}

const BUILD_TIMEOUT_MS = 15 * 60 * 1000;
// A full xcodebuild log; the failure summary needs the whole output to find error lines.
const BUILD_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Static xcodebuild arguments for a runner build.
 * Excludes the per-run destination and derived-data path.
 */
export function runnerBuildStaticArgs(projectPath: string, config: RunnerSigningConfig): string[] {
  return [
    "build-for-testing",
    "-project",
    projectPath,
    "-scheme",
    "ArgentRunner",
    "-parallel-testing-enabled",
    "NO",
    "-maximum-concurrent-test-device-destinations",
    "1",
    "-allowProvisioningUpdates",
    "-allowProvisioningDeviceRegistration",
    "COMPILER_INDEX_STORE_ENABLE=NO",
    "ENABLE_CODE_COVERAGE=NO",
    "ONLY_ACTIVE_ARCH=YES",
    "ENABLE_PREVIEWS=NO",
    "ENABLE_DEBUG_DYLIB=NO",
    `ARGENT_RUNNER_APP_BUNDLE_ID=${config.appBundleId}`,
    `ARGENT_RUNNER_TEST_BUNDLE_ID=${config.testBundleId}`,
    "CODE_SIGN_STYLE=Automatic",
    `DEVELOPMENT_TEAM=${config.teamId}`,
  ];
}

/**
 * xcodebuild arguments that put a runner build under `derivedDataPath`.
 *
 * `-derivedDataPath` alone does not decide where products and intermediates go.
 * A Custom or Legacy build location in Xcode's settings (Locations > Advanced)
 * moves them out of it:
 *
 * - Legacy: `<project dir>/build`
 * - Custom, relative to workspace: `<project dir>/Build` by default
 * - Custom, relative to derived data: `~/Library/Developer/Xcode/DerivedData/<name>`
 * - Custom, absolute: the folder the user chose
 *
 * The project dir is inside the installed package, unless
 * `ARGENT_IOS_RUNNER_PROJECT` points elsewhere. So besides the build not being
 * found, it would land in the package or in the user's own build folders.
 * Build settings on the command line win over that preference. They name the
 * layout Xcode uses by default, so a build made without them stays valid.
 *
 * Kept out of the static args: the directory follows from the team, which the
 * cache key already covers, and a new key would cost every user a rebuild.
 */
export function runnerBuildLocationArgs(derivedDataPath: string): string[] {
  // xcodebuild resolves a relative build setting against the project directory,
  // and -derivedDataPath, like the lookup of the build, against the working directory.
  const root = path.resolve(derivedDataPath);
  const intermediatesDir = path.join(root, "Build", "Intermediates.noindex");

  return [
    "-derivedDataPath",
    derivedDataPath,
    `SYMROOT=${runnerProductsDir(root)}`,
    `OBJROOT=${intermediatesDir}`,
    // Set from the same preference, and OBJROOT does not move it.
    `SHARED_PRECOMPS_DIR=${path.join(intermediatesDir, "PrecompiledHeaders")}`,
  ];
}

/**
 * Cache key over sources, toolchain, and static build args.
 */
export function computeRunnerCacheKey(
  sourcesHash: string,
  xcodeVersion: string,
  staticArgs: readonly string[]
): string {
  return createHash("sha256")
    .update([sourcesHash, xcodeVersion, ...staticArgs].join("\n"))
    .digest("hex")
    .slice(0, 16);
}

/**
 * True when install or launch failed because the profile does not cover the device.
 */
export function isProfileMissingDeviceFailure(logText: string): boolean {
  return (
    logText.includes("0xe8008012") ||
    /doesn't include the currently selected device/i.test(logText) ||
    /provisioning profile cannot be installed on this device/i.test(logText) ||
    /team has no devices/i.test(logText)
  );
}

/**
 * True when a launch log reports an expired provisioning profile. Free-team
 * profiles last about seven days. The fix is the same in-place re-sign the
 * device-registration retry uses.
 *
 * The hex codes are installd's, surfaced as `0x... (text)` in the launch log and
 * verified against MobileDevice.framework's error table (AMDCopyErrorText):
 * 0xe8008011 "This provisioning profile has expired." and 0xe8008015 "A valid
 * provisioning profile for this executable was not found.", which an expired
 * profile also produces once it no longer matches. The wording arm covers
 * both of those and Xcode's host-side "Provisioning profile "X" expired on
 * Y." and "Profile expired on Y.".
 */
export function isProfileExpiredFailure(logText: string): boolean {
  return (
    logText.includes("0xe8008011") ||
    logText.includes("0xe8008015") ||
    /\bprofile\b.{0,120}\bexpired\b/i.test(logText)
  );
}

/**
 * A .mobileprovision is a CMS blob whose plist rides along as plain text, so
 * the expiry reads without shelling out to `security cms`.
 */
const EXPIRY_RE = /<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/;

/** Re-sign when less than this much of the profile's validity is left. */
const PROFILE_RENEWAL_MARGIN_MS = 60 * 60 * 1000;

/**
 * Expiry of the profile embedded in the cached runner, or null when it cannot
 * be read. Null never blocks a cache hit: a probe that fails must not cost a
 * build.
 */
async function readRunnerExpiryDate(derivedDataPath: string): Promise<Date | null> {
  const text = await readEmbeddedProfile(derivedDataPath);
  const match = text ? EXPIRY_RE.exec(text) : null;
  const date = match ? new Date(match[1]!) : null;

  return date && Number.isFinite(date.getTime()) ? date : null;
}

async function readEmbeddedProfile(derivedDataPath: string): Promise<string | null> {
  const file = path.join(
    runnerProductsDir(derivedDataPath),
    "Debug-iphoneos",
    "ArgentRunnerUITests-Runner.app",
    "embedded.mobileprovision"
  );

  return fsp.readFile(file, "latin1").catch(() => null);
}

/**
 * True when the built runner's profile lists devices and this one is not among
 * them, so iOS would refuse to install the runner. False when the profile
 * cannot be read or names no devices, as an enterprise profile does.
 */
export async function profileOmitsDevice(artifact: RunnerArtifact, udid: string): Promise<boolean> {
  const profile = await readEmbeddedProfile(artifact.derivedDataPath);
  const devices = profile ? parseProvisioningProfile(profile).devices : [];

  return (
    devices.length > 0 && !devices.some((device) => device.toLowerCase() === udid.toLowerCase())
  );
}

/** True when the profile expires within the renewal margin, or already has. */
function profileNeedsRenewal(expiresAt: Date, now: Date): boolean {
  return expiresAt.getTime() - now.getTime() < PROFILE_RENEWAL_MARGIN_MS;
}

const runnerBuildLocks = new Map<string, Promise<unknown>>();

/** Serialize runner builds. Only one build runs at a time. */
async function withRunnerBuildLock<T>(fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(runnerBuildLocks, "runner-build", fn);
}

/**
 * Ensure the runner artifact matches the current sources, toolchain, and signing config,
 * and that its provisioning profile is not about to expire.
 *
 * @param opts.destinationUdid build against this device so automatic signing registers it.
 * @param opts.force skip the cache and rebuild.
 * @param opts.build test seam. Defaults to the real xcodebuild.
 */
export async function ensureRunnerArtifact(
  config: RunnerSigningConfig,
  opts: {
    destinationUdid?: string;
    force?: boolean;
    build?: typeof buildRunnerArtifact;
  } = {}
): Promise<RunnerArtifact> {
  const projectPath = resolveRunnerProjectPath();
  const [sourcesHash, xcodeVersion] = await Promise.all([
    fingerprintRunnerSources(projectPath),
    xcodeVersionFingerprint(),
  ]);
  const staticArgs = runnerBuildStaticArgs(projectPath, config);
  const cacheKey = computeRunnerCacheKey(sourcesHash, xcodeVersion, staticArgs);
  const derivedDataPath = derivedDirForTeam(config.teamId);
  const build = opts.build ?? buildRunnerArtifact;

  return withRunnerBuildLock(async (): Promise<RunnerArtifact> => {
    await removeBuildSharedByAllTeams(config.teamId);

    const stampPath = path.join(derivedDataPath, CACHE_KEY_FILE);
    const stamped = await fsp.readFile(stampPath, "utf8").catch(() => null);

    if (!opts.force && stamped === cacheKey) {
      const cached = findBaseXctestrun(derivedDataPath);
      const expiresAt = await readRunnerExpiryDate(derivedDataPath);
      const needsRenew = expiresAt !== null && profileNeedsRenewal(expiresAt, new Date());

      if (cached && !needsRenew) {
        return {
          xctestrunPath: cached,
          derivedDataPath,
          fromCache: true,
        };
      }
    }

    if (stamped !== cacheKey) {
      // No stamp or a mismatched stamp means rebuild. Do not trust leftover files.
      await fsp.rm(derivedDataPath, {
        recursive: true,
        force: true,
      });
    }

    const built = await build(derivedDataPath, staticArgs, opts.destinationUdid, config.teamId);
    await fsp.writeFile(stampPath, cacheKey);

    return built;
  });
}

/**
 * Build the runner artifact.
 */
async function buildRunnerArtifact(
  derivedDataPath: string,
  staticArgs: readonly string[],
  destinationUdid: string | undefined,
  teamId: string
): Promise<RunnerArtifact> {
  await fsp.mkdir(derivedDataPath, { recursive: true });

  const args = [
    ...staticArgs,
    "-destination",
    // A concrete UDID lets automatic signing register that device on the profile.
    destinationUdid ? `platform=iOS,id=${destinationUdid}` : "generic/platform=iOS",
    ...runnerBuildLocationArgs(derivedDataPath),
  ];

  try {
    await execFileAsync("xcodebuild", args, {
      timeout: BUILD_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: BUILD_MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    const output = [e.stdout ?? "", e.stderr ?? "", e.message ?? ""].join("\n");
    const hint = resolveSigningHint(output);

    throw withFailureSignal(
      new Error(
        `Building the iOS device runner failed.${hint ? ` Signing team: ${teamId}. ${hint}` : ""}\n\n` +
          `xcodebuild reported:\n${xcodebuildFailureSummary(output)}`,
        // xcodebuild prints nothing more about this failure than the summary's error lines.
        isDeviceOutsideProfileFailure(output) ? {} : { cause: error }
      ),
      {
        error_code: FAILURE_CODES.IOS_DEVICE_RUNNER_NOT_READY,
        failure_stage: "ios_device_runner_build",
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(error, "xcodebuild"),
      }
    );
  }

  const built = findBaseXctestrun(derivedDataPath);

  if (!built) {
    throw withFailureSignal(
      new Error(
        `xcodebuild reported success but no iphoneos .xctestrun was found under ${runnerProductsDir(derivedDataPath)}.`
      ),
      {
        error_code: FAILURE_CODES.IOS_DEVICE_RUNNER_NOT_READY,
        failure_stage: "ios_device_runner_build",
        failure_area: "tool_server",
        error_kind: "not_found",
        failure_command: "xcodebuild",
      }
    );
  }

  return {
    xctestrunPath: built,
    derivedDataPath,
    fromCache: false,
  };
}
