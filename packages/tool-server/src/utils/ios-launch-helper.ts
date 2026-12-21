import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FailureError,
  subprocessFailureMetadata,
  type FailureCode,
  type FailureSignal,
} from "@argent/registry";
import { simLauncherBinaryPath } from "@argent/native-devtools-ios";
import { InvalidToolInputError } from "./capability";
import { deviceSetForUdid, simctlTargetForUdid } from "./ios-device-sets";

const execFileAsync = promisify(execFile);

/** What the launch helper is told to wait for; the process gets a few seconds more. */
const HELPER_TIMEOUT_S = 30;
const HELPER_KILL_AFTER_MS = (HELPER_TIMEOUT_S + 5) * 1000;
/** The helper's exit when this Mac's simulator runtime cannot launch with a URL. Nothing ran. */
const EXIT_UNAVAILABLE = 6;
/** The most characters of the helper's or the loader's own text quoted in an error. */
const QUOTE_MAX = 300;
/** Spawn failures that say nothing about the helper itself, so they are not remembered. */
const TRANSIENT_SPAWN_CODES = new Set<unknown>(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "E2BIG"]);

/**
 * Set once the helper binary could not start, which does not change while the
 * tool-server runs, so later launches skip a start that would only fail. The
 * helper's own "unavailable" exit is not remembered: it can also come from a
 * passing state, such as a simulator service that does not answer, and it
 * costs well under a second. A launch that needs the helper, because the
 * fallback cannot pass launch arguments, still tries it.
 */
let helperCannotStart = false;

export function __resetLaunchHelperForTests(): void {
  helperCannotStart = false;
}

export interface LaunchHelperRequest {
  udid: string;
  bundleId: string;
  /** Resolved; never quoted in an error, log, or failure metadata. */
  url: string;
  terminate: boolean;
  launchArgs?: readonly string[];
  /** The environment `simctl launch` gives the app: `SIMCTL_CHILD_` vars, prefix stripped. */
  appEnv: Readonly<Record<string, string>>;
  errorCode: FailureCode;
}

/**
 * Start the app with the URL through the launch helper. Resolves `true` once it
 * started. When the helper is missing, cannot start, or reports that this Mac's
 * simulator runtime cannot do it, nothing was launched and it resolves a
 * sentence saying which, for the caller's error if the `simctl` path cannot do
 * the job either. Any other failure throws, as the helper may have stopped or
 * started the app, and a second launch could run it twice.
 */
export async function launchWithHelper(request: LaunchHelperRequest): Promise<true | string> {
  if (helperCannotStart && !request.launchArgs?.length) return "The launch helper could not start.";
  let binary: string;
  try {
    binary = simLauncherBinaryPath();
  } catch {
    return "The launch helper is missing from this Argent install.";
  }
  const { nativeId } = await simctlTargetForUdid(request.udid);
  const deviceSet = await deviceSetForUdid(request.udid);
  const argv = [
    "--udid",
    nativeId,
    "--bundle-id",
    request.bundleId,
    ...(deviceSet ? ["--device-set", deviceSet] : []),
    "--url",
    request.url,
    ...(request.terminate ? ["--terminate"] : []),
    ...Object.entries(request.appEnv).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    "--timeout",
    String(HELPER_TIMEOUT_S),
    ...(request.launchArgs?.length ? ["--", ...request.launchArgs] : []),
  ];
  try {
    await execFileAsync(binary, argv, { timeout: HELPER_KILL_AFTER_MS, killSignal: "SIGKILL" });
    helperCannotStart = false;
    return true;
  } catch (err) {
    if (exitCode(err) === EXIT_UNAVAILABLE) {
      const said = quote(helperReport(err).message, request.url);
      return `The launch helper cannot run with this Xcode or macOS.${said && ` It said: ${said}`}`;
    }
    if (couldNotStart(err)) {
      const code = (err as { code?: unknown }).code;
      // A lack of processes or files passes.
      if (!TRANSIENT_SPAWN_CODES.has(code)) helperCannotStart = true;
      const why = typeof code === "string" ? code : loaderLine(err);
      return `The launch helper could not start.${why && ` The system said: ${quote(why, request.url)}`}`;
    }
    throw helperFailure(err, request);
  }
}

/**
 * The env `simctl launch` would give the app from `launchEnv`, the env its
 * caller passes to that `simctl launch`.
 */
export function appEnvFromSimctlEnv(launchEnv: NodeJS.ProcessEnv): Record<string, string> {
  const appEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(launchEnv)) {
    if (name.startsWith("SIMCTL_CHILD_") && name.length > 13 && value !== undefined) {
      appEnv[name.slice(13)] = value;
    }
  }
  return appEnv;
}

/** A process stream as execFile reports it on an error. */
function output(stream: unknown): string {
  return typeof stream === "string" ? stream : Buffer.isBuffer(stream) ? stream.toString() : "";
}

function exitCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

/**
 * The binary never ran: the spawn failed (not executable, wrong CPU), or the
 * dynamic loader refused it before its code started (a system symbol an older
 * macOS lacks, a binary for another platform).
 */
function couldNotStart(err: unknown): boolean {
  const e = err as {
    code?: unknown;
    syscall?: unknown;
    signal?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  if (
    typeof e.code === "string" &&
    typeof e.syscall === "string" &&
    e.syscall.startsWith("spawn")
  ) {
    return true;
  }
  return (
    typeof e.signal === "string" &&
    e.signal !== "SIGKILL" &&
    !output(e.stdout).trim() &&
    /^dyld(\[\d+\])?:/m.test(output(e.stderr))
  );
}

/** The loader's first line, when it refused the binary. */
function loaderLine(err: unknown): string {
  return (
    output((err as { stderr?: unknown }).stderr)
      .split("\n")
      .find((line) => /^dyld(\[\d+\])?:/.test(line)) ?? ""
  );
}

/**
 * Process text for an error: one line of at most QUOTE_MAX characters, with
 * control and format characters removed and the URL replaced, as it may quote it.
 */
function quote(text: unknown, url: string): string {
  if (typeof text !== "string") return "";
  const line = text
    .split(url)
    .join("<url>")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim();
  const chars = Array.from(line);
  return chars.length > QUOTE_MAX ? `${chars.slice(0, QUOTE_MAX).join("")}…` : line;
}

/** The helper's one JSON line, when it printed one. */
function helperReport(err: unknown): { code?: string; message?: string } {
  const line = output((err as { stdout?: unknown }).stdout)
    .trim()
    .split("\n")
    .at(-1);
  try {
    const parsed = JSON.parse(line ?? "") as unknown;
    if (parsed && typeof parsed === "object") return parsed as { code?: string; message?: string };
  } catch {
    // Read by exit code alone.
  }
  return {};
}

/**
 * The error for a helper failure. Built from scratch, with no cause: the
 * process error and the helper's own words can hold the URL.
 */
function helperFailure(err: unknown, request: LaunchHelperRequest): Error {
  const { udid, bundleId, url } = request;
  const code = exitCode(err);
  const killed = (err as { killed?: boolean }).killed === true;
  const report = helperReport(err);
  const quoted = quote(report.message, url);
  const said = quoted && ` The launch helper said: ${quoted}`;
  const signal = (stage: string, kind: FailureSignal["error_kind"]): FailureSignal => ({
    error_code: request.errorCode,
    failure_stage: `ios_launch_url_helper_${stage}`,
    failure_area: "tool_server",
    error_kind: kind,
    ...subprocessFailureMetadata(err, "sim_launcher"),
  });
  switch (killed ? 8 : code) {
    case 2:
      if (report.code === "invalid_url") {
        return new InvalidToolInputError(
          "The simulator does not accept `url` as a URL. Check its syntax.",
          { failure_stage: "ios_launch_url_helper_invalid_url" }
        );
      }
      return new FailureError(
        `The launch helper refused its arguments, so ${bundleId} was not launched.${said}`,
        signal("arguments", "validation")
      );
    case 3:
      return new FailureError(
        `Simulator ${udid} was not found, so ${bundleId} was not launched.`,
        signal("device_not_found", "not_found")
      );
    case 4:
      return new FailureError(
        `Simulator ${udid} is not booted. Boot it with boot-device, then retry.`,
        signal("device_not_booted", "not_found")
      );
    case 5:
      return new InvalidToolInputError(
        `${bundleId} is not installed on ${udid}. Install it with reinstall-app.`,
        { failure_stage: "ios_launch_url_helper_app_not_installed", error_kind: "not_found" }
      );
    case 7:
      return new FailureError(
        `The device set of simulator ${udid} was not found, so ${bundleId} was not launched.`,
        signal("device_set_not_found", "not_found")
      );
    case 8:
      return new FailureError(
        `Launching ${bundleId} on ${udid} with the URL did not finish within ${HELPER_TIMEOUT_S}s. ` +
          "The app may still start.",
        signal("timeout", "timeout")
      );
    default:
      return new FailureError(
        `Failed to launch ${bundleId} on ${udid} with the URL.${said}`,
        signal("launch", "subprocess")
      );
  }
}
