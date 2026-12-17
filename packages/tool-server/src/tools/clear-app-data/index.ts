import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { forgettingUiOrientation } from "../../utils/ios-ui-orientation";
import { clearAppDataZodSchema } from "./schema";
import type { ClearAppDataParams, ClearAppDataResult, ClearAppDataServices } from "./types";
import { iosImpl } from "./platforms/ios";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
};

export const clearAppDataTool: ToolDefinition<ClearAppDataParams, ClearAppDataResult> = {
  id: "clear-app-data",
  description: `Stop an app and delete its data without uninstalling it: files, preferences, caches, databases, and privacy permissions.
Use when an app must start from a clean first-launch state without an app build. Set \`resetKeychain\` on an iOS simulator to also sign out apps that keep tokens in the keychain.
Returns { bundleId, cleared, keychainReset? }. Launch the app afterwards with launch-app. Fails when the app is not installed.`,
  zodSchema: clearAppDataZodSchema,
  searchHint:
    "clear app data reset state storage cache preferences keychain fresh install pm clear",
  destructive: true,
  interaction: {
    startedMsg: ({ params }) => `Clearing data of ${params.bundleId}`,
    completedMsg: ({ params }) => `Cleared data of ${params.bundleId}`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to clear data of ${params.bundleId}: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    ClearAppDataServices,
    ClearAppDataServices,
    ClearAppDataParams,
    ClearAppDataResult
  >({
    toolId: "clear-app-data",
    capability,
    ios: forgettingUiOrientation(iosImpl),
    android: androidImpl,
  }),
};
