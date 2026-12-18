import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial, isAndroidTv } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import { InvalidToolInputError, UnsupportedOperationError } from "../../../utils/capability";
import type { TelephonyParams, TelephonyResult, TelephonyServices } from "../types";

/** Characters past U+FFFF (most emoji) and lone surrogates, which the emulator drops from an SMS. */
const DROPPED_CHARACTER = /[\u{10000}-\u{10FFFF}\uD800-\uDFFF]/u;

/** The console reads at most 4096 bytes per line and runs the rest as a new command. */
const MAX_SMS_TEXT_BYTES = 4000;

/** The console reads one command per line and decodes `\n`, `\\`, `\xNN`, and `\uNNNN` in an SMS body. */
function consoleSmsText(message: string): string {
  if (DROPPED_CHARACTER.test(message)) {
    throw new InvalidToolInputError(
      "`message` holds a character the emulator drops from an SMS (most emoji such as 😀, or any character above U+FFFF). Remove it."
    );
  }
  const text = escapeForConsole(message);
  if (Buffer.byteLength(text) > MAX_SMS_TEXT_BYTES) {
    throw new InvalidToolInputError(
      `\`message\` is too long for the emulator console. Keep it under about ${MAX_SMS_TEXT_BYTES} bytes.`
    );
  }
  return text;
}

function escapeControlCharacter(char: string): string {
  const code = char.charCodeAt(0);
  if (code >= 0x20 && code !== 0x7f) return char;
  return `\\x${code.toString(16).padStart(2, "0")}`;
}

function escapeForConsole(message: string): string {
  const text = message.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n");
  return Array.from(text, escapeControlCharacter).join("");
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
    const args = consoleArgs(params);
    if (await isAndroidTv(params.udid)) {
      throw new UnsupportedOperationError(
        "telephony",
        device,
        "Android TV has no dialer or messaging app to show a call or SMS"
      );
    }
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
