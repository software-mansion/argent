import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { isTvOsSimulator } from "../../../utils/ios-devices";
import { UnsupportedOperationError } from "../../../utils/capability";
import type { BiometricsParams, BiometricsResult, BiometricsServices } from "../types";

const execFileAsync = promisify(execFile);

/** The Darwin notifications Simulator.app posts from its Features > Face ID / Touch ID menu. */
const ENROLLMENT_NOTIFICATION = "com.apple.BiometricKit.enrollmentChanged";
const MATCH_NOTIFICATIONS = {
  match: ["com.apple.BiometricKit_Sim.pearl.match", "com.apple.BiometricKit_Sim.fingerTouch.match"],
  fail: [
    "com.apple.BiometricKit_Sim.pearl.nomatch",
    "com.apple.BiometricKit_Sim.fingerTouch.nomatch",
  ],
} as const;

async function notifyutil(udid: string, argv: string[]): Promise<string> {
  const args = await simctlArgsForUdid(udid, ["spawn", udid, "notifyutil", ...argv]);
  try {
    const { stdout } = await execFileAsync("xcrun", args, { timeout: 15_000 });
    return stdout;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    throw new FailureError(
      `Failed to run notifyutil ${argv.join(" ")} on ${udid}: ${error.message.trim()}`,
      {
        error_code: FAILURE_CODES.IOS_BIOMETRICS_FAILED,
        failure_stage: "ios_biometrics_notifyutil",
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(error, "xcrun_simctl"),
      },
      { cause: error }
    );
  }
}

/** `notifyutil -g <name>` prints `<name> <state>`. */
export function parseEnrollmentState(stdout: string): boolean {
  return stdout.trim().split(/\s+/).at(-1) === "1";
}

async function readEnrolled(udid: string): Promise<boolean> {
  return parseEnrollmentState(await notifyutil(udid, ["-g", ENROLLMENT_NOTIFICATION]));
}

async function setEnrolled(udid: string, enrolled: boolean): Promise<void> {
  await notifyutil(udid, ["-s", ENROLLMENT_NOTIFICATION, enrolled ? "1" : "0"]);
  await notifyutil(udid, ["-p", ENROLLMENT_NOTIFICATION]);
}

/**
 * Both the Face ID and the Touch ID notification are posted: the simulator
 * listens only for the one its hardware has, so the other is a no-op.
 */
async function present(udid: string, outcome: "match" | "fail"): Promise<void> {
  for (const name of MATCH_NOTIFICATIONS[outcome]) await notifyutil(udid, ["-p", name]);
}

function notEnrolledError(udid: string, action: "match" | "fail"): FailureError {
  return new FailureError(
    `Nothing is enrolled on ${udid}, so \`${action}\` has no effect. ` +
      "Call biometrics with action `enroll` first. A reboot of the simulator turns enrollment off.",
    {
      error_code: FAILURE_CODES.IOS_BIOMETRICS_FAILED,
      failure_stage: "ios_biometrics_not_enrolled",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

export const iosImpl: PlatformImpl<BiometricsServices, BiometricsParams, BiometricsResult> = {
  requires: ["xcrun"],
  async handler(_services, params, device): Promise<BiometricsResult> {
    const { udid, action } = params;
    if (await isTvOsSimulator(udid)) {
      throw new UnsupportedOperationError("biometrics", device, "tvOS has no Face ID or Touch ID");
    }
    if (action === "enroll" || action === "unenroll") {
      await setEnrolled(udid, action === "enroll");
      return { action, enrolled: await readEnrolled(udid) };
    }
    if (!(await readEnrolled(udid))) throw notEnrolledError(udid, action);
    await present(udid, action);
    return { action, enrolled: true };
  },
};
