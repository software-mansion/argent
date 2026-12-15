import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial, isAndroidTv } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import { InvalidToolInputError, UnsupportedOperationError } from "../../../utils/capability";
import type { TelephonyParams, TelephonyResult, TelephonyServices } from "../types";

const ASTRAL_CHARACTER = /[\u{10000}-\u{10FFFF}]/u;

/** The console reads one command per line and decodes `\n`, `\\`, `\xNN`, and `\uNNNN` in an SMS body. */
function consoleSmsText(message: string): string {
  if (ASTRAL_CHARACTER.test(message)) {
    throw new InvalidToolInputError(
      "`message` holds an emoji or another character outside the Basic Multilingual Plane, which the emulator drops from an SMS. Remove it."
    );
  }
  return message
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(
      /[\x00-\x1f\x7f]/g,
      (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`
    );
}

function consoleArgs(params: TelephonyParams): string[] {
  switch (params.action) {
    case "call":
      return ["gsm", "call", params.phoneNumber];
    case "accept":
      return ["gsm", "accept", params.phoneNumber];
    case "hangup":
      return ["gsm", "cancel", params.phoneNumber];
    case "sms":
      return ["sms", "send", params.phoneNumber, consoleSmsText(params.message ?? "")];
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
    if (await isAndroidTv(params.udid)) {
      throw new UnsupportedOperationError(
        "telephony",
        device,
        "Android TV has no dialer or messaging app to show a call or SMS"
      );
    }
    const args = consoleArgs(params);
    try {
      await runEmuConsole(params.udid, args);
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
