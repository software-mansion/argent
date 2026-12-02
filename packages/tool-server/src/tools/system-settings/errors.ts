import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";

// `simctl spawn` says "device is not booted", the host-side verbs "Unable to
// lookup in current state: Shutdown". Neither tells an agent what to do.
const NOT_BOOTED = /current state:\s*shutdown|unable to lookup|device is not booted/i;

export function iosSettingFailure(udid: string, detail: string, cause?: unknown): FailureError {
  const hint = NOT_BOOTED.test(detail)
    ? " The simulator must be booted first; use boot-device."
    : "";
  const timedOut = Boolean(
    cause &&
    typeof cause === "object" &&
    ((cause as { killed?: boolean }).killed || (cause as { signal?: string }).signal)
  );
  return new FailureError(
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
