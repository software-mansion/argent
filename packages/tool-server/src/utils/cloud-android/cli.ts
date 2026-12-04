import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { argentHomeDir, type CloudAndroidCredential } from "@argent/configuration-core";
import {
  ARGENT_CLOUD_INSTALL_DOCS_URL,
  MIN_ARGENT_CLOUD_ANDROID_VERSION,
  argentCloudBin,
  argentCloudVersion,
  isArgentCloudTooOldForAndroid,
} from "../argent-cloud-bin";
import type { CloudAndroidConfig } from "./config";

/**
 * The Argent Cloud client's lease verbs, as `argent-cloud` runs them:
 *
 * | Command | |
 * |---|---|
 * | `login` | logs the session's daemon in with `ARGENT_CLOUD_URL` and `ARGENT_CLOUD_API_KEY`; leases nothing |
 * | `acquire --platform android --json` | the daemon leases an emulator, opens its adb serial and keeps it alive |
 * | `release --lease <id> --json` | ends the lease |
 * | `status --json` | the leases this login holds |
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

/** A lease as `--json` prints it, for an Android instance. */
export interface CliLease {
  lease_id: string;
  platform: "ios" | "android";
  instance_id?: string;
  machine_id?: string;
  adb_serial?: string;
  held_here: boolean;
}

export class ArgentCloudCliError extends Error {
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
  return (line ? line.slice("error:".length) : stderr).trim() || "no output";
}

const NOT_LOGGED_IN = /^(not logged in|your session is no longer valid)\b/;

async function run(
  config: CloudAndroidConfig,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; withCredential?: boolean } = {}
): Promise<string> {
  const bin = await argentCloudBin();
  const env = { ...process.env };
  const session = "session" in config ? config.session : cloudAndroidSession(config);
  if (session) env[SESSION_ENV] = session;
  else delete env[SESSION_ENV];
  delete env.SIM_REMOTE_SESSION;
  if (options.withCredential && "apiKey" in config) {
    env.ARGENT_CLOUD_URL = config.baseUrl;
    env.ARGENT_CLOUD_API_KEY = config.apiKey;
  }
  return new Promise((resolve, reject) => {
    // Named `argent-cloud` whatever the file is called: a `sim-remote` binary
    // serves the lease verbs only under that name.
    options.signal?.throwIfAborted();
    const child = spawn(bin, args, {
      argv0: "argent-cloud",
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
      reject(
        err.code === "ENOENT"
          ? new ArgentCloudCliError(
              `the Argent Cloud client (\`argent-cloud\`) is not installed; see ${ARGENT_CLOUD_INSTALL_DOCS_URL}`,
              "missing"
            )
          : new ArgentCloudCliError(`\`argent-cloud\` did not start: ${err.message}`, "failed")
      );
    });
    child.on("close", (code) => {
      done();
      if (options.signal?.aborted && !(finishAcquire && code === 0)) {
        reject(options.signal.reason as Error);
        return;
      }
      if (timedOut) {
        reject(new ArgentCloudCliError(`\`argent-cloud ${args[0]}\` timed out`, "timeout"));
        return;
      }
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const message = errorLine(stderr);
      if (code === 2 && /unrecognized subcommand|unexpected argument|invalid value/.test(stderr)) {
        reject(
          new ArgentCloudCliError(
            `the installed Argent Cloud client (${bin}) has no \`${args.slice(0, 3).join(" ")}\`; install the newest one (${ARGENT_CLOUD_INSTALL_DOCS_URL})`,
            "outdated"
          )
        );
        return;
      }
      reject(
        new ArgentCloudCliError(message, NOT_LOGGED_IN.test(message) ? "not_logged_in" : "failed")
      );
    });
  });
}

function parse<T>(stdout: string, what: string): T {
  try {
    return JSON.parse(stdout.trim().split("\n").pop() ?? "") as T;
  } catch {
    throw new ArgentCloudCliError(`\`argent-cloud ${what} --json\` printed no JSON`, "failed");
  }
}

/** Runs `args`, logging the session in first when its daemon has no login. */
async function runLoggedIn(
  config: CloudAndroidConfig,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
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
  options: { adbKeyPath: string; timeoutSecs: number; timeoutMs: number; signal?: AbortSignal }
): Promise<CliLease> {
  const version = await argentCloudVersion();
  if (version && isArgentCloudTooOldForAndroid(version)) {
    throw new ArgentCloudCliError(
      `the installed Argent Cloud client (${await argentCloudBin()} ${version}) is older than ${MIN_ARGENT_CLOUD_ANDROID_VERSION}, the first that leases Android emulators; install the newest one (${ARGENT_CLOUD_INSTALL_DOCS_URL})`,
      "outdated"
    );
  }
  const wait = options.timeoutSecs > 0 ? ["--timeout", String(options.timeoutSecs)] : ["--no-wait"];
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
      "--json",
    ],
    { timeoutMs: options.timeoutMs, signal: options.signal }
  );
  const lease = parse<CliLease>(stdout, "acquire");
  if (lease.platform !== "android" || !lease.instance_id || !lease.adb_serial) {
    throw new ArgentCloudCliError("`argent-cloud acquire` printed no Android instance", "failed");
  }
  return lease;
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

/** Discovery is read-only. Older clients omit platforms and offer no shared Android target. */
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
