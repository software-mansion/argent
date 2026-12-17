import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { UnsupportedOperationError } from "../../utils/capability";
import { telephonyZodSchema } from "./schema";
import type { TelephonyParams, TelephonyResult, TelephonyServices } from "./types";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, unknown: true },
};

export const telephonyTool: ToolDefinition<TelephonyParams, TelephonyResult> = {
  id: "telephony",
  description: `Simulate an incoming phone call or SMS on an Android emulator.
Use when testing how an app handles an interruption by a call, or reads a verification code from an SMS. Ring with \`call\`, then \`accept\` or \`hangup\` with the same number.
Returns { action, phoneNumber }. \`hangup\` succeeds even when no call from that number exists. Fails on iOS simulators, which have no phone, on physical devices, and on Android TV.`,
  zodSchema: telephonyZodSchema,
  hideFromMcp: true,
  searchHint:
    "telephony phone call incoming sms text message otp verification code gsm interruption",
  interaction: {
    startedMsg: ({ params }) => `Telephony: ${params.action} ${params.phoneNumber}`,
    completedMsg: ({ params }) => `Telephony: ${params.action} ${params.phoneNumber} done`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed telephony ${params.action}: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    TelephonyServices,
    TelephonyServices,
    TelephonyParams,
    TelephonyResult
  >({
    toolId: "telephony",
    capability,
    ios: {
      handler: async (_services, _params, device) => {
        throw new UnsupportedOperationError(
          "telephony",
          device,
          "the iOS simulator has no cellular phone, so it cannot receive calls or SMS"
        );
      },
    },
    android: androidImpl,
  }),
};
