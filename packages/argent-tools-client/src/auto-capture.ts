/**
 * Tunables and predicates for what the MCP server and `argent run` append after
 * a successful interaction tool call: the auto-screenshot and the auto-describe
 * element tree. Each has its own tool list and opt-out flag.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { isFlagEnabled, type FlagsPathOptions } from "@argent/configuration-core";

export const AUTO_SCREENSHOT_TOOLS = new Set([
  "gesture-tap",
  "gesture-swipe",
  "gesture-scroll",
  "gesture-drag",
  "gesture-hover",
  "gesture-custom",
  "gesture-pinch",
  "gesture-rotate",
  "button",
  "keyboard",
  "paste",
  "rotate",
  "fold",
  "tv-remote",
  "launch-app",
  "restart-app",
  "open-url",
  "describe",
  "run-sequence",
  // A wait is almost always followed by a look at the screen it waited for.
  "await-ui-element",
  "file-panel",
  "menu-bar",
]);

/**
 * Per-tool cap (ms) on the `await-screen-idle` wait before capturing; the poll
 * usually returns well under it. Doubles as a blind sleep when the tool-server
 * offers no `await-screen-idle`.
 */
export const AUTO_SCREENSHOT_DELAY_MS_BY_TOOL: Record<string, number> = {
  "launch-app": 3000,
  "restart-app": 3000,
  "open-url": 2000,
  "gesture-swipe": 1500,
  "gesture-scroll": 1500,
  "gesture-drag": 1500,
  "gesture-hover": 1500,
  "gesture-custom": 1500,
  "gesture-tap": 1500,
  "gesture-pinch": 1500,
  "gesture-rotate": 1500,
  // Only the settle after the last step; each step is an in-app action.
  "run-sequence": 3000,
  "button": 1500,
  "tv-remote": 1500,
  "rotate": 1000,
  // The fold tool already waits for the panel hand-over; the cap covers the
  // repaint after it.
  "fold": 1500,
  "keyboard": 300,
  "paste": 300,
  "describe": 100,
  // The wait returns on the first match, often mid-transition; the cap must
  // leave `await-screen-idle` room to see two identical reads.
  "await-ui-element": 1500,
};

const DEFAULT_DELAY_MS = 1400;

/** Extra settle wait while `await-screen-idle` reports an app still launching. */
const LAUNCH_SETTLE_MS = 3000;

/**
 * The most the screenshot and the element tree may take together once the
 * settle wait is over; the settle call gets this on top of its own cap. A
 * capture call that times out is not sent again: the tool-server keeps reading
 * after the adapter gives up, so a retry queues behind the read it abandoned.
 * A frozen helper on a Huawei phone made the four retries of `describe` take
 * two minutes.
 * In the telemetry of the 14 days to 2026-10-28, 15 s cuts off 0.05-0.35% of
 * `describe` calls on iOS and Android, and 2.3% on Android TV emulators.
 */
export const CAPTURE_TIMEOUT_MS = 15_000;

// Opt-out only: the `disable-auto-screenshot` flag is off by default.
// `options` lets tests point flag storage at a temp dir.
export function autoScreenshotEnabled(options?: FlagsPathOptions): boolean {
  return !isFlagEnabled("disable-auto-screenshot", options);
}

/**
 * Tools whose result gets the accessibility element tree appended, so the
 * agent has fresh tap frames without a separate `describe` round-trip.
 * Independent of AUTO_SCREENSHOT_TOOLS; `describe` is absent because its own
 * result already is the tree.
 */
export const AUTO_DESCRIBE_TOOLS = new Set([
  "gesture-tap",
  "gesture-swipe",
  "gesture-scroll",
  "gesture-drag",
  "gesture-hover",
  "gesture-custom",
  "gesture-pinch",
  "gesture-rotate",
  "button",
  "keyboard",
  "paste",
  "rotate",
  "fold",
  "tv-remote",
  "launch-app",
  "restart-app",
  "open-url",
  "run-sequence",
  "await-ui-element",
  "file-panel",
  "menu-bar",
]);

// Opt-out only: the `disable-auto-describe` flag is off by default.
export function autoDescribeEnabled(options?: FlagsPathOptions): boolean {
  return !isFlagEnabled("disable-auto-describe", options);
}

/**
 * Appended instead of the screenshot and element tree while a profiler records
 * on the call's device (the tool-server flags the call's envelope).
 */
export const PROFILING_CAPTURE_SKIPPED_NOTE =
  "Auto-screenshot and element tree skipped while a profiler is recording on this device. Call screenshot or describe if you need to see the screen.";

/**
 * Appended instead of the screenshot and element tree after a call whose args
 * hold a secret placeholder. Every instruction must be safe to follow AFTER the
 * typing, since the call already typed the secret: hence it forbids re-sending
 * the typing step (a rebuilt `run-sequence` would type the secret a second time)
 * and states that only this call is skipped, the decision being per call's args.
 */
export const SECRET_CAPTURE_SKIPPED_NOTE =
  "Auto-screenshot and element tree skipped: the input contains a {{secret:…}} placeholder, and a capture of this screen could reveal the typed secret. The secret is already typed — do not send the typing step again, or the field will hold two copies of it. Submit or navigate away, then verify the resulting screen as usual. Only this call is covered: the next call is captured normally, and shows the secret if the field is still on screen. To cover the submit as well, put the typing and the submit in ONE `run-sequence` the next time you type a secret.";

/** Header line that introduces the element tree appended after an action. */
export const AUTO_DESCRIBE_HEADER = "--- Elements after action (describe) ---";

export function shouldAutoDescribe(toolName: string, args?: unknown): boolean {
  const canonical = normalizeToolName(toolName);
  return AUTO_DESCRIBE_TOOLS.has(canonical) && !isListCall(canonical, args);
}

/**
 * Marker of a server-side secret placeholder (`{{secret:NAME}}`, resolved by
 * the tool-server before typing). Copy of SECRET_PLACEHOLDER_MARKER in
 * packages/tool-server/src/utils/secrets.ts, which tools-client does not depend
 * on.
 */
const SECRET_PLACEHOLDER_MARKER = "{{secret:";

/**
 * Deep-scan tool args for a secret placeholder; when one is present the
 * auto-screenshot must be skipped, because a non-secure-entry field would hand
 * the resolved plaintext back to the model as pixels. JSON.stringify reaches
 * nested shapes (run-sequence steps) without knowing each tool's schema.
 */
export function containsSecretPlaceholder(args: unknown): boolean {
  try {
    return JSON.stringify(args)?.includes(SECRET_PLACEHOLDER_MARKER) ?? false;
  } catch {
    // Unserializable args can't have come from an MCP request; fail safe.
    return true;
  }
}

export function getUdidFromArgs(args: unknown): string | undefined {
  if (
    args &&
    typeof args === "object" &&
    "udid" in args &&
    typeof (args as { udid: unknown }).udid === "string"
  ) {
    return (args as { udid: string }).udid;
  }
  return undefined;
}

/** Strip the client's `mcp__server__` prefix so the allow-list sees canonical names. */
export function normalizeToolName(name: string): string {
  const idx = name.lastIndexOf("__");
  return idx === -1 ? name : name.slice(idx + 2);
}

export function shouldAutoScreenshot(toolName: string, args?: unknown): boolean {
  const canonical = normalizeToolName(toolName);
  return (
    canonical !== "screenshot" &&
    AUTO_SCREENSHOT_TOOLS.has(canonical) &&
    !isListCall(canonical, args)
  );
}

/** `menu-bar` and `file-panel` only read with `action: "list"`. */
function isListCall(canonical: string, args: unknown): boolean {
  return (
    (canonical === "menu-bar" || canonical === "file-panel") &&
    (args as { action?: unknown } | null | undefined)?.action === "list"
  );
}

export function getAutoScreenshotDelayMs(toolName: string): number {
  const canonical = normalizeToolName(toolName);
  const base = AUTO_SCREENSHOT_DELAY_MS_BY_TOOL[canonical] ?? DEFAULT_DELAY_MS;
  const envOverride = process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS;
  if (envOverride) {
    const envMs = parseInt(envOverride, 10);
    if (!Number.isNaN(envMs)) return Math.max(base, envMs);
  }
  return base;
}

/**
 * The tree of a `describe` result as the agent reads it after an action: the
 * hint line, then the tree. Undefined when the result has no tree.
 */
export function describedTree(result: unknown): string | undefined {
  const { description, hint } =
    (result as { description?: unknown; hint?: unknown } | null | undefined) ?? {};
  if (typeof description !== "string" || description.length === 0) return undefined;
  // The agent reads this tree in place of describe, so it needs describe's warnings too
  // (the TV description already carries its hint).
  const hintLine =
    typeof hint === "string" && hint && !description.includes(hint) ? `Hint: ${hint}\n` : "";
  return `${hintLine}${description}`;
}

export type CaptureToolCall = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal
) => Promise<unknown>;

const deadlines = new WeakMap<AbortSignal, number>();

/**
 * Runs `work` with a signal that aborts at `signal` or after `ms`, a deadline
 * {@link signalDeadline} reads back for the caller to declare to the
 * tool-server, so a hang-up at it counts as a timeout, not a cancel. Node 20 and
 * 22 can collect an `AbortSignal.timeout()` that only `AbortSignal.any()`
 * references, which then never fires; the timer here keeps its controller alive.
 */
export async function withDeadline<T>(
  signal: AbortSignal,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    ms
  );
  const bounded = AbortSignal.any([signal, deadline.signal]);
  deadlines.set(bounded, performance.now() + ms);
  try {
    return await work(bounded);
  } finally {
    clearTimeout(timer);
  }
}

/** The `performance.now()` time a {@link withDeadline} signal times out at. */
export function signalDeadline(signal: AbortSignal): number | undefined {
  return deadlines.get(signal);
}

export interface ScreenSettledResult {
  settled: boolean;
  /** The `await-screen-idle` result without its tree, when the tool answered. */
  readiness?: Record<string, unknown>;
  /** The tree the screen settled on, as {@link describedTree} renders it. */
  tree?: string;
}

type IdleAnswer = Record<string, unknown> | null;

// A tool-server that predates `includeTree` rejects it as an unknown parameter.
async function callIdle(
  call: CaptureToolCall,
  args: Record<string, unknown>,
  withTree: boolean,
  signal: AbortSignal
): Promise<IdleAnswer> {
  const idle = (extra: Record<string, unknown>) =>
    call("await-screen-idle", { ...args, ...extra }, signal) as Promise<IdleAnswer>;
  if (!withTree) return idle({});
  try {
    return await idle({ includeTree: true });
  } catch (err) {
    if (signal.aborted || !String(err).includes("includeTree")) throw err;
    return idle({});
  }
}

function settledOutcome(idle: IdleAnswer, maxWaitMs: number): ScreenSettledResult {
  const {
    description,
    source: _source,
    hint: _hint,
    should_restart: _restart,
    ...rest
  } = idle ?? {};
  const settled = rest.settled === true;
  const tree = settled ? describedTree(idle) : undefined;
  return {
    settled,
    readiness: { maxWaitMs, ...rest, ...(description !== undefined ? { withTree: true } : {}) },
    ...(tree !== undefined ? { tree } : {}),
  };
}

/**
 * Lets the screen settle before capturing, bounded by the per-tool budget:
 * `await-screen-idle` polls the tree server-side and usually returns well
 * under the cap, which grows by LAUNCH_SETTLE_MS while an app is still
 * launching after an action. If the call fails (e.g. a tool-server without that tool),
 * falls back to sleeping out the rest of the budget or until the call is
 * cancelled.
 */
export async function awaitScreenSettled(
  call: CaptureToolCall,
  udid: string,
  toolName: string,
  signal: AbortSignal,
  captureTimeoutMs: number,
  withTree = false
): Promise<ScreenSettledResult> {
  const maxWaitMs = getAutoScreenshotDelayMs(toolName);
  if (maxWaitMs === 0) return { settled: true };
  const started = Date.now();
  // The tool bounds its poll to timeoutMs; the rest covers its setup.
  const awaitIdle = (timeoutMs: number) =>
    withDeadline(signal, timeoutMs + captureTimeoutMs, (s) =>
      callIdle(call, { udid, timeoutMs }, withTree, s)
    );
  try {
    let idle = await awaitIdle(maxWaitMs);
    if (idle?.launching === true && normalizeToolName(toolName) !== "describe") {
      idle = await awaitIdle(LAUNCH_SETTLE_MS);
    }
    return settledOutcome(idle, maxWaitMs);
  } catch {
    await sleep(Math.max(0, maxWaitMs - (Date.now() - started)), undefined, { signal }).catch(
      () => {}
    );
    return { settled: false };
  }
}

interface SettledCaptureOptions<T> {
  call: CaptureToolCall;
  udid: string;
  toolName: string;
  signal: AbortSignal;
  captureTimeoutMs: number;
  screenshot?: (signal: AbortSignal) => Promise<T[]>;
  /** Gets the tree the screen settled on, when `await-screen-idle` returned it. */
  tree?: (signal: AbortSignal, settledTree: string | undefined) => Promise<T[]>;
  onSettled?: (result: ScreenSettledResult) => Promise<void>;
}

/**
 * Waits for the screen to settle, then runs the screenshot and tree captures
 * under one `captureTimeoutMs` deadline. The captures must not reject; their
 * parts are returned screenshot first.
 */
export async function captureSettledScreen<T>(options: SettledCaptureOptions<T>): Promise<T[]> {
  const { call, udid, toolName, signal, captureTimeoutMs } = options;
  const settledResult = await awaitScreenSettled(
    call,
    udid,
    toolName,
    signal,
    captureTimeoutMs,
    options.tree !== undefined
  );
  await options.onSettled?.(settledResult);
  return withDeadline(signal, captureTimeoutMs, async (captureSignal) => {
    const screenshot = options.screenshot?.(captureSignal) ?? Promise.resolve([]);
    // An unsettled screen can leave a tree read in flight, which a
    // concurrent describe would reuse (physical iPhone).
    if (!settledResult.settled) await screenshot;
    const tree = options.tree?.(captureSignal, settledResult.tree) ?? Promise.resolve([]);
    return [...(await screenshot), ...(await tree)];
  });
}
