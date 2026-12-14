import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type Registry,
} from "@argent/registry";
import {
  nativeDevtoolsLaunchEnv,
  nativeDevtoolsRef,
  precheckNativeDevtools,
  type NativeDevtoolsApi,
} from "../../../blueprints/native-devtools";
import { externalClaimForAnyId } from "../../../utils/external-devices";
import { enableAppAccessibilityBeforeLaunch } from "../../../utils/ios-host";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import { XcodeFirstLaunchPendingError } from "../../../utils/dependency-errors";
import { awaitIosAppInFront, startIosFrontAppReader } from "../../../utils/ios-front-app";
import { settleWithin } from "../../../utils/timing";
import {
  assertIosUrlLaunchInFront,
  launchIosSimulatorAppWithUrl,
  type IosUrlOpened,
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
      startIosFrontAppReader(registry, device);
      const { udid, bundleId } = params;
      /**
       * Same reasoning as launch-app. native-devtools is a granted mechanism,
       * so resolving it unconditionally would fail the restart on a
       * provider-supplied device that (quite reasonably) withholds injection.
       *
       * Keyed on the provider's claim, not on the `ext:` spelling. The same
       * device named by its raw udid would otherwise take the branch below and
       * fail on a grant the provider withheld, so one device would launch or
       * not depending only on which of its names was used.
       */
      let nativeDevtools: NativeDevtoolsApi | undefined;
      let accessibility: Promise<void> | undefined;
      if (!externalClaimForAnyId(device.id)) {
        const ndRef = nativeDevtoolsRef(device);
        nativeDevtools = await registry.resolveService<NativeDevtoolsApi>(ndRef.urn, ndRef.options);
        const blocked = await precheckNativeDevtools(nativeDevtools, udid);
        if (blocked) return blocked;
        // Alongside the terminate below: the launch needs both done, neither needs the other.
        accessibility = enableAppAccessibilityBeforeLaunch(device);
      }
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
      let opened: IosUrlOpened | undefined;
      if (params.url !== undefined) {
        opened = await launchIosSimulatorAppWithUrl({
          udid,
          bundleId,
          url: params.url,
          stop: terminate,
          ready: accessibility,
          launchArgs: params.launchArgs,
          launchEnv: nativeDevtoolsLaunchEnv(nativeDevtools),
          errorCode: FAILURE_CODES.IOS_RESTART_LAUNCH_FAILED,
        });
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
              env: nativeDevtoolsLaunchEnv(nativeDevtools),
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
      }
      let note: string | undefined;
      if (params.url !== undefined) {
        note = await assertIosUrlLaunchInFront(
          registry,
          device,
          bundleId,
          params.url,
          options?.signal,
          opened
        );
      } else {
        await awaitIosAppInFront(registry, device, bundleId, options?.signal);
      }
      // A cancelled call stops waiting for the new process to be armed.
      const capture = nativeDevtools
        ? await settleWithin(
            nativeDevtools.networkCaptureAfterLaunch(bundleId),
            undefined,
            options?.signal
          )
        : undefined;
      if (capture?.type === "error") throw capture.cause;
      const networkCapture = capture?.type === "value" ? capture.value : undefined;
      return {
        restarted: true,
        bundleId,
        ...(note ? { note } : {}),
        ...(networkCapture ? { networkCapture } : {}),
      };
    },
  };
}
