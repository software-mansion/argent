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
      startIosFrontAppReader(registry, device);
      /**
       * native-devtools injection needs a grant most providers withhold, as it
       * loads Argent's dylib into an app somebody else launched. Resolving
       * here would fail an otherwise fine launch with capability-denied, so
       * skip it. Only the native view-hierarchy fallback afterwards is lost.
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
        const blocked = await precheckNativeDevtools(nativeDevtools, params.udid);
        if (blocked) return blocked;
        // Alongside the terminate below, when there is one: the launch needs both done, neither needs the other.
        accessibility = enableAppAccessibilityBeforeLaunch(device);
      }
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
      let opened: IosUrlOpened | undefined;
      if (params.url !== undefined) {
        // The URL launch stops the app itself, after its checks pass. With launch
        // arguments only the launch helper runs, and `stop` makes it stop the app.
        opened = await launchIosSimulatorAppWithUrl({
          udid: params.udid,
          bundleId: params.bundleId,
          url: params.url,
          ...(withArgs ? { stop: terminate } : {}),
          ready: accessibility,
          launchArgs: params.launchArgs,
          launchEnv: nativeDevtoolsLaunchEnv(nativeDevtools),
          errorCode: FAILURE_CODES.IOS_LAUNCH_SIMCTL_FAILED,
        });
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
              env: nativeDevtoolsLaunchEnv(nativeDevtools),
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
      }
      let note: string | undefined;
      if (params.url !== undefined) {
        note = await assertIosUrlLaunchInFront(
          registry,
          device,
          params.bundleId,
          params.url,
          options?.signal,
          opened
        );
      } else {
        await awaitIosAppInFront(registry, device, params.bundleId, options?.signal);
      }
      // A cancelled call stops waiting for the new process to be armed.
      const capture = nativeDevtools
        ? await settleWithin(
            nativeDevtools.networkCaptureAfterLaunch(params.bundleId),
            undefined,
            options?.signal
          )
        : undefined;
      if (capture?.type === "error") throw capture.cause;
      const networkCapture = capture?.type === "value" ? capture.value : undefined;
      return {
        launched: true,
        bundleId: params.bundleId,
        ...(note ? { note } : {}),
        ...(networkCapture ? { networkCapture } : {}),
      };
    },
  };
}
