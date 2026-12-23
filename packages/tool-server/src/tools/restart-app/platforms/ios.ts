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
import type { RestartAppParams, RestartAppResult } from "../types";

const execFileAsync = promisify(execFile);

// native-devtools is resolved lazily here instead of via `services()`. tvOS sims
// also classify as platform "ios"; the blueprint's ensureEnv picks the
// TVOSSIMULATOR dylib slice, so injection is correct for both.
export function makeIosImpl(
  registry: Registry
): PlatformImpl<Record<string, unknown>, RestartAppParams, RestartAppResult> {
  return {
    requires: ["xcrun"],
    handler: async (_services, params, device, options) => {
      const { udid, bundleId } = params;
      const prepared = await prepareIosAppLaunch(registry, device, udid);
      if (prepared.blocked) return prepared.blocked;
      const { accessibility, launchEnv } = prepared.launch;
      const terminate = async () => {
        try {
          await execFileAsync(
            "xcrun",
            await simctlArgsForUdid(udid, ["terminate", udid, bundleId]),
            { timeout: 15_000, killSignal: SIMCTL_KILL_SIGNAL }
          );
        } catch (err) {
          // Not running is fine; a timed-out terminate may have left the old process up.
          if ((err as { killed?: boolean }).killed) {
            throw new FailureError(
              `Terminating iOS app ${bundleId} on ${udid} did not finish within 15s, so it was not restarted.`,
              {
                error_code: FAILURE_CODES.IOS_RESTART_TERMINATE_FAILED,
                failure_stage: "ios_restart_app_simctl_terminate",
                failure_area: "tool_server",
                error_kind: "timeout",
                ...subprocessFailureMetadata(err, "xcrun_simctl"),
              },
              { cause: err as Error }
            );
          }
        }
      };
      let note: string | undefined;
      if (params.url !== undefined) {
        const opened = await launchIosSimulatorAppWithUrl({
          udid,
          bundleId,
          url: params.url,
          stop: () =>
            stopIosAppLeavingFront(registry, device, bundleId, terminate, options?.signal),
          ready: accessibility,
          launchArgs: params.launchArgs,
          launchEnv,
          errorCode: FAILURE_CODES.IOS_RESTART_LAUNCH_FAILED,
        });
        note = await assertIosUrlLaunchInFront(
          registry,
          device,
          bundleId,
          params.url,
          options?.signal,
          opened,
          true
        );
      } else {
        await terminate();
        await accessibility;
        try {
          await execFileAsync(
            "xcrun",
            await simctlArgsForUdid(udid, ["launch", udid, bundleId, ...(params.launchArgs ?? [])]),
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
              ? `Relaunching iOS app ${bundleId} on ${udid} did not finish within 30s.`
              : `Failed to restart iOS app ${bundleId} on ${udid}.`,
            {
              error_code: FAILURE_CODES.IOS_RESTART_LAUNCH_FAILED,
              failure_stage: "ios_restart_app_simctl_launch",
              failure_area: "tool_server",
              error_kind: timedOut ? "timeout" : "subprocess",
              ...subprocessFailureMetadata(err, "xcrun_simctl"),
            },
            { cause: err instanceof Error ? err : new Error(String(err)) }
          );
        }
        await awaitIosAppInFront(registry, device, bundleId, options?.signal);
      }
      const networkCapture = await prepared.launch.networkCaptureAfterLaunch(
        bundleId,
        options?.signal
      );
      return {
        restarted: true,
        bundleId,
        ...(note ? { note } : {}),
        ...(networkCapture ? { networkCapture } : {}),
      };
    },
  };
}
