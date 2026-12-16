import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { adbShell } from "../../utils/adb";
import { findIosSimulator } from "../../utils/ios-devices";
import { xcodeFirstLaunchPending } from "../../utils/xcode-first-launch";
import type { DescribeTreeData } from "./contract";

const execFileAsync = promisify(execFile);

// `simctl bootstatus` answers at once on a booted simulator and waits while it boots.
const BOOTSTATUS_WAIT_MS = 5_000;

export function screenNotReadyError(stage: string): FailureError {
  return new FailureError(
    "The screen cannot be read yet: the device is still starting and its accessibility tree is " +
      "empty. Call describe again in a moment.",
    {
      error_code: FAILURE_CODES.DESCRIBE_SCREEN_NOT_READY,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "timeout",
    }
  );
}

export function deviceNotBootedError(udid: string, stage: string): FailureError {
  return new FailureError(
    `Device ${udid} is not connected or not booted. Reconnect it or boot it with boot-device, ` +
      "or pick another device from list-devices.",
    {
      error_code: FAILURE_CODES.DEVICE_NOT_CONNECTED,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

// apksim never sets sys.boot_completed.
async function androidBootCompleted(serial: string): Promise<boolean | undefined> {
  try {
    const out = await adbShell(serial, "getprop sys.boot_completed; getprop ro.droidsim", {
      timeoutMs: 5_000,
    });
    const [booted, apksim] = out.split("\n").map((line) => line.trim());
    return apksim === "1" ? undefined : booted === "1";
  } catch {
    return undefined;
  }
}

async function simulatorBootFinished(udid: string): Promise<boolean | undefined> {
  if (xcodeFirstLaunchPending("simctl")) return undefined;
  try {
    await execFileAsync("xcrun", ["simctl", "bootstatus", udid], { timeout: BOOTSTATUS_WAIT_MS });
    return true;
  } catch (err) {
    return (err as { killed?: boolean }).killed ? false : undefined;
  }
}

/**
 * An empty tree read while the device was still booting is no answer. The
 * boot state is sampled as the read starts: a read can outlast the boot.
 */
export async function readableOnAndroid(
  serial: string,
  read: () => Promise<DescribeTreeData>
): Promise<DescribeTreeData> {
  const booted = androidBootCompleted(serial);
  const data = await read();
  if (data.tree.children.length === 0 && (await booted) === false) {
    throw screenNotReadyError("describe_android_booting");
  }
  return data;
}

/** As {@link readableOnAndroid}, and an empty tree of a shut-down simulator fails too. */
export async function readableOnIosSimulator(
  udid: string,
  read: () => Promise<DescribeTreeData>
): Promise<DescribeTreeData> {
  const booted = simulatorBootFinished(udid);
  const data = await read();
  if (data.tree.children.length > 0) return data;
  const state = (await findIosSimulator(udid).catch(() => undefined))?.state;
  if (state === "Shutdown" || state === "Shutting Down") {
    throw deviceNotBootedError(udid, "describe_ios_not_booted");
  }
  if ((await booted) === false) throw screenNotReadyError("describe_ios_booting");
  return data;
}
