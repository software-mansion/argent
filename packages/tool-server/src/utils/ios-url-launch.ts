import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type DeviceInfo,
  type FailureCode,
  type Registry,
} from "@argent/registry";
import type { AXForegroundAppResponse } from "../blueprints/ax-service";
import { awaitIosAppInFront } from "./ios-front-app";
import { InvalidToolInputError } from "./capability";
import { XcodeFirstLaunchPendingError } from "./dependency-errors";
import { simctlArgsForUdid } from "./ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "./simctl-config";
import { armSimulator } from "./simulator-watcher";
import { declaredUrlSchemes, isWebScheme, urlScheme, writtenUrlScheme } from "./url-schemes";

const execFileAsync = promisify(execFile);

/**
 * How long a launch with a URL waits for the app in front before it fails. A
 * plain launch waits less and never fails on it; a URL can open another app,
 * so here the wait decides the result, and a slow cold start must not fail it.
 */
const URL_IN_FRONT_TIMEOUT_MS = 15_000;

export interface IosSimulatorUrlLaunch {
  udid: string;
  bundleId: string;
  /**
   * Resolved: secret placeholders already substituted. Has a scheme: callers
   * check it first, as `withLaunchUrl` does, and own the message for a URL without one.
   */
  url: string;
  /** Stops the app first, so the URL is its launch link. Without it a running app receives the URL. */
  stop?: () => Promise<void>;
  /** Settled before the URL is opened: work the launch needs done, run alongside the stop. */
  ready?: Promise<unknown>;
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
 */
export async function launchIosSimulatorAppWithUrl(launch: IosSimulatorUrlLaunch): Promise<void> {
  const { udid, bundleId, url } = launch;
  const scheme = urlScheme(url)!;
  if (!isWebScheme(scheme)) {
    await assertAppDeclaresScheme(udid, bundleId, scheme, launch.errorCode);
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
  await launch.stop?.();
  await launch.ready;
  // `simctl launch` arms the simulator through the dispatch; here the app starts outside it.
  await armSimulator(udid);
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
}

async function simctl(udid: string, args: string[], timeout = 15_000): Promise<string> {
  const { stdout } = await execFileAsync("xcrun", await simctlArgsForUdid(udid, args), {
    timeout,
    killSignal: SIMCTL_KILL_SIGNAL,
  });
  return stdout;
}

async function assertAppDeclaresScheme(
  udid: string,
  bundleId: string,
  scheme: string,
  errorCode: FailureCode
): Promise<void> {
  let appPath: string;
  try {
    appPath = (await simctl(udid, ["get_app_container", udid, bundleId, "app"])).trim();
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
      `Could not read the URL schemes of ${bundleId} on ${udid}, so the URL was not opened.`,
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
  if ((await declaredUrlSchemes(path.join(appPath, "Info.plist"))).includes(scheme)) return;
  throw new InvalidToolInputError(
    `${bundleId} does not declare the URL scheme '${scheme}', so a link with it would not open ` +
      "the app. Add it to CFBundleURLTypes in the app's Info.plist (CFBundleURLSchemes), rebuild, " +
      "and reinstall. The app was not stopped.",
    { failure_stage: "ios_launch_url_scheme_undeclared" }
  );
}

/**
 * After the URL was opened: fail unless `bundleId` came to the front. A link
 * can open another app, or wait behind a prompt that names another app, while
 * `simctl openurl` reports success. When the accessibility service gives no
 * answer (an Apple TV runs none, and a busy one can miss the wait), the app's
 * process decides: an app that does not run did not open the link.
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
  stopped = false
): Promise<void> {
  const verdict = await awaitIosAppInFront(
    registry,
    device,
    bundleId,
    signal,
    URL_IN_FRONT_TIMEOUT_MS
  );
  if (verdict === "in-front" || signal?.aborted) return;
  if (verdict !== "unknown") {
    const gone = stopped && (await iosAppRunning(device.id, bundleId)) === false;
    throw notInFront(bundleId, url, verdict.other, gone);
  }
  if ((await iosAppRunning(device.id, bundleId)) !== false) return;
  throw new FailureError(
    `${bundleId} was not running after opening the URL, and Argent could not read which app ` +
      `is in front. A system alert may be asking to open the URL. ${whyNotOpened(url)}`,
    {
      error_code: FAILURE_CODES.IOS_LAUNCH_URL_NOT_IN_FRONT,
      failure_stage: "ios_launch_url_not_running",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

/** Whether the app has a running process; undefined when the simulator cannot say. */
async function iosAppRunning(udid: string, bundleId: string): Promise<boolean | undefined> {
  let list: string;
  try {
    list = await simctl(udid, ["spawn", udid, "launchctl", "list"]);
  } catch {
    return undefined;
  }
  // `<pid>\t<status>\tUIKitApplication:<bundle id>[<id>][...]`, with `-` for no process.
  const label = `\tUIKitApplication:${bundleId}[`;
  return list.split("\n").some((line) => line.includes(label) && /^\d+\t/.test(line));
}

function whyNotOpened(url: string): string {
  const scheme = urlScheme(url) ?? "";
  return isWebScheme(scheme)
    ? "An http(s) link opens the app only when the app is associated with the link's domain; otherwise the system opens it elsewhere."
    : `If another installed app declares the scheme '${scheme}', the system may have opened that one.`;
}

function notInFront(
  bundleId: string,
  url: string,
  front: AXForegroundAppResponse,
  stoppedAndGone: boolean
): FailureError {
  const inFront = front.bundleId ? `${front.bundleId} is in front` : "no app is named in front";
  const alert = front.alertVisible ? ", and a system alert is showing" : "";
  const gone = stoppedAndGone ? ` ${bundleId} was stopped first and is not running now.` : "";
  return new FailureError(
    `${bundleId} was not in front after opening the URL: ${inFront}${alert}. ${whyNotOpened(url)}${gone}`,
    {
      error_code: FAILURE_CODES.IOS_LAUNCH_URL_NOT_IN_FRONT,
      failure_stage: "ios_launch_url_not_in_front",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}
