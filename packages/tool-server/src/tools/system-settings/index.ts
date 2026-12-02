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
  description: `Read or change device-wide settings (dark mode, text size, accessibility, language, clock, Android radios) on an iOS simulator or Android device without the Settings app.
Use when a test needs a known device state. For one app's permissions use settings-permissions; for slow or offline network use network-conditions.
Pass settings to change them, or omit it to read every supported setting. Each change is read back before the call succeeds.
Returns { settings: { <name>: { value, previous, applies } }, restore, notes? }, or { current, unsupported } for a read. applies "relaunch": restart-app before checking. Nothing is undone automatically: call again with restore (in an e2e test, add that step to shutdown:). Fails before any write if a setting is unsupported on the device.`,
  zodSchema,
  searchHint:
    "system settings dark mode appearance text size font scale accessibility reduce motion bold text contrast language locale region 24-hour clock wifi airplane mode mobile data location do not disturb",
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
