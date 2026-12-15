import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import { UnsupportedOperationError } from "../../../utils/capability";
import type { TelephonyParams, TelephonyResult, TelephonyServices } from "../types";

export function consoleArgs(params: TelephonyParams): string[] {
  switch (params.action) {
    case "call":
      return ["gsm", "call", params.phoneNumber];
    case "accept":
      return ["gsm", "accept", params.phoneNumber];
    case "hangup":
      return ["gsm", "cancel", params.phoneNumber];
    case "sms":
      return ["sms", "send", params.phoneNumber, params.message ?? ""];
  }
}

export const androidImpl: PlatformImpl<TelephonyServices, TelephonyParams, TelephonyResult> = {
  requires: ["adb"],
  async handler(_services, params, device): Promise<TelephonyResult> {
    if (consolePortFromAdbSerial(params.udid) === null) {
      throw new UnsupportedOperationError(
        "telephony",
        device,
        "calls and SMS go through the emulator console, which a physical device lacks"
      );
    }
    try {
      await runEmuConsole(params.udid, consoleArgs(params));
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      throw new FailureError(
        `Failed to ${params.action} ${params.phoneNumber} on ${params.udid}: ${error.message.trim()}`,
        {
          error_code: FAILURE_CODES.ANDROID_TELEPHONY_FAILED,
          failure_stage: `android_telephony_${params.action}`,
          failure_area: "tool_server",
          error_kind: "subprocess",
        },
        { cause: error }
      );
    }
    return { action: params.action, phoneNumber: params.phoneNumber };
  },
};
