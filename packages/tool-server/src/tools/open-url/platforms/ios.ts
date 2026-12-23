import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type Registry,
} from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import { armSimulator } from "../../../utils/simulator-watcher";
import { XcodeFirstLaunchPendingError } from "../../../utils/dependency-errors";
import { prepareIosAppLaunch } from "../../../utils/ios-app-launch";
import { assertHasScheme } from "../../../utils/launch-url";
import { PENDING_ALERT_NOTE, readPendingOpenPrompt } from "../pending-alert";
import {
  assertIosUrlLaunchInFront,
  launchIosSimulatorAppWithUrl,
} from "../../../utils/ios-url-launch";
import type { OpenUrlParams, OpenUrlServices, OpenUrlToolResult } from "../types";
import { httpDeepLinkNote } from "../deep-link-note";

const execFileAsync = promisify(execFile);

export function makeIosImpl(
  registry: Registry
): PlatformImpl<OpenUrlServices, OpenUrlParams, OpenUrlToolResult> {
  return {
    requires: ["xcrun"],
    handler: async (_services, params, device, options) => {
      if (params.bundleId !== undefined) {
        // The path `launch-app` with `url` takes: a running app receives the
        // link in the scene, with no prompt, and an app that does not run
        // starts as launch-app starts it.
        assertHasScheme(params.url, params.url);
        const prepared = await prepareIosAppLaunch(registry, device, params.udid);
        if (prepared.blocked) return prepared.blocked;
        const opened = await launchIosSimulatorAppWithUrl({
          registry,
          device,
          udid: params.udid,
          bundleId: params.bundleId,
          url: params.url,
          ready: prepared.launch.accessibility,
          launchEnv: prepared.launch.launchEnv,
          errorCode: FAILURE_CODES.IOS_OPEN_URL_FAILED,
          signal: options?.signal,
        });
        // The launch helper gives the URL to the app itself, so no prompt can
        // hold it. Opened through the system, a prompt that the scheme approval
        // did not prevent is reported as a plain open-url reports it.
        const held = async () =>
          opened.byHelper ? undefined : readPendingOpenPrompt(registry, params.url, device);
        let note: string | undefined;
        try {
          note = await assertIosUrlLaunchInFront(
            registry,
            device,
            params.bundleId,
            params.url,
            options?.signal,
            opened
          );
        } catch (err) {
          const pendingAlert = await held();
          if (!pendingAlert) throw err;
          return { opened: false, url: params.url, note: PENDING_ALERT_NOTE, pendingAlert };
        }
        if (note) {
          const pendingAlert = await held();
          if (pendingAlert) {
            return { opened: false, url: params.url, note: PENDING_ALERT_NOTE, pendingAlert };
          }
        }
        const networkCapture = await prepared.launch.networkCaptureAfterLaunch(
          params.bundleId,
          options?.signal
        );
        return {
          opened: true,
          url: params.url,
          ...(note ? { note } : {}),
          ...(networkCapture ? { networkCapture } : {}),
        };
      }
      await armSimulator(params.udid);
      try {
        await execFileAsync(
          "xcrun",
          await simctlArgsForUdid(params.udid, ["openurl", params.udid, params.url]),
          { timeout: 30_000, killSignal: SIMCTL_KILL_SIGNAL }
        );
      } catch (err) {
        // Its message says what to do, and a flow step reports only the thrown message.
        if (err instanceof XcodeFirstLaunchPendingError) throw err;
        const timedOut = (err as { killed?: boolean }).killed === true;
        throw new FailureError(
          timedOut
            ? `Opening the URL on iOS simulator ${params.udid} did not finish within 30s.`
            : `Failed to open URL on iOS simulator ${params.udid}.`,
          {
            error_code: FAILURE_CODES.IOS_OPEN_URL_FAILED,
            failure_stage: "ios_open_url_simctl_openurl",
            failure_area: "tool_server",
            error_kind: timedOut ? "timeout" : "subprocess",
            ...subprocessFailureMetadata(err, "xcrun_simctl"),
          },
          { cause: err instanceof Error ? err : new Error(String(err)) }
        );
      }
      return { opened: true, url: params.url, note: httpDeepLinkNote(params.url) };
    },
  };
}
