import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { argentHomeDir, type CloudAndroidCredential } from "@argent/configuration-core";
import {
  ArgentCloudUnavailableError,
  argentCloudBin,
  argentCloudCommand,
  argentCloudEnv,
  asArgentCloudCommand,
  forgetArgentCloudBin,
} from "../argent-cloud-bin";
import type { CloudAndroidConfig } from "./config";
import {
  parseAndroidCatalog,
  type AndroidCatalog,
  type AndroidConfig,
  type AndroidConfigRequest,
  type AndroidFolded,
} from "./types";

/**
 * The Argent Cloud client's lease verbs, as the bundled client runs them:
 *
 * | Command | |
 * |---|---|
 * | `login` | logs the session's daemon in with `ARGENT_CLOUD_URL` and `ARGENT_CLOUD_API_KEY`; leases nothing |
 * | `acquire --platform android --json` | the daemon leases an emulator, opens its adb serial and keeps it alive |
 * | `release --lease <id> --json` | ends the lease |
 * | `status --json` | the leases this login holds |
 * | `reverse start <id> <port>` | opens a reverse tunnel for the port |
 *
 * Use the selected CLI session for an existing login. Explicit pilot credentials
 * instead use a private session, which can log itself in without changing the user's login.
 *
 * Errors are `error: <message>` on stderr with exit code 1; a command line
 * the client does not know exits with 2.
 */

const SESSION_ENV = "ARGENT_CLOUD_SESSION";
const DEFAULT_TIMEOUT_MS = 30_000;
const LOGIN_TIMEOUT_MS = 60_000;
const FOLD_TIMEOUT_MS = 30_000;
const REVERSE_TIMEOUT_MS = 20_000;
/** The instance may take 10 min to fetch the file and 15 min to install it. */
const INSTALL_URL_TIMEOUT_MS = 26 * 60_000;

/** A lease as `--json` prints it, for an Android instance. */
export interface CliLease {
  lease_id: string;
  platform: "ios" | "android";
  instance_id?: string;
  machine_id?: string;
  adb_serial?: string;
  held_here: boolean;
  config?: AndroidConfig;
}

export class ArgentCloudCliError extends Error {
  /** What a command that exited with 1 printed on stdout. */
  stdout?: string;
  /** The `hint:` line under the client's `error:` line. */
  hint?: string;
  constructor(
    message: string,
    readonly kind: "missing" | "outdated" | "not_logged_in" | "failed" | "timeout"
  ) {
    super(message);
    this.name = "ArgentCloudCliError";
  }
}

/**
 * The session for `config`: a name from a digest of the router, the key and
 * the Argent home, short enough for the daemon's socket path
 * (`~/.sim-remote-daemon-<name>.sock`).
 */
export function cloudAndroidSession(config: CloudAndroidCredential): string {
  const digest = createHash("sha256")
    .update(`${config.baseUrl}\u0000${config.apiKey}\u0000${argentHomeDir()}`)
    .digest("hex");
  const selected = process.env.ARGENT_CLOUD_SESSION || process.env.SIM_REMOTE_SESSION;
  const scoped = selected
    ? createHash("sha256")
        .update(digest + "\u0000" + selected)
        .digest("hex")
    : digest;
  return `argent-a-${scoped.slice(0, 12)}`;
}

function errorLine(stderr: string): string {
  const line = stderr
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("error:"));
  return asArgentCloudCommand((line ? line.slice("error:".length) : stderr).trim()) || "no output";
}

const NOT_LOGGED_IN = /^(not logged in|your session is no longer valid)\b/;

async function run(
  config: CloudAndroidConfig,
  args: string[],
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    withCredential?: boolean;
    /** Receives what a command that exited with 0 printed on stderr. */
    onStderr?: (stderr: string) => void;
  } = {}
): Promise<string> {
  let bin: string;
  try {
    bin = await argentCloudBin();
  } catch (err) {
    if (err instanceof ArgentCloudUnavailableError) {
      throw new ArgentCloudCliError(err.message, "missing");
    }
    throw err;
  }
  const cmd = `${argentCloudCommand()} ${args[0]}`;
  const env = argentCloudEnv();
  const session = "session" in config ? config.session : cloudAndroidSession(config);
  if (session) env[SESSION_ENV] = session;
  else delete env[SESSION_ENV];
  delete env.SIM_REMOTE_SESSION;
  if (options.withCredential && "apiKey" in config) {
    env.ARGENT_CLOUD_URL = config.baseUrl;
    env.ARGENT_CLOUD_API_KEY = config.apiKey;
  }
  return new Promise((resolve, reject) => {
    // Spawned by its path, whose name starts with `argent-cloud`: the binary picks its
    // command set by that name.
    options.signal?.throwIfAborted();
    const child = spawn(bin, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    // A grant can race with cancellation. In a shared session, keep reading
    // its ID so the caller can release that lease without guessing ownership.
    const finishAcquire = "session" in config && args[0] === "acquire";
    const kill = () => child.kill("SIGTERM");
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    if (!finishAcquire) options.signal?.addEventListener("abort", kill, { once: true });
    const done = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
    };
    child.on("error", (err: NodeJS.ErrnoException) => {
      done();
      // Resolve the client again next time, as `sim-remote.ts` does.
      if (err.code === "ENOENT") forgetArgentCloudBin();
      reject(
        new ArgentCloudCliError(
          `the Argent Cloud client (${bin}) did not start: ${err.message}`,
          err.code === "ENOENT" ? "missing" : "failed"
        )
      );
    });
    child.on("close", (code) => {
      done();
      if (options.signal?.aborted && !(finishAcquire && code === 0)) {
        reject(options.signal.reason as Error);
        return;
      }
      if (timedOut) {
        reject(new ArgentCloudCliError(`\`${cmd}\` timed out`, "timeout"));
        return;
      }
      if (code === 0) {
        options.onStderr?.(stderr);
        resolve(stdout);
        return;
      }
      const message = errorLine(stderr);
      if (code === 2 && /unrecognized subcommand|unexpected argument|invalid value/.test(stderr)) {
        const detail = /unrecognized subcommand/.test(stderr)
          ? `does not support \`${args[0]}\``
          : `does not support an option passed to \`${args[0]}\``;
        reject(
          new ArgentCloudCliError(
            `the Argent Cloud client (${bin}) ${detail}: ${message}`,
            "outdated"
          )
        );
        return;
      }
      const failure = new ArgentCloudCliError(
        message,
        NOT_LOGGED_IN.test(message) ? "not_logged_in" : "failed"
      );
      failure.stdout = stdout;
      const hint = /^\s*hint:\s*(.+)$/m.exec(stderr)?.[1];
      if (hint) failure.hint = asArgentCloudCommand(hint.trim());
      reject(failure);
    });
  });
}

function parse<T>(stdout: string, what: string): T {
  try {
    return JSON.parse(stdout.trim().split("\n").pop() ?? "") as T;
  } catch {
    throw new ArgentCloudCliError(
      `\`${argentCloudCommand()} ${what} --json\` printed no JSON`,
      "failed"
    );
  }
}

/** Runs `args`, logging the session in first when its daemon has no login. */
async function runLoggedIn(
  config: CloudAndroidConfig,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; onStderr?: (stderr: string) => void } = {}
): Promise<string> {
  try {
    return await run(config, args, options);
  } catch (err) {
    if (
      "session" in config ||
      !(err instanceof ArgentCloudCliError) ||
      err.kind !== "not_logged_in"
    )
      throw err;
  }
  await run(config, ["login"], {
    withCredential: true,
    timeoutMs: LOGIN_TIMEOUT_MS,
    signal: options.signal,
  });
  return run(config, args, options);
}

/**
 * Leases an emulator authorized for `adbKeyPath`. `timeoutSecs` 0 asks once.
 * The client does not run `adb connect`; Argent does, with its own adb.
 */
export async function acquire(
  config: CloudAndroidConfig,
  options: {
    adbKeyPath: string;
    timeoutSecs: number;
    timeoutMs: number;
    signal?: AbortSignal;
    androidConfig?: AndroidConfigRequest;
  }
): Promise<CliLease> {
  const wait = options.timeoutSecs > 0 ? ["--timeout", String(options.timeoutSecs)] : ["--no-wait"];
  const configArgs: string[] = [];
  const req = options.androidConfig;
  if (req?.device) configArgs.push("--device", req.device);
  if (req?.api_level !== undefined) configArgs.push("--api-level", String(req.api_level));
  if (req?.screen?.width !== undefined && req?.screen?.height !== undefined) {
    configArgs.push("--screen", `${req.screen.width}x${req.screen.height}`);
  }
  if (req?.screen?.density !== undefined) {
    configArgs.push("--density", String(req.screen.density));
  }
  const stdout = await runLoggedIn(
    config,
    [
      "acquire",
      "--platform",
      "android",
      ...wait,
      "--adb-key",
      options.adbKeyPath,
      "--no-adb",
      ...configArgs,
      "--json",
    ],
    { timeoutMs: options.timeoutMs, signal: options.signal }
  );
  const lease = parse<CliLease>(stdout, "acquire");
  if (lease.platform !== "android" || !lease.instance_id || !lease.adb_serial) {
    throw new ArgentCloudCliError(
      `\`${argentCloudCommand()} acquire\` printed no Android instance`,
      "failed"
    );
  }
  return lease;
}

/**
 * Reads the available Android presets and API levels through the CLI
 * (`argent-cloud configs --platform android --json`), returning `null` when
 * the client predates `configs` or prints an unusable catalog payload.
 * Transient failures (timeouts, daemon/network errors) throw so callers do not
 * cache them as "unsupported".
 */
export async function androidConfigs(
  config: CloudAndroidConfig,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<AndroidCatalog | null> {
  let stdout: string;
  try {
    stdout = await run(config, ["configs", "--platform", "android", "--json"], options);
  } catch (err) {
    if (err instanceof ArgentCloudCliError && err.kind === "outdated") return null;
    throw err;
  }
  try {
    return parseAndroidCatalog(parse<unknown>(stdout, "configs"));
  } catch {
    return null;
  }
}

/** Moves the hinge of a leased foldable cloud Android emulator. */
export async function fold(
  config: CloudAndroidConfig,
  leaseId: string,
  target: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<AndroidFolded> {
  const stdout = await runLoggedIn(config, ["fold", leaseId, target, "--json"], {
    timeoutMs: options.timeoutMs ?? FOLD_TIMEOUT_MS,
    signal: options.signal,
  });
  const result = parse<AndroidFolded>(stdout, "fold");
  if (typeof result.hinge_angle !== "number" || !Number.isFinite(result.hinge_angle)) {
    throw new ArgentCloudCliError(
      `\`${argentCloudCommand()} fold --json\` printed no hinge_angle`,
      "failed"
    );
  }
  return result;
}

/**
 * Lets the emulator of `leaseId` reach `port` of this computer as
 * `10.0.2.2:<port>`. The client's daemon keeps the tunnel open until the lease
 * ends, so a port that has one already is a success.
 */
export async function reverseStart(
  config: CloudAndroidConfig,
  leaseId: string,
  port: number
): Promise<void> {
  try {
    await runLoggedIn(config, ["reverse", "start", leaseId, String(port)], {
      timeoutMs: REVERSE_TIMEOUT_MS,
    });
  } catch (err) {
    if (err instanceof ArgentCloudCliError && /tunnel already active/.test(err.message)) return;
    throw err;
  }
}

/** What `install <lease> <https URL>` ended with. */
export type UrlInstall =
  | { installed: true; output: string; /** The client's `warning:` lines. */ warnings: string[] }
  | { installed: false; output: string; message: string; hint?: string };

/**
 * Whether the client's `install` takes an `https://` URL for an Android
 * instance: its help lists `--sha256` from the version that does.
 */
export async function installTakesUrl(
  config: CloudAndroidConfig,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<boolean> {
  try {
    return /--sha256\b/.test(await run(config, ["install", "--help"], options));
  } catch (err) {
    if (err instanceof ArgentCloudCliError && err.kind === "outdated") return false;
    throw err;
  }
}

/**
 * Has the instance of `leaseId` fetch the APK at `url` and install it, as
 * `adb install -r -d -g` would. A refusal by the instance or its package
 * manager resolves with `installed: false`; the client not running the
 * install at all (no login, a timeout) throws. No message repeats the URL,
 * which may be a presigned link.
 */
export async function installUrl(
  config: CloudAndroidConfig,
  leaseId: string,
  url: string,
  options: { sha256?: string; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<UrlInstall> {
  const args = ["install", leaseId, url, "--allow-downgrade", "--grant-permissions"];
  if (options.sha256) args.push("--sha256", options.sha256);
  let stderr = "";
  try {
    const output = await runLoggedIn(config, args, {
      timeoutMs: options.timeoutMs ?? INSTALL_URL_TIMEOUT_MS,
      signal: options.signal,
      onStderr: (text) => (stderr = text),
    });
    // An install with a warning is still an install: the app runs through
    // translation, for example.
    const warnings = [...stderr.matchAll(/^warning:\s*(.+)$/gm)].map((m) =>
      asArgentCloudCommand(m[1]!.trim())
    );
    return { installed: true, output: output.trim(), warnings };
  } catch (err) {
    if (!(err instanceof ArgentCloudCliError) || err.kind !== "failed") throw err;
    return {
      installed: false,
      output: (err.stdout ?? "").trim(),
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    };
  }
}

/**
 * The Android leases the session's daemon holds, or null when it is not
 * logged in: a daemon that stopped or logged out released them.
 */
export async function heldAndroidLeases(config: CloudAndroidConfig): Promise<CliLease[] | null> {
  let stdout: string;
  try {
    stdout = await run(config, ["status", "--json"]);
  } catch (err) {
    if (err instanceof ArgentCloudCliError && err.kind === "not_logged_in") return null;
    throw err;
  }
  const { leases } = parse<{ leases?: CliLease[] }>(stdout, "status");
  return (leases ?? []).filter((l) => l.platform === "android" && l.held_here && l.adb_serial);
}

/** Discovery is read-only. A login without Android lists no `android` among its platforms. */
export async function sessionAllowsAndroid(
  config: { session: string },
  timeoutMs: number
): Promise<boolean> {
  const stdout = await run(config, ["status", "--json"], { timeoutMs });
  const { platforms } = parse<{ platforms?: unknown }>(stdout, "status");
  return Array.isArray(platforms) && platforms.includes("android");
}

/** Ends every lease of the session. */
export async function releaseAll(
  config: CloudAndroidConfig,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  if ("session" in config) throw new Error("Cannot release all leases in a shared CLI session");
  try {
    await run(config, ["release", "--all", "--json"], options);
  } catch (err) {
    if (err instanceof ArgentCloudCliError && err.kind === "not_logged_in") return;
    throw err;
  }
}

/** Ends `leaseId`; also resolves when the daemon no longer holds it. */
export async function release(
  config: CloudAndroidConfig,
  leaseId: string,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  try {
    await run(config, ["release", "--lease", leaseId, "--json"], options);
  } catch (err) {
    if (err instanceof ArgentCloudCliError && err.kind === "not_logged_in") return;
    if (err instanceof ArgentCloudCliError && /holds no lease/.test(err.message)) return;
    throw err;
  }
}
