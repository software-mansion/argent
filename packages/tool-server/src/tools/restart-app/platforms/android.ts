import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { adbShell, shellQuote, isAndroidTv } from "../../../utils/adb";
import { rememberLaunchedApp } from "../../../utils/apksim";
import { launchNote, prepareCloudAndroidMetro } from "../../../utils/cloud-android/metro";
import {
  assertAmStartOk,
  assertAndroidAppTakesUrl,
  followNativeNetworkCapture,
  launcherStartArgs,
  normalizeActivityComponent,
  resolveLauncherActivity,
  startAndroidAppWithUrl,
} from "../../launch-app/platforms/android";
import type { RestartAppParams, RestartAppResult } from "../types";

export const androidImpl: PlatformImpl<
  Record<string, unknown>,
  RestartAppParams,
  RestartAppResult
> = {
  requires: ["adb"],
  handler: async (_services, params) => {
    const { udid, bundleId, activity } = params;
    if (params.url !== undefined) {
      // As on iOS: a link the app does not take fails before the app is stopped.
      await assertAndroidAppTakesUrl(
        udid,
        bundleId,
        params.url,
        activity,
        FAILURE_CODES.ANDROID_RESTART_FAILED
      );
    }
    const metroNote = await prepareCloudAndroidMetro(udid, params);
    await adbShell(udid, `am force-stop ${shellQuote(bundleId)}`, { timeoutMs: 15_000 });
    if (params.url !== undefined) {
      const note = await startAndroidAppWithUrl(
        udid,
        bundleId,
        params.url,
        activity,
        FAILURE_CODES.ANDROID_RESTART_FAILED
      );
      const capture = await followNativeNetworkCapture(udid, bundleId);
      return { restarted: true, bundleId, ...launchNote(note, metroNote), ...capture };
    }
    let component: string;
    let category: string | null = null;
    if (activity) {
      component = normalizeActivityComponent(bundleId, activity);
    } else {
      const isTv = await isAndroidTv(udid);
      ({ component, category } = await resolveLauncherActivity(udid, bundleId, isTv));
    }
    const start = `am start -W${launcherStartArgs(category)} -n ${shellQuote(component)}`;
    const out = await adbShell(udid, start, {
      timeoutMs: 30_000,
    });
    let note: string | undefined;
    try {
      note = assertAmStartOk(out);
    } catch (err) {
      throw new FailureError(
        `relaunch failed: ${err instanceof Error ? err.message : String(err)}`,
        {
          error_code: FAILURE_CODES.ANDROID_RESTART_FAILED,
          failure_stage: "android_restart_am_start",
          failure_area: "tool_server",
          error_kind: "subprocess",
        },
        { cause: err instanceof Error ? err : new Error(String(err)) }
      );
    }
    rememberLaunchedApp(udid, bundleId);
    const capture = await followNativeNetworkCapture(udid, bundleId);
    return { restarted: true, bundleId, ...launchNote(note, metroNote), ...capture };
  },
};
