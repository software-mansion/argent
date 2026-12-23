import { z } from "zod";
import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { forgettingUiOrientation } from "../../utils/ios-ui-orientation";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";
import type { ReinstallAppParams, ReinstallAppResult, ReinstallAppServices } from "./types";
import { iosImpl } from "./platforms/ios";
import { androidImpl } from "./platforms/android";
import { iosDeviceImpl } from "./platforms/ios-device";
import { iosRemoteImpl } from "./platforms/ios-remote";
import { vegaImpl } from "./platforms/vega";
import { harmonyImpl } from "./platforms/harmony";
import { reinstallFromUrl } from "./platforms/android-url";
import { InvalidToolInputError } from "../../utils/capability";

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  vega: { vvd: true, device: true },
  harmony: { device: true },
};

const zodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe(
      "Device id from `list-devices` (iOS UDID<flag:harmonyos>, HarmonyOS id,</flag:harmonyos> or Android serial)."
    ),
  bundleId: z
    .string()
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .describe(
      "Bundle id (iOS), package name (Android), component id (Vega)<flag:harmonyos>, or bundleName (HarmonyOS)</flag:harmonyos>."
    ),
  appPath: z
    .string()
    .optional()
    .describe(
      "Path to `.app` (iOS), `.apk` (Android), `.vpkg` (Vega)<flag:harmonyos>, or `.hap` (HarmonyOS)</flag:harmonyos>. Required unless `appUrl` is set."
    ),
  appUrl: z
    .string()
    .optional()
    .describe(
      "Instead of `appPath`, on a running Argent Cloud Android emulator only: `https://` URL of an `.apk` that needs no login (public or presigned). The emulator downloads it."
    ),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "sha256 takes 64 hex digits")
    .optional()
    .describe("With `appUrl`: SHA-256 the download must have."),
});

type Params = z.infer<typeof zodSchema>;

const byPath = dispatchByPlatform<
  ReinstallAppServices,
  ReinstallAppServices,
  ReinstallAppParams,
  ReinstallAppResult,
  // No chromium branch; placeholder so the vega/ios-remote slots line up.
  Record<string, unknown>,
  ReinstallAppServices,
  ReinstallAppServices,
  ReinstallAppServices
>({
  toolId: "reinstall-app",
  capability,
  ios: forgettingUiOrientation(iosImpl),
  android: androidImpl,
  iosDevice: iosDeviceImpl,
  iosRemote: forgettingUiOrientation(iosRemoteImpl),
  vega: vegaImpl,
  harmony: harmonyImpl,
});

export const reinstallAppTool: ToolDefinition<Params, ReinstallAppResult> = {
  id: "reinstall-app",
  // An uninstall plus install can take minutes, past the 30s MCP fetch timeout.
  longRunning: true,
  description: `Install a fresh app package after uninstalling any existing build (clears app data and permissions).
Use when installing a new build or resetting to clean state.
Returns \`{ reinstalled, bundleId }\`, plus \`warning\` on Android when the APK lacks native code for the device's own ABI and runs through translation (e.g. arm64-only APK on an x86_64 emulator): relay it, the app will be slow. Fails if \`appPath\` is invalid or \`bundleId\` does not match it (not checked on Vega or remote simulators; checks run before uninstall), if an APK's native code is for no ABI the device runs (also before uninstall), or if install fails. An uninstall error fails the call on Android and physical iPhones, and on a local simulator only when it times out; Vega and remote simulators ignore it.`,
  zodSchema,
  destructive: true,
  interaction: {
    startedMsg: ({ params }) => `Reinstalling ${params.bundleId}`,
    completedMsg: ({ params }) => `Reinstalled ${params.bundleId}`,
    failedMsg: ({ params, failureSignal }) =>
      `Failed to reinstall ${params.bundleId}: ${failureSignal.error_code}`,
  },
  capability,
  fileInputs: [
    { target: "appPath", path: "${appPath}", kind: "tar-upload", unwrapWhenSet: "appUrl" },
  ],
  services: () => ({}),
  execute: async (services, params, options) => {
    const { udid, bundleId, appPath, appUrl, sha256 } = params;
    if (appUrl !== undefined) {
      if (appPath !== undefined) {
        throw new InvalidToolInputError(
          "Pass `appPath` or `appUrl`, not both. Nothing was uninstalled."
        );
      }
      return reinstallFromUrl({ udid, bundleId, appUrl, sha256 }, options);
    }
    if (appPath === undefined) {
      throw new InvalidToolInputError("`appPath` is required. Nothing was uninstalled.");
    }
    if (sha256 !== undefined) {
      throw new InvalidToolInputError(
        "`sha256` goes with `appUrl`: Argent does not check the hash of a file at `appPath`. Nothing was uninstalled."
      );
    }
    return byPath(services, { udid, bundleId, appPath }, options);
  },
};
