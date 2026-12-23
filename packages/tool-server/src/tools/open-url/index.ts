import { z } from "zod";
import type { Registry, ServiceRef, ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { forgettingUiOrientation } from "../../utils/ios-ui-orientation";
import { resolveDevice } from "../../utils/device-info";
import { isOpenableUrl } from "../../utils/launch-url";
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
import { webDriverImpl } from "./platforms/webdriver";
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

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  harmony: { device: true },
  macos: { app: true, catalyst: true },
  webdriver: { device: true },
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
      "Apple bundle ID or Android package name. Omit for system routing on simulators and Android. Targeting a package bypasses Android App Links verification. On iOS simulators, web links still use system routing and must bring this app forward. Physical iPhones require an ID for custom schemes and default to Safari for web links. Omit on Argent Cloud simulators."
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
    description: `Open a web page or deep link. Use when sending a link to a running app or browser. To target an app without restarting it, pass \`bundleId\`. Argent starts the app if needed. On local Apple simulators and Android, the app must accept the link.
On physical iPhones, the receiving app becomes active for automation. Chromium navigates the primary page and rejects non-page schemes such as \`tel:\` and \`mailto:\`.<flag:harmonyos> HarmonyOS opens URIs via \`aa start -U\`.</flag:harmonyos>
Returns \`{ opened, url, note?, networkCapture?, pendingAlert? }\`. If iOS returns \`opened: false\` with \`pendingAlert\`, check the app name and answer the prompt with \`gesture-tap\` (calling \`describe\` first if no tree is attached). Fails if no handler is registered<flag:harmonyos> on iOS, Android, or HarmonyOS</flag:harmonyos> or Chromium rejects navigation.`,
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
      webdriver: webDriverImpl,
    }),
  };
}
