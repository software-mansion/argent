import { FAILURE_CODES, FailureError } from "@argent/registry";
import { adbShell } from "../../utils/adb";
import { lookUpIosSimulator } from "../../utils/ios-devices";
import { simctlArgsForUdid } from "../../utils/ios-device-sets";
import { execSimctl, SimctlTimeoutError } from "../../utils/simctl-exec";
import type { DescribeTreeData } from "./contract";

// `simctl bootstatus` answers at once on a booted simulator and waits while it boots.
const BOOTSTATUS_WAIT_MS = 3_000;

function screenNotReadyError(stage: string): FailureError {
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

function deviceNotBootedError(udid: string, stage: string): FailureError {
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
async function androidStillBooting(serial: string): Promise<boolean> {
  try {
    const out = await adbShell(serial, "getprop sys.boot_completed; getprop ro.droidsim", {
      timeoutMs: 5_000,
    });
    const [booted, apksim] = out.split("\n").map((line) => line.trim());
    return apksim !== "1" && booted !== "1";
  } catch {
    return false;
  }
}

/**
 * True while the simulator boots. A boot that finishes during the wait counts
 * too: the tree was read before it finished.
 */
async function simulatorStillBooting(udid: string): Promise<boolean> {
  try {
    const args = await simctlArgsForUdid(udid, ["bootstatus", udid]);
    const out = await execSimctl(args, { timeoutMs: BOOTSTATUS_WAIT_MS });
    return !out.includes("already booted");
  } catch (err) {
    return err instanceof SimctlTimeoutError;
  }
}

/** An empty tree read while the device was still booting is no answer. */
export async function readableOnAndroid(
  serial: string,
  read: () => Promise<DescribeTreeData>
): Promise<DescribeTreeData> {
  const data = await read();
  if (data.tree.children.length === 0 && (await androidStillBooting(serial))) {
    throw screenNotReadyError("describe_android_booting");
  }
  return data;
}

/** As {@link readableOnAndroid}, and an empty tree of a missing or shut-down simulator fails too. */
export async function readableOnIosSimulator(
  udid: string,
  read: () => Promise<DescribeTreeData>
): Promise<DescribeTreeData> {
  const data = await read();
  if (data.tree.children.length > 0) return data;
  const lookup = await lookUpIosSimulator(udid).catch(() => undefined);
  if (!lookup || (!lookup.found && lookup.timedOut)) return data;
  const state = lookup.found?.state;
  if (state === undefined || state === "Shutdown" || state === "Shutting Down") {
    throw deviceNotBootedError(udid, "describe_ios_not_booted");
  }
  if (state === "Booting" || (await simulatorStillBooting(udid))) {
    throw screenNotReadyError("describe_ios_booting");
  }
  return data;
}
