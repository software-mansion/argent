import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import type { SetLocationParams, SetLocationResult } from "../schema";

const execFileAsync = promisify(execFile);

export const iosImpl: PlatformImpl<Record<string, never>, SetLocationParams, SetLocationResult> = {
  requires: ["xcrun"],
  async handler(_services, { udid, latitude, longitude }) {
    const args = await simctlArgsForUdid(udid, [
      "location",
      udid,
      "set",
      `${latitude},${longitude}`,
    ]);
    try {
      await execFileAsync("xcrun", args, { timeout: 15_000, killSignal: SIMCTL_KILL_SIGNAL });
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim();
      throw new FailureError(
        `Failed to set the location of ${udid}: ${stderr || (err as Error).message}`,
        {
          error_code: FAILURE_CODES.IOS_SET_LOCATION_FAILED,
          failure_stage: "ios_set_location_simctl",
          failure_area: "tool_server",
          error_kind: "subprocess",
          ...subprocessFailureMetadata(err, "xcrun_simctl"),
        },
        { cause: err as Error }
      );
    }
    return { latitude, longitude };
  },
};
