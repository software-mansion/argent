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

export const deviceLogCaptureBlueprint: ServiceBlueprint<DeviceLogCaptureApi, string> = {
  namespace: DEVICE_LOG_CAPTURE_NAMESPACE,

  getURN(deviceId: string) {
    return `${DEVICE_LOG_CAPTURE_NAMESPACE}:${deviceId}`;
  },

  async factory(_deps, _deviceId, options) {
    const device = options?.device as DeviceInfo;
    const filter = options?.filter as string | undefined;
    const pattern = filter === undefined ? undefined : new RegExp(filter, "i");
    const keep = (line: string) => pattern?.test(line) ?? true;
    const { command, args } = await logCommand(device);
    const child: ChildProcess = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let lines: string[] = [];
    let firstCursor = 0;
    let exitReason: string | undefined;
    let stopping = false;

    const append = (text: string) => {
      if (!keep(text)) return;
      lines.push(text);
      if (lines.length > MAX_BUFFERED_LINES) {
        const excess = lines.length - MAX_BUFFERED_LINES;
        lines = lines.slice(excess);
        firstCursor += excess;
      }
    };
    readline.createInterface({ input: child.stdout! }).on("line", append);
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.on("exit", (code, signal) => {
      if (stopping) return;
      exitReason = `the log process exited (${signal ?? `code ${code}`}): ${stderr.trim() || "no output"}`;
    });

    const api: DeviceLogCaptureApi = {
      cursor: () => firstCursor + lines.length,
      linesSince(since) {
        const start = Math.max(since, firstCursor);
        const slice = lines.slice(start - firstCursor);
        return {
          lines: slice.map((text, i) => ({ cursor: start + i, text })),
          dropped: start - since > 0 ? start - since : 0,
        };
      },
      clear() {
        firstCursor += lines.length;
        lines = [];
      },
      exitReason: () => exitReason,
      filter: () => filter,
    };

    const dispose = async () => {
      stopping = true;
      child.kill("SIGTERM");
    };

    return { api, dispose, events: new TypedEventEmitter<ServiceEvents>() };
  },
};
