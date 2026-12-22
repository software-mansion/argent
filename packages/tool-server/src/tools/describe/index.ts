import { z } from "zod";
import type {
  InvokeToolOptions,
  Registry,
  ServiceRef,
  ToolCapability,
  ToolDefinition,
} from "@argent/registry";
import type { DescribeResult, DescribeTreeData } from "./contract";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { describeAndroid, androidRequires } from "./platforms/android";
import { iosRequires, describeIos, withBootCaveatOncePerDevice } from "./platforms/ios";
import { describeIosDevice } from "./platforms/ios-device";
import { describeChromium } from "./platforms/chromium";
import { describeTv } from "./platforms/tv";
import { describeVega, vegaRequires } from "./platforms/vega";
import { describeHarmony, harmonyRequires } from "./platforms/harmony";
import { describeMacos } from "./platforms/macos";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../blueprints/chromium-cdp";
import { resolveDevice, harmonyConnectKey } from "../../utils/device-info";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { isAndroidTv } from "../../utils/adb";
import { formatDescribeTree } from "./format-tree";
import { consumeSettledTree } from "../../utils/settled-tree-cache";
import { readableOnAndroid, readableOnIosSimulator } from "./unreadable";
import { InvalidToolInputError } from "../../utils/capability";

// Renders the adapter-internal `tree` to text and drops it, so the caller (LLM)
// never pays for the JSON tree. Most pruning stays in the per-platform adapters.
function withDescription(data: DescribeTreeData, raw?: boolean): DescribeResult {
  const out: DescribeResult = {
    description: formatDescribeTree(data.tree, { source: data.source, raw }),
    source: data.source,
  };
  if (data.bundleId) out.bundleId = data.bundleId;
  if (data.should_restart) out.should_restart = data.should_restart;
  if (data.hint) out.hint = data.hint;
  if (data.partial) out.partial = data.partial;
  if (data.stale) out.stale = data.stale;
  return out;
}

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  vega: { vvd: true },
  harmony: { device: true },
  macos: { app: true, catalyst: true },
};

interface ChromiumServices {
  chromium: ChromiumCdpApi;
}

function rejectBundleId(params: Params): void {
  if (params.bundleId === undefined) return;
  throw new InvalidToolInputError(
    "`bundleId` works only on an iOS simulator. Call `describe` without it."
  );
}

// The service type params are untyped because the iOS handler resolves AX /
// native-devtools through the closed-over `registry` rather than the
// registry's services() declaration; only the Chromium CDP session is a normal
// service blueprint. `iosRequires` / `androidRequires` still go through the
// dispatcher so the per-branch host-binary preflight fires uniformly.
//
// TV is not a `platform` but a `runtimeKind` spanning two (a tvOS sim
// classifies as "ios", an Android TV emulator as "android" by id shape), so
// instead of a fourth branch the iOS and Android branches runtime-probe their
// own TV kind and delegate to the shared focus-driven `describeTv`.
function makeDescribeExecute(
  registry: Registry
): (
  services: Record<string, unknown>,
  params: Params,
  options?: InvokeToolOptions
) => Promise<DescribeResult> {
  const tryCached = (
    deviceId: string,
    params: Params,
    options?: InvokeToolOptions
  ): DescribeTreeData | undefined =>
    options?.reuseSettledTree === true && !params.raw && !params.bundleId
      ? consumeSettledTree(deviceId)
      : undefined;

  return dispatchByPlatform<
    Record<string, unknown>,
    Record<string, unknown>,
    Params,
    DescribeResult,
    ChromiumServices,
    Record<string, unknown>
  >({
    toolId: "describe",
    capability,
    ios: {
      requires: iosRequires,
      handler: async (_services, params, device, options) =>
        // Probe tvOS once here, then pass the verdict into describeIos.
        (await isTvOsSimulator(device.id))
          ? describeTv(registry, device, params.raw)
          : withDescription(
              withBootCaveatOncePerDevice(
                device.id,
                await readableOnIosSimulator(
                  device.id,
                  async () =>
                    tryCached(device.id, params, options) ??
                    (await describeIos(registry, device, params, { isTvOs: false }))
                )
              ),
              params.raw
            ),
    },
    iosDevice: {
      requires: iosRequires,
      handler: async (_services, params, device, options) => {
        rejectBundleId(params);
        return withDescription(
          tryCached(device.id, params, options) ?? (await describeIosDevice(registry, device)),
          params.raw
        );
      },
    },
    iosRemote: {
      // Both the ax-service and native-devtools blueprints route through
      // sim-remote for an ios-remote device, so only the preflight dep differs
      // from the ios branch.
      requires: ["sim-remote"],
      handler: async (_services, params, device, options) =>
        withDescription(
          withBootCaveatOncePerDevice(
            device.id,
            tryCached(device.id, params, options) ??
              (await describeIos(registry, device, params, { isTvOs: false }))
          ),
          params.raw
        ),
    },
    android: {
      requires: androidRequires,
      handler: async (_services, params, device, options) => {
        rejectBundleId(params);
        // Resolve the form factor once and thread the known `isTv: false`
        // through so describeAndroid doesn't re-probe.
        return (await isAndroidTv(device.id))
          ? describeTv(registry, device, params.raw)
          : withDescription(
              await readableOnAndroid(
                device.id,
                async () =>
                  tryCached(device.id, params, options) ??
                  (await describeAndroid(registry, params.udid, undefined, false))
              ),
              params.raw
            );
      },
    },
    chromium: {
      handler: async (services, params, device, options) =>
        withDescription(
          tryCached(device.id, params, options) ?? (await describeChromium(services.chromium)),
          params.raw
        ),
    },
    vega: {
      requires: vegaRequires,
      handler: async (_services, params, device, options) =>
        withDescription(
          tryCached(device.id, params, options) ?? (await describeVega(params.udid)),
          params.raw
        ),
    },
    harmony: {
      requires: harmonyRequires,
      handler: async (_services, params, device, options) =>
        withDescription(
          tryCached(device.id, params, options) ??
            (await describeHarmony(harmonyConnectKey(device.id))),
          params.raw
        ),
    },
    // The in-app library's connection resolves through the closed-over
    // registry, after the macos-apps flag check, as the iOS services do.
    macos: {
      handler: async (_services, params, device) =>
        withDescription(await describeMacos(registry, device), params.raw),
    },
  });
}

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  bundleId: z
    .string()
    .optional()
    .describe("iOS simulator: the app to read when the tree comes back empty."),
  raw: z
    .boolean()
    .optional()
    .describe("Keep wrappers, repeated labels, and keyboard keys, with a frame on every node."),
});

type Params = z.infer<typeof zodSchema>;

export function createDescribeTool(registry: Registry): ToolDefinition<Params, DescribeResult> {
  return {
    id: "describe",
    // Android's device probes plus the tree dump can outlast the 30s MCP fetch timeout.
    longRunning: true,
    description: `Read the elements on screen (on a TV, the focused and focusable ones). Physical iPhone: only the app last opened with \`launch-app\` (\`com.apple.springboard\` for a system dialog).<flag:harmonyos> HarmonyOS: top-level children are windows keyed by bundle id; a suspended display gives its last frame with a \`hint\`.</flag:harmonyos><flag:macos-apps> Mac app: frames are fractions of the app window.</flag:macos-apps>
Use when you have no fresh tree: every action already returns one.
Returns { description, source, hint? }. Coordinates are 0-1. Tap \`@(x,y)\` or \`tap=(x,y)\` as given, or the center of \`(x,y,w,h)\` bounds; scroll first when bounds are off screen or have no area. The tree does not tell what covers an element: take a \`screenshot\` when a tap hits something else. Fails with DESCRIBE_SCREEN_NOT_READY while a device still boots; call it again. For UIKit views use \`native-find-views\`, for React components \`debugger-component-tree\`.`,
    zodSchema,
    alwaysLoad: true,
    searchHint:
      "accessibility element tree ui hierarchy tap coordinates ios android chromium vega <flag:harmonyos>harmony harmonyos </flag:harmonyos><flag:macos-apps>macos mac app </flag:macos-apps>dom tv tvos apple tv android tv fire tv focus focusable remote dpad",
    readOnly: true,
    interaction: {
      startedMsg: () => "Reading screen",
      completedMsg: () => "Read screen",
      failedMsg: ({ failureSignal }) => `Failed to read screen: ${failureSignal.error_code}`,
    },
    capability,
    services: (params): Record<string, ServiceRef> => {
      const device = resolveDevice(params.udid);
      if (device.platform === "chromium") {
        return { chromium: chromiumCdpRef(device) };
      }
      return {};
    },
    execute: makeDescribeExecute(registry),
  };
}
