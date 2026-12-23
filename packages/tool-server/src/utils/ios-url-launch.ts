import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  subprocessFailureMetadata,
  type DeviceInfo,
  type FailureCode,
  type Registry,
} from "@argent/registry";
import type { AXForegroundAppResponse } from "../blueprints/ax-service";
import { awaitIosAppInFront, isSystemApp, isTvShell, type IosFrontHold } from "./ios-front-app";
import { localIosHost, runningAppPid } from "./ios-host";
import { InvalidToolInputError } from "./capability";
import { XcodeFirstLaunchPendingError } from "./dependency-errors";
import { simctlArgsForUdid } from "./ios-device-sets";
import { isTvOsSimulator } from "./ios-devices";
import { SIMCTL_KILL_SIGNAL } from "./simctl-config";
import { armSimulator } from "./simulator-watcher";
import { appEnvFromSimctlEnv, launchWithHelper } from "./ios-launch-helper";
import { declaredUrlSchemes, isWebScheme, urlScheme, writtenUrlScheme } from "./url-schemes";

const execFileAsync = promisify(execFile);

/**
 * How long a launch with a URL waits for the app in front before it fails. A
 * plain launch waits less and never fails on it; a URL can open another app,
 * so here the wait decides the result, and a slow cold start must not fail it.
 */
const URL_IN_FRONT_TIMEOUT_MS = 15_000;

/**
 * How long an app that may have been in front before the system routed the
 * link must stay in front. An https link to a running app took 0.8 s to bring
 * Safari forward when Safari ran in the background (iOS 27.0, host load average
 * 20 to 40). When Safari had to start, it took 3.8 s, but its process ran within
 * 0.5 s: an app process that started after the link extends the wait to
 * {@link ROUTED_URL_NEW_APP_HOLD_MS}.
 */
const ROUTED_URL_HOLD_MS = 2_000;
const ROUTED_URL_NEW_APP_HOLD_MS = 6_000;

/** How the URL reached the app: pass it to {@link assertIosUrlLaunchInFront}. */
export interface IosUrlOpened {
  /** The launch helper gave the URL to the app by its bundle id. Otherwise the system routed it. */
  byHelper: boolean;
  /**
   * Set when the system routed the URL to an app that was not stopped and ran,
   * or may have run, so it may already have been in front: the apps that ran
   * before the URL, undefined when the simulator could not list them.
   */
  ranBefore?: { apps: ReadonlySet<string> | undefined };
}

export interface IosSimulatorUrlLaunch {
  udid: string;
  bundleId: string;
  /**
   * Resolved: secret placeholders already substituted. Has a scheme: callers
   * check it first, as `withLaunchUrl` does, and own the message for a URL without one.
   */
  url: string;
  /**
   * Stops the app first, so the URL is its launch link. Without it a running app receives the URL.
   * On an Apple TV it also waits for the app to leave the front: see `stopIosAppLeavingFront`.
   */
  stop?: () => Promise<void>;
  /** Settled before the URL is opened: work the launch needs done, run alongside the stop. */
  ready?: Promise<unknown>;
  /** Only the launch helper passes them: a custom scheme only, and they reach an app it starts. */
  launchArgs?: readonly string[];
  /** The env a `simctl launch` of this app would get; the launch helper passes on its `SIMCTL_CHILD_` vars. */
  launchEnv: NodeJS.ProcessEnv;
  /** The code a failed open reports under. */
  errorCode: FailureCode;
}

/**
 * Open `url` in the app on a local iOS or tvOS simulator: as its launch link
 * when it is stopped, else delivered to the running app.
 *
 * `simctl openurl` opens the link as the simulator's bridge process, which iOS
 * asks the user about once per scheme. An approval written ahead removes that
 * prompt. The approval does not choose the app: the system still routes the
 * URL by its scheme, so the scheme is checked against the app first, and
 * nothing is stopped when the app does not declare it. `http(s)` URLs go
 * through the system's routing with no approval, as a link a user opens.
 *
 * `openurl` cannot pass the environment `simctl launch` passes, so the app
 * reaches native-devtools through the simulator-wide endpoint that arming the
 * simulator sets.
 *
 * A custom scheme goes through the launch helper first: one call that stops the
 * app, passes the arguments and the environment `simctl launch` would, and
 * delivers the URL with no prompt and no approval. The `simctl` path is the
 * fallback when the helper cannot run on this Mac, and it cannot pass
 * arguments, so a call with them fails there instead of starting the app
 * without them.
 *
 * On an Apple TV, an app that dies in front makes the system open the home
 * screen, and the helper opens the app right after its own stop: when that
 * open comes first, the home screen ends up in front of the app. There
 * `launch.stop` stops the app before the helper runs.
 *
 * A failure after `launch.stop` says that the app was stopped.
 *
 * Returns how the URL reached the app, for {@link assertIosUrlLaunchInFront}.
 */
export async function launchIosSimulatorAppWithUrl(
  launch: IosSimulatorUrlLaunch
): Promise<IosUrlOpened> {
  const { stop } = launch;
  if (!stop) return openUrlInApp(launch);
  let stopped = false;
  const noted = async () => {
    await stop();
    stopped = true;
  };
  try {
    return await openUrlInApp({ ...launch, stop: noted });
  } catch (err) {
    throw stopped ? failedAfterStop(err, launch.bundleId) : err;
  }
}

/**
 * `err` with the stop in its message, since an agent would otherwise take the
 * app to be still up. Never an `InvalidToolInputError`, which says that nothing
 * was done; the signal keeps its error code, and with it the HTTP status.
 */
function failedAfterStop(err: unknown, bundleId: string): unknown {
  const signal = getFailureSignal(err);
  if (!(err instanceof FailureError || err instanceof InvalidToolInputError) || !signal) return err;
  return new FailureError(
    `${err.message} ${bundleId} was stopped first and may not be running.`,
    signal,
    err.cause instanceof Error ? { cause: err.cause } : undefined
  );
}

async function openUrlInApp(launch: IosSimulatorUrlLaunch): Promise<IosUrlOpened> {
  const { udid, bundleId, url } = launch;
  const scheme = urlScheme(url)!;
  // `simctl launch` arms the simulator through the dispatch; here the app starts outside it.
  const prepare = async () => {
    await launch.ready;
    await armSimulator(udid);
  };
  let prepared: Promise<void> | undefined;
  let stopped = false;
  if (isWebScheme(scheme)) {
    // Else a link for an app that is not installed waits for it and blames the domain.
    await appBundlePath(udid, bundleId, launch.errorCode);
  } else {
    await assertAppDeclaresScheme(udid, bundleId, scheme, launch.errorCode);
    await (prepared = prepare());
    if (launch.stop && (await isTvOsSimulator(udid).catch(() => false))) {
      await launch.stop();
      stopped = true;
    }
    const launched = await launchWithHelper({
      udid,
      bundleId,
      url,
      terminate: launch.stop !== undefined && !stopped,
      launchArgs: launch.launchArgs,
      appEnv: appEnvFromSimctlEnv(launch.launchEnv),
      errorCode: launch.errorCode,
    });
    if (launched === true) return { byHelper: true };
    if (launch.launchArgs?.length) {
      throw new InvalidToolInputError(
        "Launch arguments and a `url` cannot be combined on this simulator: the launch helper " +
          "cannot be used, and the fallback passes no arguments. " +
          `${stopped ? "" : "Nothing was stopped or launched. "}` +
          `Drop the launch arguments or the \`url\`. ${launched}`,
        { failure_stage: "ios_launch_url_fallback_with_args" }
      );
    }
    await simctl(udid, [
      "spawn",
      udid,
      "defaults",
      "write",
      "com.apple.launchservices.schemeapproval",
      // Looked up by the scheme as the URL spells it: an approval under another casing still prompts.
      `com.apple.CoreSimulator.CoreSimulatorBridge-->${writtenUrlScheme(url)}`,
      "-string",
      bundleId,
    ]).catch((err: unknown) => {
      throw new FailureError(
        `Could not approve the URL scheme '${scheme}' for ${bundleId} on ${udid}, so the URL was not opened.`,
        {
          error_code: launch.errorCode,
          failure_stage: "ios_launch_url_scheme_approval",
          failure_area: "tool_server",
          error_kind: "subprocess",
          ...subprocessFailureMetadata(err, "xcrun_simctl"),
        },
        { cause: err instanceof Error ? err : new Error(String(err)) }
      );
    });
  }
  if (!stopped) await launch.stop?.();
  const [, appsBefore] = await Promise.all([
    prepared ?? prepare(),
    launch.stop ? undefined : localIosHost.listRunningBundleIds(udid).catch(() => undefined),
  ]);
  try {
    await simctl(udid, ["openurl", udid, url], 30_000);
  } catch (err) {
    if (err instanceof XcodeFirstLaunchPendingError) throw err;
    const timedOut = (err as { killed?: boolean }).killed === true;
    throw new FailureError(
      timedOut
        ? `Opening the URL in ${bundleId} on ${udid} did not finish within 30s.`
        : `Failed to open the URL in ${bundleId} on ${udid}.`,
      {
        error_code: launch.errorCode,
        failure_stage: "ios_launch_url_simctl_openurl",
        failure_area: "tool_server",
        error_kind: timedOut ? "timeout" : "subprocess",
        ...subprocessFailureMetadata(err, "xcrun_simctl"),
      },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }
  if (launch.stop || appsBefore?.has(bundleId) === false) return { byHelper: false };
  return { byHelper: false, ranBefore: { apps: appsBefore } };
}

async function simctl(udid: string, args: string[], timeout = 15_000): Promise<string> {
  const { stdout } = await execFileAsync("xcrun", await simctlArgsForUdid(udid, args), {
    timeout,
    killSignal: SIMCTL_KILL_SIGNAL,
  });
  return stdout;
}

/** The app's bundle on the simulator; fails when it is not installed. */
async function appBundlePath(
  udid: string,
  bundleId: string,
  errorCode: FailureCode
): Promise<string> {
  try {
    return (await simctl(udid, ["get_app_container", udid, bundleId, "app"])).trim();
  } catch (err) {
    if (err instanceof XcodeFirstLaunchPendingError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    if (/no such file or directory|is not installed/i.test(detail)) {
      throw new InvalidToolInputError(
        `${bundleId} is not installed on ${udid}. Install it with reinstall-app.`,
        { failure_stage: "ios_launch_url_app_container", error_kind: "not_found" }
      );
    }
    throw new FailureError(
      `Could not find ${bundleId} on ${udid}, so the URL was not opened.`,
      {
        error_code: errorCode,
        failure_stage: "ios_launch_url_app_container",
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(err, "xcrun_simctl"),
      },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }
}

async function assertAppDeclaresScheme(
  udid: string,
  bundleId: string,
  scheme: string,
  errorCode: FailureCode
): Promise<void> {
  const appPath = await appBundlePath(udid, bundleId, errorCode);
  let schemes: string[];
  try {
    schemes = await declaredUrlSchemes(path.join(appPath, "Info.plist"));
  } catch (err) {
    throw new FailureError(
      `Could not read the URL schemes of ${bundleId} on ${udid}, so the URL was not opened.`,
      {
        error_code: errorCode,
        failure_stage: "ios_launch_url_info_plist",
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(err, "unknown"),
      },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }
  if (schemes.includes(scheme)) return;
  throw new InvalidToolInputError(
    `${bundleId} does not declare the URL scheme '${scheme}', so a link with it would not open ` +
      "the app. Add it to CFBundleURLTypes in the app's Info.plist (CFBundleURLSchemes), rebuild, " +
      "and reinstall. The app was not stopped.",
    { failure_stage: "ios_launch_url_scheme_undeclared" }
  );
}

/**
 * After the URL was opened: fail unless `bundleId` came to the front. A link
 * can open another app while `simctl openurl` reports success. When the system
 * routed the URL to an app that may have been in front before it
 * (`opened.ranBefore`), no other app may come forward while the system could
 * still bring one. When the home screen or no app is in front at the end, or
 * the app in front cannot be read (a busy reader can miss the wait), the app's
 * process tells a crash from an app left in the background. A system alert
 * over the app cannot tell the app's own prompt from one that asks to open the
 * link in another app, so a running app under one passes with the returned
 * note. An Apple TV names no system alert: under one, it names its system
 * shell in front, so a running app with the shell in front passes with a note
 * too. So does a running app when its reader names no app at all.
 *
 * `stopped`: the app was stopped before the URL was opened, as restart-app
 * does. The error then says when the app is not running, since an agent would
 * otherwise take it to be still up behind the app in front.
 */
export async function assertIosUrlLaunchInFront(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string,
  url: string,
  signal?: AbortSignal,
  opened?: IosUrlOpened,
  stopped = false
): Promise<string | undefined> {
  const appsBefore = opened?.ranBefore?.apps;
  const hold: IosFrontHold | undefined = opened?.ranBefore && {
    ms: ROUTED_URL_HOLD_MS,
    newAppMs: ROUTED_URL_NEW_APP_HOLD_MS,
    otherAppStarting: async () => {
      if (!appsBefore) return false;
      const apps = await localIosHost.listRunningBundleIds(device.id);
      return [...apps].some((app) => app !== bundleId && !appsBefore.has(app));
    },
  };
  const verdict = await awaitIosAppInFront(registry, device, bundleId, signal, {
    timeoutMs: URL_IN_FRONT_TIMEOUT_MS,
    hold,
    readTv: true,
  });
  if (verdict === "in-front" || signal?.aborted) return undefined;
  const byHelper = opened?.byHelper ?? false;
  const front =
    typeof verdict === "string" ? undefined : "other" in verdict ? verdict.other : verdict.covered;
  // Another app in front says enough; the home screen or no app does not.
  const otherApp = front?.bundleId !== undefined && !isSystemApp(front.bundleId);
  if (typeof verdict === "object" && "other" in verdict && otherApp) {
    const gone =
      stopped && (await runningAppPid(device.id, bundleId).catch(() => undefined)) === null;
    throw notInFront(bundleId, url, verdict.other, byHelper, gone);
  }
  const pid = await runningAppPid(device.id, bundleId).catch(() => undefined);
  if (pid === null) throw notRunning(bundleId, url, front, byHelper);
  if (verdict === "unknown") return undefined;
  if (verdict === "unnamed") return TV_UNNAMED_NOTE;
  if ("covered" in verdict) return byHelper ? HELPER_COVERED_NOTE : COVERED_NOTE;
  if (isTvShell(verdict.other.bundleId)) return TV_SHELL_NOTE;
  throw notInFront(bundleId, url, verdict.other, byHelper, false);
}

function whyNotOpened(url: string, byHelper: boolean, running = false): string {
  if (byHelper) {
    return running
      ? "Argent gave the URL to the app itself, but the app did not come to the front."
      : "Argent gave the URL to the app itself, so the app may have exited at start.";
  }
  const scheme = urlScheme(url) ?? "";
  return isWebScheme(scheme)
    ? "An http(s) link opens the app only when the app is associated with the link's domain; otherwise the system opens it elsewhere."
    : `If another installed app declares the scheme '${scheme}', the system may have opened that one.`;
}

const COVERED_NOTE =
  "A system alert covers the app. Use `describe` to check whether the app needs input or the system is waiting for permission to open the URL in another app.";
const HELPER_COVERED_NOTE =
  "A system alert covers the app. Use `describe` to read it before continuing.";
const TV_SHELL_NOTE =
  "The app runs, but the Apple TV names its system shell in front, as it does while a system dialog covers the app. Use `describe` to read the screen before continuing.";
const TV_UNNAMED_NOTE =
  "The app runs, but Argent could not read which app is in front of the Apple TV. Take a screenshot to check. If `describe` also names no app, shut down and boot the simulator.";

/** What is in front, for an error. */
function frontText(bundleId: string, front: AXForegroundAppResponse): string {
  const app =
    front.bundleId === bundleId
      ? "a system alert is showing over it"
      : isTvShell(front.bundleId)
        ? "the system shell is in front, as under a system dialog"
        : isSystemApp(front.bundleId)
          ? "the home screen is in front"
          : front.bundleId
            ? `${front.bundleId} is in front`
            : "no app is named in front";
  return front.alertVisible && front.bundleId !== bundleId
    ? `${app}, and a system alert is showing`
    : app;
}

/** What to look at: an alert not of the app may ask to open the URL in another app. */
function advice(
  url: string,
  front: AXForegroundAppResponse | undefined,
  byHelper: boolean,
  running: boolean
): string {
  if (byHelper || !front?.alertVisible) return whyNotOpened(url, byHelper, running);
  return "Read the screen with describe: the alert may ask to open the URL in another app.";
}

/** The app does not run after the URL was opened. */
function notRunning(
  bundleId: string,
  url: string,
  front: AXForegroundAppResponse | undefined,
  byHelper: boolean
): FailureError {
  const inFront = front
    ? frontText(bundleId, front)
    : "Argent could not read which app is in front";
  const unread = !front && !byHelper ? "A system alert may be asking to open the URL. " : "";
  return new FailureError(
    `${bundleId} was not running after opening the URL: ${inFront}. ${unread}` +
      advice(url, front, byHelper, false),
    {
      error_code: FAILURE_CODES.IOS_LAUNCH_URL_NOT_IN_FRONT,
      failure_stage: "ios_launch_url_not_running",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

/** The app runs, but another app, the home screen, or no app is in front. */
function notInFront(
  bundleId: string,
  url: string,
  front: AXForegroundAppResponse,
  byHelper: boolean,
  stoppedAndGone: boolean
): FailureError {
  const gone = stoppedAndGone ? ` ${bundleId} was stopped first and is not running now.` : "";
  return new FailureError(
    `${bundleId} was not in front after opening the URL: ${frontText(bundleId, front)}. ` +
      advice(url, front, byHelper, true) +
      gone,
    {
      error_code: FAILURE_CODES.IOS_LAUNCH_URL_NOT_IN_FRONT,
      failure_stage: "ios_launch_url_not_in_front",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}
