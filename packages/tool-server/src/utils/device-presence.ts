import { setTimeout as sleep } from "node:timers/promises";
import { FAILURE_CODES, withFailureSignal } from "@argent/registry";
import { ADB_DEVICES_TIMEOUT_MS, parseAdbDevices, runAdb } from "./adb";
import { isCloudAndroidDeviceId } from "./cloud-android/leases";
import { CLAIM_DEVICE_TOOL_ID, RELEASE_DEVICE_TOOL_ID } from "./device-claims";
import { resolveDevice } from "./device-info";
import { externalClaimForAnyId, isExternalId } from "./external-devices";
import { scanIosSimulators } from "./ios-devices";

const PRESENCE_POLL_MS = 3_000;
const ABSENT_READINGS_TO_STOP = 2;
const STOP_GRACE_MS = 2_000;
const RECHECK_AFTER_FAILURE_MS = 1_000;
const FAILURE_PROBE_LIMIT_MS = 3_000;
const LISTED_ADB_SERIAL = /^(emulator-\d+|[^:\s]+:\d+|[A-Za-z0-9._-]+)$/;
const SIMULATOR_GONE_STATES = new Set(["Shutdown", "Shutting Down"]);
const ADB_SERVER_STARTED = "daemon started successfully";

const RUNS_ON_ABSENT_DEVICE = new Set([
  "boot-device",
  "shutdown-device",
  CLAIM_DEVICE_TOOL_ID,
  RELEASE_DEVICE_TOOL_ID,
  "run-sequence",
  "stop-simulator-server",
  "audio-record-stop",
  "screen-recording-stop",
  "network-capture-stop",
  "react-profiler-stop",
  "native-profiler-stop",
  "device-logs-stop",
]);

/** The HTTP layer answers it with 409. */
export class DeviceNotConnectedError extends Error {
  constructor(readonly device: string) {
    super(
      `Device ${device} is not connected or not booted. ` +
        `Reconnect it or boot it with boot-device, or pick another device from list-devices.`
    );
    this.name = "DeviceNotConnectedError";
    withFailureSignal(this, {
      error_code: FAILURE_CODES.DEVICE_NOT_CONNECTED,
      failure_stage: "device_presence",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
}

/** The e2e tools run steps such as boot-device that take their own device down. */
function runsOnAbsentDevice(toolId: string): boolean {
  return RUNS_ON_ABSENT_DEVICE.has(toolId) || toolId.startsWith("e2e-");
}

export function presenceTarget(toolId: string, args: unknown): string | undefined {
  if (runsOnAbsentDevice(toolId) || !args || typeof args !== "object") return undefined;
  const udid = (args as Record<string, unknown>).udid;
  if (typeof udid !== "string" || udid === "" || isExternalId(udid)) return undefined;
  if (isCloudAndroidDeviceId(udid) || externalClaimForAnyId(udid)) return undefined;
  const device = resolveDevice(udid);
  const checkable =
    (device.platform === "ios" && device.kind === "simulator") ||
    (device.platform === "android" && LISTED_ADB_SERIAL.test(udid));
  return checkable ? udid : undefined;
}

/** `false` once the device is gone, `undefined` when the check cannot tell. */
async function isDevicePresent(device: string): Promise<boolean | undefined> {
  try {
    return resolveDevice(device).platform === "android"
      ? await isAndroidDevicePresent(device)
      : await isSimulatorPresent(device);
  } catch {
    return undefined;
  }
}

async function isAndroidDevicePresent(serial: string): Promise<boolean | undefined> {
  const { stdout, stderr } = await runAdb(["devices"], { timeoutMs: ADB_DEVICES_TIMEOUT_MS });
  if (`${stdout}${stderr}`.includes(ADB_SERVER_STARTED)) return undefined;
  const listed = parseAdbDevices(stdout).find((device) => device.serial === serial);
  if (!listed || listed.state === "offline") return false;
  return listed.state === "device" ? true : undefined;
}

async function isSimulatorPresent(udid: string): Promise<boolean | undefined> {
  const { simulators, timedOut } = await scanIosSimulators();
  const simulator = simulators.find((sim) => sim.udid.toUpperCase() === udid.toUpperCase());
  if (simulator) return !SIMULATOR_GONE_STATES.has(simulator.state);
  return timedOut || simulators.length === 0 ? undefined : false;
}

/**
 * Runs `work` while checking that `device` is still there. Once it is gone,
 * aborts `controller`, gives `work` a moment to stop, and rejects with
 * {@link DeviceNotConnectedError}.
 */
export async function whileDevicePresent<T>(
  device: string,
  controller: AbortController,
  work: () => Promise<T>
): Promise<T> {
  let stopWatching = (): void => {};
  const gone = new Promise<never>((_, reject) => {
    stopWatching = watchPresence(device, () => {
      const error = new DeviceNotConnectedError(device);
      reject(error);
      controller.abort(error);
    });
  });
  const running = Promise.resolve(work());
  running.catch(() => {});
  try {
    return await Promise.race([running, gone]);
  } catch (err) {
    if (err instanceof DeviceNotConnectedError) await settledOrAfter(running, STOP_GRACE_MS);
    throw err;
  } finally {
    stopWatching();
  }
}

async function settledOrAfter(running: Promise<unknown>, ms: number): Promise<void> {
  const grace = new AbortController();
  const settled = running.then(
    () => grace.abort(),
    () => grace.abort()
  );
  await Promise.race([settled, sleep(ms, undefined, { signal: grace.signal }).catch(() => {})]);
}

function watchPresence(device: string, onGone: () => void): () => void {
  let stopped = false;
  let absentReadings = 0;
  let timer: NodeJS.Timeout | undefined;

  const check = async (): Promise<void> => {
    const present = await isDevicePresent(device);
    if (stopped) return;
    absentReadings = present === false ? absentReadings + 1 : 0;
    if (absentReadings >= ABSENT_READINGS_TO_STOP) {
      stopped = true;
      onGone();
      return;
    }
    schedule();
  };
  const schedule = (): void => {
    timer = setTimeout(() => void check(), PRESENCE_POLL_MS);
    timer.unref?.();
  };

  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** `err` as {@link DeviceNotConnectedError} when the call failed because `device` is gone. */
export async function asDeviceNotConnected(
  err: unknown,
  device: string | undefined,
  signal: AbortSignal
): Promise<unknown> {
  if (device === undefined || err instanceof DeviceNotConnectedError || signal.aborted) return err;
  return (await isGoneTwice(device)) ? new DeviceNotConnectedError(device) : err;
}

async function isGoneTwice(device: string): Promise<boolean> {
  if ((await presenceWithinLimit(device)) !== false) return false;
  await sleep(RECHECK_AFTER_FAILURE_MS);
  return (await presenceWithinLimit(device)) === false;
}

async function presenceWithinLimit(device: string): Promise<boolean | undefined> {
  const limit = new AbortController();
  const unknownAfterLimit = sleep(FAILURE_PROBE_LIMIT_MS, undefined, { signal: limit.signal }).then(
    () => undefined,
    () => undefined
  );
  try {
    return await Promise.race([isDevicePresent(device), unknownAfterLimit]);
  } finally {
    limit.abort();
  }
}
