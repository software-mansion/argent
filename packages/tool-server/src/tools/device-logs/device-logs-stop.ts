import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform, type PlatformImpl } from "../../utils/cross-platform-tool";
import { deviceLogsCapability, stopCapture, udidSchemaText } from "./capture";

const zodSchema = z.object({ udid: z.string().min(1).describe(udidSchemaText) });

type Params = z.infer<typeof zodSchema>;

interface Result {
  stopped: boolean;
}

export function createDeviceLogsStopTool(registry: Registry): ToolDefinition<Params, Result> {
  const impl: PlatformImpl<Record<string, never>, Params, Result> = {
    async handler(_services, _params, device) {
      return { stopped: await stopCapture(registry, device) };
    },
  };
  return {
    id: "device-logs-stop",
    description: `Stop the native log capture that \`device-logs-start\` started and drop its lines.
Use when done reading device logs. Read what you need with \`device-logs\` first.
Returns \`{ stopped }\`, \`false\` when no capture ran.`,
    zodSchema,
    destructive: true,
    searchHint: "stop device native log capture logcat",
    interaction: {
      startedMsg: () => "Stopping the device log capture",
      completedMsg: () => "Stopped the device log capture",
      failedMsg: ({ failureSignal }) =>
        `Failed to stop the device log capture: ${failureSignal.error_code}`,
    },
    capability: deviceLogsCapability,
    services: () => ({}),
    execute: dispatchByPlatform({
      toolId: "device-logs-stop",
      capability: deviceLogsCapability,
      ios: impl,
      android: impl,
      vega: impl,
    }),
  };
}
