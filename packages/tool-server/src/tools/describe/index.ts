import { z } from "zod";
import type {
  InvokeToolOptions,
  Registry,
  ServiceRef,
  ToolCapability,
  ToolDefinition,
} from "@argent/registry";
import type { DescribeNode, DescribeResult, DescribeSource, DescribeTreeData } from "./contract";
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
import {
  formatDescribeTree,
  layoutDescribeTree,
  layoutNodes,
  printedNode,
  type LayoutItem,
  type PrintedNode,
} from "./format-tree";
import { assignElementRefs } from "../../utils/element-refs";
import { recordScreenChanges } from "./changes";
import { consumeSettledTree } from "../../utils/settled-tree-cache";

function printedNodes(
  items: readonly LayoutItem[],
  source: DescribeSource
): Map<DescribeNode, PrintedNode> {
  const nodeItems = items.filter((item) => "node" in item);
  return new Map(nodeItems.map((item) => [item.node, printedNode(item, source)]));
}

// Renders the adapter-internal `tree` to text and drops it, so the caller (LLM)
// never pays for the JSON tree. Most pruning stays in the per-platform adapters.
// Vega is remote-driven, so nothing there takes a ref.
// A read after an action that does not ask for `changes` (`argent run
// --capture`) leaves their base alone, so a later describe with `changes`
// compares against the describe the agent read.
function withDescription(
  deviceId: string,
  data: DescribeTreeData,
  params: Pick<Params, "raw" | "changes">,
  options?: InvokeToolOptions
): DescribeResult {
  const raw = params.raw;
  const automatic = options?.reuseSettledTree === true && params.changes !== true;
  const opts = { source: data.source, raw };
  const items = layoutDescribeTree(data.tree, opts);
  const refs =
    raw || data.source === "vega-automation"
      ? undefined
      : assignElementRefs(deviceId, layoutNodes(items), data.source);
  const description = formatDescribeTree(data.tree, { ...opts, refs }, items);
  const changes =
    raw || automatic
      ? undefined
      : recordScreenChanges({
          deviceId,
          nodes: layoutNodes(items),
          refs,
          printed: printedNodes(items, data.source),
          source: data.source,
          session: options?.session,
          description,
          keyboard: items.find((item) => "keyboard" in item)?.keyboard,
          root: data.tree,
        });
  const since = options?.reuseSettledTree === true ? { changesSince: changes?.since } : {};
  const withChanges =
    params.changes === true && changes !== undefined ? { changes: changes.lines, ...since } : {};
  const out: DescribeResult = { description, source: data.source, ...withChanges };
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
              device.id,
              withBootCaveatOncePerDevice(
                device.id,
                tryCached(device.id, params, options) ??
                  (await describeIos(registry, device, params, { isTvOs: false }))
              ),
              params,
              options
            ),
    },
    iosDevice: {
      requires: iosRequires,
      handler: async (_services, params, device, options) =>
        withDescription(
          device.id,
          tryCached(device.id, params, options) ?? (await describeIosDevice(registry, device)),
          params,
          options
        ),
    },
    iosRemote: {
      // Both the ax-service and native-devtools blueprints route through
      // sim-remote for an ios-remote device, so only the preflight dep differs
      // from the ios branch.
      requires: ["sim-remote"],
      handler: async (_services, params, device, options) =>
        withDescription(
          device.id,
          withBootCaveatOncePerDevice(
            device.id,
            tryCached(device.id, params, options) ??
              (await describeIos(registry, device, params, { isTvOs: false }))
          ),
          params,
          options
        ),
    },
    android: {
      requires: androidRequires,
      handler: async (_services, params, device, options) =>
        // Resolve the form factor once and thread the known `isTv: false`
        // through so describeAndroid doesn't re-probe.
        (await isAndroidTv(device.id))
          ? describeTv(registry, device, params.raw)
          : withDescription(
              device.id,
              tryCached(device.id, params, options) ??
                (await describeAndroid(registry, params.udid, params.bundleId, false)),
              params,
              options
            ),
    },
    chromium: {
      handler: async (services, params, device, options) =>
        withDescription(
          device.id,
          tryCached(device.id, params, options) ?? (await describeChromium(services.chromium)),
          params,
          options
        ),
    },
    vega: {
      requires: vegaRequires,
      handler: async (_services, params, device, options) =>
        withDescription(
          device.id,
          tryCached(device.id, params, options) ?? (await describeVega(params.udid)),
          params,
          options
        ),
    },
    harmony: {
      requires: harmonyRequires,
      handler: async (_services, params, device, options) =>
        withDescription(
          device.id,
          tryCached(device.id, params, options) ??
            (await describeHarmony(harmonyConnectKey(device.id))),
          params,
          options
        ),
    },
    // The in-app library's connection resolves through the closed-over
    // registry, after the macos-apps flag check, as the iOS services do.
    macos: {
      handler: async (_services, params, device, options) =>
        withDescription(device.id, await describeMacos(registry, device), params, options),
    },
  });
}

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  bundleId: z
    .string()
    .optional()
    .describe(
      "iOS simulator only: fallback bundle id when AX-service returns empty (auto-detects frontmost if omitted)."
    ),
  raw: z
    .boolean()
    .optional()
    .describe(
      "Return the unpruned tree with full `(x,y,w,h)` frames on every node, keeping wrapper containers, duplicate child labels, and software keyboard keys."
    ),
  changes: z
    .boolean()
    .optional()
    .describe(
      "Also return `changes`: elements that appeared (+), went (-), or changed (~), as the tree prints them, since the last describe of this device in your session (or any caller's, without a session), counting trees MCP attaches after actions (not raw). At most 12 lines, then lines for moved elements or other differences. Absent without an earlier describe."
    ),
});

type Params = z.infer<typeof zodSchema>;

export function createDescribeTool(registry: Registry): ToolDefinition<Params, DescribeResult> {
  return {
    id: "describe",
    // Android's device probes plus the tree dump can outlast the 30s MCP fetch timeout.
    longRunning: true,
    description: `Read the accessibility / DOM element tree (or focused/focusable elements on TV; no screenshot—call \`screenshot\` for pixels). Physical iPhone: covers only the \`launch-app\` target (launch \`com.apple.springboard\` for system dialogs). Android: system UI shows only when the user opened it (notification shade, quick settings, lock screen).<flag:harmonyos> HarmonyOS (\`source: "harmony-uitest"\`): top-level children are windows keyed by bundle id; suspended display dumps last frame with \`hint\`.</flag:harmonyos><flag:macos-apps> Mac app: frames are fractions of the app window (expanded for sheets/menus).</flag:macos-apps>
Use when no fresh tree covers the screen (interaction tools attach one after each action).
Returns \`{ description, source, hint? }\`: normalized \`[0,1]\` tap points \`@(x,y)\` for routine controls and full \`(x,y,w,h)\` bounds for scrollables, sliders, dialogs, opaque surfaces, large images, wide switches without a resolved tap point, and clipped or off-viewport/zero-area nodes (use \`raw: true\` for all frames). A line starting \`[eN]\` is an element that takes an action, and \`eN\` its ref, which stays the same while the element stays on screen (not with \`raw\`); look-alikes on rows with the same text keep theirs only while nothing on screen moves, comes, or goes. Tap an element by \`ref\`, else at \`@(x,y)\`, \`tap=(x,y)\` when shown, or frame center (for off-viewport or zero-area bounds, scroll into view if scrollable and re-check bounds before tapping). No occlusion info; call \`screenshot\` if a tap hits an overlay or a field shows its placeholder as value. Fails if the tree backend is unreachable. For UIKit views use \`native-find-views\`; for React Native components use \`debugger-component-tree\`.`,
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
