import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type Registry,
} from "@argent/registry";
import { prepareIosAppLaunch } from "../../../utils/ios-app-launch";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import { XcodeFirstLaunchPendingError } from "../../../utils/dependency-errors";
import { awaitIosAppInFront, stopIosAppLeavingFront } from "../../../utils/ios-front-app";
import {
  assertIosUrlLaunchInFront,
  launchIosSimulatorAppWithUrl,
} from "../../../utils/ios-url-launch";
import type { LaunchAppParams, LaunchAppResult } from "../types";

const execFileAsync = promisify(execFile);

// tvOS sims classify as platform "ios" and land in this branch too;
// native-devtools covers them — its env setup picks the TVOSSIMULATOR dylib
// slice for Apple TV sims.
export function makeIosImpl(
  registry: Registry
): PlatformImpl<Record<string, unknown>, LaunchAppParams, LaunchAppResult> {
  return {
    requires: ["xcrun"],
    handler: async (_services, params, device, options) => {
      const prepared = await prepareIosAppLaunch(registry, device, params.udid);
      if (prepared.blocked) return prepared.blocked;
      const { accessibility, launchEnv } = prepared.launch;
      // A plain launch only foregrounds an app that is already running, so the
      // arguments would be dropped. Terminate first to apply them.
      const terminate = async () => {
        try {
          await execFileAsync(
            "xcrun",
            await simctlArgsForUdid(params.udid, ["terminate", params.udid, params.bundleId]),
            { timeout: 15_000, killSignal: SIMCTL_KILL_SIGNAL }
          );
        } catch (err) {
          // Not running is fine; a timed-out terminate leaves a running app that would drop the args.
          if ((err as { killed?: boolean }).killed) {
            throw new FailureError(
              `Terminating iOS app ${params.bundleId} on ${params.udid} to apply launchArgs did not finish within 15s.`,
              {
                error_code: FAILURE_CODES.IOS_LAUNCH_SIMCTL_FAILED,
                failure_stage: "ios_launch_app_simctl_terminate",
                failure_area: "tool_server",
                error_kind: "timeout",
                ...subprocessFailureMetadata(err, "xcrun_simctl"),
              },
              { cause: err as Error }
            );
          }
        }
      };
      const withArgs = Boolean(params.launchArgs?.length);
      let note: string | undefined;
      if (params.url !== undefined) {
        const stop = () =>
          stopIosAppLeavingFront(registry, device, params.bundleId, terminate, options?.signal);
        // The URL launch stops the app itself, after its checks pass. With launch
        // arguments only the launch helper runs, and `stop` makes the launch stop the app.
        const opened = await launchIosSimulatorAppWithUrl({
          udid: params.udid,
          bundleId: params.bundleId,
          url: params.url,
          ...(withArgs ? { stop } : {}),
          ready: accessibility,
          launchArgs: params.launchArgs,
          launchEnv,
          errorCode: FAILURE_CODES.IOS_LAUNCH_SIMCTL_FAILED,
        });
        note = await assertIosUrlLaunchInFront(
          registry,
          device,
          params.bundleId,
          params.url,
          options?.signal,
          opened
        );
      } else {
        if (withArgs) await terminate();
        await accessibility;
        try {
          await execFileAsync(
            "xcrun",
            await simctlArgsForUdid(params.udid, [
              "launch",
              params.udid,
              params.bundleId,
              ...(params.launchArgs ?? []),
            ]),
            {
              timeout: 30_000,
              killSignal: SIMCTL_KILL_SIGNAL,
              env: launchEnv,
            }
          );
        } catch (err) {
          // Its message says what to do, and a flow step reports only the thrown message.
          if (err instanceof XcodeFirstLaunchPendingError) throw err;
          const timedOut = (err as { killed?: boolean }).killed === true;
          throw new FailureError(
            timedOut
              ? `Launching iOS app ${params.bundleId} on ${params.udid} did not finish within 30s.`
              : `Failed to launch iOS app ${params.bundleId} on ${params.udid}.`,
            {
              error_code: FAILURE_CODES.IOS_LAUNCH_SIMCTL_FAILED,
              failure_stage: "ios_launch_app_simctl_launch",
              failure_area: "tool_server",
              error_kind: timedOut ? "timeout" : "subprocess",
              ...subprocessFailureMetadata(err, "xcrun_simctl"),
            },
            { cause: err instanceof Error ? err : new Error(String(err)) }
          );
        }
        await awaitIosAppInFront(registry, device, params.bundleId, options?.signal);
      }
      const networkCapture = await prepared.launch.networkCaptureAfterLaunch(
        params.bundleId,
        options?.signal
      );
      return {
        launched: true,
        bundleId: params.bundleId,
        ...(note ? { note } : {}),
        ...(networkCapture ? { networkCapture } : {}),
      };
    },
  };
}
