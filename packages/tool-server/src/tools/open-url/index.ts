import { z } from "zod";
import type { Registry, ServiceRef, ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { forgettingUiOrientation } from "../../utils/ios-ui-orientation";
import { resolveDevice } from "../../utils/device-info";
import { chromiumCdpRef } from "../../blueprints/chromium-cdp";
import { macosAppRef } from "../../blueprints/macos-app";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";
import type { OpenUrlToolResult, OpenUrlServices } from "./types";
import { makeIosImpl } from "./platforms/ios";
import { iosDeviceImpl } from "./platforms/ios-device";
import { androidImpl } from "./platforms/android";
import { harmonyImpl } from "./platforms/harmony";
import { iosRemoteImpl } from "./platforms/ios-remote";
import { chromiumImpl, type OpenUrlChromiumServices } from "./platforms/chromium";
import { macosImpl } from "./platforms/macos";
import { reportingPendingAlert } from "./pending-alert";

// Keep credentials, paths, query parameters, and fragments out of the event log.
function safeDestination(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.hostname
      : url.protocol.replace(/:$/, "");
  } catch {
    return "URL";
  }
}

function isOpenableUrl(value: string): boolean {
  return !/^https?:/i.test(value) || URL.canParse(value);
}

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  harmony: { device: true },
  macos: { app: true, catalyst: true },
};

const zodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe(
      "Device id from `list-devices` (iOS UDID, Android serial, <flag:harmonyos>HarmonyOS id, </flag:harmonyos>or Chromium id)."
    ),
  url: z
    .string()
    .trim()
    .min(1)
    .refine(isOpenableUrl, { message: "Not a valid http(s) URL." })
    .describe("URL or custom scheme (e.g. https://example.com, myapp://path)."),
  bundleId: z
    .string()
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .optional()
    .describe(
      "Receiving app; same delivery as `launch-app` with `url`. iOS/tvOS simulator and Android: a custom-scheme URL goes straight to it, with no prompt; fails if the app does not accept the URL. http/https: on a simulator, system routing picks the app, which must end up in front; on Android, the URL goes straight to the app with no App Links check, so omit bundleId to test which app Android picks. Physical iOS: required except for http/https (default Safari). Not on Argent Cloud simulators."
    ),
});

type Params = z.infer<typeof zodSchema>;

// On a simulator, `registry` resolves the accessibility service: with
// `bundleId` to check the app came to the front, without it to report a
// prompt that holds the URL.
export function createOpenUrlTool(registry: Registry): ToolDefinition<Params, OpenUrlToolResult> {
  return {
    id: "open-url",
    // On iOS it first waits up to 15s for its simulator to be armed, so a slow
    // openurl can pass the MCP fetch timeout, whose replay would open the URL twice.
    longRunning: true,
    description: `Open a URL or deep-link scheme on the device.
Use when navigating to a web page or deep-linking into an app (prefer custom schemes or \`launch-app\` over \`https://\` Universal/App Links). On Chromium, navigates the primary page (non-page schemes like \`tel:\`/\`mailto:\` fail). On physical iOS, the receiving app becomes active for automation.<flag:harmonyos> HarmonyOS opens URIs via \`aa start -U\`.</flag:harmonyos>
Returns \`{ opened, url, note?, networkCapture?, pendingAlert? }\`. On an iOS simulator, when an "Open in ...?" prompt holds the URL, \`opened\` is false and \`pendingAlert\` lists its buttons; answer it with \`alert\`. Fails if no handler is registered<flag:harmonyos> (iOS/Android/HarmonyOS)</flag:harmonyos> or Chromium rejects navigation.`,
    zodSchema,
    openWorld: true,
    interaction: {
      startedMsg: ({ params }) => `Opening ${safeDestination(params.url)}`,
      completedMsg: ({ params, result }) =>
        "pendingAlert" in result && result.pendingAlert
          ? `${safeDestination(params.url)} waits for a system prompt`
          : `Opened ${safeDestination(params.url)}`,
      failedMsg: ({ params, failureSignal }) =>
        `Failed to open ${safeDestination(params.url)}: ${failureSignal.error_code}`,
    },
    capability,
    services: (params): Record<string, ServiceRef> => {
      const device = resolveDevice(params.udid);
      if (device.platform === "chromium") {
        const ref = chromiumCdpRef(device);
        return { chromium: { ...ref, options: { ...ref.options, openTabIfNone: true } } };
      }
      if (device.platform === "macos") return { macosApp: macosAppRef(device) };
      return {};
    },
    execute: dispatchByPlatform<
      OpenUrlServices,
      OpenUrlServices,
      Params,
      OpenUrlToolResult,
      OpenUrlChromiumServices,
      OpenUrlServices,
      OpenUrlServices,
      OpenUrlServices
    >({
      toolId: "open-url",
      capability,
      ios: forgettingUiOrientation(reportingPendingAlert(registry, makeIosImpl(registry))),
      iosDevice: iosDeviceImpl,
      android: androidImpl,
      harmony: harmonyImpl,
      iosRemote: forgettingUiOrientation(iosRemoteImpl),
      chromium: chromiumImpl,
      macos: macosImpl,
    }),
  };
}
