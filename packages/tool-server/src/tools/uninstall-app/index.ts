import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { forgettingUiOrientation } from "../../utils/ios-ui-orientation";
import { uninstallAppZodSchema, type UninstallAppParams, type UninstallAppResult } from "./schema";
import { iosImpl } from "./platforms/ios";
import { iosDeviceImpl } from "./platforms/ios-device";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  android: { emulator: true, device: true, unknown: true },
};

export const uninstallAppTool: ToolDefinition<UninstallAppParams, UninstallAppResult> = {
  id: "uninstall-app",
  description: `Uninstall an app and its data from an iOS simulator, iPhone, or Android device. On iOS, its keychain items stay.
Use when a test needs the app absent (first-install flows, deep links with no app installed) or to clean up. To install a build, use \`reinstall-app\`.
Returns \`{ uninstalled }\`, \`false\` when the app was not installed. Fails if the app stays installed (a system app with no update).
On Android, a system app with an update loses only the update and goes back to its preinstalled version: returns \`{ uninstalled: false, updateRemoved: true, note }\`. When the device reports versions, the note says whether its data was deleted.`,
  zodSchema: uninstallAppZodSchema,
  destructive: true,
  searchHint: "uninstall remove delete app package bundle",
  interaction: {
    startedMsg: ({ params }) => `Uninstalling ${params.bundleId}`,
    completedMsg: ({ params, result }) =>
      result.uninstalled
        ? `Uninstalled ${params.bundleId}`
        : result.updateRemoved
          ? `Removed the update of ${params.bundleId}`
          : `${params.bundleId} was not installed`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to uninstall ${params.bundleId}: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    Record<string, never>,
    Record<string, never>,
    UninstallAppParams,
    UninstallAppResult
  >({
    toolId: "uninstall-app",
    capability,
    ios: forgettingUiOrientation(iosImpl),
    iosDevice: iosDeviceImpl,
    android: androidImpl,
  }),
};
