// The Argent Cloud client that Argent runs: the `argent-cloud` binary bundled
// through the `argent-cloud` npm dependency, or `ARGENT_DEV_CLOUD_BIN` during
// development. Nothing on PATH is ever run, so a standalone install cannot
// answer in place of the bundled one.
//
// `argent-cloud` stays external in every bundle and is loaded at run time: its
// JS and its binary are proprietary and must not end up in Argent's tarball.

import { execFileSync } from "node:child_process";
import { constants as fsConstants, readFileSync, statSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import * as path from "node:path";

/** How the client is quoted to users and agents: the bundled binary is not on PATH. */
export const ARGENT_CLOUD_COMMAND = "argent cloud";

/**
 * The development override. Not `ARGENT_CLOUD_BIN`: `argent-cloud install-shims`
 * exports that one for its Maestro and Appium shims, and Argent must not pick
 * up a standalone client from a shell that evaluated them.
 */
export const ARGENT_DEV_CLOUD_BIN_ENV = "ARGENT_DEV_CLOUD_BIN";

/**
 * Makes the client (1.6.0 and later) print `argent cloud …` in its hints and
 * errors, since the bundled binary is not on PATH.
 */
export const ARGENT_CLOUD_COMMAND_NAME_ENV = "ARGENT_CLOUD_COMMAND_NAME";

/** The oldest glibc the client's Linux builds load on. */
const MIN_GLIBC: readonly [number, number] = [2, 35];

export type ArgentCloudClientErrorCode =
  /** No client build for this OS, CPU, or C library. */
  | "UNSUPPORTED_PLATFORM"
  /** An Apple silicon Mac whose Node runs under Rosetta: an arm64 Node fixes it. */
  | "UNSUPPORTED_NODE"
  | "BINARY_NOT_INSTALLED"
  | "PACKAGE_NOT_INSTALLED"
  | "OVERRIDE_UNUSABLE";

export type ArgentCloudClient =
  | { ok: true; path: string; source: "bundled" | "override" }
  | { ok: false; code: ArgentCloudClientErrorCode; message: string };

/** `env` with what the client needs to name `argent cloud` in what it prints. */
export function argentCloudClientEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, [ARGENT_CLOUD_COMMAND_NAME_ENV]: ARGENT_CLOUD_COMMAND };
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function binaryErrorCode(err: unknown): "UNSUPPORTED_PLATFORM" | "BINARY_NOT_INSTALLED" | null {
  if (!(err instanceof Error) || err.name !== "ArgentCloudBinaryError") return null;
  const code = (err as { code?: unknown }).code;
  return code === "UNSUPPORTED_PLATFORM" || code === "BINARY_NOT_INSTALLED" ? code : null;
}

/**
 * The binary picks its command set by its own name: one starting with
 * `argent-cloud` (such as `argent-cloud-dev`) gets the Argent Cloud commands,
 * any other the legacy `sim-remote` ones.
 */
function namedArgentCloud(file: string): boolean {
  return path.basename(file).startsWith("argent-cloud");
}

const REINSTALL = "Reinstall Argent.";
const REINSTALL_WITH_OPTIONAL =
  "Reinstall Argent with optional dependencies enabled (without --omit=optional, --no-optional, or --ignore-optional).";
const BUILDS =
  "The Argent Cloud client runs on macOS on Apple silicon, and on Linux on x64 or arm64 with glibc 2.35 or later.";

let glibcRuntime: string | null | undefined;

/** The glibc version Node runs with, or null when it reports none (not Linux, musl, static). */
function glibcVersion(): string | null {
  if (glibcRuntime !== undefined) return glibcRuntime;
  glibcRuntime = null;
  if (process.platform !== "linux") return glibcRuntime;
  // `excludeNetwork` is Node 20.13+ and not in every @types/node.
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork?: boolean };
  const excluded = report.excludeNetwork;
  try {
    // The network part of the report resolves host names; it is not needed.
    report.excludeNetwork = true;
    const header = (report.getReport() as { header?: { glibcVersionRuntime?: unknown } }).header;
    if (typeof header?.glibcVersionRuntime === "string") glibcRuntime = header.glibcVersionRuntime;
  } catch {
    // No report: leave the check to the loader.
  } finally {
    report.excludeNetwork = excluded;
  }
  return glibcRuntime;
}

/** The glibc version when it is older than the client needs, else null. */
function tooOldGlibc(): string | null {
  const version = glibcVersion();
  if (!version) return null;
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));
  const [minMajor, minMinor] = MIN_GLIBC;
  return major > minMajor || (major === minMajor && minor >= minMinor) ? null : version;
}

let translated: boolean | undefined;

/** Whether this x64 Node runs under Rosetta on an Apple silicon Mac. */
function underRosetta(): boolean {
  if (translated !== undefined) return translated;
  translated = false;
  if (process.platform !== "darwin" || process.arch !== "x64") return translated;
  try {
    translated =
      // By its full path: a PATH without /usr/sbin would read as "not translated".
      execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2_000,
      }).trim() === "1";
  } catch {
    // No such sysctl: an Intel Mac.
  }
  return translated;
}

/**
 * Why there is no client for this platform, in words for an Argent user:
 * `argent-cloud`'s own message tells them to reinstall `argent-cloud`, which
 * they never installed.
 */
function unsupportedPlatform(err: Error): { code: ArgentCloudClientErrorCode; message: string } {
  if (process.platform === "darwin" && process.arch === "x64") {
    return underRosetta()
      ? {
          code: "UNSUPPORTED_NODE",
          message:
            "Node runs under Rosetta, so Argent cannot run the Argent Cloud client, which is built for Apple silicon. Install the arm64 build of Node, then reinstall Argent with it.",
        }
      : {
          code: "UNSUPPORTED_PLATFORM",
          message: "The Argent Cloud client runs on Apple silicon Macs only, not on Intel Macs.",
        };
  }
  if (process.platform === "win32") {
    return {
      code: "UNSUPPORTED_PLATFORM",
      message:
        "There is no Argent Cloud client for Windows. To use Argent Cloud, install and run Argent inside WSL.",
    };
  }
  if (process.platform === "linux" && /musl/i.test(err.message)) {
    return {
      code: "UNSUPPORTED_PLATFORM",
      message:
        "The Argent Cloud client needs glibc 2.35 or later; there is no build for musl-based Linux such as Alpine.",
    };
  }
  return {
    code: "UNSUPPORTED_PLATFORM",
    message: `There is no Argent Cloud client for ${process.platform} on ${process.arch}. ${BUILDS}`,
  };
}

/** A missing or mismatched platform package, in words for an Argent user. */
function binaryNotInstalled(err: Error): string {
  const found = /needs (\S+)@(\S+), but found (\S+) at /.exec(err.message);
  if (found) {
    return `The Argent Cloud client package ${found[1]} is at ${found[3]}, but Argent's argent-cloud needs ${found[2]}. ${REINSTALL}`;
  }
  const pkg = /^(\S+) is not installed/.exec(err.message)?.[1] ?? "its platform package";
  return `The Argent Cloud client is not installed: ${pkg} is missing, which happens when optional dependencies are turned off. ${REINSTALL_WITH_OPTIONAL}`;
}

/**
 * The client to run. `ARGENT_DEV_CLOUD_BIN` wins when set; otherwise the
 * binary of the `argent-cloud` package installed with Argent. When there is
 * none, the result carries a message for an Argent user.
 *
 * Spawn the path as is, without an `argv0` of its own: the binary picks its
 * command set by its own name, which must start with `argent-cloud`. Give it
 * `argentCloudClientEnv()` as its environment.
 */
type ArgentCloudModule = { binaryPath: () => string };

/**
 * Loads `argent-cloud`. Node keeps a module it loaded, so after an in-place
 * upgrade the first copy still expects the old platform package. `fresh`
 * drops that copy first where Argent runs as CommonJS (the tool-server
 * bundle); an ES module cannot be dropped, but the CLI runs too briefly to
 * see an upgrade.
 */
/** Whether `require` loaded `argent-cloud` in this process, so it can load it again. */
let loadedByRequire = false;

function requiredEntry(): string | undefined {
  try {
    const entry = require.resolve("argent-cloud");
    // Once seen, a load that failed half-way (a reinstall in progress) still
    // counts: falling back to `import()` would bring back the stale copy.
    if (require.cache[entry]) loadedByRequire = true;
    return loadedByRequire ? entry : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What changes on disk when `argent-cloud` or a platform package of it is
 * installed again: the size and modification time of each manifest, or
 * "missing". Null where this process cannot look (an ES module, which cannot
 * load `argent-cloud` again either).
 */
export function argentCloudInstallStamp(): string | null {
  if (typeof require !== "function") return null;
  const stampOf = (file: string): string => {
    try {
      const info = statSync(file);
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return "missing";
    }
  };
  let manifest: string;
  try {
    manifest = require.resolve("argent-cloud/package.json");
  } catch {
    return "missing";
  }
  const stamps = [stampOf(manifest)];
  let platforms: string[] = [];
  try {
    const { optionalDependencies } = JSON.parse(readFileSync(manifest, "utf8")) as {
      optionalDependencies?: Record<string, string>;
    };
    platforms = Object.keys(optionalDependencies ?? {}).sort();
  } catch {
    // A reinstall in progress: the manifest's stamp already tells.
  }
  for (const pkg of platforms) {
    try {
      stamps.push(
        stampOf(require.resolve(`${pkg}/package.json`, { paths: [path.dirname(manifest)] }))
      );
    } catch {
      stamps.push("missing");
    }
  }
  return stamps.join("|");
}

async function loadArgentCloud(fresh: boolean): Promise<ArgentCloudModule> {
  // Only a copy that `require` loaded can be dropped and loaded again, and
  // after that, only `require` returns the new copy.
  const entry = typeof require === "function" ? requiredEntry() : undefined;
  if (entry) {
    if (fresh) {
      const dir = path.dirname(entry) + path.sep;
      for (const key of Object.keys(require.cache)) {
        if (key.startsWith(dir)) delete require.cache[key];
      }
    }
    return require("argent-cloud") as ArgentCloudModule;
  }
  return import("argent-cloud");
}

export async function resolveArgentCloudClient(
  env: NodeJS.ProcessEnv = process.env,
  options: { fresh?: boolean } = {}
): Promise<ArgentCloudClient> {
  const raw = env[ARGENT_DEV_CLOUD_BIN_ENV]?.trim();
  if (raw) {
    // Absolute, so the spawn runs the file checked here and not a PATH match.
    const override = path.resolve(raw);
    if (!namedArgentCloud(override)) {
      return {
        ok: false,
        code: "OVERRIDE_UNUSABLE",
        message: `${ARGENT_DEV_CLOUD_BIN_ENV} is set to ${raw}, whose file name does not start with argent-cloud. The client picks its commands by that name. Rename the file, or unset ${ARGENT_DEV_CLOUD_BIN_ENV} to use the Argent Cloud client that comes with Argent.`,
      };
    }
    return (await isExecutableFile(override))
      ? { ok: true, path: override, source: "override" }
      : {
          ok: false,
          code: "OVERRIDE_UNUSABLE",
          message: `${ARGENT_DEV_CLOUD_BIN_ENV} is set to ${raw}, which is not an executable file. Unset it to use the Argent Cloud client that comes with Argent.`,
        };
  }
  // `argent-cloud` rejects only musl. An older glibc resolves, then fails in
  // the dynamic loader on every call.
  const oldGlibc = tooOldGlibc();
  if (oldGlibc) {
    return {
      ok: false,
      code: "UNSUPPORTED_PLATFORM",
      message: `The Argent Cloud client needs glibc 2.35 or later, and this system has glibc ${oldGlibc}.`,
    };
  }
  let binaryPath: () => string;
  try {
    ({ binaryPath } = await loadArgentCloud(options.fresh ?? false));
  } catch {
    return {
      ok: false,
      code: "PACKAGE_NOT_INSTALLED",
      message: `The argent-cloud package that Argent depends on is not installed. ${REINSTALL}`,
    };
  }
  let bin: string;
  try {
    bin = binaryPath();
  } catch (err) {
    const code = binaryErrorCode(err);
    if (code === "UNSUPPORTED_PLATFORM") return { ok: false, ...unsupportedPlatform(err as Error) };
    if (code === "BINARY_NOT_INSTALLED") {
      return { ok: false, code, message: binaryNotInstalled(err as Error) };
    }
    // An unreadable or broken platform package manifest.
    return {
      ok: false,
      code: "BINARY_NOT_INSTALLED",
      message: `Argent could not find the Argent Cloud client: ${err instanceof Error ? err.message : String(err)}. ${REINSTALL}`,
    };
  }
  if (!(await isExecutableFile(bin))) {
    return {
      ok: false,
      code: "BINARY_NOT_INSTALLED",
      message: `The Argent Cloud client ${bin} is missing or not executable. ${REINSTALL}`,
    };
  }
  return { ok: true, path: bin, source: "bundled" };
}

/** Whether `code` means this machine has no client however Argent is installed. */
export function isArgentCloudUnsupportedHere(code: ArgentCloudClientErrorCode): boolean {
  return code === "UNSUPPORTED_PLATFORM" || code === "UNSUPPORTED_NODE";
}

/** Test-only: forget the cached glibc and Rosetta answers. */
export function __resetArgentCloudPlatformForTests(): void {
  glibcRuntime = undefined;
  translated = undefined;
}

/**
 * `text` from the client in words for an Argent user. With
 * `argentCloudClientEnv()` the client names `argent cloud` itself, but a daemon
 * that a standalone client started words its errors as `argent-cloud`, and the
 * client's update advice names `argent-cloud`, which Argent users update
 * through Argent.
 */
export function forArgentCloudUser(text: string): string {
  return text
    .replace(/\b(?:Update|Download the newest) argent-cloud\b/g, "Update Argent (`argent update`)")
    .replace(/\bupdate this client\b/g, "update Argent (`argent update`)")
    .replace(/(^|[\s`'"(])argent-cloud(?= [a-z])/g, `$1${ARGENT_CLOUD_COMMAND}`);
}
