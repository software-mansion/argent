import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform, type PlatformImpl } from "../../utils/cross-platform-tool";
import {
  redactLogLine,
  redactMultilineSecrets,
  type LogLine,
} from "../../blueprints/device-log-capture";
import { appRedactorOf, appSecrets } from "../../utils/app-secrets";
import { deviceLogsCapability, grepPattern, runningCapture, udidSchemaText } from "./capture";

const DEFAULT_LIMIT = 200;
const MAX_RESPONSE_CHARS = 50_000;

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
    .describe(
      `Most matching lines to return. Default ${DEFAULT_LIMIT}. With \`since\`, the oldest come first; without it, the newest.`
    ),
  clear: z.boolean().optional().describe("Drop the buffered lines up to the returned `cursor`."),
});

type Params = z.infer<typeof zodSchema>;

interface Result {
  lines: string[];
  cursor: number;
  omitted?: number;
  dropped?: number;
  stopped?: string;
}

function matcher(grep: string | undefined): (line: LogLine) => boolean {
  if (grep === undefined) return () => true;
  const pattern = grepPattern(grep);
  return (line) => pattern.test(line.text);
}

type Show = (line: LogLine) => LogLine;

function takeWithinBudget(lines: LogLine[], limit: number, show: Show): LogLine[] {
  const taken: LogLine[] = [];
  let chars = 0;
  for (const line of lines) {
    if (taken.length === limit) break;
    const shown = show(line);
    chars += shown.text.length;
    if (taken.length > 0 && chars > MAX_RESPONSE_CHARS) break;
    taken.push(shown);
  }
  return taken;
}

function page(
  matching: LogLine[],
  since: number | undefined,
  limit: number,
  end: number,
  show: Show
) {
  if (since === undefined) {
    const newest = takeWithinBudget([...matching].reverse(), limit, show).reverse();
    return { lines: newest, cursor: end };
  }
  const oldest = takeWithinBudget(matching, limit, show);
  const more = oldest.length < matching.length;
  return { lines: oldest, cursor: more ? oldest.at(-1)!.cursor + 1 : end };
}

export function createDeviceLogsTool(registry: Registry): ToolDefinition<Params, Result> {
  const impl: PlatformImpl<Record<string, never>, Params, Result> = {
    async handler(_services, params, device, options) {
      const capture = await runningCapture(registry, device);
      const end = capture.cursor();
      const { lines, dropped } = capture.linesSince(params.since ?? 0);
      const secrets = appSecrets(options);
      const redact = appRedactorOf(secrets);
      const texts = lines.map((line) => line.text);
      const multilineRedacted = redactMultilineSecrets(secrets, texts);
      const sourceLines = multilineRedacted
        ? lines.map((line, i) => ({ ...line, text: texts[i]! }))
        : lines;
      const redacted = (line: LogLine) => ({ ...line, text: redactLogLine(redact, line.text) });
      let matching = sourceLines;
      let show = redacted;
      if (params.grep !== undefined) {
        matching = sourceLines.map(redacted).filter(matcher(params.grep));
        show = (line) => line;
      }
      const limit = params.limit ?? DEFAULT_LIMIT;
      const { lines: taken, cursor } = page(matching, params.since, limit, end, show);
      const result: Result = { lines: taken.map((line) => line.text), cursor };
      if (taken.length < matching.length) result.omitted = matching.length - taken.length;
      if (params.since !== undefined && dropped > 0) result.dropped = dropped;
      const exitReason = capture.exitReason();
      if (exitReason) result.stopped = exitReason;
      if (params.clear) capture.clearBefore(cursor);
      return result;
    },
  };
  return {
    id: "device-logs",
    description: `Read native log lines captured by \`device-logs-start\`.
Use when you have reproduced an issue: pass the cursor from \`device-logs-start\` as \`since\` to see only what was logged since then, and \`grep\` to filter (e.g. the app's process name or "error").
Returns \`{ lines, cursor, omitted?, dropped?, stopped? }\`. Pass \`cursor\` as \`since\` next time. With \`since\`, lines come oldest first and \`omitted\` lines come in the next read; without it, the newest lines. Secret values exposed to Argent show as {{secret:NAME}} placeholders, and \`grep\` matches the placeholder. At most about 50000 characters per read. The capture keeps the last 20000 lines. Fails if no capture runs on the device.`,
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
      vega: impl,
    }),
  };
}
