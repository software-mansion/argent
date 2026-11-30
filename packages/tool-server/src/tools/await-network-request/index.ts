import { z } from "zod";
import {
  FAILURE_CODES,
  FailureError,
  type Registry,
  type ToolContext,
  type ToolDefinition,
} from "@argent/registry";
import { resolveDevice, parseMacosAppBundleId } from "../../utils/device-info";
import { assertSupported } from "../../utils/capability";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";
import { SECRET_PLACEHOLDER_MARKER } from "../../utils/secrets";
import { settleWithin, sleepOrAbort } from "../../utils/timing";
import {
  AWAIT_NETWORK_REQUEST_TOOL_ID,
  darkTailToleranceMs,
  type UnmetWaitCause,
} from "../../utils/wait-result";
import { CAPTURE_CAPABILITY } from "../network/network-capture";
import { networkRedactorOf, networkSecrets } from "../network/network-secrets";
import { assertMacosAppBundle } from "../native-devtools/macos-view-hierarchy";
import { markedLayers, type LayerRead, type MarkedLayer } from "./layers";
import {
  STATUS_CLASSES,
  describeCriteria,
  describeRecord,
  firstMatch,
  nearMisses,
  type NearMiss,
  type RequestCriteria,
  type WaitLayer,
  type WaitRecord,
} from "./match";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 400;
/** A read of the JS layer waits on the app's JS thread; it gets at least this long per poll. */
const MIN_JS_READ_MS = 1_000;
const zodSchema = z
  .object({
    udid: z.string().min(1).describe("Device ID used in `network-capture-start`."),
    bundleId: z
      .string()
      .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
      .describe(
        "`bundleId` used in `network-capture-start` (Chromium: placeholder like `argent.capture`)."
      ),
    url: z.string().min(1).describe("URL text/regex to match (no `{{secret:...}}` placeholders)."),
    urlMatch: z
      .enum(["contains", "equals", "matches"])
      .optional()
      .describe(
        "`contains` (default) / `equals` (case-insensitive) or `matches` (case-sensitive JS regex)."
      ),
    method: z.string().min(1).optional().describe("HTTP method (case-insensitive)."),
    status: z
      .union([
        z.enum(STATUS_CLASSES as [string, ...string[]]),
        z.coerce.number().int().min(100).max(599),
      ])
      .optional()
      .describe('Exact HTTP status or class (e.g. "2xx").'),
    outcome: z
      .enum(["complete", "failed", "any", "sent"])
      .optional()
      .describe(
        "`complete` (default, incl. HTTP errors), `failed` (network error), `any` (either), or `sent` (any state, open too; default with `absent`)."
      ),
    absent: z
      .boolean()
      .optional()
      .describe(
        "true: pass only if no matching request is captured since the capture start, watched for `timeoutMs`; fails at the first one, and is `unreadable` when a capture layer may have missed requests."
      ),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(120_000)
      .optional()
      .describe(`Timeout in ms (default ${DEFAULT_TIMEOUT_MS}).`),
    pollIntervalMs: z
      .number()
      .int()
      .min(50)
      .max(5000)
      .optional()
      .describe(`Poll interval in ms (default ${DEFAULT_POLL_INTERVAL_MS}).`),
  })
  .strict()
  .superRefine((params, ctx) => {
    if (params.url.includes(SECRET_PLACEHOLDER_MARKER)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message:
          "url takes no {{secret:...}} placeholder: a matcher never resolves secrets. Match on another part of the URL.",
      });
    }
    if (params.urlMatch === "matches") {
      try {
        new RegExp(params.url);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["url"],
          message: `url is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  });

type Params = z.infer<typeof zodSchema>;

interface LayerSummary {
  layer: WaitLayer;
  armed: boolean;
  /** Read in this call at least once. */
  readable: boolean;
  stopped?: true;
  /** The requests since the start that the last read of the layer saw. */
  requests: number;
  note?: string;
}

interface WaitResult {
  success: boolean;
  elapsed: number;
  /**
   * The first request since the start that meets every criterion. With
   * `absent`, the request that broke the absence.
   */
  match?: WaitRecord;
  note?: string;
  /** Why a wait that did not hold came back success: false; only `unmet` is a verdict. */
  cause?: UnmetWaitCause;
  /** The closest requests since the start, on a wait that did not hold. */
  nearMisses?: NearMiss[];
  /** Each layer the start marked, on a wait that did not hold, and on an absence that held. */
  layers?: LayerSummary[];
}

const CANCELLED_NOTE = "the wait was cancelled before a request matched";

function criteriaOf(params: Params): RequestCriteria {
  return {
    url: params.url,
    urlMatch: params.urlMatch ?? "contains",
    ...(params.method !== undefined ? { method: params.method } : {}),
    ...(params.status !== undefined ? { status: params.status as RequestCriteria["status"] } : {}),
    outcome: params.outcome ?? (params.absent ? "sent" : "complete"),
  };
}

function notStartedError(params: Params): FailureError {
  return new FailureError(
    `Network capture is not started for ${params.bundleId} on ${params.udid}, so no request can be waited for. ` +
      `Call network-capture-start for ${params.bundleId}, repeat the action that sends the request, then call await-network-request. ` +
      "stop-all-simulator-servers, a stop of the device's services and a tool-server restart also end a capture.",
    {
      error_code: FAILURE_CODES.NETWORK_CAPTURE_NOT_STARTED,
      failure_stage: "await_network_request_marks",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

function isOpen(record: WaitRecord): boolean {
  return record.state === "pending" || record.state === "headers";
}

/** A read and when it settled. */
/** A read, with when it was sent (`from`) and answered (`at`). */
type TimedRead = LayerRead & { from: number; at: number };

export function createAwaitNetworkRequestTool(
  registry: Registry
): ToolDefinition<Params, WaitResult> {
  return {
    // A literal, so scripts/extract-tools.mjs finds the description it scores.
    id: "await-network-request",
    description: `Check for a matching HTTP request in the latest \`network-capture-start\` window (unsupported on physical iPhones and Vega; Chromium matches post-redirect URL/method).
Use when asserting or synchronizing on an API call after triggering a UI action, or, with \`absent: true\`, when asserting that no such call is sent.
Returns \`{ success, elapsed, match?, cause?, nearMisses?, layers? }\` (pass \`match.id\` to \`view-network-request-details\`). Fails with \`NETWORK_CAPTURE_NOT_STARTED\` if capture was not started; \`success: false\` fails e2e steps and stops \`run-sequence\`.`,
    zodSchema,
    searchHint:
      "wait await network request http api call fetch xhr response status url match after capture start e2e assert",
    readOnly: true,
    longRunning: true,
    capability: CAPTURE_CAPABILITY,
    interaction: {
      startedMsg: ({ params }) =>
        params.absent
          ? `Checking that no request to ${params.url} is sent`
          : `Waiting for a request to ${params.url}`,
      completedMsg: ({ params, result }) => {
        const sent = (match: WaitRecord) =>
          `${match.method} ${match.url}${match.status !== undefined ? ` ${match.status}` : ""}`;
        if (params.absent) {
          if (result.success) return `No request to ${params.url} was sent`;
          return result.match
            ? `A request that must not be sent was: ${sent(result.match)}`
            : `Could not check that no request to ${params.url} is sent (${result.cause ?? "unmet"})`;
        }
        return result.success && result.match
          ? `Request matched: ${sent(result.match)}`
          : `No request to ${params.url} matched (${result.cause ?? "unmet"})`;
      },
      failedMsg: ({ failureSignal }) =>
        `Failed while waiting for a network request: ${failureSignal.error_code}`,
    },
    // Each layer looks its service up itself, so the wait creates no native service.
    services: () => ({}),
    async execute(_services, params, ctx?: ToolContext) {
      const signal = ctx?.signal;
      const device = resolveDevice(params.udid);
      // Only the HTTP gate checks the capability, and an e2e `tool:` step does not pass it.
      assertSupported(AWAIT_NETWORK_REQUEST_TOOL_ID, CAPTURE_CAPABILITY, device);
      // A Mac app id names one app, whose layers the wait reads whatever bundleId says.
      if (device.platform === "macos") {
        assertMacosAppBundle(parseMacosAppBundleId(device.id) ?? device.id, params.bundleId);
      }
      const layers = await markedLayers(registry, device, params.bundleId);
      if (layers.length === 0) throw notStartedError(params);

      const criteria = criteriaOf(params);
      /**
       * The records are matched as read, and what the result shows of them is
       * redacted: the app text of a record (method, URL, error) and the layer
       * notes, which can quote an agent or the app. The ids and counts are
       * argent's own and stay, and so does the agent's own pattern in the note.
       */
      const atStart = networkSecrets(ctx);
      let redact: (text: string) => string = networkRedactorOf(atStart);
      /**
       * The secrets are read again when the result is built, since a value can
       * be typed while the wait polls. The values read at the start stay, in
       * case one leaves the sources meanwhile. One redactor takes both, so a
       * new value that holds an old one, such as a URL on a secret host, is
       * still found whole.
       */
      const readSecretsAgain = () => {
        redact = networkRedactorOf([...networkSecrets(ctx), ...atStart]);
      };
      const shown = <T extends WaitRecord>(record: T): T => ({
        ...record,
        method: redact(record.method),
        url: redact(record.url),
        ...(record.errorText !== undefined ? { errorText: redact(record.errorText) } : {}),
      });
      const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
      const start = Date.now();
      const deadline = start + timeoutMs;
      const elapsed = () => Date.now() - start;

      const native = layers.filter((layer) => layer.layer !== "js");
      const js = layers.find((layer) => layer.layer === "js");
      /** The latest read of each layer in this call, readable or not. */
      const latest = new Map<WaitLayer, TimedRead>();
      /** The latest read of each layer that reached its records. */
      const latestReadable = new Map<WaitLayer, TimedRead>();
      /** When an armed native layer, and the armed JS layer, was last read. */
      let lastArmedNativeAt: number | undefined;
      let lastArmedJsAt: number | undefined;
      /** A JS read gets this long, and comes at most this long plus a poll after the last. */
      const jsBound = Math.max(pollIntervalMs, MIN_JS_READ_MS);
      /** Every note a read gave in this call, by layer: a later read may not repeat one. */
      const notesSeen = new Map<WaitLayer, Set<string>>();
      /**
       * Why a layer cannot vouch for an absence: the first read in this call
       * that missed requests, or that reached the layer while it did not record.
       */
      const blind = new Map<WaitLayer, string>();
      const keep = (read: TimedRead): void => {
        latest.set(read.layer, read);
        if (read.note) {
          const seen = notesSeen.get(read.layer) ?? new Set<string>();
          notesSeen.set(read.layer, seen.add(read.note));
        }
        if (!blind.has(read.layer)) {
          if (read.gap) blind.set(read.layer, read.note ?? "it missed requests");
          else if (read.readable && !read.armed) blind.set(read.layer, read.note ?? "not armed");
        }
        if (!read.readable) return;
        latestReadable.set(read.layer, read);
        if (!read.armed) return;
        if (read.layer === "js") lastArmedJsAt = read.at;
        else lastArmedNativeAt = Math.max(lastArmedNativeAt ?? 0, read.at);
      };
      // One read of the JS layer at a time: a runtime that does not answer
      // within its bound keeps its read out, and the next poll waits on it again.
      let jsRead: Promise<TimedRead> | undefined;
      const readJs = (layer: MarkedLayer, budgetMs: number): Promise<TimedRead> => {
        if (jsRead) return jsRead;
        const from = Date.now();
        const read = layer
          .read(budgetMs)
          .then((answer) => ({ ...answer, from, at: Date.now() }))
          .finally(() => {
            if (jsRead === read) jsRead = undefined;
          });
        jsRead = read;
        return read;
      };

      const success = (match: WaitRecord): WaitResult => {
        readSecretsAgain();
        // What the reads in this call said of each layer, as a reload that left
        // requests out, so that the match may not be the first request.
        const notes = [...notesSeen].flatMap(([layer, seen]) =>
          [...seen].map((note) => `${layer}: ${redact(note)}`)
        );
        return {
          success: true,
          elapsed: elapsed(),
          match: shown(match),
          ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
        };
      };

      /** A matching request: what the wait waits for, or what an absence forbids. */
      const found = (match: WaitRecord): WaitResult =>
        params.absent ? sentWhileAbsent(match) : success(match);

      for (;;) {
        const atDeadline = Date.now() >= deadline;
        if (signal?.aborted) {
          return { success: false, elapsed: elapsed(), note: CANCELLED_NOTE, cause: "cancelled" };
        }
        // The native layers are read in memory, so they come first and cost the app nothing.
        const reads: TimedRead[] = [];
        for (const layer of native) {
          const from = Date.now();
          const read = { ...(await layer.read(0)), from, at: Date.now() };
          keep(read);
          reads.push(read);
          const match = firstMatch(criteria, read.records);
          if (match) return found(match);
        }
        const remaining = deadline - Date.now();
        // The pass at the deadline reads only the native layers: a JS read there gets no time to
        // answer. An absence needs the JS layer read to the end of the window, so it waits for one.
        const lastAbsentRead = params.absent === true && remaining <= 0;
        if (js && (remaining > 0 || !latest.has("js") || lastAbsentRead)) {
          if (lastAbsentRead && jsRead) {
            // A read sent before the deadline cannot vouch for its end: it finishes, then one more is sent.
            const pending = await settleWithin(jsRead, jsBound, signal);
            if (pending.type === "aborted") {
              return {
                success: false,
                elapsed: elapsed(),
                note: CANCELLED_NOTE,
                cause: "cancelled",
              };
            }
            if (pending.type === "value") {
              keep(pending.value);
              const match = firstMatch(criteria, pending.value.records);
              if (match) return found(match);
            }
          }
          const bound = lastAbsentRead ? jsBound : Math.min(jsBound, Math.max(1, remaining));
          const settled = await settleWithin(readJs(js, bound), bound, signal);
          if (settled.type === "aborted") {
            return { success: false, elapsed: elapsed(), note: CANCELLED_NOTE, cause: "cancelled" };
          }
          if (settled.type === "value") {
            keep(settled.value);
            reads.push(settled.value);
            const match = firstMatch(criteria, settled.value.records);
            if (match) return found(match);
          } else if (settled.type === "timeout" && bound < jsBound && latest.has("js")) {
            // The deadline cut the read short, which says nothing of the runtime: the layer keeps its last read.
          } else {
            const note =
              settled.type === "timeout"
                ? `the app's JS runtime did not answer within ${bound} ms`
                : `the read of the app's JS runtime failed: ${settled.error}`;
            const read: TimedRead = {
              from: Date.now() - bound,
              layer: "js",
              readable: false,
              armed: false,
              stopped: latest.get("js")?.stopped ?? false,
              records: [],
              note,
              at: Date.now(),
            };
            keep(read);
            reads.push(read);
          }
        }
        // Nothing new can arrive once every marked layer is stopped and none holds a request in flight.
        if (
          reads.length === layers.length &&
          reads.every((read) => read.readable && read.stopped && !read.records.some(isOpen))
        ) {
          return params.absent ? absenceVerdict(true) : timedOut("unmet", true);
        }
        if (atDeadline) break;
        // A JS read that ran into the deadline: the native layers get one more read at it.
        if (Date.now() >= deadline) continue;
        const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
        if (!(await sleepOrAbort(sleepMs, signal))) {
          return { success: false, elapsed: elapsed(), note: CANCELLED_NOTE, cause: "cancelled" };
        }
      }

      if (params.absent) return absenceVerdict(false);

      // As for await-ui-element, a miss is `unmet` only while an armed layer's last read is
      // recent, for the JS layer at its own pace: a read takes up to jsBound, then a poll.
      const now = Date.now();
      const tolerance = darkTailToleranceMs(pollIntervalMs);
      const fresh =
        (lastArmedNativeAt !== undefined && now - lastArmedNativeAt <= tolerance) ||
        (lastArmedJsAt !== undefined &&
          now - lastArmedJsAt <= Math.max(tolerance, jsBound + pollIntervalMs));
      return timedOut(fresh ? "unmet" : "unreadable", false);

      /** What the reads in this call saw of each marked layer. */
      function layerSummaries(): LayerSummary[] {
        return layers.map(({ layer }) => {
          const last = latest.get(layer);
          const readable = latestReadable.get(layer);
          return {
            layer,
            armed: last?.readable === true ? last.armed : false,
            readable: readable !== undefined,
            ...(last?.stopped ? { stopped: true as const } : {}),
            requests: readable?.records.length ?? 0,
            ...(last?.note ? { note: redact(last.note) } : {}),
          };
        });
      }

      function requestCounts(summaries: LayerSummary[]): string {
        return summaries
          .map(
            (s) =>
              `${s.layer} ${s.readable ? s.requests : "not read"}${s.armed ? "" : " (not armed)"}`
          )
          .join(", ");
      }

      /** With `absent`: the request that broke it, which ends the wait at once. */
      function sentWhileAbsent(match: WaitRecord): WaitResult {
        readSecretsAgain();
        const shownMatch = shown(match);
        return {
          success: false,
          elapsed: elapsed(),
          cause: "unmet",
          match: shownMatch,
          note: `A request that must not be sent was captured since network-capture-start (forbidden: ${describeCriteria(criteria)}): ${describeRecord(shownMatch)}.`,
          layers: layerSummaries(),
        };
      }

      /**
       * With `absent` and no match: the absence holds only when every marked
       * layer recorded the whole window. A layer that missed requests, did not
       * record, or was not read near the end cannot vouch for it, which is
       * `unreadable`, never a pass.
       */
      function absenceVerdict(allStopped: boolean): WaitResult {
        readSecretsAgain();
        const unproven: string[] = [];
        for (const { layer } of layers) {
          const read = latestReadable.get(layer);
          const why = blind.get(layer);
          if (why) unproven.push(`${layer}: ${redact(why)}`);
          else if (!read)
            unproven.push(
              `${layer}: never read (${redact(latest.get(layer)?.note ?? "no answer")})`
            );
          else if (!read.armed) unproven.push(`${layer}: not armed`);
          else if (!read.stopped && !allStopped && read.from < deadline) {
            // A stopped layer's records are final; a running one must be read at the end of the window.
            unproven.push(
              `${layer}: last read ${deadline - read.from} ms before the end of the window (${redact(latest.get(layer)?.note ?? "no answer since")})`
            );
          }
        }
        const summaries = layerSummaries();
        const window = allStopped
          ? "between network-capture-start and network-capture-stop"
          : `since network-capture-start, watched for ${timeoutMs} ms`;
        if (unproven.length > 0) {
          return {
            success: false,
            elapsed: elapsed(),
            cause: "unreadable",
            note: `No forbidden request was seen ${window} (forbidden: ${describeCriteria(criteria)}), but not every capture layer recorded the whole window, so the absence is not proven: ${unproven.join("; ")}. Requests since the start: ${requestCounts(summaries)}.`,
            layers: summaries,
          };
        }
        return {
          success: true,
          elapsed: elapsed(),
          note: `No forbidden request was captured ${window} (forbidden: ${describeCriteria(criteria)}). Requests since the start: ${requestCounts(summaries)}.`,
          layers: summaries,
        };
      }

      function timedOut(cause: UnmetWaitCause, allStopped: boolean): WaitResult {
        readSecretsAgain();
        const summaries = layerSummaries();
        const seen = [...latestReadable.values()].flatMap((read) => read.records);
        // Redacted before describeRecord cuts a URL, so a cut value leaves no start of it.
        const misses = nearMisses(criteria, seen).map(shown);
        const counts = requestCounts(summaries);
        const head = allStopped
          ? `No request matched (wanted: ${describeCriteria(criteria)}): capture is stopped on every marked layer, so only the requests captured between network-capture-start and network-capture-stop were searched.`
          : `No request since network-capture-start matched within this ${timeoutMs} ms wait (wanted: ${describeCriteria(criteria)}).`;
        const notes = summaries
          .filter((s) => s.note)
          .map((s) => `${s.layer}: ${s.note}`)
          .join("; ");
        const note = [
          head,
          `Requests since the start: ${counts}.`,
          notes ? `${notes}.` : undefined,
          misses.length > 0 ? `Nearest: ${misses.map(describeRecord).join("; ")}.` : undefined,
        ]
          .filter(Boolean)
          .join(" ");
        return {
          success: false,
          elapsed: elapsed(),
          cause,
          note,
          nearMisses: misses,
          layers: summaries,
        };
      }
    },
  };
}
