import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform, type PlatformImpl } from "../../utils/cross-platform-tool";
import {
  deviceLogsCapability,
  grepPattern,
  startCapture,
  stopCapture,
  udidSchemaText,
} from "./capture";

const zodSchema = z.object({
  udid: z.string().min(1).describe(udidSchemaText),
  grep: z
    .string()
    .optional()
    .describe(
      "Case-insensitive regular expression, matched with secret values as {{secret:NAME}} placeholders. Keeps only matching lines, e.g. the app's process name. Recommended on iOS, whose system log is very busy."
    ),
});

type Params = z.infer<typeof zodSchema>;

interface Result {
  cursor: number;
}

export function createDeviceLogsStartTool(registry: Registry): ToolDefinition<Params, Result> {
  const impl: PlatformImpl<Record<string, never>, Params, Result> = {
    async handler(_services, { grep }, device) {
      if (grep !== undefined) grepPattern(grep);
      let capture = await startCapture(registry, device, grep);
      if (capture.exitReason() || capture.filter() !== grep) {
        await stopCapture(registry, device);
        capture = await startCapture(registry, device, grep);
      }
      return { cursor: capture.cursor() };
    },
  };
  return {
    id: "device-logs-start",
    description: `Start capturing the native system log of an iOS simulator (\`log stream\`), Android device (logcat), or Vega device (\`loggingctl log\`) from now on.
Use when debugging native crashes, app or OS log output, or anything outside the JS console. For React Native JS logs, use \`debugger-log-registry\`.
Returns \`{ cursor }\`: pass it as \`since\` to \`device-logs\` to read only lines logged after this point. A capture already running with the same \`grep\` keeps its lines; another \`grep\` restarts it. Stop with \`device-logs-stop\`.`,
    zodSchema,
    searchHint: "device native system log logcat os_log log stream console crash",
    longRunning: true,
    interaction: {
      startedMsg: () => "Starting the device log capture",
      completedMsg: () => "Started the device log capture",
      failedMsg: ({ failureSignal }) =>
        `Failed to start the device log capture: ${failureSignal.error_code}`,
    },
    capability: deviceLogsCapability,
    services: () => ({}),
    execute: dispatchByPlatform({
      toolId: "device-logs-start",
      capability: deviceLogsCapability,
      ios: { ...impl, requires: ["xcrun"] },
      android: { ...impl, requires: ["adb"] },
      vega: { ...impl, requires: ["vega-bridge"] },
    }),
  };
}
