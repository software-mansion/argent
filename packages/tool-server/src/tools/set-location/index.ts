import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { setLocationZodSchema, type SetLocationParams, type SetLocationResult } from "./schema";
import { iosImpl } from "./platforms/ios";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, unknown: true },
};

export const setLocationTool: ToolDefinition<SetLocationParams, SetLocationResult> = {
  id: "set-location",
  description: `Set the GPS location of an iOS simulator or Android emulator.
Use when testing location-based features (maps, geofences, nearby results, region-specific content). The app must have location permission; grant it with \`settings-permissions\`.
Returns \`{ latitude, longitude }\`. Fails on physical devices.`,
  zodSchema: setLocationZodSchema,
  searchHint: "gps location latitude longitude geo mock coordinates map",
  interaction: {
    startedMsg: ({ params }) => `Setting location to ${params.latitude}, ${params.longitude}`,
    completedMsg: ({ params }) => `Set location to ${params.latitude}, ${params.longitude}`,
    failedMsg: ({ failureSignal }) => `Failed to set location: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    Record<string, never>,
    Record<string, never>,
    SetLocationParams,
    SetLocationResult
  >({
    toolId: "set-location",
    capability,
    ios: iosImpl,
    android: androidImpl,
  }),
};
