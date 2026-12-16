import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { biometricsZodSchema } from "./schema";
import type { BiometricsParams, BiometricsResult, BiometricsServices } from "./types";
import { iosImpl } from "./platforms/ios";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, unknown: true },
};

export const biometricsTool: ToolDefinition<BiometricsParams, BiometricsResult> = {
  id: "biometrics",
  description: `Simulate Face ID, Touch ID, or a fingerprint on an iOS simulator or Android emulator.
Use when testing biometric sign-in: \`enroll\` first on iOS (again after a reboot), trigger the app's prompt, then \`match\` or \`fail\`.
Returns { action, enrolled } on iOS and { action, fingerId } on Android. Android enrollment goes through Settings: \`enroll\` and \`unenroll\` fail with the steps. Fails on physical devices and TVs.`,
  zodSchema: biometricsZodSchema,
  searchHint: "biometrics face id touch id fingerprint enroll match fail authentication sign in",
  interaction: {
    startedMsg: ({ params }) => `Biometrics: ${params.action}`,
    completedMsg: ({ params }) => `Biometrics: ${params.action} done`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed biometrics ${params.action}: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    BiometricsServices,
    BiometricsServices,
    BiometricsParams,
    BiometricsResult
  >({
    toolId: "biometrics",
    capability,
    ios: iosImpl,
    android: androidImpl,
  }),
};
