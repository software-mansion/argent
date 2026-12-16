import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import {
  TypedEventEmitter,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { adbArgv, adbShell } from "../utils/adb";
import { createCachedAppSecretRedactor } from "../utils/app-secrets";
import type { SecretRedactor } from "../utils/secrets";
import { resolveAndroidBinary } from "../utils/android-binary";
import { simctlArgsForUdid } from "../utils/ios-device-sets";

export const DEVICE_LOG_CAPTURE_NAMESPACE = "DeviceLogCapture";

const MAX_BUFFERED_LINES = 20_000;

const START_TIMEOUT_MS = 30_000;

/** How long an Android start waits for its anchor line before it starts without it. */
const ANCHOR_TIMEOUT_MS = 3_000;

const LOGCAT_DIVIDER = /^-{9} beginning of /;

const LOG_STREAM_HEADER = /^Timestamp\s+Ty\s/;

const LOG_STREAM_PREFIX =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ [A-Z][a-z]? {1,2})([^[]*?)(\[\d+:[0-9a-f]+\](?: |$))/;

const LOGCAT_PREFIX = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+ [A-Z] )(.*?)(: )/;

const CUT_MARKER = "<…>";

/** Where the next capture on a device continues counting, so an older cursor never skips lines. */
const nextCursorByDevice = new Map<string, number>();

export function deviceLogCaptureRef(
  device: DeviceInfo,
  filter?: string
): {
  urn: string;
  options: { device: DeviceInfo; filter?: string };
} {
  return { urn: `${DEVICE_LOG_CAPTURE_NAMESPACE}:${device.id}`, options: { device, filter } };
}

function redactMessage(redact: SecretRedactor, message: string): string {
  if (!message.endsWith(CUT_MARKER)) return redact(message);
  return redact(message.slice(0, -CUT_MARKER.length), { cut: true }) + CUT_MARKER;
}

/**
 * `text` with each secret value as its placeholder, leaving the line's own
 * time, level, and IDs as logged so a short secret cannot replace them.
 */
export function redactLogLine(redact: SecretRedactor, text: string): string {
  const header = LOG_STREAM_PREFIX.exec(text) ?? LOGCAT_PREFIX.exec(text);
  if (!header) return redactMessage(redact, text);
  const [prefix, before, name, after] = header;
  return before + redact(name) + after + redactMessage(redact, text.slice(prefix.length));
}

export interface LogLine {
  cursor: number;
  text: string;
}

export interface DeviceLogCaptureApi {
  cursor(): number;
  linesSince(since: number): { lines: LogLine[]; dropped: number };
  clearBefore(cursor: number): void;
  exitReason(): string | undefined;
  filter(): string | undefined;
}

/**
 * Keeps at least the last `capacity` lines. Trimming waits until twice that, so a
 * busy log does not copy the whole buffer on every line.
 */
export class LogBuffer {
  private lines: string[] = [];
  private firstCursor: number;

  constructor(
    startCursor = 0,
    private readonly capacity = MAX_BUFFERED_LINES
  ) {
    this.firstCursor = startCursor;
  }

  append(text: string): void {
    this.lines.push(text);
    if (this.lines.length < 2 * this.capacity) return;
    this.dropFirst(this.lines.length - this.capacity);
  }

  cursor(): number {
    return this.firstCursor + this.lines.length;
  }

  linesSince(since: number): { lines: LogLine[]; dropped: number } {
    const start = Math.max(since, this.firstCursor);
    const lines = this.lines
      .slice(start - this.firstCursor)
      .map((text, i) => ({ cursor: start + i, text }));
    return { lines, dropped: Math.max(0, this.firstCursor - since) };
  }

  clearBefore(cursor: number): void {
    this.dropFirst(Math.min(cursor, this.cursor()) - this.firstCursor);
  }

  private dropFirst(count: number): void {
    if (count <= 0) return;
    this.lines.splice(0, count);
    this.firstCursor += count;
  }
}

interface LogCommand {
  command: string;
  args: string[];
  /** The line that shows the stream is attached. The capture leaves it out. */
  isStartLine: (text: string) => boolean;
  /** How long the start waits for that line. */
  startTimeoutMs: number;
  /** Whether the start fails when that line does not arrive in time, or starts without it. */
  requiresStartLine: boolean;
}

/**
 * Starts logcat at the device's own clock, after logging a line of our own.
 * logd anchors a `-T` reader on the first buffered line at or after that time;
 * with none, it skips new lines for seconds. Our line is that anchor, and its
 * arrival shows the stream is live. A device that filters the line out (a
 * `log.tag` property or `ANDROID_LOG_TAGS` above info) still gets a capture,
 * started without it.
 */
async function androidLogCommand(device: DeviceInfo): Promise<LogCommand> {
  const adb = await resolveAndroidBinary("adb");
  if (!adb) throw new Error("`adb` not found on PATH or under `$ANDROID_HOME/platform-tools`.");
  const marker = `device-logs-start ${randomUUID()}`;
  const clock = await adbShell(device.id, `date +%s.%N; log -t argent ${marker}`, {
    timeoutMs: 10_000,
  });
  return {
    command: adb,
    args: adbArgv(["-s", device.id, "logcat", "-v", "threadtime", "-T", logcatStartTime(clock)]),
    // Toolbox `log` (Android 7 and older) ends the message with a space.
    isStartLine: (text) => text.includes(marker),
    startTimeoutMs: ANCHOR_TIMEOUT_MS,
    requiresStartLine: false,
  };
}

function logcatStartTime(dateOutput: string): string {
  const match = /^(\d+)(\.\d+)?/.exec(dateOutput.trim());
  if (!match) throw new Error(`Could not read the device clock: ${dateOutput.trim()}`);
  return `${match[1]}${match[2] ?? ".0"}`;
}

async function logCommand(device: DeviceInfo): Promise<LogCommand> {
  if (device.platform === "android") return androidLogCommand(device);
  const args = await simctlArgsForUdid(device.id, [
    "spawn",
    device.id,
    "log",
    "stream",
    "--style",
    "compact",
  ]);
  return {
    command: "xcrun",
    args,
    isStartLine: (text) => LOG_STREAM_HEADER.test(text),
    startTimeoutMs: START_TIMEOUT_MS,
    requiresStartLine: true,
  };
}

/**
 * Resolves on the stream's start line, or after `startTimeoutMs` when that
 * line is optional; rejects when the process ends, fails to spawn, or prints
 * no required start line.
 */
function waitForStart(
  child: ChildProcess,
  lines: readline.Interface,
  { isStartLine, startTimeoutMs, requiresStartLine }: LogCommand
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onLine = (text: string) => {
      if (isStartLine(text)) finish();
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(new Error(`the log process exited (${signal ?? `code ${code}`})`));
    const onError = (err: Error) =>
      finish(new Error(`the log process failed to start: ${err.message}`));
    const timer = setTimeout(
      () =>
        finish(
          requiresStartLine
            ? new Error(`the log process printed nothing within ${startTimeoutMs} ms`)
            : undefined
        ),
      startTimeoutMs
    );
    const finish = (err?: Error) => {
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("error", onError);
      lines.off("line", onLine);
      if (err) reject(err);
      else resolve();
    };
    child.on("close", onClose);
    child.on("error", onError);
    lines.on("line", onLine);
  });
}

export const deviceLogCaptureBlueprint: ServiceBlueprint<DeviceLogCaptureApi, string> = {
  namespace: DEVICE_LOG_CAPTURE_NAMESPACE,

  getURN(deviceId: string) {
    return `${DEVICE_LOG_CAPTURE_NAMESPACE}:${deviceId}`;
  },

  async factory(_deps, _deviceId, options, signal) {
    const device = options?.device as DeviceInfo;
    const filter = options?.filter as string | undefined;
    const pattern = filter === undefined ? undefined : new RegExp(filter, "i");
    const redactor = createCachedAppSecretRedactor();
    const keeps = (text: string) => {
      if (pattern === undefined) return true;
      try {
        return pattern.test(redactLogLine(redactor(), text));
      } catch {
        return false;
      }
    };
    const log = await logCommand(device);
    if (signal?.aborted) throw new Error("The log capture was stopped while it started.");

    const child: ChildProcess = spawn(log.command, log.args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const buffer = new LogBuffer(nextCursorByDevice.get(device.id) ?? 0);
    let exitReason: string | undefined;
    let stopping = false;
    let stderr = "";
    const lines = readline.createInterface({ input: child.stdout! });
    lines.on("line", (text: string) => {
      if (!text || LOGCAT_DIVIDER.test(text) || log.isStartLine(text)) return;
      if (keeps(text)) buffer.append(text);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.on("close", (code, exitSignal) => {
      if (stopping || exitReason) return;
      exitReason = `the log process exited (${exitSignal ?? `code ${code}`}): ${stderr.trim() || "no output"}`;
    });
    child.on("error", (err) => {
      if (!stopping) exitReason = `the log process failed to start: ${err.message}`;
    });

    const stop = () => {
      stopping = true;
      child.kill("SIGTERM");
    };
    const onAbort = () => stop();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await waitForStart(child, lines, log);
    } catch (err) {
      stop();
      const output = stderr.trim();
      throw new Error(
        `Could not start the log capture on ${device.id}: ${(err as Error).message}${output ? `. ${output}` : ""}`,
        { cause: err }
      );
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }

    const api: DeviceLogCaptureApi = {
      cursor: () => buffer.cursor(),
      linesSince: (since) => buffer.linesSince(since),
      clearBefore: (cursor) => buffer.clearBefore(cursor),
      exitReason: () => exitReason,
      filter: () => filter,
    };

    const dispose = async () => {
      nextCursorByDevice.set(device.id, buffer.cursor());
      stop();
    };

    return { api, dispose, events: new TypedEventEmitter<ServiceEvents>() };
  },
};
