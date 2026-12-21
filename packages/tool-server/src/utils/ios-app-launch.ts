import type { DeviceInfo, Registry } from "@argent/registry";
import {
  nativeDevtoolsLaunchEnv,
  nativeDevtoolsRef,
  precheckNativeDevtools,
  type NativeDevtoolsApi,
  type NativeDevtoolsInitFailedResult,
} from "../blueprints/native-devtools";
import { externalClaimForAnyId } from "./external-devices";
import { startIosFrontAppReader } from "./ios-front-app";
import { enableAppAccessibilityBeforeLaunch } from "./ios-host";
import { settleWithin } from "./timing";

/**
 * What a tool that can start an app on a local iOS or tvOS simulator sets up
 * first, so that the app starts the same way from launch-app, restart-app, or
 * open-url with `bundleId`.
 */
export interface IosAppLaunch {
  /** Settle before the app starts. Undefined on a provider-claimed device. */
  accessibility?: Promise<void>;
  /** The env for `simctl launch` of the app. */
  launchEnv: NodeJS.ProcessEnv;
  /**
   * After the app is in front: once network-capture-start started native
   * network capture for the app, whether it followed the app into this
   * process, or that it is stopped.
   */
  networkCaptureAfterLaunch(bundleId: string, signal?: AbortSignal): Promise<string | undefined>;
}

/**
 * Returns the native-devtools result that blocks the launch, or the launch setup.
 *
 * native-devtools injection needs a grant most providers withhold, as it loads
 * Argent's dylib into an app somebody else launched. Resolving it there would
 * fail an otherwise fine launch with capability-denied, so a provider-claimed
 * device skips it, and only the native view-hierarchy fallback afterwards is
 * lost. Keyed on the provider's claim, not on the `ext:` spelling: the same
 * device named by its raw udid must launch the same way.
 */
export async function prepareIosAppLaunch(
  registry: Registry,
  device: DeviceInfo,
  udid: string
): Promise<
  { blocked: NativeDevtoolsInitFailedResult } | { blocked?: undefined; launch: IosAppLaunch }
> {
  startIosFrontAppReader(registry, device);
  let nativeDevtools: NativeDevtoolsApi | undefined;
  let accessibility: Promise<void> | undefined;
  if (!externalClaimForAnyId(device.id)) {
    const ndRef = nativeDevtoolsRef(device);
    nativeDevtools = await registry.resolveService<NativeDevtoolsApi>(ndRef.urn, ndRef.options);
    const blocked = await precheckNativeDevtools(nativeDevtools, udid);
    if (blocked) return { blocked };
    // Started now so it runs alongside a terminate: the launch needs both done, neither needs the other.
    accessibility = enableAppAccessibilityBeforeLaunch(device);
  }
  return {
    launch: {
      accessibility,
      launchEnv: nativeDevtoolsLaunchEnv(nativeDevtools),
      async networkCaptureAfterLaunch(bundleId, signal) {
        if (!nativeDevtools) return undefined;
        // A cancelled call stops waiting for the new process to be armed.
        const capture = await settleWithin(
          nativeDevtools.networkCaptureAfterLaunch(bundleId),
          undefined,
          signal
        );
        if (capture.type === "error") throw capture.cause;
        return capture.type === "value" ? capture.value : undefined;
      },
    },
  };
}
