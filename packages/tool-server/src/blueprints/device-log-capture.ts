import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import {
  TypedEventEmitter,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { adbArgv } from "../utils/adb";
import { resolveAndroidBinary } from "../utils/android-binary";
import { simctlArgsForUdid } from "../utils/ios-device-sets";

export const DEVICE_LOG_CAPTURE_NAMESPACE = "DeviceLogCapture";

export const MAX_BUFFERED_LINES = 20_000;

const START_TIMEOUT_MS = 10_000;

/** logcat prints `--------- beginning of main` (or another buffer) between lines. */
const LOGCAT_DIVIDER = /^-{9} /;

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

export interface LogLine {
  cursor: number;
  text: string;
}

export interface DeviceLogCaptureApi {
  cursor(): number;
  linesSince(since: number): { lines: LogLine[]; dropped: number };
  clear(): void;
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
    const excess = this.lines.length - this.capacity;
    this.lines.splice(0, excess);
    this.firstCursor += excess;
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

  clear(): void {
    this.firstCursor += this.lines.length;
    this.lines = [];
  }
}

async function logCommand(device: DeviceInfo): Promise<{ command: string; args: string[] }> {
  if (device.platform === "android") {
    const adb = await resolveAndroidBinary("adb");
    if (!adb) throw new Error("`adb` not found on PATH or under `$ANDROID_HOME/platform-tools`.");
    return {
      command: adb,
      args: adbArgv(["-s", device.id, "logcat", "-v", "threadtime", "-T", "1"]),
    };
  }
  const args = await simctlArgsForUdid(device.id, [
    "spawn",
    device.id,
    "log",
    "stream",
    "--style",
    "compact",
  ]);
  return { command: "xcrun", args };
}

function waitForStart(
  child: ChildProcess,
  firstLine: Promise<void>,
  signal: AbortSignal | undefined
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the log process printed nothing within ${START_TIMEOUT_MS} ms`)),
      START_TIMEOUT_MS
    );
    const settle = (done: () => void) => {
      clearTimeout(timer);
      done();
    };
    void firstLine.then(() => settle(resolve));
    child.once("exit", (code, exitSignal) =>
      settle(() => reject(new Error(`the log process exited (${exitSignal ?? `code ${code}`})`)))
    );
    child.once("error", (err) =>
      settle(() => reject(new Error(`the log process failed to start: ${err.message}`)))
    );
    signal?.addEventListener("abort", () => settle(() => reject(new Error("aborted"))), {
      once: true,
    });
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
    const { command, args } = await logCommand(device);
    const child: ChildProcess = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const buffer = new LogBuffer(nextCursorByDevice.get(device.id) ?? 0);
    let exitReason: string | undefined;
    let stopping = false;
    let stderr = "";
    let started = false;
    let markStarted = () => {};
    const firstLine = new Promise<void>((resolve) => (markStarted = resolve));

    readline.createInterface({ input: child.stdout! }).on("line", (raw: string) => {
      const text = raw.replace(/\r$/, "");
      if (LOGCAT_DIVIDER.test(text)) return;
      if (!started) {
        started = true;
        markStarted();
        return;
      }
      if (pattern?.test(text) ?? true) buffer.append(text);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.on("exit", (code, exitSignal) => {
      if (stopping) return;
      exitReason = `the log process exited (${exitSignal ?? `code ${code}`}): ${stderr.trim() || "no output"}`;
    });
    child.on("error", (err) => {
      if (!stopping) exitReason = `the log process failed to start: ${err.message}`;
    });

    const stop = () => {
      stopping = true;
      child.kill("SIGTERM");
    };

    try {
      await waitForStart(child, firstLine, signal);
    } catch (err) {
      stop();
      const output = stderr.trim();
      throw new Error(
        `Could not start the log capture on ${device.id}: ${(err as Error).message}${output ? `. ${output}` : ""}`
      );
    }

    const api: DeviceLogCaptureApi = {
      cursor: () => buffer.cursor(),
      linesSince: (since) => buffer.linesSince(since),
      clear: () => buffer.clear(),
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
