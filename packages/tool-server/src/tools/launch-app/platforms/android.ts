import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { adbShell, shellQuote, isAndroidTv } from "../../../utils/adb";
import { apksimLauncherActivity, isApksim, rememberLaunchedApp } from "../../../utils/apksim";
import { attachAndroidNetworkInspectorToLaunch } from "../../../blueprints/android-network-inspector";
import type { LaunchAppParams, LaunchAppResult } from "../types";
import { similarPackages } from "./similar-packages";

// `am start -W` always prints a `Status:` banner, so a positive match on
// `Status: ok` beats scanning for keywords like "Error": those false-fail on
// benign class names (`com.example.ErrorReportingActivity` in the `Activity:`
// line) and false-succeed on `Status: null` when the activity dies in onCreate.
// `Status: timeout` is a start too: Android prints a status only for an
// activity it started, and `timeout` when that activity did not draw its first
// frame before the system stopped waiting (its idle timeout: 10 s times
// `ro.hw_timeout_multiplier`), which a slow cold start on a phone can take.
// That case returns a note: the app may not be on screen yet.
export function assertAmStartOk(out: string): string | undefined {
  if (/Status:\s*timeout/i.test(out)) {
    return "Android started the app, but its launch wait ended first (Status: timeout). Wait for the app's screen before the next action.";
  }
  if (!/Status:\s*ok/i.test(out)) {
    throw new FailureError(`am start failed: ${out.trim()}`, {
      error_code: FAILURE_CODES.ANDROID_LAUNCH_AM_START_FAILED,
      failure_stage: "android_launch_am_start",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });
  }
  // "Warning: Activity not started, its current task has been brought to the
  // front" also comes with Status: ok. A singleTask or singleTop activity then
  // still gets the intent in onNewIntent; a standard one does not.
  return undefined;
}

// Normalize a user-supplied `activity` into a `pkg/Activity` component for
// `am start -n`. A bare class name must be made relative (`${pkg}/.MainActivity`):
// `${pkg}/MainActivity` is read as a default-package class and rejected with
// "no match". Shared with restart-app so the two can't drift.
export function normalizeActivityComponent(bundleId: string, activity: string): string {
  if (activity.includes("/")) return activity;
  if (activity.startsWith(".")) return `${bundleId}/${activity}`;
  if (activity.includes(".")) return `${bundleId}/${activity}`;
  return `${bundleId}/.${activity}`;
}

// The resolved component is the last non-empty line of `resolve-activity
// --brief` output; null when no line names a concrete component.
function parseResolvedActivity(raw: string): string | null {
  const last = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  // null rather than throw, so a TV LEANBACK attempt can fall through to the
  // plain LAUNCHER in resolveLauncherActivity, which throws only after both fail.
  if (!last || !/^[\w.]+\/[\w.$]+$/.test(last)) return null;
  // `resolve-activity` returns the system chooser (`android/...Resolver` or
  // `...ChooserActivity`) when the package has no activity for the requested
  // category (common for leanback-only apps); it matches the component shape but
  // is not the app's launcher. Treat it as unresolved so the fallback continues
  // instead of launching the chooser and reporting success. Anchored to the
  // `android/` system package so an app's own `.ResolverActivity` still passes.
  if (/^android\/.*(Resolver|Chooser)Activity$/.test(last)) return null;
  return last;
}

const LAUNCHER = "android.intent.category.LAUNCHER";
const LEANBACK_LAUNCHER = "android.intent.category.LEANBACK_LAUNCHER";

// `isTv` resolves against LEANBACK_LAUNCHER first: Android TV apps often declare
// no phone LAUNCHER, so a plain resolve returns the system resolver or nothing.
// Falls back to the standard LAUNCHER so apps shipping both still launch.
// Returns the category the activity was resolved for, so the launch can start it
// the way a launcher does (see `launcherStartArgs`).
export async function resolveLauncherActivity(
  udid: string,
  bundleId: string,
  isTv = false
): Promise<{ component: string; category: string }> {
  // Surfaced in the failure message, e.g. to show only the system resolver matched.
  let lastRaw = "";
  const resolveFor = async (category?: string): Promise<string | null> => {
    const intent = category ? ` -c ${shellQuote(category)}` : "";
    const raw = await adbShell(
      udid,
      `cmd package resolve-activity --brief${intent} ${shellQuote(bundleId)}`,
      { timeoutMs: 10_000 }
    );
    lastRaw = raw;
    return parseResolvedActivity(raw);
  };

  if (isTv) {
    const leanback = await resolveFor(LEANBACK_LAUNCHER);
    if (leanback) return { component: leanback, category: LEANBACK_LAUNCHER };
  }
  const launcher = await resolveFor();
  if (launcher) return { component: launcher, category: LAUNCHER };
  if (await isApksim(udid)) {
    const activity = await apksimLauncherActivity(udid, bundleId);
    return { component: normalizeActivityComponent(bundleId, activity), category: LAUNCHER };
  }

  const pmPath = await adbShell(udid, `pm path ${shellQuote(bundleId)}; true`);
  throw new FailureError(
    `Could not resolve a ${isTv ? "LEANBACK_LAUNCHER or LAUNCHER" : "LAUNCHER"} activity for ${bundleId}. ` +
      (pmPath.includes("package:")
        ? `It is installed but declares no such activity: pass an explicit \`activity\`. `
        : await notInstalledHint(udid, bundleId, isTv)) +
      `(resolve-activity output: ${lastRaw.trim() || "empty"})`,
    {
      error_code: FAILURE_CODES.ANDROID_LAUNCH_ACTIVITY_RESOLVE_FAILED,
      failure_stage: "android_launch_resolve_activity",
      failure_area: "tool_server",
      error_kind: "subprocess",
    }
  );
}

async function notInstalledHint(udid: string, bundleId: string, isTv: boolean): Promise<string> {
  const install = "install it with `reinstall-app`";
  const similar = similarPackages(bundleId, await launchablePackages(udid, isTv));
  if (similar.length === 0) return `It is not installed on ${udid}: ${install}. `;
  return (
    `It is not installed on ${udid}. Similar installed apps: ${similar.join(", ")}. ` +
    `Retry with one of these, or ${install}. `
  );
}

async function launchablePackages(udid: string, isTv: boolean): Promise<string[]> {
  const categories = isTv ? [LEANBACK_LAUNCHER, LAUNCHER] : [LAUNCHER];
  const packages: string[] = [];
  for (const category of categories) {
    const raw = await adbShell(
      udid,
      `cmd package query-activities --brief -a android.intent.action.MAIN -c ${shellQuote(category)}; true`,
      { timeoutMs: 10_000 }
    ).catch(() => "");
    for (const line of raw.split("\n")) {
      const pkg = /^([\w.]+)\/[\w.$]+$/.exec(line.trim())?.[1];
      if (pkg) packages.push(pkg);
    }
  }
  return packages;
}

/**
 * Once `network-capture-start` has started native network capture for an app,
 * the capture follows the app into each process that launch-app and
 * restart-app start, until `network-capture-stop`. The note in the launch
 * result tells the caller whether the new process is instrumented, why capture
 * did not follow it, or that it is stopped. Best effort: a launch never fails
 * because capture could not follow it.
 */
export async function followNativeNetworkCapture(
  udid: string,
  bundleId: string
): Promise<{ networkCapture?: string }> {
  try {
    const note = await attachAndroidNetworkInspectorToLaunch(udid, bundleId);
    return note ? { networkCapture: note } : {};
  } catch (err) {
    process.stderr.write(
      `[${udid}:${bundleId}] native network capture did not follow the launch: ${
        err instanceof Error ? err.message : String(err)
      }\n`
    );
    return {};
  }
}

// A launcher starts an app with the MAIN action and its launcher category, and an
// app can tell that start apart from a bare component start: an Expo development
// build reopens its last project only for a MAIN start, and shows its own
// launcher screen otherwise. An explicit `activity` gets no action or category,
// since it need not be a launcher activity.
export function launcherStartArgs(category: string | null): string {
  return category ? ` -a android.intent.action.MAIN -c ${shellQuote(category)}` : "";
}

/**
 * Before restart-app stops the app: fail when no activity of it would take the
 * URL, or when more than one would and Android would show its chooser (see
 * {@link wouldShowChooser}). `am start` with the package reaches only an
 * activity whose VIEW filter has category DEFAULT, which query-activities marks
 * `isDefault=true`. With `activity` the intent names the activity and reaches
 * it whatever its filters, so nothing is checked. Output Argent cannot read
 * leaves the decision to `am start`.
 */
export async function assertAndroidAppTakesUrl(
  udid: string,
  bundleId: string,
  url: string,
  activity: string | undefined,
  errorCode: FailureCode
): Promise<void> {
  if (activity) return;
  const out = await queryUrlActivities(udid, bundleId, url);
  if (await wouldShowChooser(udid, bundleId, url, out)) {
    throw severalActivitiesTakeUrl(bundleId, errorCode, "The app was not stopped.");
  }
  if (/isDefault=true/.test(out) || !/activities found/i.test(out)) return;
  throw await urlNotTaken(
    udid,
    bundleId,
    errorCode,
    "android_restart_url_not_taken",
    ". The app was not stopped."
  );
}

/**
 * Before launch-app or open-url sends the URL to the app: fail when Android
 * would show its chooser instead of giving the link to the app (see
 * {@link wouldShowChooser}). With `activity` there is no chooser.
 */
export async function assertNoAndroidUrlChooser(
  udid: string,
  bundleId: string,
  url: string,
  activity: string | undefined,
  errorCode: FailureCode
): Promise<void> {
  if (activity) return;
  const out = await queryUrlActivities(udid, bundleId, url);
  if (await wouldShowChooser(udid, bundleId, url, out)) {
    throw severalActivitiesTakeUrl(bundleId, errorCode, "The link was not sent.");
  }
}

/**
 * query-activities output for the `VIEW` intent {@link startAndroidAppWithUrl}
 * sends, or "" when it fails. Not `--brief`, which leaves out whether an
 * activity is exported and the permission it needs. Also "" for a `content:`
 * URL: `am start` matches the MIME type its provider reports, and
 * query-activities does not.
 */
async function queryUrlActivities(udid: string, bundleId: string, url: string): Promise<string> {
  if (url.startsWith("content:")) return "";
  return adbShell(udid, `cmd package query-activities ${viewIntent(url, bundleId)}; true`, {
    timeoutMs: 10_000,
  }).catch(() => "");
}

function viewIntent(url: string, bundleId: string): string {
  return `-a android.intent.action.VIEW -d ${shellQuote(url)} ${shellQuote(bundleId)}`;
}

/**
 * Android shows its chooser when more than one activity `am start` reaches
 * takes the intent, unless one ranks first or the user picked one with
 * "Always". resolve-activity applies those rules, and names the system's
 * resolver activity when the user must choose.
 *
 * It names the resolver also when the shell can start only one of them: the
 * resolver leaves out an activity that is not exported or needs a permission
 * the caller lacks, then each one with a lower priority than the first, and
 * opens a single remaining one without asking. So resolve-activity runs only
 * when `queryOut`, the query-activities output (highest priority first), lists
 * two or more such activities.
 *
 * `am start` resolves with MATCH_DEFAULT_ONLY (65536). An activity that takes
 * the link but lacks category DEFAULT would otherwise join the set, and Android
 * would drop an "Always" choice made for the smaller set and name its resolver.
 * The flag is given only when there is such an activity: Android 9 and older do
 * not know `--query-flags`. With one there, the output cannot be read, and
 * `am start` decides.
 */
async function wouldShowChooser(
  udid: string,
  bundleId: string,
  url: string,
  queryOut: string
): Promise<boolean> {
  const startable = queryOut
    .split(/^\s*Activity #\d+:/m)
    .filter(
      (activity) =>
        /\bisDefault=true\b/.test(activity) &&
        /\bexported=true\b/.test(activity) &&
        !/\bpermission=/.test(activity)
    );
  const priority = (activity: string) => /\bpriority=(-?\d+)/.exec(activity)?.[1];
  const first = startable.filter((activity) => priority(activity) === priority(startable[0]!));
  if (first.length < 2) return false;
  const defaultOnly = /\bisDefault=false\b/.test(queryOut) ? "--query-flags 65536 " : "";
  const resolved = await adbShell(
    udid,
    `cmd package resolve-activity --brief ${defaultOnly}${viewIntent(url, bundleId)}; true`,
    { timeoutMs: 10_000 }
  ).catch(() => "");
  const component = resolved.trim().split("\n").pop()?.trim() ?? "";
  return /^android\/\S*(Resolver|Chooser)Activity$/.test(component);
}

function severalActivitiesTakeUrl(
  bundleId: string,
  errorCode: FailureCode,
  ending: string
): FailureError {
  return new FailureError(
    `More than one activity of ${bundleId} accepts the URL, so Android would show a chooser ` +
      `instead of giving the link to the app. ${ending} To give the link to one of them, ` +
      "call launch-app or restart-app with `activity`.",
    {
      error_code: errorCode,
      failure_stage: "android_launch_url_several_activities",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/**
 * No activity of the app took the URL: the app is not installed, or none accepts
 * the link. `stage` is for the second case, and tells whether the app was
 * stopped first.
 */
async function urlNotTaken(
  udid: string,
  bundleId: string,
  errorCode: FailureCode,
  stage: "android_restart_url_not_taken" | "android_launch_url_unresolved",
  ending: string
): Promise<FailureError> {
  const pmPath = await adbShell(udid, `pm path ${shellQuote(bundleId)}; true`);
  if (!pmPath.includes("package:")) {
    return new FailureError(
      `Could not open the URL in ${bundleId}. ` +
        (await notInstalledHint(udid, bundleId, await isAndroidTv(udid))).trim(),
      {
        error_code: errorCode,
        failure_stage: "android_launch_url_not_installed",
        failure_area: "tool_server",
        error_kind: "not_found",
      }
    );
  }
  return new FailureError(
    `${bundleId} has no activity that accepts the URL. Check the intent filter in its manifest ` +
      `(action VIEW, category DEFAULT, and the URL's scheme and host)${ending}`,
    {
      error_code: errorCode,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "subprocess",
    }
  );
}

/**
 * `am start -W` with a `VIEW` intent for `url`, scoped to the app's package as
 * a link a user opens is: the app's intent filter must accept it. No
 * `BROWSABLE` category, which a filter with only `VIEW` and `DEFAULT` would
 * reject. An `activity` targets that component and skips the filter. A running
 * activity that takes the intent receives it in `onNewIntent`. Returns the note
 * of {@link assertAmStartOk}.
 * A failed start reports `errorCode`.
 */
export async function startAndroidAppWithUrl(
  udid: string,
  bundleId: string,
  url: string,
  activity: string | undefined,
  errorCode: FailureCode
): Promise<string | undefined> {
  const target = activity
    ? `-n ${shellQuote(normalizeActivityComponent(bundleId, activity))}`
    : shellQuote(bundleId);
  // Older Android exits 0 on a failed start and newer exits non-zero, so the
  // output alone decides, with stderr merged into it.
  const out = await adbShell(
    udid,
    `am start -W -a android.intent.action.VIEW -d ${shellQuote(url)} ${target} 2>&1 || true`,
    { timeoutMs: 30_000 }
  );
  if (/unable to resolve Intent|No Activity found/i.test(out)) {
    throw await urlNotTaken(
      udid,
      bundleId,
      errorCode,
      "android_launch_url_unresolved",
      `: ${out.trim()}`
    );
  }
  // More than one of the app's activities accepts the intent: the system's chooser is up.
  if (/^Activity:\s*android\/\S*(Resolver|Chooser)Activity\s*$/m.test(out)) {
    throw new FailureError(
      `Android shows a chooser, because more than one activity of ${bundleId} accepts the URL, ` +
        "so the link did not reach the app. Close it with the back button. To give the link to one " +
        "of them, call launch-app or restart-app with `activity`.",
      {
        error_code: errorCode,
        failure_stage: "android_launch_url_chooser",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  try {
    return assertAmStartOk(out);
  } catch (err) {
    if (errorCode === FAILURE_CODES.ANDROID_LAUNCH_AM_START_FAILED) throw err;
    throw new FailureError((err as Error).message, {
      error_code: errorCode,
      failure_stage: "android_launch_url_am_start",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });
  }
}

export const androidImpl: PlatformImpl<
  Record<string, unknown>,
  LaunchAppParams,
  LaunchAppResult
> = {
  requires: ["adb"],
  handler: async (_services, params) => {
    if (params.url !== undefined) {
      await assertNoAndroidUrlChooser(
        params.udid,
        params.bundleId,
        params.url,
        params.activity,
        FAILURE_CODES.ANDROID_LAUNCH_AM_START_FAILED
      );
      const note = await startAndroidAppWithUrl(
        params.udid,
        params.bundleId,
        params.url,
        params.activity,
        FAILURE_CODES.ANDROID_LAUNCH_AM_START_FAILED
      );
      const capture = await followNativeNetworkCapture(params.udid, params.bundleId);
      return { launched: true, bundleId: params.bundleId, ...(note && { note }), ...capture };
    }
    // Resolve a concrete component on every path so the launch can use
    // `am start -W`, which blocks until the activity is drawn; otherwise
    // describe/tap can race a still-forking process.
    let component: string;
    let category: string | null = null;
    if (params.activity) {
      component = normalizeActivityComponent(params.bundleId, params.activity);
    } else {
      // TV apps often declare only a LEANBACK_LAUNCHER activity.
      const isTv = await isAndroidTv(params.udid);
      ({ component, category } = await resolveLauncherActivity(params.udid, params.bundleId, isTv));
    }
    const start = `am start -W${launcherStartArgs(category)} -n ${shellQuote(component)}`;
    const out = await adbShell(params.udid, start, {
      timeoutMs: 30_000,
    });
    const note = assertAmStartOk(out);
    rememberLaunchedApp(params.udid, params.bundleId);
    const capture = await followNativeNetworkCapture(params.udid, params.bundleId);
    return { launched: true, bundleId: params.bundleId, ...(note && { note }), ...capture };
  },
};
