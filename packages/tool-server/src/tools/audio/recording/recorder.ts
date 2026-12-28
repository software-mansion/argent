import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError, type FailureKind } from "@argent/registry";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { buildSwiftHelper } from "../../../utils/swift-helper";

const execFileAsync = promisify(execFile);

const HELPER = "ios-audio-tap";
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;

export interface Samples {
  /** Interleaved stereo signed 16-bit LE. */
  pcm: Buffer;
  sampleRate: number;
  warning?: string;
}

export interface Recorder {
  startedAtEpochMs: number;
  stop(): Promise<Samples>;
}

function startFailure(message: string, error_kind: FailureKind): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.AUDIO_RECORDING_START_FAILED,
    failure_area: "tool_server",
    failure_stage: "audio_record_start",
    error_kind,
  });
}

/** Process taps need macOS 14.2, which is Darwin 23.2. */
function assertTapSupport(): void {
  const [major = 0, minor = 0] = release().split(".").map(Number);
  if (major < 23 || (major === 23 && minor < 2))
    throw startFailure("Recording a simulator needs macOS 14.2 or later.", "unsupported");
}

async function assertInstalled(udid: string, bundleId: string): Promise<void> {
  const args = await simctlArgsForUdid(udid, ["get_app_container", udid, bundleId]);
  await execFileAsync("xcrun", args, { timeout: 30_000 }).catch(() => {
    throw startFailure(`${bundleId} is not installed on this simulator.`, "not_found");
  });
}

async function launchdPid(udid: string): Promise<string> {
  const { stdout } = await execFileAsync("pgrep", ["-f", `^launchd_sim .*/${udid}/`]).catch(() => {
    throw startFailure("The simulator is not running. Call boot-device first.", "not_found");
  });
  return stdout.trim();
}

async function buildHelper(): Promise<string> {
  // Beside this module in dev, under assets/ once bundled.
  const sourceDir = [join(__dirname, HELPER), resolve(__dirname, "../assets", HELPER)].find(
    existsSync
  );
  if (!sourceDir) throw startFailure("The audio helper is missing. Reinstall Argent.", "not_found");
  try {
    return await buildSwiftHelper({
      name: HELPER,
      sourceDir,
      sourceFile: `${HELPER}.swift`,
      signingIdentifier: "com.swmansion.argent.audio-tap",
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim().slice(-600);
    throw startFailure(
      "Could not compile the audio helper with `xcrun swiftc`. Install Xcode and run " +
        "`sudo xcode-select -s /Applications/Xcode.app` if it is not selected." +
        (stderr ? ` stderr: ${stderr}` : ""),
      "subprocess"
    );
  }
}

export async function recordSimulator(
  udid: string,
  bundleId: string | undefined,
  seconds: number
): Promise<Recorder> {
  assertTapSupport();
  if (bundleId) await assertInstalled(udid, bundleId);
  const pid = await launchdPid(udid);
  return startRecorder(await buildHelper(), [pid, udid, bundleId ?? "-", String(seconds)]);
}

export async function startRecorder(command: string, args: string[]): Promise<Recorder> {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let sampleRate = 0;
  let startedAtEpochMs = 0;
  let error: string | undefined;
  let warning: string | undefined;

  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  // "close" reports a helper that is gone.
  child.stdin.on("error", () => {});
  child.once("error", (cause) => {
    error = cause.message;
  });
  const closed = new Promise<number | null>((done) => child.once("close", done));

  const timeout = setTimeout(() => {
    error = "The audio recorder did not start in time.";
    child.kill("SIGKILL");
  }, START_TIMEOUT_MS);
  await new Promise<void>((ready, reject) => {
    createInterface({ input: child.stderr }).on("line", (line) => {
      const [, kind, text] = /^(READY|WARN|ERROR) (.*)$/.exec(line) ?? [];
      if (kind === "ERROR") error = text;
      else if (kind === "WARN") warning = text;
      else if (kind === "READY") {
        [sampleRate, startedAtEpochMs] = text.split(" ").map(Number) as [number, number];
        ready();
      }
    });
    void closed.then(() =>
      reject(startFailure(error ?? "The audio recorder exited.", "subprocess"))
    );
  }).finally(() => clearTimeout(timeout));

  return {
    startedAtEpochMs,
    async stop() {
      child.stdin.end();
      const force = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
      const code = await closed;
      clearTimeout(force);
      if (code !== 0)
        throw new FailureError(error ?? "The audio recorder crashed.", {
          error_code: FAILURE_CODES.AUDIO_RECORDING_STOP_FAILED,
          failure_area: "tool_server",
          failure_stage: "audio_record_stop",
          error_kind: "subprocess",
        });
      return { pcm: Buffer.concat(chunks), sampleRate, ...(warning ? { warning } : {}) };
    },
  };
}
