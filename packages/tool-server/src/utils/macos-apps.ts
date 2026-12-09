import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { isFeatureEnabled, writeFileAtomicSync } from "@argent/configuration-core";
import {
  FAILURE_CODES,
  FailureError,
  type DeviceInfo,
  type FailureCode,
  type FailureKind,
} from "@argent/registry";
import { macosArtifacts } from "@argent/native-devtools-ios";
import {
  InvalidToolInputError,
  MACOS_APPS_FLAG,
  UnsupportedOperationError,
  macosAppsUnavailableReason,
} from "./capability";
import {
  MACOS_APP_ID_PREFIX,
  isMacosBundleId,
  macosAppIdFromBundleId,
  parseMacosAppBundleId,
} from "./device-info";
import { trackedMacosAppsFile, type MacosAppKind } from "./macos-app-kind";
import { PS_BIN } from "./vega-process";
import { argentHomeDir } from "@argent/configuration-core";
import { argentHomeId } from "./argent-home-id";

const execFileAsync = promisify(execFile);

export function isMacosAppsEnabled(): boolean {
  return isFeatureEnabled(MACOS_APPS_FLAG);
}

/**
 * For the Mac branches the capability gate does not cover: `boot-device` with
 * `macosAppPath` has no device id for it to read. Refuses as that gate does, so
 * off macOS nothing reads the bundle.
 */
export function assertMacosAppsEnabled(toolId: string, device?: DeviceInfo): void {
  const reason = macosAppsUnavailableReason();
  if (!reason) return;
  throw new UnsupportedOperationError(
    toolId,
    device ?? { id: MACOS_APP_ID_PREFIX, platform: "macos", kind: "app" },
    reason
  );
}

export function macosFailure(
  message: string,
  error_code: FailureCode,
  failure_stage: string,
  error_kind: FailureKind,
  cause?: unknown
): FailureError {
  return new FailureError(
    message,
    { error_code, failure_stage, failure_area: "tool_server", error_kind },
    cause instanceof Error ? { cause } : undefined
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * On a Mac the device is the app, so `launch-app` and `restart-app` take the
 * bundle id of the device and nothing else. Returns the bundle id.
 */
export function assertLaunchTargetsDevice(bundleId: string, device: DeviceInfo): string {
  if (parseMacosAppBundleId(device.id) === bundleId) return bundleId;
  throw new InvalidToolInputError(
    `launch names ${bundleId} but the device is ${device.id}; ` +
      (isMacosBundleId(bundleId)
        ? `use device ${macosAppIdFromBundleId(bundleId)}.`
        : `${bundleId} is not a valid bundle id for a Mac app: use letters, digits, '.' and '-'.`),
    {
      error_code: FAILURE_CODES.MACOS_APP_BUNDLE_ID_MISMATCH,
      failure_stage: "macos_app_launch_target",
    }
  );
}

export function macosAppLogPath(bundleId: string): string {
  return path.join(argentHomeDir(), "macos", "logs", `${bundleId}.log`);
}

/**
 * The staged library and the listening sockets stay out of the Argent home: the
 * app reads and binds them itself, and a home in a privacy-protected folder
 * (`~/Desktop`, `~/Documents`, iCloud Drive) would block it on a privacy prompt.
 */
function macosLibraryRoot(): string {
  return path.join(os.homedir(), "Library", "Caches", "com.swmansion.argent", "macos-lib");
}

/**
 * One directory per Argent home in the user's cache directory of macOS,
 * `/var/folders/<2>/<28>/C`: private to the user, 48 bytes whatever HOME and
 * TMPDIR are, so every socket path fits sun_path, and outside what agent
 * sandboxes may write. Null when macOS does not name one.
 */
function macosSocketDir(): string | null {
  try {
    const cache = execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], {
      encoding: "utf8",
      timeout: 5_000,
    }).trim();
    return cache ? path.join(cache, `argent-${argentHomeId()}`) : null;
  } catch {
    return null;
  }
}

const BOOTSTRAP_NAME = "libArgentInjectionBootstrap.dylib";
const LIBRARY_NAME = "libNativeDevtoolsMacos.dylib";

/**
 * Copies the bootstrap and the library to `<library root>/<hash>/`, or to
 * `<hash>-<teamId>/` for a copy the user signs with that team, and returns the
 * copied bootstrap, the value for `--insert-library`.
 *
 * dyld reads the bootstrap as the app, so it is copied out of a
 * privacy-protected folder where argent can be installed or built. Both files
 * share a directory because the bootstrap loads the library from its own.
 *
 * The directory is named after the files' contents, so a new release gets a
 * new directory and a running app keeps the files it has mapped. The files of
 * a complete directory are never written again or moved: it is built under a
 * temporary name and renamed into place. When an incomplete directory holds the
 * name, the files go to `<name>.2`, then `<name>.3`, so a copy that another
 * tool-server staged at the same time is used as it is. Its
 * {@link SOURCES_NAME} file lists the installs that staged it, and the
 * directory goes once none of them ships these files and no app maps them
 * ({@link removeUnusedLibraries}).
 */
export function stageMacosLibraries(
  bootstrapPath: string,
  libraryPath: string,
  teamId?: string
): string {
  const bootstrap = fs.readFileSync(bootstrapPath);
  const library = fs.readFileSync(libraryPath);
  const hash = libraryHash(bootstrap, library);
  const name = teamId ? `${hash}-${teamId}` : hash;
  const libRoot = macosLibraryRoot();
  const targets = STAGED_NAME_SUFFIXES.map((suffix) => path.join(libRoot, name + suffix));

  fs.mkdirSync(libRoot, { recursive: true, mode: 0o700 });
  void removeUnusedLibraries(libRoot, hash);
  void removeUnusedLibraries(path.join(argentHomeDir(), "macos", "lib"), undefined, hash);
  const source = JSON.stringify([path.resolve(bootstrapPath), path.resolve(libraryPath)]);
  const reuse = (dir: string) => {
    recordLibrarySource(dir, source);
    return path.join(dir, BOOTSTRAP_NAME);
  };
  const complete = targets.find(isCompleteCopy);
  if (complete) return reuse(complete);

  const temp = fs.mkdtempSync(path.join(libRoot, `.tmp-${name}-`));
  try {
    fs.writeFileSync(path.join(temp, BOOTSTRAP_NAME), bootstrap, { mode: 0o755 });
    fs.writeFileSync(path.join(temp, LIBRARY_NAME), library, { mode: 0o755 });
    fs.writeFileSync(path.join(temp, SOURCES_NAME), `${source}\n`, { mode: 0o600 });
    for (const target of targets) {
      if (tryRename(temp, target)) return path.join(target, BOOTSTRAP_NAME);
      if (isCompleteCopy(target)) return reuse(target);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  throw new Error(`${targets.join(", ")} hold incomplete copies of the library`);
}

const STAGED_NAME_SUFFIXES = ["", ".2", ".3"];

function isCompleteCopy(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, BOOTSTRAP_NAME)) && fs.existsSync(path.join(dir, LIBRARY_NAME))
  );
}

function tryRename(from: string, to: string): boolean {
  try {
    fs.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/** In a staged directory: one JSON line `[bootstrap, library]` per install that staged it. */
const SOURCES_NAME = "sources";

function libraryHash(bootstrap: Buffer, library: Buffer): string {
  return createHash("sha256")
    .update(`${bootstrap.length}:`)
    .update(bootstrap)
    .update(`${library.length}:`)
    .update(library)
    .digest("hex")
    .slice(0, 16);
}

function recordLibrarySource(dir: string, source: string): void {
  const file = path.join(dir, SOURCES_NAME);
  try {
    const known = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];
    if (!known.includes(source)) fs.appendFileSync(file, `${source}\n`, { mode: 0o600 });
  } catch {
    // Without the line, the directory goes once no app maps it: the next start stages it again.
  }
}

/** Folders that macOS guards with a privacy prompt: a read there can show one. */
function inPrivacyProtectedFolder(file: string): boolean {
  const home = os.homedir();
  return ["Desktop", "Documents", "Downloads", "Library/Mobile Documents"].some((folder) =>
    file.startsWith(path.join(home, folder) + path.sep)
  );
}

/**
 * Whether an install listed in the directory's {@link SOURCES_NAME} still ships
 * the files the directory is named after. An unreadable install counts as there,
 * and so does one in a privacy-protected folder, which is never read.
 */
async function librarySourceInstalled(dir: string, name: string): Promise<boolean> {
  let lines: string[];
  try {
    lines = (await fs.promises.readFile(path.join(dir, SOURCES_NAME), "utf8")).split("\n");
  } catch {
    return false;
  }
  for (const line of lines) {
    let files: unknown;
    try {
      files = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(files) || files.length !== 2) continue;
    if (files.some((file) => inPrivacyProtectedFolder(String(file)))) return true;
    try {
      const [bootstrap, library] = await Promise.all(
        files.map((file) => fs.promises.readFile(String(file)))
      );
      if (name.startsWith(libraryHash(bootstrap!, library!))) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
  }
  return false;
}

/**
 * Removes the staged directories in `libRoot` that no process maps, as `lsof`
 * reports: an incomplete one of the `keep` build, and one of another build that no
 * argent install still ships: another installed version keeps its directory,
 * which the user may have signed. A directory of the `superseded` build, which
 * now stages elsewhere, goes once no process maps it. A temporary directory
 * goes once it is {@link STAGING_TEMP_MAX_AGE_MS} old: another tool-server may
 * still write it. Never fails.
 */
export async function removeUnusedLibraries(
  libRoot: string,
  keep?: string,
  superseded?: string
): Promise<void> {
  try {
    const root = fs.realpathSync(libRoot);
    let open: string;
    try {
      ({ stdout: open } = await execFileAsync("lsof", ["-Fn", "+D", root], {
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
      }));
    } catch (err) {
      // `lsof +D` exits 1 whether or not it lists files. Any other failure keeps everything.
      const { code, stdout } = err as { code?: unknown; stdout?: string };
      if (code !== 1) return;
      open = stdout ?? "";
    }
    const used = new Set(
      open
        .split("\n")
        .filter((line) => line.startsWith(`n${root}/`))
        .map((line) => line.slice(root.length + 2).split("/")[0])
    );
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      const current = keep !== undefined && name.startsWith(keep);
      if (used.has(name) || (current && isCompleteCopy(dir))) continue;
      const temporary = name.startsWith(".");
      if (temporary && isRecent(dir)) continue;
      const restaged = superseded !== undefined && name.startsWith(superseded);
      if (!current && !temporary && !restaged && (await librarySourceInstalled(dir, name))) {
        continue;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // The directory is gone, or a removal failed: the next start tries again.
  }
}

const STAGING_TEMP_MAX_AGE_MS = 10 * 60_000;

function isRecent(dir: string): boolean {
  return Date.now() - fs.lstatSync(dir).mtimeMs < STAGING_TEMP_MAX_AGE_MS;
}

/**
 * Closes a refusal of a hardened Debug build. A Release build that Xcode signs for
 * development carries get-task-allow and runs like Debug; only an exported one is out.
 */
const EXPORTED_RELEASE_NOTE =
  "An exported or notarized Release build with the hardened runtime cannot be driven " +
  "without extra entitlements.";

/** The team of a file's code signature, from `codesign -dv`. */
async function signatureTeam(file: string): Promise<string | undefined> {
  try {
    return parseCodesignDisplay(await execFileAsync("codesign", ["-dv", file], { timeout: 10_000 }))
      .teamId;
  } catch {
    return undefined;
  }
}

/**
 * Stages argent's library for the app and returns the bootstrap for
 * `--insert-library`. Call it once {@link hardenedRuntimeRefusal} has passed.
 *
 * A hardened Debug build without `disable-library-validation` loads only a
 * library signed by its own team. Its copy gets a directory of its own, which
 * the user signs once: signing needs the user's keychain. Until both files
 * carry the team's signature, the launch is refused with the command to run.
 */
export async function stageLibraryFor(
  info: MacosAppInfo,
  shipped: { bootstrap: string; library: string },
  readTeam: (file: string) => Promise<string | undefined> = signatureTeam
): Promise<string> {
  const teamId =
    info.hardenedRuntime && !info.entitlements.disableLibraryValidation ? info.teamId : undefined;
  let bootstrap: string;
  try {
    bootstrap = stageMacosLibraries(shipped.bootstrap, shipped.library, teamId);
  } catch (err) {
    throw macosFailure(
      `Could not copy the argent library to ${macosLibraryRoot()}: ${errorMessage(err)}`,
      FAILURE_CODES.MACOS_APP_LIBRARY_STAGE_FAILED,
      "macos_app_stage_library",
      "unknown",
      err
    );
  }
  if (!teamId) return bootstrap;
  const files = [bootstrap, path.join(path.dirname(bootstrap), LIBRARY_NAME)];
  const teams = await Promise.all(files.map((file) => readTeam(file)));
  if (teams.every((team) => team === teamId)) return bootstrap;
  const debug = info.entitlements.getTaskAllow;
  throw macosFailure(
    `${info.bundleId} is a ${debug ? "Debug" : "release"} build with the hardened runtime, ` +
      `signed by the team ${teamId}, so macOS loads the argent library into it only when the same team signed ` +
      `the library. Either build it without the hardened runtime (ENABLE_HARDENED_RUNTIME = NO ` +
      `in the Debug configuration), add the entitlement ` +
      `com.apple.security.cs.disable-library-validation to the Debug build, or sign argent's ` +
      `library with your own Apple Development identity of team ${teamId}:\n` +
      `codesign --force --sign "<identity of team ${teamId}>" ` +
      `${files.map((file) => `"${file}"`).join(" ")}\n` +
      `then start the app again. Signing uses the keychain, so the user runs this command, ` +
      `not the agent.${debug ? ` ${EXPORTED_RELEASE_NOTE}` : ""}`,
    FAILURE_CODES.MACOS_APP_HARDENED_RUNTIME,
    "macos_app_launch",
    "unsupported"
  );
}

/** The longest path `sun_path` holds on macOS (104 bytes with the NUL). */
const MAX_SOCKET_PATH_BYTES = 103;

/**
 * Where the library listens for a reconnect, as the value for
 * `NATIVE_DEVTOOLS_LISTEN_SOCKET` and the path argent connects to.
 *
 * A sandboxed app can only listen inside its container, so it gets the literal
 * `CONTAINER`, which the library expands to its container's `Data/tmp/argent-nd.sock`.
 * A plain app listens in {@link macosSocketDir}, named after the bundle id, or
 * after its hash when the path would not fit. Null when even that is too long,
 * or macOS names no cache directory: the app then has only the inherited channel.
 */
export function macosListenSocket(
  bundleId: string,
  sandboxed: boolean
): { env: string; path: string } | null {
  if (sandboxed) {
    const containerPath = path.join(
      os.homedir(),
      "Library",
      "Containers",
      bundleId,
      "Data",
      "tmp",
      "argent-nd.sock"
    );
    return fitsSocketPath(containerPath) ? { env: "CONTAINER", path: containerPath } : null;
  }
  const dir = macosSocketDir();
  if (!dir) return null;
  const named = path.join(dir, `${bundleId}.sock`);
  if (fitsSocketPath(named)) return { env: named, path: named };
  const hash = createHash("sha256").update(bundleId).digest("hex").slice(0, 16);
  const hashed = path.join(dir, `${hash}.sock`);
  return fitsSocketPath(hashed) ? { env: hashed, path: hashed } : null;
}

/**
 * Creates the socket's directory. Refuses a directory another user owns or can
 * open: the socket gives full control of the app.
 */
export function prepareSocketDir(socketPath: string): void {
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw macosFailure(
      `${dir} belongs to another user or others can open it, so argent cannot keep the app's socket private there.`,
      FAILURE_CODES.MACOS_APP_SPAWN_FAILED,
      "macos_app_listen_socket",
      "validation"
    );
  }
}

function fitsSocketPath(p: string): boolean {
  return Buffer.byteLength(p, "utf8") <= MAX_SOCKET_PATH_BYTES;
}

/** For an app with no listening socket: argent reaches it only through the connection of its start. */
export function noListenSocketNote(bundleId: string): string {
  return (
    `The bundle id ${bundleId} is too long for a listening socket, so argent reaches the app ` +
    `only through the connection of this start. Once that closes (a tool-server restart, ` +
    `stop-simulator-server), quit the app or start it again with restart-app or boot-device ` +
    `force: true. A shorter bundle id avoids this.`
  );
}

// ── Tracked apps ─────────────────────────────────────────────────────────────

/** One app argent started, as recorded in `~/.argent/macos-apps.json`. */
interface TrackedMacosApp {
  bundleId: string;
  /** The `.app` bundle, resolved through symlinks. */
  appPath: string;
  /** `Contents/MacOS/<CFBundleExecutable>`; also the `argv[0]` the helper gave the app. */
  executable: string;
  name: string;
  pid: number;
  sandboxed: boolean;
  /** The app may only read the files a user chooses: user-selected read-only and not read-write. */
  userSelectedReadOnly: boolean;
  /** The library's listening socket, or null when the app has none. */
  listenSocket: string | null;
  logPath: string;
  /** Extra arguments the app was started with; a relaunch reuses them. */
  args: string[];
  /** Epoch ms. */
  startedAt: number;
  /**
   * A Mac Catalyst app; `resolveDevice` reads it as the device kind. Absent in
   * a record of an argent that refused Catalyst apps: an AppKit app.
   */
  catalyst?: boolean;
  /**
   * A Mac Catalyst app's `UIDevice.identifierForVendor`, from the library's
   * handshake. The React profiler finds the app's JS runtime in Metro by it.
   */
  identifierForVendor?: string;
}

/** The kind of a tracked app, as `resolveDevice` reports it. */
export function trackedAppKind(app: TrackedMacosApp): MacosAppKind {
  return app.catalyst === true ? "catalyst" : "app";
}

function isTrackedMacosApp(value: unknown): value is TrackedMacosApp {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.bundleId === "string" &&
    isMacosBundleId(v.bundleId) &&
    typeof v.appPath === "string" &&
    typeof v.executable === "string" &&
    typeof v.name === "string" &&
    typeof v.pid === "number" &&
    Number.isInteger(v.pid) &&
    v.pid > 0 &&
    typeof v.sandboxed === "boolean" &&
    typeof v.userSelectedReadOnly === "boolean" &&
    (v.listenSocket === null || typeof v.listenSocket === "string") &&
    typeof v.logPath === "string" &&
    Array.isArray(v.args) &&
    v.args.every((a) => typeof a === "string") &&
    typeof v.startedAt === "number" &&
    (v.catalyst === undefined || typeof v.catalyst === "boolean") &&
    (v.identifierForVendor === undefined || typeof v.identifierForVendor === "string")
  );
}

/** Damaged or foreign entries are skipped, never fatal: the file is a cache of what argent started. */
function readTrackedApps(): TrackedMacosApp[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(trackedMacosAppsFile(), "utf8"));
  } catch {
    return [];
  }
  return Array.isArray(raw) ? raw.filter(isTrackedMacosApp) : [];
}

/** Adds or replaces the record for `app.bundleId`. */
export function recordTrackedMacosApp(app: TrackedMacosApp): void {
  const file = trackedMacosAppsFile();
  const others = readTrackedApps().filter((a) => a.bundleId !== app.bundleId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, JSON.stringify([...others, app], null, 2) + "\n");
}

/**
 * The record for `bundleId`, whether or not the app still runs: a relaunch
 * starts it again from `appPath`. Exact match, as the device id spells it.
 */
export function getTrackedMacosApp(bundleId: string): TrackedMacosApp | undefined {
  return readTrackedApps().find((a) => a.bundleId === bundleId);
}

/**
 * Outside a UTF-8 locale `ps` escapes every non-ASCII byte (`ż` prints as
 * `M-EM-<`), so an app under such a path would never match its own record. A
 * tool-server started by launchd or an editor often has no locale at all.
 * macOS always ships en_US.UTF-8.
 */
function psOptions(): { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number } {
  return {
    env: { ...process.env, LC_ALL: "en_US.UTF-8" },
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  };
}

/**
 * True while `pid` is alive AND runs `executable` (its `argv[0]`, which the
 * helper and LaunchServices set to the full executable path). A pid that
 * argent found earlier can belong to another process by now: argent lists,
 * connects to or signals a pid only after this check.
 */
export async function processRunsExecutable(pid: number, executable: string): Promise<boolean> {
  // `ps` below decides; this only skips it for a pid that is surely gone. A
  // process of another user answers EPERM, which still counts as alive here.
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  try {
    // `-ww`: never cut a long path to the terminal width.
    const { stdout } = await execFileAsync(
      PS_BIN,
      ["-ww", "-o", "comm=", "-p", String(pid)],
      psOptions()
    );
    return stdout.trim() === executable;
  } catch {
    // `ps` exits 1 for a pid that does not exist.
    return false;
  }
}

/**
 * True when the process `pid` was started with `assignment` (`NAME=value`) in
 * its environment. `ps e` shows the environment that a process of the same
 * user was started with, also of a hardened or a sandboxed app. False when the
 * process is gone or `ps` fails.
 */
export async function processStartedWithEnv(pid: number, assignment: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      PS_BIN,
      ["eww", "-o", "command=", "-p", String(pid)],
      psOptions()
    );
    return stdout.trim().split(/\s+/).includes(assignment);
  } catch {
    return false;
  }
}

/** The record for `bundleId` while its process is alive and still the app. */
export async function runningTrackedApp(bundleId: string): Promise<TrackedMacosApp | undefined> {
  const app = getTrackedMacosApp(bundleId);
  return app && (await processRunsExecutable(app.pid, app.executable)) ? app : undefined;
}

/** Tracked apps whose process is alive. `list-devices` shows these. */
export async function listTrackedMacosApps(): Promise<TrackedMacosApp[]> {
  const apps = readTrackedApps();
  const running = await Promise.all(
    apps.map((app) => processRunsExecutable(app.pid, app.executable))
  );
  return apps.filter((_, i) => running[i]);
}

/**
 * The running copies of the app `bundleId` other than `skipPid`, from one `ps`
 * scan: `same` run `executable` itself (the user opened the app, or Xcode Run
 * started it); `otherBuilds` run an executable of the same name in another
 * bundle with this bundle id (another worktree's build, or Xcode's
 * DerivedData). Only those bundles' Info.plist files are read.
 */
export async function findRunningCopies(
  bundleId: string,
  executable: string,
  skipPid?: number
): Promise<{ same: number[]; otherBuilds: Array<{ pid: number; appPath: string }> }> {
  const found = {
    same: [] as number[],
    otherBuilds: [] as Array<{ pid: number; appPath: string }>,
  };
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(PS_BIN, ["-ww", "-axo", "pid=,comm="], psOptions()));
  } catch {
    return found;
  }
  const suffix = `/Contents/MacOS/${path.basename(executable)}`;
  const bundleIds = new Map<string, string | null>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || Number(match[1]) === skipPid) continue;
    const [pid, command] = [Number(match[1]), match[2]!];
    if (command === executable) {
      found.same.push(pid);
      continue;
    }
    if (!command.endsWith(suffix)) continue;
    let resolved: string;
    try {
      resolved = fs.realpathSync(command);
    } catch {
      continue;
    }
    if (resolved === executable || !resolved.endsWith(suffix)) continue;
    const appPath = resolved.slice(0, -suffix.length);
    if (!bundleIds.has(appPath)) {
      bundleIds.set(
        appPath,
        await plistValue(path.join(appPath, "Contents", "Info.plist"), "CFBundleIdentifier")
      );
    }
    if (bundleIds.get(appPath) === bundleId) found.otherBuilds.push({ pid, appPath });
  }
  return found;
}

async function gitWorktreeOf(dir: string): Promise<{ top: string; common: string } | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      { timeout: 5_000 }
    );
    const [top, common] = stdout.trim().split("\n");
    if (!top || !common) return null;
    return { top: fs.realpathSync(top), common: fs.realpathSync(common) };
  } catch {
    return null;
  }
}

/**
 * The top folder of another git worktree of the project's repository when the
 * build at `appPath` comes from that worktree, else null: the same worktree,
 * another repository, or no git. A flow `launch` starts the build argent
 * recorded last for the bundle id, whoever booted it, so in one worktree a
 * flow could test the build of another. A build in Xcode's DerivedData
 * (`<DerivedData>/<name>-<hash>/Build/Products/<configuration>/<app>.app`)
 * comes from the project its `info.plist` names as `WorkspacePath`.
 */
export async function otherWorktreeOfBuild(
  appPath: string,
  projectRoot: string
): Promise<string | null> {
  const derivedData = /^(.*)\/Build\/Products\/[^/]+\/[^/]+\.app$/.exec(appPath)?.[1];
  const workspace = derivedData
    ? await plistValue(path.join(derivedData, "info.plist"), "WorkspacePath")
    : null;
  const [build, project] = await Promise.all([
    gitWorktreeOf(path.dirname(workspace ?? appPath)),
    gitWorktreeOf(projectRoot),
  ]);
  if (!build || !project) return null;
  if (build.common !== project.common || build.top === project.top) return null;
  return build.top;
}

// ── Bundle inspection ────────────────────────────────────────────────────────

export interface MacosAppInfo {
  /** The `.app` bundle, resolved through symlinks. */
  appPath: string;
  bundleId: string;
  name: string;
  executable: string;
  /** The `runtime` flag of the code signature. */
  hardenedRuntime: boolean;
  /** The `library-validation` flag of the code signature (`codesign -o library`). */
  libraryValidation: boolean;
  sandboxed: boolean;
  /** The app may only read the files a user chooses: user-selected read-only and not read-write. */
  userSelectedReadOnly: boolean;
  /** The signing team; absent for an ad hoc or missing signature. */
  teamId?: string;
  entitlements: {
    getTaskAllow: boolean;
    disableLibraryValidation: boolean;
    allowDyldEnvironmentVariables: boolean;
  };
  /** An Electron app or a Chromium browser, from the frameworks it ships. */
  chromium?: "electron" | "browser";
  /** A Mac Catalyst (UIKit) app, from the platform its executable is built for. */
  catalyst: boolean;
  /** `LSUIElement` or `LSBackgroundOnly`: the app has no Dock icon and no menu bar. */
  uiElement: boolean;
}

// The framework a Chromium browser ships: "Google Chrome Framework", "Microsoft Edge
// Framework", "Brave Browser Framework", "Chromium Framework" and the like.
const CHROMIUM_BROWSER_FRAMEWORK =
  /\b(chrome|chromium|edge|brave|vivaldi|opera)\b(?! embedded).* framework\.framework$/i;

function chromiumKind(appPath: string): MacosAppInfo["chromium"] {
  let frameworks: string[];
  try {
    frameworks = fs.readdirSync(path.join(appPath, "Contents", "Frameworks"));
  } catch {
    return undefined;
  }
  if (frameworks.includes("Electron Framework.framework")) return "electron";
  return frameworks.some((name) => CHROMIUM_BROWSER_FRAMEWORK.test(name)) ? "browser" : undefined;
}

const FAT_MAGIC = 0xcafebabe;
/** A universal binary whose slice offsets and sizes are 64-bit. */
const FAT_MAGIC_64 = 0xcafebabf;
const MH_MAGIC_64 = 0xfeedfacf;
const LC_BUILD_VERSION = 0x32;
const PLATFORM_MACCATALYST = 6;
/** More slices than a real universal binary has: the rest of a damaged table is not read. */
const MAX_FAT_SLICES = 16;
/** More than the load commands of a real executable take: a damaged size is not allocated. */
const MAX_LOAD_COMMANDS_BYTES = 1024 * 1024;

/**
 * Whether the executable is built for Mac Catalyst: the platform in the
 * LC_BUILD_VERSION of a slice. A universal binary (32- or 64-bit fat header)
 * counts when any of its slices does, so the answer is the same on Apple
 * silicon, on Intel and under Rosetta; a universal Catalyst app is Catalyst in
 * every slice. Anything unreadable counts as no.
 */
function isCatalystExecutable(executable: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(executable, "r");
    const read = (length: number, position: number): Buffer => {
      const buffer = Buffer.alloc(length);
      return buffer.subarray(0, fs.readSync(fd!, buffer, 0, length, position));
    };
    const header = read(8, 0);
    if (header.length < 8) return false;
    const magic = header.readUInt32BE(0);
    if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return isCatalystSlice(read, 0);
    // fat_arch: cputype, cpusubtype, offset, size, align (4 bytes each); fat_arch_64:
    // the same with an 8-byte offset and size, and 4 reserved bytes. Big-endian.
    const wide = magic === FAT_MAGIC_64;
    const entry = wide ? 32 : 20;
    const table = read(Math.min(header.readUInt32BE(4), MAX_FAT_SLICES) * entry, 8);
    for (let at = 0; at + entry <= table.length; at += entry) {
      const offset = wide ? Number(table.readBigUInt64BE(at + 8)) : table.readUInt32BE(at + 8);
      if (isCatalystSlice(read, offset)) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Whether the 64-bit Mach-O at `offset` names Mac Catalyst in its first LC_BUILD_VERSION. */
function isCatalystSlice(
  read: (length: number, position: number) => Buffer,
  offset: number
): boolean {
  const header = read(32, offset);
  if (header.length < 32 || header.readUInt32LE(0) !== MH_MAGIC_64) return false;
  const commands = read(Math.min(header.readUInt32LE(20), MAX_LOAD_COMMANDS_BYTES), offset + 32);
  for (let at = 0; at + 12 <= commands.length;) {
    if (commands.readUInt32LE(at) === LC_BUILD_VERSION) {
      return commands.readUInt32LE(at + 8) === PLATFORM_MACCATALYST;
    }
    const size = commands.readUInt32LE(at + 4);
    if (size < 8) break;
    at += size;
  }
  return false;
}

async function plistValue(plist: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("plutil", ["-extract", key, "raw", "-o", "-", plist], {
      timeout: 10_000,
    });
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function hasTrueEntitlement(xml: string, key: string): boolean {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<key>${escaped}</key>\\s*<true\\s*/>`).test(xml);
}

/**
 * Reads `codesign -dv [--entitlements - --xml]`: the flags (`flags=0x10000(runtime)`)
 * and `TeamIdentifier=` from stderr, the entitlements as an XML plist from
 * stdout. Pass null for an app `codesign` reports as unsigned.
 */
export function parseCodesignDisplay(
  output: { stdout: string; stderr: string } | null
): Pick<
  MacosAppInfo,
  | "hardenedRuntime"
  | "libraryValidation"
  | "sandboxed"
  | "userSelectedReadOnly"
  | "teamId"
  | "entitlements"
> {
  const xml = output?.stdout ?? "";
  const stderr = output?.stderr ?? "";
  const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(stderr)?.[1]?.split(",") ?? [];
  // "TeamIdentifier=not set" for an ad hoc signature.
  const teamId = /^TeamIdentifier=([A-Za-z0-9]+)$/m.exec(stderr)?.[1];
  const entitled = (key: string) => hasTrueEntitlement(xml, `com.apple.security.${key}`);
  return {
    hardenedRuntime: flags.some((f) => f.trim() === "runtime"),
    libraryValidation: flags.some((f) => f.trim() === "library-validation"),
    sandboxed: entitled("app-sandbox"),
    userSelectedReadOnly:
      entitled("files.user-selected.read-only") && !entitled("files.user-selected.read-write"),
    ...(teamId ? { teamId } : {}),
    entitlements: {
      getTaskAllow: entitled("get-task-allow"),
      disableLibraryValidation: entitled("cs.disable-library-validation"),
      allowDyldEnvironmentVariables: entitled("cs.allow-dyld-environment-variables"),
    },
  };
}

/**
 * The wrapper macOS puts around an iOS app that runs on the Mac ("Designed for
 * iPad"): the iOS bundle in `Wrapper/`, the link `WrappedBundle` to it, and no
 * `Contents/`.
 */
function isIosAppWrapper(dir: string): boolean {
  try {
    return (
      fs.statSync(path.join(dir, "Wrapper")).isDirectory() &&
      fs.lstatSync(path.join(dir, "WrappedBundle")).isSymbolicLink()
    );
  } catch {
    return false;
  }
}

/**
 * The code signature of a running process (by pid), which can differ from its
 * bundle's after a rebuild, or of an app bundle (by path). Null when `codesign`
 * cannot read it, for example because the process has quit.
 */
export async function readCodeSignature(
  target: number | string
): Promise<ReturnType<typeof parseCodesignDisplay> | null> {
  // `+<pid>` reads the signature that the kernel holds for the process. A bare
  // number reads the file that is now at the process's path.
  const operand = typeof target === "number" ? `+${target}` : target;
  try {
    return parseCodesignDisplay(
      await execFileAsync("codesign", ["-dv", "--entitlements", "-", "--xml", operand], {
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
      })
    );
  } catch {
    return null;
  }
}

/**
 * Whether this process runs in a Background launchd session, for example over
 * SSH: `launchctl managername` prints "Background" there and "Aqua" in the
 * user's desktop session. False when it cannot tell.
 */
export async function inBackgroundSession(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("launchctl", ["managername"], { timeout: 5_000 });
    return stdout.trim() === "Background";
  } catch {
    return false;
  }
}

/**
 * Match JavaScriptCore's `WebKit Malloc` zone and its address suffix in `vmmap`
 * output. `WebKit Using System Malloc` is a separate zone.
 */
export function listsWebKitMallocZone(vmmapOutput: string): boolean {
  return /^WebKit Malloc_0x[0-9a-f]+\s/m.test(vmmapOutput);
}

/**
 * Check for JavaScriptCore's malloc zone. `vmmap` briefly suspends the app
 * during the check and resumes it on exit, including after a timeout.
 * Reject if `vmmap` fails or times out so the caller can handle an unknown heap.
 */
export async function processHasWebKitMallocZone(pid: number): Promise<boolean> {
  const { stdout } = await execFileAsync("vmmap", ["-summary", String(pid)], {
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return listsWebKitMallocZone(stdout);
}

/**
 * Reads what a launch needs from the bundle: `Info.plist` (bundle id,
 * executable, name) and the code signature. An unsigned app is neither
 * hardened nor sandboxed.
 */
export async function inspectMacosApp(appPath: string): Promise<MacosAppInfo> {
  const invalid = (message: string, code: FailureCode, kind: FailureKind = "validation") =>
    macosFailure(message, code, "macos_app_inspect_bundle", kind);
  const badBundle = (message: string) => invalid(message, FAILURE_CODES.MACOS_APP_BUNDLE_INVALID);
  let resolved: string;
  try {
    resolved = fs.realpathSync(path.resolve(appPath));
  } catch {
    throw invalid(
      `No app bundle at ${appPath}.`,
      FAILURE_CODES.MACOS_APP_PATH_INVALID,
      "not_found"
    );
  }
  const plist = path.join(resolved, "Contents", "Info.plist");
  if (!fs.statSync(resolved).isDirectory() || !fs.existsSync(plist)) {
    if (isIosAppWrapper(resolved)) {
      throw invalid(
        `${appPath} is an iPad or iPhone app that runs on the Mac ("Designed for iPad"). ` +
          `macOS does not let argent load its library into such an app, so argent cannot ` +
          `drive it. Build the app's Mac Catalyst target and boot that, or test the app on an ` +
          `iOS simulator.`,
        FAILURE_CODES.MACOS_APP_BUNDLE_INVALID,
        "unsupported"
      );
    }
    throw invalid(
      `${appPath} is not a Mac app bundle: expected a .app directory with Contents/Info.plist.`,
      FAILURE_CODES.MACOS_APP_PATH_INVALID
    );
  }

  const [bundleId, executableName, bundleName, uiElement, backgroundOnly] = await Promise.all([
    plistValue(plist, "CFBundleIdentifier"),
    plistValue(plist, "CFBundleExecutable"),
    plistValue(plist, "CFBundleName"),
    plistValue(plist, "LSUIElement"),
    plistValue(plist, "LSBackgroundOnly"),
  ]);
  if (!bundleId) throw badBundle(`${plist} has no CFBundleIdentifier.`);
  if (!isMacosBundleId(bundleId)) {
    throw badBundle(
      `The bundle id '${bundleId}' of ${appPath} is not supported: use letters, digits, '.' and '-'.`
    );
  }
  if (!executableName || executableName.includes("/")) {
    throw badBundle(`${plist} has no usable CFBundleExecutable.`);
  }
  const executable = path.join(resolved, "Contents", "MacOS", executableName);
  if (!fs.existsSync(executable)) {
    throw badBundle(`The executable ${executable} named by ${plist} does not exist.`);
  }

  // Not signed at all, or a signature codesign cannot read: neither carries the
  // runtime flag nor entitlements that dyld would honour.
  const signature = (await readCodeSignature(resolved)) ?? parseCodesignDisplay(null);

  const chromium = chromiumKind(resolved);
  return {
    appPath: resolved,
    bundleId,
    name: bundleName ?? path.basename(resolved, ".app"),
    executable,
    ...signature,
    ...(chromium ? { chromium } : {}),
    catalyst: isCatalystExecutable(executable),
    uiElement: [uiElement, backgroundOnly].some((v) => v !== null && /^(true|yes|1)$/i.test(v)),
  };
}

/**
 * An Electron app or a Chromium browser draws its pages in a web view that the
 * argent library cannot read, so argent drives it as a Chromium device.
 */
export function chromiumRefusal(info: MacosAppInfo): string | null {
  if (info.chromium === "electron") {
    return (
      `${info.bundleId} is an Electron app: argent drives Electron apps through boot-device ` +
      `with electronAppPath, not as a Mac app.`
    );
  }
  if (info.chromium === "browser") {
    return (
      `${info.bundleId} is a Chromium browser: argent drives its web pages as a Chromium ` +
      `device, not as a Mac app. Launch Chrome, Chromium, Edge or Brave through boot-device ` +
      `with browser, or drive one already running with --remote-debugging-port.`
    );
  }
  return null;
}

/** Darwin 23.4 is macOS 14.4, the oldest macOS that the argent library supports. */
export function macosVersionRefusal(darwinRelease: string): string | null {
  const [major = 0, minor = 0] = darwinRelease.split(".").map(Number);
  if (major > 23 || (major === 23 && minor >= 4)) return null;
  return `Native Mac apps need macOS 14.4 or newer; this Mac runs an older macOS (Darwin ${darwinRelease}).`;
}

/**
 * With the hardened runtime, macOS loads the argent library only when the app
 * lets dyld read `DYLD_*` variables (`get-task-allow`, or
 * `allow-dyld-environment-variables`) AND accepts the library's signature:
 * `disable-library-validation`, or a library signed by the app's own team
 * (see {@link stageLibraryFor}). Measured on macOS 27.
 *
 * Without the first the app is a release build: most notarized apps, other
 * developers' among them, or the Release configuration of the user's own. No
 * project setting opens that one, so the refusal asks for no rebuild. A
 * notarized app that has both entitlements (many JVM apps do) is not refused.
 *
 * The `library-validation` flag (`codesign -o library`) blocks the library
 * with or without the hardened runtime, and `disable-library-validation` does
 * not lift it.
 *
 * Returns the refusal, or null when argent can go on to stage the library.
 */
export function hardenedRuntimeRefusal(info: MacosAppInfo): string | null {
  const { getTaskAllow, disableLibraryValidation, allowDyldEnvironmentVariables } =
    info.entitlements;
  if (info.hardenedRuntime && !getTaskAllow && !allowDyldEnvironmentVariables) {
    return (
      `${info.bundleId} is a release build with the hardened runtime, so macOS does not load ` +
      `the argent library into it, and argent cannot drive it. Most notarized apps, including ` +
      `apps from other developers, are built this way. argent drives Debug builds of your own ` +
      `app: if this app is yours, start its Debug build.`
    );
  }
  if (info.libraryValidation) {
    return (
      `${info.bundleId} is signed with library validation (the codesign option ` +
      `"--options library"), so macOS does not load the argent library into it, also with the ` +
      `entitlement com.apple.security.cs.disable-library-validation. Sign the app ` +
      `without that option, for example remove it from OTHER_CODE_SIGN_FLAGS.`
    );
  }
  if (!info.hardenedRuntime || disableLibraryValidation || info.teamId) return null;
  if (!getTaskAllow) {
    return (
      `${info.bundleId} is a release build with the hardened runtime and the entitlement ` +
      `com.apple.security.cs.allow-dyld-environment-variables, signed ad hoc, so macOS loads ` +
      `the argent library into it only with the entitlement ` +
      `com.apple.security.cs.disable-library-validation. Start its Debug build instead.`
    );
  }
  return (
    `${info.bundleId} is a Debug build with the hardened runtime, so macOS does not load the ` +
    `argent library into it. Build it without the hardened runtime (ENABLE_HARDENED_RUNTIME = ` +
    `NO in the Debug configuration), or add the entitlement ` +
    `com.apple.security.cs.disable-library-validation to the Debug build. ${EXPORTED_RELEASE_NOTE}`
  );
}

/**
 * The newest `.app` that Spotlight knows for `bundleId`, or null. Several
 * builds of one app are common (Debug and Release, two DerivedData folders);
 * the one with the newest executable is most likely the one just built.
 */
export async function findMacosAppByBundleId(bundleId: string): Promise<string | null> {
  if (!isMacosBundleId(bundleId)) return null;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "mdfind",
      // The bundle id alphabet has no quote, so it cannot leave the string.
      [`kMDItemCFBundleIdentifier == '${bundleId}'`],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }
    ));
  } catch {
    return null;
  }
  let best: { appPath: string; mtimeMs: number } | null = null;
  for (const line of stdout.split("\n")) {
    const appPath = line.trim();
    if (!appPath.endsWith(".app")) continue;
    const contents = path.join(appPath, "Contents");
    const executable = await plistValue(path.join(contents, "Info.plist"), "CFBundleExecutable");
    if (!executable) continue;
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(path.join(contents, "MacOS", executable)).mtimeMs;
    } catch {
      continue;
    }
    if (!best || mtimeMs > best.mtimeMs) best = { appPath, mtimeMs };
  }
  return best?.appPath ?? null;
}

/**
 * Parts that differ in size are re-encoded. One minute of 4K video in
 * constant motion took 38 s, so the longest time limit needs about 6.5 minutes.
 */
const JOIN_VIDEOS_TIMEOUT_MS = 10 * 60_000;

/**
 * Joins the mp4 files `parts`, in order and with no gap, into `output`, a new
 * file (`argent-macos-helper join-videos`). Parts of one size are joined
 * without re-encoding; parts of different sizes are re-encoded into one.
 * Leaves the parts as they are. Resolves with the joined video's length.
 */
export async function joinVideos(parts: string[], output: string): Promise<{ durationMs: number }> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      macosArtifacts().helper,
      ["join-videos", "--output", output, ...parts],
      { timeout: JOIN_VIDEOS_TIMEOUT_MS }
    ));
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new Error(
      stderr && /unknown command/.test(stderr)
        ? "the argent-macos-helper of this Argent build cannot join videos"
        : stderr || errorMessage(err),
      { cause: err }
    );
  }
  let reply: { durationMs?: unknown };
  try {
    reply = JSON.parse(stdout.trim()) as { durationMs?: unknown };
  } catch {
    reply = {};
  }
  return { durationMs: typeof reply.durationMs === "number" ? reply.durationMs : 0 };
}

/**
 * A sandbox extension token for `filePath` (`argent-macos-helper
 * issue-extension`), for a sandboxed app to consume before it reads or writes
 * a file the agent chose. The token covers exactly that path: for a save panel,
 * pass the file to write, with its parent folder resolved, never the folder.
 */
export async function issueSandboxExtension(
  filePath: string,
  opts: { readOnly?: boolean } = {}
): Promise<string> {
  const args = ["issue-extension", "--path", path.resolve(filePath)];
  if (opts.readOnly) args.push("--read-only");
  try {
    const { stdout } = await execFileAsync(macosArtifacts().helper, args, { timeout: 10_000 });
    const token = stdout.trim();
    if (!token) throw new Error("argent-macos-helper printed no token");
    return token;
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw macosFailure(
      `Could not give the sandboxed app access to ${filePath}: ${stderr || errorMessage(err)}`,
      FAILURE_CODES.MACOS_APP_FILE_ACCESS_FAILED,
      "macos_app_issue_extension",
      "subprocess",
      err
    );
  }
}
