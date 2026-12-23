import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FAILURE_CODES, FailureError, type FailureSignal } from "@argent/registry";
import { browserWebSocketUrl } from "../../chromium-server/cdp-session";
import { CDPClient } from "../../utils/debugger/cdp-client";
import { isLoopbackPortAnswering } from "../../utils/free-port";
import { pidIsAlive } from "../../utils/process-kill";
import { PS_BIN } from "../../utils/vega-process";
import {
  abortedBootError,
  bootElectronApp,
  chromiumSwitchNames,
  killChromiumByPortAndWait,
  type ElectronBootResult,
} from "./boot-electron";

export const BROWSER_NAMES = ["chrome", "chromium", "edge", "brave"] as const;
export type BrowserName = (typeof BROWSER_NAMES)[number];

const MAC_APP_NAMES: Record<BrowserName, string> = {
  chrome: "Google Chrome",
  chromium: "Chromium",
  edge: "Microsoft Edge",
  brave: "Brave Browser",
};

const LINUX_COMMANDS: Record<BrowserName, string[]> = {
  chrome: ["google-chrome", "google-chrome-stable"],
  chromium: ["chromium", "chromium-browser"],
  edge: ["microsoft-edge", "microsoft-edge-stable"],
  brave: ["brave-browser", "brave"],
};

const WINDOWS_RELATIVE_PATHS: Record<BrowserName, string> = {
  chrome: "Google\\Chrome\\Application\\chrome.exe",
  chromium: "Chromium\\Application\\chrome.exe",
  edge: "Microsoft\\Edge\\Application\\msedge.exe",
  brave: "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
};

/** Where `browser` is installed by default on `platform`, in lookup order. */
export function browserExecutableCandidates(
  browser: BrowserName,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string[] {
  if (platform === "darwin") {
    const app = MAC_APP_NAMES[browser];
    return ["/Applications", path.join(home, "Applications")].map((dir) =>
      path.join(dir, `${app}.app`, "Contents", "MacOS", app)
    );
  }
  if (platform === "win32") {
    // A 32-bit Node sees the x86 dir as PROGRAMFILES; PROGRAMW6432 is the 64-bit one there.
    const roots = [
      env["PROGRAMW6432"],
      env["PROGRAMFILES"],
      env["PROGRAMFILES(X86)"],
      env["LOCALAPPDATA"],
    ];
    return [...new Set(roots)]
      .filter((root): root is string => Boolean(root))
      .map((root) => path.win32.join(root, WINDOWS_RELATIVE_PATHS[browser]));
  }
  const dirs = (env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  return dirs.flatMap((dir) => LINUX_COMMANDS[browser].map((cmd) => path.join(dir, cmd)));
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBrowserExecutable(browser: BrowserName): string | null {
  return browserExecutableCandidates(browser).find(isExecutableFile) ?? null;
}

const PROFILE_PREFIX = "argent-browser-";
/**
 * Holds the booting tool-server's pid until the boot succeeds, then
 * `BROWSER_PID_TAG` and the browser's, so the sweep spares a profile that is
 * still booting.
 */
const PID_FILE = "argent-browser.pid";
const BROWSER_PID_TAG = "browser ";
/**
 * A relaunch (chrome://restart, an update) ends our process and starts a new
 * browser on the profile, which takes the lock only after a moment.
 */
const RELAUNCH_GRACE_MS = 5000;

/** Every boot is a fresh profile's first run; one on a CI runner took 30 s to answer CDP. */
const BROWSER_READY_TIMEOUT_MS = 60_000;

/** 0 and negative pids name process groups, which a kill(pid, 0) probe always reaches. */
function holderAlive(pid: number): boolean {
  return pid > 0 && pidIsAlive(pid);
}

const PS_TIMEOUT_MS = 2000;

/** Whether `pid` is a browser on `dir`; a dead browser's pid can pass to an unrelated process. */
async function browserOnProfile(pid: number, dir: string): Promise<boolean> {
  // Windows has no ps of its own (Git Bash's numbers its own pids); its lockfile tells instead.
  if (process.platform === "win32" || !holderAlive(pid)) return false;
  return new Promise((resolve) => {
    execFile(
      PS_BIN,
      ["-ww", "-o", "command=", "-p", String(pid)],
      { timeout: PS_TIMEOUT_MS },
      (err, stdout, stderr) =>
        // A ps that cannot answer (none, hung, or busybox rejecting these flags) proves
        // nothing; one that only exits non-zero found no such pid.
        resolve(
          (err !== null && typeof err.code !== "number") ||
            stderr !== "" ||
            stdout.includes(path.basename(dir))
        )
    );
  });
}

/**
 * Whether a browser holds `dir`, by Chromium's own profile lock: on POSIX a
 * `SingletonLock` symlink to `<host>-<pid>`, which a crash leaves behind; on
 * Windows a `lockfile` deleted when its holder exits. A lock from another host
 * counts as held, as it does for Chromium: its pid cannot be probed from here.
 */
async function profileLocked(dir: string): Promise<boolean> {
  if (process.platform === "win32") return fs.existsSync(path.join(dir, "lockfile"));
  try {
    const owner = fs.readlinkSync(path.join(dir, "SingletonLock"));
    const dash = owner.lastIndexOf("-");
    return (
      owner.slice(0, dash) !== os.hostname() ||
      (await browserOnProfile(Number(owner.slice(dash + 1)), dir))
    );
  } catch {
    return false;
  }
}

/** Whether the pid in `dir`'s pid file is still booting it or running on it. */
async function holderOf(dir: string, pidFile: string): Promise<boolean> {
  return pidFile.startsWith(BROWSER_PID_TAG)
    ? browserOnProfile(Number(pidFile.slice(BROWSER_PID_TAG.length)), dir)
    : holderAlive(Number(pidFile));
}

/**
 * The snap a Linux launcher runs, if any. A snap sees a private /tmp, so a
 * profile there would land where neither we nor our cleanup can reach it.
 */
export function snapName(executable: string): string | null {
  try {
    // /snap/bin/<app> links to the snap launcher, possibly through an alias; the
    // snap is the app name before any dot.
    // realpath first: it throws on a symlink loop, which the walk would follow forever.
    if (path.basename(fs.realpathSync(executable)) === "snap") {
      for (let p = executable; fs.lstatSync(p).isSymbolicLink();) {
        const target = path.resolve(path.dirname(p), fs.readlinkSync(p));
        if (path.basename(target) === "snap") return path.basename(p).split(".")[0]!;
        p = target;
      }
    }
    // Ubuntu's chromium-browser is a script that execs /snap/bin/chromium.
    const head = Buffer.alloc(4096);
    const fd = fs.openSync(executable, "r");
    let text: string;
    try {
      text = head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)).toString("latin1");
    } finally {
      fs.closeSync(fd);
    }
    return text.startsWith("#!") ? (/\/snap\/bin\/([\w-]+)/.exec(text)?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** Every root a profile can be in: the temp dir, and each snap's own dir. */
function profileRoots(): string[] {
  const snaps = path.join(os.homedir(), "snap");
  let names: string[] = [];
  try {
    names = fs.readdirSync(snaps);
  } catch {
    // no snaps
  }
  return [os.tmpdir(), ...names.map((n) => path.join(snaps, n, "common"))];
}

const SWEEP_CONCURRENCY = 8;

/**
 * Deletes profiles nothing holds, e.g. left by a tool-server that exited first.
 * Every browser boot waits for it, so it starts no check after one ps timeout;
 * the profiles left wait for the next sweep.
 */
async function removeStaleProfiles(): Promise<void> {
  const dirs = profileRoots()
    .flatMap((root) => {
      try {
        return fs
          .readdirSync(root)
          .filter((n) => n.startsWith(PROFILE_PREFIX))
          .map((n) => path.join(root, n));
      } catch {
        return [];
      }
    })
    .values();
  const deadline = Date.now() + PS_TIMEOUT_MS;
  // The checkers share one iterator, so each profile is checked once.
  const checker = async () => {
    for (const dir of dirs) {
      if (Date.now() >= deadline) return;
      let pidFile: string;
      let stats: fs.Stats;
      try {
        stats = fs.lstatSync(dir);
        // Another user can plant a profile in a shared /tmp, linking to this user's
        // files, or with a FIFO pid file that blocks the read.
        if (!stats.isDirectory() || (process.getuid && stats.uid !== process.getuid())) continue;
        pidFile = fs.readFileSync(path.join(dir, PID_FILE), "utf8");
      } catch {
        continue; // not ours, or already gone
      }
      // A browser exiting deletes its lock, so a fresh mtime may be a relaunch.
      const settled = Date.now() - stats.mtimeMs >= RELAUNCH_GRACE_MS;
      if (settled && !(await holderOf(dir, pidFile)) && !(await profileLocked(dir))) {
        removeProfile(dir);
      }
    }
  };
  await Promise.all(Array.from({ length: SWEEP_CONCURRENCY }, checker));
}

/**
 * The temp dir `dir`'s `SingletonSocket` links into, which a browser stopped by
 * a signal leaves behind outside the profile. Only a dir holding nothing but
 * Chromium's singleton files is the browser's own.
 */
function singletonSocketDir(dir: string): string | null {
  try {
    const socketDir = path.dirname(fs.readlinkSync(path.join(dir, "SingletonSocket")));
    const own = fs
      .readdirSync(socketDir)
      .every((n) => n === "SingletonSocket" || n === "SingletonCookie");
    return own ? socketDir : null;
  } catch {
    return null;
  }
}

function removeProfile(dir: string): void {
  const socketDir = singletonSocketDir(dir);
  fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }, () => {});
  if (socketDir) fs.rm(socketDir, { recursive: true, force: true }, () => {});
}

/**
 * Bounds the identity check. A browser can stop answering right after its
 * first CDP reply: Edge on macOS blocks ~10 s in a Spotlight call.
 */
const IDENTITY_CHECK_TIMEOUT_MS = 20_000;

const IDENTITY_CHECK_FAILURE: FailureSignal = {
  error_code: FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE,
  failure_stage: "browser_identity_check",
  failure_area: "tool_server",
  error_kind: "network",
  failure_command: "cdp",
};

/** How long a browser's exit can trail the close of its CDP socket. */
const EXIT_SETTLE_MS = 250;

/**
 * Whether the browser answering on 127.0.0.1:`port` runs on `profileDir`. A
 * browser that loses 127.0.0.1 to one booting at the same moment in another
 * process binds [::1] instead, and our readiness probe reaches the other one.
 */
async function answersOnProfile(
  port: number,
  profileDir: string,
  gone: Promise<void>,
  signal?: AbortSignal
): Promise<boolean> {
  const deadline = new AbortController();
  let browser: CDPClient | undefined;
  const check = (async () => {
    browser = new CDPClient(await browserWebSocketUrl(port, deadline.signal), {
      sendOrigin: false,
    });
    await browser.connect(IDENTITY_CHECK_TIMEOUT_MS);
    const { commandLine } = (await browser.send(
      "SystemInfo.getInfo",
      undefined,
      IDENTITY_CHECK_TIMEOUT_MS
    )) as { commandLine?: string };
    // The random dir name is matched rather than the path, which Windows may quote.
    return commandLine?.includes(path.basename(profileDir)) ?? false;
  })().catch(async (err: unknown) => {
    const exited = await Promise.race([
      gone.then(() => true),
      new Promise<false>((resolve) => setTimeout(resolve, EXIT_SETTLE_MS, false).unref()),
    ]);
    throw new FailureError(
      `Browser boot: the browser on port ${port} ` +
        `${exited ? "exited" : "could not be identified"} right after it started: ` +
        (err instanceof Error ? err.message : String(err)),
      IDENTITY_CHECK_FAILURE,
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  });
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    onAbort = () => {
      deadline.abort();
      reject(abortedBootError("Browser"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      deadline.abort();
      reject(
        new FailureError(
          `Browser boot: the browser on port ${port} did not identify itself over CDP within ` +
            `${IDENTITY_CHECK_TIMEOUT_MS} ms of starting.`,
          { ...IDENTITY_CHECK_FAILURE, network_failure: "timeout" }
        )
      );
    }, IDENTITY_CHECK_TIMEOUT_MS);
  });
  let ours: boolean;
  try {
    // Raced rather than awaited: a wedged peer can hold a closing socket for 30 s.
    ours = await Promise.race([check, timedOut]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort!);
    check.catch(() => {});
    await browser?.disconnect().catch(() => {});
  }
  // An abort during the disconnect, which can take a second, reaches no listener.
  if (signal?.aborted) throw abortedBootError("Browser");
  // Nor does an exit then. The port closes before the exit is reaped.
  if (ours && !(await isLoopbackPortAnswering(port))) {
    throw new FailureError(
      `Browser boot: the browser on port ${port} exited right after it started.`,
      IDENTITY_CHECK_FAILURE
    );
  }
  return ours;
}

interface BootBrowserOptions {
  browser: BrowserName;
  port?: number;
  extraArgs?: string[];
  signal?: AbortSignal;
}

/**
 * Launch an installed Chromium-family browser as a `chromium` device. Each
 * launch gets a fresh profile: Chrome refuses remote debugging on its default
 * profile, and a profile another instance holds hands the launch over to that
 * instance, which never opens our port.
 */
export async function bootBrowser(options: BootBrowserOptions): Promise<ElectronBootResult> {
  // Chromium takes the last --user-data-dir, so one here would replace the throwaway profile.
  const given = options.extraArgs ?? [];
  const userDataDir = given[chromiumSwitchNames(given).indexOf("user-data-dir")];
  if (userDataDir) {
    throw new FailureError(
      `Browser boot: \`electronArgs\` cannot set ${userDataDir}: a browser boot always runs ` +
        `on its own fresh profile. Drop the flag.`,
      {
        error_code: FAILURE_CODES.CHROMIUM_PARAM_INVALID,
        failure_stage: "browser_user_data_dir",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  const executable = findBrowserExecutable(options.browser);
  if (!executable) {
    const installed = BROWSER_NAMES.filter((b) => findBrowserExecutable(b));
    throw new FailureError(
      `Browser boot: ${options.browser} is not installed (looked in ${
        browserExecutableCandidates(options.browser).join(", ") ||
        (process.platform === "win32"
          ? "nothing: PROGRAMFILES, PROGRAMFILES(X86) and LOCALAPPDATA are unset"
          : "nothing: PATH is empty")
      }). ` +
        (installed.length
          ? `Installed: ${installed.join(", ")}; pass one of those as \`browser\`.`
          : "No supported browser (chrome, chromium, edge, brave) was found."),
      {
        error_code: FAILURE_CODES.CHROMIUM_BROWSER_NOT_FOUND,
        failure_stage: "browser_executable_missing",
        failure_area: "tool_server",
        error_kind: "dependency_missing",
      }
    );
  }

  // Chromium reads every non-flag argument, a blank one too, as a start URL,
  // and headless mode exits on more than one, so about:blank is only the default.
  const extraArgs = given.filter((a) => a.trim() !== "");
  const hasStartUrl = chromiumSwitchNames(extraArgs).includes(undefined);
  const snap = snapName(executable);
  const root = snap ? path.join(os.homedir(), "snap", snap, "common") : os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  await removeStaleProfiles();
  const profileDir = fs.mkdtempSync(path.join(root, PROFILE_PREFIX));
  try {
    fs.writeFileSync(path.join(profileDir, PID_FILE), String(process.pid));
  } catch (err) {
    // The sweep skips a profile with no pid file.
    fs.rmSync(profileDir, { recursive: true, force: true });
    throw err;
  }
  let markGone!: () => void;
  const gone = new Promise<void>((resolve) => (markGone = resolve));
  return bootElectronApp({
    appPath: executable,
    port: options.port,
    kind: "browser",
    signal: options.signal,
    readyTimeoutMs: BROWSER_READY_TIMEOUT_MS,
    extraArgs: [
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...extraArgs,
      ...(hasStartUrl ? [] : ["about:blank"]),
    ],
    onProcessGone: () => {
      markGone();
      setTimeout(async () => {
        if (!(await profileLocked(profileDir))) removeProfile(profileDir);
      }, RELAUNCH_GRACE_MS).unref();
    },
    confirm: async (result) => {
      try {
        fs.writeFileSync(path.join(profileDir, PID_FILE), `${BROWSER_PID_TAG}${result.pid}`);
      } catch {
        // The tool-server's pid it already holds keeps the profile until that exits.
      }
      const ours = await answersOnProfile(result.port, profileDir, gone, options.signal).catch(
        async (err: unknown) => {
          await killChromiumByPortAndWait(result.port);
          throw err;
        }
      );
      if (ours) return;
      await killChromiumByPortAndWait(result.port);
      throw new FailureError(
        `Browser boot: another browser took port ${result.port} on 127.0.0.1 while this one ` +
          `started. ` +
          (options.port === undefined
            ? "Retry."
            : "Pass another `electronPort`, or omit it to get a free port."),
        {
          error_code: FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE,
          failure_stage: "browser_port_taken",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    },
  });
}
