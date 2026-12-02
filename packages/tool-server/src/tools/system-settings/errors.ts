import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";

// `simctl spawn` says "device is not booted", the host-side verbs "Unable to
// lookup in current state: Shutdown". Neither tells an agent what to do.
const NOT_BOOTED = /current state:\s*shutdown|unable to lookup|device is not booted/i;

/**
 * The device cannot run any setting command (a shut-down simulator), as opposed
 * to one command being refused. A read call fails on it instead of listing
 * every setting as unsupported.
 */
export class SettingDeviceNotReadyError extends FailureError {}

export function iosSettingFailure(udid: string, detail: string, cause?: unknown): FailureError {
  const notBooted = NOT_BOOTED.test(detail);
  const hint = notBooted
    ? " The simulator must be booted first; use boot-device."
    : "";
  const timedOut = Boolean(
    cause &&
    typeof cause === "object" &&
    ((cause as { killed?: boolean }).killed || (cause as { signal?: string }).signal)
  );
  const ErrorClass = notBooted ? SettingDeviceNotReadyError : FailureError;
  return new ErrorClass(
    `A system-settings command failed on ${udid}: ${detail.trim()}${hint}`,
    {
      error_code: FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED,
      failure_stage: "ios_system_setting_simctl",
      failure_area: "tool_server",
      error_kind: timedOut ? "timeout" : "subprocess",
      ...(cause ? subprocessFailureMetadata(cause, "xcrun_simctl") : {}),
    },
    cause instanceof Error ? { cause } : undefined
  );
}

export function androidSettingFailure(
  serial: string,
  detail: string,
  cause?: unknown
): FailureError {
  return new FailureError(
    `A system-settings command failed on ${serial}: ${detail.trim()}`,
    {
      error_code: FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED,
      failure_stage: "android_system_setting_shell",
      failure_area: "tool_server",
      error_kind: "subprocess",
      ...(cause ? subprocessFailureMetadata(cause, "adb") : {}),
    },
    cause instanceof Error ? { cause } : undefined
  );
}
