import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { zodSchema, type SystemSettingsParams } from "./schema";
import type { SystemSettingsResult, SystemSettingsServices } from "./types";
import { iosImpl } from "./platforms/ios";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  // `simctl ui` and `simctl spawn defaults` reach only a simulator. tvOS
  // simulators share `ios` / `simulator`, so the handler refuses them.
  apple: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
};

function changedKeys(params: SystemSettingsParams): string {
  return Object.keys(params.settings ?? {}).join(", ");
}

export const systemSettingsTool: ToolDefinition<SystemSettingsParams, SystemSettingsResult> = {
  id: "system-settings",
  description: `Read or change device-wide settings like dark mode or text size on a booted local iOS simulator or an Android emulator or device. TV targets are unsupported. Use settings-permissions for app permissions and network-conditions to simulate a slow or offline network.

A read returns \`current\` values and \`unsupported\` settings with reasons. A change returns the verified \`value\`, \`previous\` value, and \`applies\` for each requested setting. If \`applies\` is "relaunch", restart the app before checking.

Changes persist. To undo, pass a nonempty \`restore\` map as \`settings\`. Check \`notes\` for side effects and values the tool cannot restore. Unsupported requests fail before writing, including turning Wi-Fi off or airplane mode on over wireless adb. If a write fails partway through, use any undo arguments in the error.`,
  zodSchema,
  searchHint:
    "system settings dark mode appearance text size font scale accessibility reduce motion bold text contrast language locale region 24-hour clock wifi airplane mode mobile data location do not disturb",
  destructive: true,
  interaction: {
    startedMsg: ({ params }) =>
      params.settings ? `Changing ${changedKeys(params)}` : "Reading system settings",
    completedMsg: ({ params }) =>
      params.settings ? `Changed ${changedKeys(params)}` : "Read system settings",
    failedMsg: ({ params, failureSignal }) =>
      params.settings
        ? `Failed to change ${changedKeys(params)}: ${failureSignal.error_code}`
        : `Failed to read system settings: ${failureSignal.error_code}`,
  },
  // Radios settle for seconds each, so a call with several can outlast the MCP
  // adapter's per-attempt timeout, which would send the writes again and
  // record the new values as `previous`.
  longRunning: true,
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    SystemSettingsServices,
    SystemSettingsServices,
    SystemSettingsParams,
    SystemSettingsResult
  >({
    toolId: "system-settings",
    capability,
    ios: iosImpl,
    android: androidImpl,
  }),
};
