import { z } from "zod";
import type {
  DeviceInfo,
  Registry,
  ServiceRef,
  ToolCapability,
  ToolContext,
  ToolDefinition,
} from "@argent/registry";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../blueprints/chromium-cdp";
import { resolveDevice, harmonyConnectKey } from "../../utils/device-info";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { describeTvFocus } from "../describe/platforms/tv-focus";
import { resolveTvApi } from "../tv/tv-service";
import type { TvControlApi } from "../../blueprints/tv-control-types";
import { isAndroidTv } from "../../utils/adb";
import { assertSupported } from "../../utils/capability";
import { redactTypedSecrets } from "../../utils/typed-secrets";
import { ensureDeps } from "../../utils/check-deps";
import { pollDescribeTree } from "../../utils/poll-describe-tree";
import type { DescribeNode, DescribeTreeData } from "../describe/contract";
import { isBlindRead } from "../describe/blind-read";
import { describeIos, iosRequires } from "../describe/platforms/ios";
import { describeIosDevice } from "../describe/platforms/ios-device";
import { describeAndroid, androidRequires } from "../describe/platforms/android";
import { describeChromium } from "../describe/platforms/chromium";
import { describeVega, vegaRequires } from "../describe/platforms/vega";
import { pollHarmonyTree, harmonyRequires } from "../describe/platforms/harmony";
import { describeWebDriver } from "../describe/platforms/webdriver";
import { requireWebDriverDevice } from "../../utils/webdriver/sessions";
import { describeMacosForJudging } from "../flows/flow-macos-tree";
import {
  selectorSchema,
  assertText,
  macFieldText,
  findAll,
  isVisible,
  evaluateCondition,
  textCheckTarget,
} from "../../utils/ui-tree-match";
import {
  AWAIT_UI_ELEMENT_TOOL_ID,
  darkTailToleranceMs,
  type UnmetWaitCause,
} from "../../utils/wait-result";

// The `success: false` notes that are NOT a verdict on the condition. Named
// here, and used below where the notes are built.
const WAIT_CANCELLED_NOTE = "wait was cancelled before the condition was met";
const TREE_FETCH_FAILED_NOTE_PREFIX = "last tree fetch failed: ";
const HIDDEN_UNCONFIRMED = "could not confirm the element is hidden";
const HIDDEN_UNREADABLE_NOTE = `${HIDDEN_UNCONFIRMED} — the UI tree was empty or unreadable at timeout`;

/**
 * The cause this wait recorded, or the closest its `note` can be read for.
 *
 * The loop decides the cause and carries it on the result, because only the
 * loop knows which reads were trustworthy. The note cannot say: a wholly blind
 * window produces prose identical to a genuine miss on three of the four
 * conditions.
 *
 * The note fallback is for a result that crossed a boundary without the field —
 * an older tool-server, or a hand-built fixture.
 */
export function unmetUiWaitCause(result: unknown): UnmetWaitCause {
  const carried = (result as { cause?: unknown } | null)?.cause;
  if (carried === "unmet" || carried === "unreadable" || carried === "cancelled") return carried;
  const note = (result as { note?: unknown } | null)?.note;
  if (typeof note !== "string") return "unmet";
  if (note === WAIT_CANCELLED_NOTE) return "cancelled";
  if (note.startsWith(TREE_FETCH_FAILED_NOTE_PREFIX) || note.startsWith(HIDDEN_UNCONFIRMED)) {
    return "unreadable";
  }
  return "unmet";
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 400;

const conditionDescription = {
  exists: "appear",
  visible: "become visible",
  hidden: "become hidden",
  text: "match expected text",
} as const;

const conditionCompleted = {
  exists: "UI element appeared",
  visible: "UI element became visible",
  hidden: "UI element became hidden",
  text: "UI element matched expected text",
} as const;

interface WaitResult {
  success: boolean;
  elapsed: number;
  note?: string;
  /**
   * WHY an unmet wait failed, for the callers that narrate it. Set on every
   * `success: false` return and never on a success. See
   * {@link UnmetWaitCause} and {@link timeoutCause}.
   */
  cause?: UnmetWaitCause;
}

/**
 * How the loop's LAST fetch attempt ended, which is not a two-way question.
 *
 * - `trusted` — it settled, returned a tree, and the tree could be judged on.
 * - `untrusted` — it settled, and what came back cannot be judged: the fetch
 *   threw, or the tree was blind or stale.
 * - `unsettled` — it never came back. The newest data is then the read BEFORE
 *   it, whose age is the only evidence there is.
 */
type FinalRead = "trusted" | "untrusted" | "unsettled";

/**
 * WHY a wait that reached its deadline came back `success: false`.
 *
 * Only `unmet` judges the condition, so it has to be earned: some read must
 * have been trustworthy, and the reads must still describe the screen at the
 * deadline. Three tiers, mirroring `waitForCondition` in flow-actions.ts:
 *
 * 1. No trusted read at all — nothing ever evaluated the condition.
 * 2. Trusted reads, but the window went dark at the end. `hidden` is stricter,
 *    because there the element LEAVING is the transition being waited on.
 * 3. A dark tail inside the tolerance — a last-poll blip, which must not turn a
 *    real miss into "nothing was compared".
 *
 * An `unsettled` final attempt takes the dark-tail measure on every condition.
 * The loop makes one on almost every timeout, because the poll sleep is clamped
 * to the deadline and the next iteration straddles it. The age of the last
 * trusted read is what separates that straddle from a source that stopped
 * answering.
 */
function timeoutCause(
  condition: Params["condition"],
  lastTrustedReadAt: number | undefined,
  finalRead: FinalRead,
  pollIntervalMs: number
): UnmetWaitCause {
  if (lastTrustedReadAt === undefined) return "unreadable";
  if (finalRead === "trusted") return "unmet";
  if (finalRead === "untrusted" && condition === "hidden") return "unreadable";
  const darkTailMs = Date.now() - lastTrustedReadAt;
  return darkTailMs > darkTailToleranceMs(pollIntervalMs) ? "unreadable" : "unmet";
}

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  vega: { vvd: true },
  harmony: { device: true },
  macos: { app: true, catalyst: true },
  webdriver: { device: true },
};

// The matching engine lives in utils/ui-tree-match so the flow directives and
// recorder reuse the exact selector semantics; `evaluateMatches` is a
// params-shaped wrapper for this tool and its tests.
export function evaluateMatches(params: Params, matches: DescribeNode[]): boolean {
  return evaluateCondition(
    params.condition,
    params.expectedText,
    matches,
    params.textMatch,
    isMacos(params)
  );
}

function isMacos(params: Params): boolean {
  return params.udid !== undefined && resolveDevice(params.udid).platform === "macos";
}

// A blind read judges nothing. A partial tree can only confirm what it contains: `exists` needs a
// match, the other conditions a visible one.
function cannotJudge(
  data: DescribeTreeData,
  matches: DescribeNode[],
  everMatched: boolean,
  condition: Params["condition"]
): boolean {
  if (isBlindRead(data, everMatched, condition)) return true;
  if (data.partial !== true) return false;
  return condition === "exists" ? matches.length === 0 : !matches.some(isVisible);
}

// Fold the read's hint / restart prompt into the timeout note so the agent sees
// the real cause rather than a bare "no element matched".
function appendDiagnostics(base: string, lastData: DescribeTreeData | null): string {
  if (!lastData) return base;
  const extras: string[] = [];
  if (lastData.should_restart) {
    extras.push(
      "the foreground app may need a restart for native inspection — call restart-app and retry"
    );
  }
  if (lastData.hint) extras.push(lastData.hint);
  return extras.length === 0 ? base : `${base} (${extras.join("; ")})`;
}

function timeoutNote(
  params: Params,
  lastTree: DescribeNode | null,
  fetchError: string | undefined,
  lastData: DescribeTreeData | null
): string {
  if (fetchError) return `${TREE_FETCH_FAILED_NOTE_PREFIX}${fetchError}`;
  const matches = lastTree ? findAll(lastTree, params.selector) : [];
  let base: string;
  switch (params.condition) {
    case "text": {
      // Visible-first, mirroring evaluateCondition, so the note quotes the
      // element the check read, and the text it read (a Mac app's container
      // is checked against its subtree text).
      const first = textCheckTarget(matches, isMacos(params));
      const wanted = params.textMatch === "equals" ? "equal" : "contain";
      // The text comes off the screen, where a field shows a typed secret.
      const shown = first
        ? redactTypedSecrets(params.udid, macFieldText(first, isMacos(params)) ?? assertText(first))
        : undefined;
      base =
        shown !== undefined
          ? `element matched but its text was "${shown}" (wanted to ${wanted} "${params.expectedText}")`
          : "no element matched the selector before timeout";
      break;
    }
    case "hidden":
      if (matches.some(isVisible)) {
        base = "an element matching the selector was still visible at timeout";
      } else if (lastData?.partial && lastData.source === "native-devtools") {
        base = HIDDEN_UNCONFIRMED;
      } else {
        base = HIDDEN_UNREADABLE_NOTE;
      }
      break;
    case "visible":
      base =
        matches.length > 0
          ? "element(s) matched but none was visible (zero-area frame) before timeout"
          : "no element matched the selector before timeout";
      break;
    default:
      base = "no element matched the selector before timeout";
  }
  return appendDiagnostics(base, lastData);
}

const zodSchema = z
  .object({
    udid: z.string().min(1).describe("Target device id from `list-devices`."),
    condition: z
      .enum(["exists", "visible", "hidden", "text"])
      .describe(
        "`exists`: in tree; `visible`: non-zero on-screen frame; `hidden`: absent or zero-area; " +
          "`text`: first visible match in reading order matches `expectedText`.<flag:macos-apps> On a Mac app, open menus match before alerts/sheets and the window.</flag:macos-apps>"
      ),
    selector: selectorSchema.describe(
      "Element matcher (at least one field; all given fields must match)."
    ),
    expectedText: z
      .string()
      .min(1)
      .optional()
      .describe("Required for `text`: expected substring or full string (see `textMatch`)."),
    textMatch: z
      .enum(["contains", "equals"])
      .optional()
      .describe(
        "`condition: text` only. Compare `expectedText` case-insensitively (default `contains`)."
      ),
    bundleId: z
      .string()
      .optional()
      .describe("iOS simulator only: fallback bundle id for `describe`."),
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
  .refine((p) => p.condition !== "text" || p.expectedText !== undefined, {
    message: "condition `text` requires expectedText",
    path: ["expectedText"],
  })
  // Dropping it would let an agent believe a `visible` check matched exactly.
  // `contains` is what the check does anyway.
  .refine((p) => p.textMatch !== "equals" || p.condition === "text", {
    message:
      "textMatch applies only to condition `text`, where it compares expectedText; " +
      "selector.text is always a case-insensitive substring. For an exact text, use " +
      "condition `text` with expectedText and a selector that names one element, such as " +
      "its identifier (the check reads the first match), or drop textMatch",
    path: ["textMatch"],
  });

type Params = z.infer<typeof zodSchema>;

// A factory (like `describe`) because the iOS / Android tree fetch resolves the
// AX / android-devtools services through the registry rather than through the
// tool's own services() declaration. Only the Chromium CDP session flows in as a
// normal service.
export function createAwaitUiElementTool(registry: Registry): ToolDefinition<Params, WaitResult> {
  async function fetchTree(
    device: DeviceInfo,
    params: Params,
    services: Record<string, unknown>,
    tvApi: TvControlApi | null,
    androidIsTv: boolean,
    budgetMs: number
  ): Promise<DescribeTreeData> {
    // ios-remote reads the same AX tree through describeIos: the ax-service
    // blueprint routes it over the sim-remote tunnel, so only the preflight dep
    // differs from the local branch. It is never tvOS, matching describe.
    if (device.platform === "ios" || device.platform === "ios-remote") {
      // Physical devices poll the same XCUITest runner snapshot as describe.
      if (device.kind === "device") {
        return describeIosDevice(registry, device);
      }
      // Apple TV: match against the focus view; describeIos short-circuits tvOS
      // to an empty tree, so no selector could ever resolve (#620).
      if (tvApi) return describeTvFocus(tvApi);
      return describeIos(registry, device, { bundleId: params.bundleId }, { isTvOs: false });
    }
    if (device.platform === "android") {
      return describeAndroid(registry, device.id, undefined, androidIsTv);
    }
    if (device.platform === "vega") {
      return describeVega(device.id);
    }
    if (device.platform === "harmony") {
      return pollHarmonyTree(harmonyConnectKey(device.id), budgetMs);
    }
    if (device.platform === "webdriver") {
      return describeWebDriver(requireWebDriverDevice(device.id));
    }
    if (device.platform === "macos") {
      // A read known to miss content (a web view, an element that did not
      // answer) cannot judge `hidden`: the failed fetch is retried, and
      // reported as unreadable at the deadline.
      return describeMacosForJudging(registry, device, AWAIT_UI_ELEMENT_TOOL_ID);
    }
    return describeChromium(services.chromium as ChromiumCdpApi);
  }

  return {
    id: AWAIT_UI_ELEMENT_TOOL_ID,
    description: `Block server-side until a UI element matches \`condition\` on the \`describe\` tree or times out (never poll screenshot/describe manually).
Use when waiting for UI to appear, disappear, or update after an action. Returns { success, elapsed, note?, cause? }. On timeout (\`success: false\`), \`cause\` is \`unmet\` (live tree read and condition false; \`note\` says what was seen), \`unreadable\` (blind/failed read), or \`cancelled\`; only \`unmet\` licenses rewriting the check.<flag:harmonyos> A \`note\` on success=true can also say the tree was read off a suspended HarmonyOS panel, which is not the live screen.</flag:harmonyos> Fails if the target backend is unreachable.`,
    zodSchema,
    alwaysLoad: true,
    searchHint:
      "wait await poll until visible hidden exists text appears disappears timeout element condition settle",
    readOnly: true,
    interaction: {
      startedMsg: ({ params }) =>
        `Waiting for UI element to ${conditionDescription[params.condition]}`,
      completedMsg: ({ params }) => conditionCompleted[params.condition],
      failedMsg: ({ failureSignal }) =>
        `Failed while waiting for UI element: ${failureSignal.error_code}`,
    },
    longRunning: true,
    capability,
    services: (params): Record<string, ServiceRef> => {
      const device = resolveDevice(params.udid);
      if (device.platform === "chromium") {
        return { chromium: chromiumCdpRef(device) };
      }
      return {};
    },
    async execute(services, params, ctx?: ToolContext) {
      const signal = ctx?.signal;

      const device = resolveDevice(params.udid);
      assertSupported(AWAIT_UI_ELEMENT_TOOL_ID, capability, device);
      if (device.platform === "ios") await ensureDeps(iosRequires);
      else if (device.platform === "ios-remote") await ensureDeps(["sim-remote"]);
      else if (device.platform === "android") await ensureDeps(androidRequires);
      else if (device.platform === "vega") await ensureDeps(vegaRequires);
      else if (device.platform === "harmony") await ensureDeps(harmonyRequires);

      // Resolve tvOS / Android-TV once. Physical devices skip the tvOS probe. They are never tvOS simulators.
      const isTvOs =
        device.platform === "ios" && device.kind !== "device" && (await isTvOsSimulator(device.id));
      // Resolved before the clock starts: the first resolution spawns the tvOS
      // daemons and can take seconds. A failure is infrastructure, so it throws
      // rather than reporting an unmet condition.
      const tvApi = isTvOs ? await resolveTvApi(registry, device.id) : null;
      const androidIsTv = device.platform === "android" && (await isAndroidTv(device.id));

      // Clock starts after setup so its fixed cost isn't charged to timeoutMs.
      const start = Date.now();
      const cancelled = (): WaitResult => ({
        success: false,
        elapsed: Date.now() - start,
        note: WAIT_CANCELLED_NOTE,
        cause: "cancelled",
      });

      const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
      const selector = params.selector;

      // Whether the selector ever matched, so a `hidden` wait that resolves on
      // the first poll can report it may have had nothing to wait for.
      let everMatched = false;
      // When the last read that could EVALUATE the condition landed. Still
      // undefined at the deadline means no read ever did.
      let lastTrustedReadAt: number | undefined;

      const poll = await pollDescribeTree<WaitResult>({
        fetchTree: (budgetMs) => fetchTree(device, params, services, tvApi, androidIsTv, budgetMs),
        timeoutMs,
        pollIntervalMs,
        signal,
        onSample: (data, nowMs) => {
          const matches = findAll(data.tree, selector);
          if (matches.length > 0) everMatched = true;
          const blind = cannotJudge(data, matches, everMatched, params.condition);
          if (!blind && !data.stale) lastTrustedReadAt = nowMs;
          if (!blind && evaluateMatches(params, matches)) {
            const result: WaitResult = { success: true, elapsed: Date.now() - start };
            // Both notes: a suspended panel can satisfy `hidden` on sight.
            const notes = [
              params.condition === "hidden" && !everMatched
                ? "condition met immediately — the selector never matched any element, " +
                  "so it may have already been hidden before the wait, or the selector is wrong"
                : null,
              data.stale && data.hint ? data.hint : null,
            ].filter((n): n is string => n !== null);
            if (notes.length > 0) result.note = notes.join(" ");
            return { done: true, result };
          }
          return { done: false };
        },
      });

      if (poll.aborted) return cancelled();
      if (poll.result) return poll.result;

      // The final attempt is trusted only if it came back with a tree the
      // condition could be judged on. `lastError` cannot stand in for that: the
      // loop leaves it unset both for an attempt it abandoned at the deadline
      // and for one that failed with no budget left, so that the note can still
      // be built from an older tree.
      const finalRead: FinalRead =
        poll.lastAttempt === "unsettled"
          ? "unsettled"
          : poll.lastAttempt === "tree" &&
              poll.lastData !== null &&
              !poll.lastData.stale &&
              !cannotJudge(
                poll.lastData,
                findAll(poll.lastData.tree, selector),
                everMatched,
                params.condition
              )
            ? "trusted"
            : "untrusted";
      return {
        success: false,
        elapsed: Date.now() - start,
        note: timeoutNote(params, poll.lastData?.tree ?? null, poll.lastError, poll.lastData),
        cause: timeoutCause(params.condition, lastTrustedReadAt, finalRead, pollIntervalMs),
      };
    },
  };
}
