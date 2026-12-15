import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import type { SetLocationParams, SetLocationResult } from "../schema";

export const androidImpl: PlatformImpl<
  Record<string, never>,
  SetLocationParams,
  SetLocationResult
> = {
  requires: ["adb"],
  async handler(_services, { udid, latitude, longitude }) {
    if (consolePortFromAdbSerial(udid) === null) {
      throw new FailureError(
        `Cannot set the location of ${udid}: a physical Android device has no emulator console to set its GPS. Use an emulator.`,
        {
          error_code: FAILURE_CODES.ANDROID_SET_LOCATION_FAILED,
          failure_stage: "android_set_location_not_emulator",
          failure_area: "tool_server",
          error_kind: "unsupported",
        }
      );
    }
    try {
      await runEmuConsole(udid, ["geo", "fix", String(longitude), String(latitude)]);
    } catch (err) {
      throw new FailureError(
        `Failed to set the location of ${udid}: ${(err as Error).message}`,
        {
          error_code: FAILURE_CODES.ANDROID_SET_LOCATION_FAILED,
          failure_stage: "android_set_location_geo_fix",
          failure_area: "tool_server",
          error_kind: "subprocess",
        },
        { cause: err as Error }
      );
    }
    return { latitude, longitude };
  },
};
