import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import { UnsupportedOperationError } from "../../../utils/capability";
import type { BiometricsParams, BiometricsResult, BiometricsServices } from "../types";

const DEFAULT_FINGER = { match: 1, fail: 2 } as const;

export const ANDROID_ENROLL_HINT =
  "Android enrolls a fingerprint only in Settings. Set a screen lock " +
  "(`adb shell locksettings set-pin 1111`), open the setup " +
  "(`adb shell am start -a android.settings.FINGERPRINT_ENROLL`), and call biometrics " +
  "with action `match` each time it asks for a touch";

function consoleFailure(serial: string, err: unknown): FailureError {
  const error = err instanceof Error ? err : new Error(String(err));
  return new FailureError(
    `Failed to touch the fingerprint sensor on ${serial}: ${error.message.trim()}`,
    {
      error_code: FAILURE_CODES.ANDROID_BIOMETRICS_FAILED,
      failure_stage: "android_biometrics_finger_touch",
      failure_area: "tool_server",
      error_kind: "subprocess",
    },
    { cause: error }
  );
}

export const androidImpl: PlatformImpl<BiometricsServices, BiometricsParams, BiometricsResult> = {
  requires: ["adb"],
  async handler(_services, params, device): Promise<BiometricsResult> {
    const { udid: serial, action } = params;
    if (action === "enroll" || action === "unenroll") {
      throw new UnsupportedOperationError("biometrics", device, ANDROID_ENROLL_HINT);
    }
    if (consolePortFromAdbSerial(serial) === null) {
      throw new UnsupportedOperationError(
        "biometrics",
        device,
        "fingerprint touches need an Android emulator console"
      );
    }
    const fingerId = params.fingerId ?? DEFAULT_FINGER[action];
    try {
      await runEmuConsole(serial, ["finger", "touch", String(fingerId)]);
      await runEmuConsole(serial, ["finger", "remove"]);
    } catch (err) {
      throw consoleFailure(serial, err);
    }
    return { action, fingerId };
  },
};
