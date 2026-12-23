import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { runAdb } from "../../../utils/adb";
import { isApksim, unsupportedOnApksim } from "../../../utils/apksim";
import { launchNote, prepareCloudAndroidMetro } from "../../../utils/cloud-android/metro";
import { assertHasScheme } from "../../../utils/launch-url";
import {
  followNativeNetworkCapture,
  startAndroidAppWithUrl,
} from "../../launch-app/platforms/android";
import type { OpenUrlParams, OpenUrlResult, OpenUrlServices } from "../types";
import { httpDeepLinkNote } from "../deep-link-note";

const EXIT_MARKER = "argent-am-start-exit:";
const EXIT_STATUS = new RegExp(`${EXIT_MARKER}(\\d+)\\s*$`);

async function rethrowUnlessApksim(udid: string, err: unknown): Promise<never> {
  if (await isApksim(udid)) throw unsupportedOnApksim("opening URLs");
  throw err;
}

export const androidImpl: PlatformImpl<OpenUrlServices, OpenUrlParams, OpenUrlResult> = {
  requires: ["adb"],
  handler: async (_services, params) => {
    if (params.bundleId !== undefined) {
      // Asked first: apksim refuses the launch command's shell operators, which
      // would read as a failed launch.
      if (await isApksim(params.udid)) throw unsupportedOnApksim("opening URLs");
      assertHasScheme(params.url, params.url);
      const metroNote = await prepareCloudAndroidMetro(params.udid, params);
      // The intent `launch-app` with `url` sends: a running activity that
      // takes it receives it in `onNewIntent`.
      const note = await startAndroidAppWithUrl(
        params.udid,
        params.bundleId,
        params.url,
        undefined,
        FAILURE_CODES.ANDROID_OPEN_URL_FAILED
      );
      const capture = await followNativeNetworkCapture(params.udid, params.bundleId);
      return { opened: true, url: params.url, ...launchNote(note, metroNote), ...capture };
    }
    const metroNote = await prepareCloudAndroidMetro(params.udid, { url: params.url });
    // `adb shell` re-parses the command in the device's shell, where `&`, `?`,
    // `#` and whitespace are metachars.
    const quoted = `'${params.url.replace(/'/g, "'\\''")}'`;
    const { stdout, stderr } = await runAdb(
      [
        "-s",
        params.udid,
        "shell",
        `am start -a android.intent.action.VIEW -d ${quoted}; echo ${EXIT_MARKER}$?`,
      ],
      { timeoutMs: 15_000 }
    ).catch((err: unknown) => rethrowUnlessApksim(params.udid, err));
    // Without `-W`, failures go to stderr, with a non-zero exit since Android 14
    // QPR2. The device shell echoes that exit, so the adb call itself succeeds.
    const exitCode = Number(EXIT_STATUS.exec(stdout)?.[1] ?? 0);
    // The stdout `Starting:` echo is skipped: it repeats the URL, which could match.
    const out = `${stdout.replace(EXIT_STATUS, "")}\n${stderr}`
      .split("\n")
      .filter((line) => !line.startsWith("Starting: "))
      .join("\n");
    // `am start` reports failures via several shapes that don't share an
    // `Error:` prefix.
    if (
      exitCode !== 0 ||
      /Error:|No Activity found|Permission Denial|SecurityException|requires permission|denied/i.test(
        out
      )
    ) {
      const reason = out.trim() || `am start exited with status ${exitCode}`;
      throw new FailureError(`open-url failed: ${reason}${nextStep(out)}`, {
        error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
        failure_stage: "android_open_url_am_start",
        failure_area: "tool_server",
        error_kind: "subprocess",
      });
    }
    return {
      opened: true,
      url: params.url,
      ...launchNote(httpDeepLinkNote(params.url), metroNote),
    };
  },
};

function nextStep(amOutput: string): string {
  if (!/unable to resolve Intent|No Activity found/i.test(amOutput)) return "";
  return " No installed app handles this URL: check its scheme, or open the app with `launch-app`.";
}
