import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type FailureSignal,
} from "@argent/registry";
import { adbArgv, adbExecOutBinary, envWithoutAdbTrace, runAdb } from "./adb";
import { resolveAndroidBinary } from "./android-binary";
import { commandOnPath } from "./command-on-path";
import { formatSubprocessFailure } from "./subprocess-error";
import { resolveVegaBinary } from "./vega-cli";

const execFileAsync = promisify(execFile);

/**
 * The adb-protocol client that drives every Vega device: the SDK's Vega Virtual
 * Device (an `emulator-<port>` transport) and any Vega device reachable over adb
 * (USB, `adb connect`, or a forwarded adb server).
 *
 * `adb` from Android platform-tools comes first. A host with only the Vega SDK uses
 * the SDK's `vda`, an adb-protocol client that shares the adb server. `vda` has no
 * `exec-out` and no `emu`, so callers ask for those through {@linkcode vegaBridgeFlavor}.
 */
export interface VegaBridge {
  path: string;
  flavor: "adb" | "vda";
}

// Same TTL as the `vega` binary memo: a negative result must not stick for the life of
// the tool-server, so installing a client mid-session recovers without a restart.
const BRIDGE_TTL_MS = 60_000;
let cachedBridge: { bridge: VegaBridge | null; checkedAt: number } | undefined;

// `vega which vda` takes under a second; `list-devices` waits for it, so the bound
// stays short (see list-devices-deadline.test.ts).
export const VEGA_WHICH_VDA_TIMEOUT_MS = 5_000;

async function resolveVda(): Promise<string | null> {
  const onPath = await commandOnPath("vda");
  if (onPath) return onPath;
  const vega = await resolveVegaBinary();
  if (!vega) return null;
  try {
    // `vega which vda` prints the absolute path of the SDK's active `vda`.
    const { stdout } = await execFileAsync(vega, ["which", "vda"], {
      timeout: VEGA_WHICH_VDA_TIMEOUT_MS,
      killSignal: "SIGKILL",
      encoding: "utf-8",
      windowsHide: true,
    });
    const path = stdout
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.startsWith("/") || /^[A-Za-z]:\\/.test(l));
    return path ?? null;
  } catch {
    return null;
  }
}

export async function resolveVegaBridge(): Promise<VegaBridge | null> {
  const now = Date.now();
  if (cachedBridge && now - cachedBridge.checkedAt < BRIDGE_TTL_MS) return cachedBridge.bridge;
  const adb = await resolveAndroidBinary("adb");
  const vda = adb ? null : await resolveVda();
  const bridge: VegaBridge | null = adb
    ? { path: adb, flavor: "adb" }
    : vda
      ? { path: vda, flavor: "vda" }
      : null;
  cachedBridge = { bridge, checkedAt: now };
  return bridge;
}

/** Test-only: clear the client memo. */
export function __resetVegaBridgeCacheForTests(): void {
  cachedBridge = undefined;
}

async function resolveVegaBridgeOrThrow(): Promise<VegaBridge> {
  const bridge = await resolveVegaBridge();
  if (!bridge) {
    throw new FailureError(
      "Neither `adb` nor the Vega SDK's `vda` was found. Install Android SDK Platform Tools, " +
        "or install the Vega SDK so that `vega which vda` resolves, and retry.",
      {
        error_code: FAILURE_CODES.ANDROID_ADB_NOT_FOUND,
        failure_stage: "vega_bridge_resolve_binary",
        failure_area: "tool_server",
        error_kind: "dependency_missing",
      }
    );
  }
  return bridge;
}

export async function vegaBridgeFlavor(): Promise<VegaBridge["flavor"]> {
  return (await resolveVegaBridgeOrThrow()).flavor;
}

function describeFailure(args: string[], err: unknown): Error {
  const e = err as { signal?: string | null; killed?: boolean; name?: string };
  const signal: FailureSignal = {
    error_code: FAILURE_CODES.VEGA_DEVICE_COMMAND_FAILED,
    failure_stage: "vega_bridge_command",
    failure_area: "tool_server",
    error_kind:
      e.name === "AbortError" ? "cancelled" : e.killed || e.signal ? "timeout" : "subprocess",
    ...subprocessFailureMetadata(err, "vda"),
  };
  return new FailureError(formatSubprocessFailure("vda", args, err), signal);
}

/**
 * Run `vda`, the Vega SDK's adb-protocol client. The argv goes through `adbArgv`,
 * so the device-ownership checks of `runAdb` apply to it too. SIGKILL on timeout, as
 * `runAdb` does: a client blocked on a hung server can ignore SIGTERM.
 */
async function runVda(
  path: string,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; binary?: boolean }
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const argv = adbArgv(args);
  try {
    return await execFileAsync(path, argv, {
      timeout: options.timeoutMs ?? 30_000,
      signal: options.signal,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
      encoding: options.binary ? "buffer" : "utf-8",
      env: envWithoutAdbTrace(),
      windowsHide: true,
    });
  } catch (err) {
    throw describeFailure(argv, err);
  }
}

/**
 * Run the client with `args`. Callers that target one device pass `-s <serial>`
 * themselves. With `adb` this is `runAdb`.
 */
export async function vegaRun(
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<{ stdout: string; stderr: string }> {
  const { path, flavor } = await resolveVegaBridgeOrThrow();
  if (flavor === "adb") return runAdb(args, options);
  const { stdout, stderr } = await runVda(path, args, options);
  return { stdout: stdout.toString(), stderr: stderr.toString() };
}

/** `<client> -s <serial> shell <command>`, the command as one argv entry. */
export async function vegaShell(
  serial: string,
  command: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  return (await vegaRun(["-s", serial, "shell", command], options)).stdout;
}

/**
 * Raw stdout bytes of a device command. adb uses `exec-out`; `vda` has no `exec-out`,
 * and its `shell` with a command is not a pty, so it passes bytes through unchanged.
 */
export async function vegaShellBinary(
  serial: string,
  command: string,
  options: { timeoutMs?: number } = {}
): Promise<Buffer> {
  const { path, flavor } = await resolveVegaBridgeOrThrow();
  if (flavor === "adb") return adbExecOutBinary(serial, command, options);
  const { stdout } = await runVda(path, ["-s", serial, "shell", command], {
    ...options,
    binary: true,
  });
  return stdout as Buffer;
}

export async function vegaPush(
  serial: string,
  localPath: string,
  devicePath: string,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  await vegaRun(["-s", serial, "push", localPath, devicePath], {
    timeoutMs: options.timeoutMs ?? 180_000,
  });
}

/**
 * Forward a free host port to `devicePort` on the device and return the host port.
 * The client picks the port (`tcp:0`), so two devices never share one.
 */
export async function vegaForward(
  serial: string,
  devicePort: number,
  options: { timeoutMs?: number } = {}
): Promise<number> {
  const { stdout } = await vegaRun(
    ["-s", serial, "forward", "tcp:0", `tcp:${devicePort}`],
    options
  );
  const port = Number.parseInt(stdout.trim(), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new FailureError(`forward to device port ${devicePort} on ${serial} returned no port`, {
      error_code: FAILURE_CODES.VEGA_DEVICE_COMMAND_FAILED,
      failure_stage: "vega_bridge_forward",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });
  }
  return port;
}
