import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform, type PlatformImpl } from "../../utils/cross-platform-tool";
import { deviceLogsCapability, grepPattern, runningCapture, udidSchemaText } from "./capture";

const DEFAULT_LIMIT = 200;

const zodSchema = z.object({
  udid: z.string().min(1).describe(udidSchemaText),
  since: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Cursor from `device-logs-start` or a previous read. Returns only lines at or after it."
    ),
  grep: z
    .string()
    .optional()
    .describe("Case-insensitive regular expression. Returns only matching lines."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(2_000)
    .optional()
    .describe(`Most recent matching lines to return. Default ${DEFAULT_LIMIT}.`),
  clear: z.boolean().optional().describe("Drop every buffered line after this read."),
});

type Params = z.infer<typeof zodSchema>;

interface Result {
  lines: string[];
  cursor: number;
  omitted?: number;
  dropped?: number;
  stopped?: string;
}

function matcher(grep: string | undefined): (line: string) => boolean {
  if (grep === undefined) return () => true;
  const pattern = grepPattern(grep);
  return (line) => pattern.test(line);
}

export function createDeviceLogsTool(registry: Registry): ToolDefinition<Params, Result> {
  const impl: PlatformImpl<Record<string, never>, Params, Result> = {
    async handler(_services, params, device) {
      const capture = await runningCapture(registry, device);
      const cursor = capture.cursor();
      const { lines, dropped } = capture.linesSince(params.since ?? 0);
      const matching = lines.map((line) => line.text).filter(matcher(params.grep));
      const limit = params.limit ?? DEFAULT_LIMIT;
      const result: Result = { lines: matching.slice(-limit), cursor };
      if (matching.length > limit) result.omitted = matching.length - limit;
      if (params.since !== undefined && dropped > 0) result.dropped = dropped;
      const exitReason = capture.exitReason();
      if (exitReason) result.stopped = exitReason;
      if (params.clear) capture.clear();
      return result;
    },
  };
  return {
    id: "device-logs",
    description: `Read native log lines captured by \`device-logs-start\`.
Use after reproducing an issue: pass the cursor from \`device-logs-start\` as \`since\` to see only what was logged since then, and \`grep\` to filter (e.g. the app's process name or "error").
Returns \`{ lines, cursor, omitted?, dropped?, stopped? }\`. Keep \`cursor\` to read only newer lines next time. The capture keeps the last 20000 lines. Fails if no capture runs on the device.`,
    zodSchema,
    readOnly: true,
    searchHint: "device native system log logcat os_log read grep since",
    interaction: {
      startedMsg: () => "Reading the device log",
      completedMsg: ({ result }) => `Read ${result.lines.length} device log lines`,
      failedMsg: ({ failureSignal }) =>
        `Failed to read the device log: ${failureSignal.error_code}`,
    },
    capability: deviceLogsCapability,
    services: () => ({}),
    execute: dispatchByPlatform({
      toolId: "device-logs",
      capability: deviceLogsCapability,
      ios: impl,
      android: impl,
    }),
  };
}
