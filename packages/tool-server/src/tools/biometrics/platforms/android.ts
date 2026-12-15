import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial, isAndroidTv } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import { InvalidToolInputError, UnsupportedOperationError } from "../../../utils/capability";
import type { BiometricsParams, BiometricsResult, BiometricsServices } from "../types";

const DEFAULT_FINGER = { match: 1, fail: 2 } as const;

const SETTINGS_ONLY_STEPS = {
  enroll:
    "Android enrolls a fingerprint only in Settings. Set a screen lock " +
    "(`adb shell locksettings set-pin 1111`), open the setup " +
    "(`adb shell am start -a android.settings.FINGERPRINT_ENROLL`), enter the PIN, " +
    "tap More, then I agree, " +
    "and call biometrics with action `match` each time it asks for a touch",
  unenroll:
    "Remove the fingerprint in Settings, or clear the screen lock, which also removes " +
    "every fingerprint (`adb shell locksettings clear --old 1111`)",
} as const;

function settingsOnlyError(action: "enroll" | "unenroll"): InvalidToolInputError {
  return new InvalidToolInputError(
    `\`${action}\` is not supported on Android emulators: ${SETTINGS_ONLY_STEPS[action]}.`,
    {
      error_code: FAILURE_CODES.ANDROID_BIOMETRICS_FAILED,
      failure_stage: "android_biometrics_settings_only",
    }
  );
}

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
    if (await isAndroidTv(serial)) {
      throw new UnsupportedOperationError(
        "biometrics",
        device,
        "Android TV has no fingerprint sensor"
      );
    }
    if (consolePortFromAdbSerial(serial) === null) {
      throw new UnsupportedOperationError(
        "biometrics",
        device,
        "fingerprint touches need an Android emulator console"
      );
    }
    if (action === "enroll" || action === "unenroll") {
      throw settingsOnlyError(action);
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
