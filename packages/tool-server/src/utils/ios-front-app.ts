import type { DeviceInfo, Registry } from "@argent/registry";
import {
  axServiceRef,
  type AXForegroundAppResponse,
  type AXServiceApi,
} from "../blueprints/ax-service";
import { tvControlRef } from "../blueprints/tv-control";
import type { TvControlApi } from "../blueprints/tv-control-types";
import { isTvOsSimulator } from "./ios-devices";
import { settleWithin, sleepOrAbort } from "./timing";

/**
 * How long launch-app and restart-app wait, once `simctl launch` returns, for
 * the accessibility service to name the app they started as the one in front.
 * On an idle host it names it within moments; on a busy one it took over 3.5 s
 * (iOS 27.0, host load average in the hundreds). An app that never comes to the
 * front, such as one that crashes at launch, costs the launch this much.
 */
const IN_FRONT_TIMEOUT_MS = 5_000;
const IN_FRONT_POLL_MS = 100;
/**
 * On an Apple TV, after an app in front was stopped: how long a launch waits
 * for the home screen. It was named 0.2 to 0.6 s after `simctl terminate`
 * returned (tvOS 27.0).
 */
const TV_LEFT_FRONT_TIMEOUT_MS = 5_000;
/**
 * On a new Apple TV simulator used within moments of its first `simctl boot`,
 * the TV focus reader named no app until a reboot, with the app in front
 * (tvOS 26.5). A wait in which it named none for this long ends.
 */
const TV_UNNAMED_TIMEOUT_MS = 5_000;
/** The system app: named in front for the home screen, and under a system alert there. */
const SYSTEM_APP = "com.apple.springboard";
/**
 * On an Apple TV: the home screen app, and the system shell, named while the
 * screen changes and while a system dialog shows over an app.
 */
const TV_HOME_APP = "com.apple.HeadBoard";
const TV_SHELL = "com.apple.PineBoard";

/** The home screen or the system shell is named in front, not an app. */
export function isSystemApp(bundleId: string | undefined): boolean {
  return bundleId === SYSTEM_APP || bundleId === TV_HOME_APP || bundleId === TV_SHELL;
}

/** The Apple TV's system shell is named in front: see {@link TV_SHELL}. */
export function isTvShell(bundleId: string | undefined): boolean {
  return bundleId === TV_SHELL;
}

/**
 * Start the accessibility service {@link awaitIosAppInFront} reads, so it comes
 * up while the launch arms the simulator. An Apple TV runs none.
 */
export function startIosFrontAppReader(registry: Registry, device: DeviceInfo): void {
  void isTvOsSimulator(device.id)
    .then((tv) => {
      if (tv) return;
      const ref = axServiceRef(device);
      return registry.resolveService<AXServiceApi>(ref.urn, ref.options);
    })
    .catch(() => {});
}

/**
 * Reads the app in front: the accessibility service, or on an Apple TV the TV
 * focus reader, which names the app but no system alert.
 */
async function resolveFrontReader(
  registry: Registry,
  device: DeviceInfo,
  tv: boolean
): Promise<() => Promise<AXForegroundAppResponse>> {
  if (tv) {
    const ref = tvControlRef(device);
    const api = await registry.resolveService<TvControlApi>(ref.urn, ref.options);
    return async () => ({ alertVisible: false, bundleId: (await api.describe()).bundleId });
  }
  const ref = axServiceRef(device);
  const service = await registry.resolveService<AXServiceApi>(ref.urn, ref.options);
  return async () => service.foregroundApp();
}

/**
 * Stop `bundleId` with `stop`. On an Apple TV, return once another app is named
 * in front, so that an app launched next comes to the front.
 *
 * When the app in front dies, tvOS opens the home screen (HeadBoard). The
 * system handles opens in turn, and an app opened before the home screen ends
 * up behind it. No app named, or the system shell, means that open is still
 * to come. A system dialog that stays over the screen keeps the shell named,
 * and the wait runs to its bound. An app that was not in front returns at the
 * first read. Never throws but for `stop`: with no answer, after
 * {@link TV_LEFT_FRONT_TIMEOUT_MS}, or when the call is cancelled, the launch
 * goes on, so the app is not left stopped, and its in-front check reports where
 * the app ended up.
 */
export async function stopIosAppLeavingFront(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  stop: () => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (!(await isTvOsSimulator(device.id).catch(() => false))) return stop();
  // Resolved during the stop: a cold reader starts its daemons first.
  const reader = resolveFrontReader(registry, device, true);
  reader.catch(() => {});
  await stop();
  const deadline = Date.now() + TV_LEFT_FRONT_TIMEOUT_MS;
  const remaining = () => deadline - Date.now();
  const readFront = await settleWithin(reader, remaining(), signal);
  if (readFront.type !== "value") return;
  while (remaining() > 0) {
    const front = await settleWithin(readFront.value(), remaining(), signal);
    if (front.type !== "value") return;
    const named = front.value.bundleId;
    if (named !== undefined && named !== bundleId && named !== TV_SHELL) return;
    if (!(await sleepOrAbort(Math.min(IN_FRONT_POLL_MS, remaining()), signal))) return;
  }
}

/** See {@link awaitIosAppInFront}. */
export type IosFrontVerdict =
  | "in-front"
  | "unknown"
  | "unnamed"
  | { other: AXForegroundAppResponse }
  | { covered: AXForegroundAppResponse };

/**
 * For a link the system routes to an app that may already be in front: the app
 * named in front then proves nothing until the system had time to bring
 * another app forward. Once the app is named, no other app may be named for
 * `ms`, or for `newAppMs` when `otherAppStarting` says another app started
 * since the link.
 */
export interface IosFrontHold {
  ms: number;
  newAppMs: number;
  otherAppStarting: () => Promise<boolean>;
}

interface IosFrontWait {
  timeoutMs?: number;
  hold?: IosFrontHold;
  /** Read the TV focus reader on an Apple TV. */
  readTv?: boolean;
}

/**
 * Wait until the accessibility service names `bundleId` as the app in front of
 * an iOS simulator, for at most `timeoutMs` ({@link IN_FRONT_TIMEOUT_MS} by default).
 *
 * `simctl launch` returns before the app is up, and until it is, the service
 * still resolves the app that was in front. Whatever is read through it then
 * is that app's: the element tree, and the interface orientation that
 * captures, frames and touches are turned by (`ios-ui-orientation.ts`). A
 * portrait-only app started from a landscape app was captured sideways, with
 * the landscape app's tree. Returning once the service names the new app keeps
 * the next tool call from reading the old one.
 *
 * Never throws: a service that cannot be asked ends the wait, and the reads
 * after it report that failure themselves. The verdict: the app came to the
 * front; `covered`, the service names the app, or no app, under a system
 * alert; `other`, another app (the system app for the home screen), or no app,
 * is in front when the wait runs out; or no answer (a service that could not
 * answer in time, a cancelled call). A system alert can be the
 * app's own prompt or one that asks to open a link in another app, so
 * `covered` does not say whether the app is up. The home screen and an app
 * switch are read as the system app or no app without an alert: they neither
 * end the wait nor count as the app. With `hold`, see {@link IosFrontHold}:
 * another app named during it ends the wait.
 *
 * An Apple TV runs no accessibility service. With `readTv` the wait reads its
 * TV focus reader instead, which names no system alert; without it the
 * verdict there is no answer. `unnamed`: that reader names no app, which it can
 * do with the app in front ({@link TV_UNNAMED_TIMEOUT_MS}).
 */
export async function awaitIosAppInFront(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  signal?: AbortSignal,
  { timeoutMs = IN_FRONT_TIMEOUT_MS, hold, readTv = false }: IosFrontWait = {}
): Promise<IosFrontVerdict> {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => deadline - Date.now();
  if (signal?.aborted) return "unknown";
  // A cold runtime lookup can itself need `simctl list`.
  const tv = await settleWithin(
    isTvOsSimulator(device.id).catch(() => false),
    remaining(),
    signal
  );
  if (tv.type !== "value" || (tv.value && !readTv) || remaining() <= 0) return "unknown";
  const reader = await settleWithin(
    resolveFrontReader(registry, device, tv.value),
    remaining(),
    signal
  );
  if (reader.type !== "value") return "unknown";
  const readFront = reader.value;
  // "app": the app is named, with or without an alert over it. "between": the
  // system app or no app, with no alert, as while the screen changes.
  const kind = (front: AXForegroundAppResponse): "app" | "between" | "other" =>
    front.bundleId === bundleId || (front.bundleId === undefined && front.alertVisible)
      ? "app"
      : front.alertVisible || (front.bundleId !== undefined && !isSystemApp(front.bundleId))
        ? "other"
        : "between";
  const verdictOf = (front: AXForegroundAppResponse): IosFrontVerdict =>
    kind(front) !== "app" ? { other: front } : front.alertVisible ? { covered: front } : "in-front";
  let last: AXForegroundAppResponse | undefined;
  let anyNamed = false;
  const unnamedBy = Date.now() + TV_UNNAMED_TIMEOUT_MS;
  let heldSince: number | undefined;
  let holdMs = hold?.ms ?? 0;
  while (remaining() > 0) {
    const front = await settleWithin(readFront(), remaining(), signal);
    if (front.type === "error" || front.type === "aborted") return "unknown";
    if (front.type === "timeout") break;
    // Until the app is named, the system app or no app is in front while it starts.
    last = front.value;
    anyNamed ||= last.bundleId !== undefined;
    if (tv.value && !anyNamed && Date.now() >= unnamedBy) return "unnamed";
    const read = kind(front.value);
    const named = front.value.bundleId === bundleId;
    if (named && !hold) return verdictOf(front.value);
    if (hold && read === "other" && heldSince !== undefined) return verdictOf(front.value);
    if (hold && read === "app" && (named || heldSince !== undefined)) {
      heldSince ??= Date.now();
      if (Date.now() - heldSince >= holdMs) {
        if (holdMs >= hold.newAppMs) return verdictOf(front.value);
        const starting = await settleWithin(hold.otherAppStarting(), remaining(), signal);
        if (starting.type === "aborted") return "unknown";
        if (starting.type !== "value" || !starting.value) return verdictOf(front.value);
        holdMs = hold.newAppMs;
      }
    }
    const delay = Math.min(IN_FRONT_POLL_MS, remaining());
    if (delay <= 0) break;
    if (!(await sleepOrAbort(delay, signal))) return "unknown";
  }
  if (!last) return "unknown";
  return tv.value && last.bundleId === undefined ? "unnamed" : verdictOf(last);
}
