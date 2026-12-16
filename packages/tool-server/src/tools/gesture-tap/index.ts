import { z } from "zod";
import type {
  DeviceInfo,
  Registry,
  ServiceRef,
  ToolCapability,
  ToolContext,
  ToolDefinition,
} from "@argent/registry";
import { simulatorServerRef, type SimulatorServerApi } from "../../blueprints/simulator-server";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../blueprints/chromium-cdp";
import { iosDeviceRunnerRef, type IosDeviceRunnerApi } from "../../blueprints/ios-device-runner";
import { requireCurrentIosDeviceApp } from "../../utils/ios-device/app-session";
import { getViewport, tapAt, toPoints } from "../../utils/ios-device/runner-commands";
import { assertChromiumWindowVisible } from "../../utils/chromium-visibility";
import { isIosPhysicalDevice, resolveDevice, harmonyConnectKey } from "../../utils/device-info";
import {
  HARMONY_INTERACTION_TIMEOUT_MS,
  assertHarmonyDisplayReady,
  harmonyDisplay,
  holdUitestQueue,
  HARMONY_DISPLAY_TIMEOUT_MS,
  remainingBudget,
  toDevicePoint,
} from "../../utils/harmony-uitest";
import { ensureDep } from "../../utils/check-deps";
import { InvalidToolInputError, isFlagOffered, MACOS_APPS_FLAG } from "../../utils/capability";
import { FLAG_META_KEY, renderFlagGated } from "../../utils/flag-gated-text";
import { macosAppServices, macosClick, requireMacosApp } from "../../utils/macos-input";
import { MACOS_MODIFIERS } from "../../utils/macos-modifiers";
import { sendCommand } from "../../utils/simulator-client";
import {
  assertOneTarget,
  elementTargetFields,
  hasElementTarget,
  resolveTargetPoint,
  targetLabel,
} from "../../utils/element-target";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Result {
  tapped: boolean;
  timestampMs: number;
  /**
   * Physical iOS only: the target app was backgrounded and the runner
   * re-fronted it to run this tap, so the foreground screen changed as a side
   * effect. Set only when true.
   */
  reactivated?: true;
  /**
   * Foldable iOS simulators only: the panel the device renders to could not
   * be resolved, so the tap went to the cover panel. Says why and what to check.
   */
  warning?: string;
}

function tapDescription(params: Params, tense: "present" | "past"): string {
  const count = params.clickCount ?? 1;
  const action =
    count === 1
      ? tense === "present"
        ? "Tapping"
        : "Tapped"
      : count === 2
        ? tense === "present"
          ? "Double-tapping"
          : "Double-tapped"
        : `${tense === "present" ? "Tapping" : "Tapped"} ${count} times`;

  const button = params.button === "right" ? " with the right button" : "";
  const modifiers = params.modifiers?.length
    ? ` holding ${[...new Set(params.modifiers)].join("+")}`
    : "";
  return `${action} at ${targetLabel(params)}${button}${modifiers}`;
}

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  harmony: { device: true },
  macos: { app: true, catalyst: true },
};

// Timings keep a multi-tap inside the OS double-tap window, which separate
// tool calls could not guarantee.
const TAP_HOLD_MS = 50;
const MULTI_TAP_GAP_MS = 100;

async function tapChromium(
  api: ChromiumCdpApi,
  x: number,
  y: number,
  clickCount: number
): Promise<void> {
  const vp = api.getViewport();
  const pxX = Math.max(0, Math.min(vp.width, x * vp.width));
  const pxY = Math.max(0, Math.min(vp.height, y * vp.height));
  await api.dispatchMouseEvent({ type: "mouseMoved", x: pxX, y: pxY });
  // dblclick fires off the escalating clickCount, not off timing.
  for (let i = 1; i <= clickCount; i++) {
    if (i > 1) await sleep(MULTI_TAP_GAP_MS);
    await api.dispatchMouseEvent({ type: "mousePressed", x: pxX, y: pxY, clickCount: i });
    await sleep(TAP_HOLD_MS);
    await api.dispatchMouseEvent({ type: "mouseReleased", x: pxX, y: pxY, clickCount: i });
  }
}

/** A count of 2 uses `uitest`'s native `doubleClick`; separate clicks are a round trip apart. */
async function tapHarmony(
  connectKey: string,
  x: number,
  y: number,
  clickCount: number,
  signal?: AbortSignal
): Promise<void> {
  // One deadline for the whole multi-tap.
  const deadline = Date.now() + HARMONY_INTERACTION_TIMEOUT_MS;
  // Prefilter without queueing; the trusted check is inside the hold.
  const display = await harmonyDisplay(connectKey);
  assertHarmonyDisplayReady(display, "tap");
  await holdUitestQueue(
    connectKey,
    deadline,
    async (ui) => {
      const live = await harmonyDisplay(
        connectKey,
        Math.min(
          HARMONY_DISPLAY_TIMEOUT_MS,
          remainingBudget(connectKey, deadline, "the display re-read")
        )
      );
      assertHarmonyDisplayReady(live, "tap");
      const point = toDevicePoint(x, y, live);
      if (clickCount === 2) {
        await ui.touch("doubleClick", point);
        return;
      }
      for (let i = 0; i < clickCount; i++) {
        if (i > 0) await sleep(MULTI_TAP_GAP_MS);
        await ui.touch("click", point);
      }
    },
    signal
  );
}

const zodSchema = z
  .object({
    udid: z.string().describe("Target device id from `list-devices`."),
    x: z.number().min(0).max(1).optional().describe("Horizontal screen fraction [0,1]."),
    y: z.number().min(0).max(1).optional().describe("Vertical screen fraction [0,1]."),
    ...elementTargetFields,
    clickCount: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe(
        "Tap/click count as one OS gesture (2 = double-tap; default 1). On physical iOS, higher counts loop single taps, which a double-tap recognizer may pair."
      ),
    button: z
      .enum(["left", "right"])
      .optional()
      .describe('Mac app only: mouse button ("left" default, or "right").')
      .meta({ [FLAG_META_KEY]: MACOS_APPS_FLAG }),
    modifiers: z
      .array(z.enum(MACOS_MODIFIERS))
      .max(MACOS_MODIFIERS.length)
      .optional()
      .describe("Mac app only: modifier keys held during click.")
      .meta({ [FLAG_META_KEY]: MACOS_APPS_FLAG }),
  })
  .superRefine((params, ctx) => {
    const hasPoint = params.x !== undefined || params.y !== undefined;
    const targets = [hasPoint, params.ref !== undefined, params.selector !== undefined];
    if (targets.filter(Boolean).length !== 1) {
      ctx.addIssue({ code: "custom", message: "Pass exactly one of: x and y, ref, or selector." });
      return;
    }
    if (hasPoint && params.x === undefined) addMissingAxis(ctx, "x", "y");
    if (hasPoint && params.y === undefined) addMissingAxis(ctx, "y", "x");
  });

function addMissingAxis(ctx: z.RefinementCtx, axis: "x" | "y", other: "x" | "y"): void {
  ctx.addIssue({
    code: "invalid_type",
    expected: "number",
    path: [axis],
    input: undefined,
    message: `is required with ${other}`,
  });
}

type Params = z.infer<typeof zodSchema>;

type PointParams = Params & { x: number; y: number };

/** Only a Mac app takes a right-click or modifier keys. */
function refuseMouseOnlyOptions(device: DeviceInfo, params: Params): void {
  if (device.platform === "macos") return;
  // The other backends would land a right-click as a plain tap.
  if (params.button === "right") {
    // gesture-custom has a backend on iOS and Android only.
    const refusal =
      device.platform === "chromium"
        ? `<flag:macos-apps>, which argent sends only to a Mac app</flag:macos-apps>: argent ` +
          `does not support a right-click on a chromium app yet.`
        : `<flag:macos-apps>, which only a Mac app takes</flag:macos-apps>: ${device.platform} ` +
          `${device.kind} takes no right-click.` +
          (device.platform === "harmony"
            ? ""
            : ` To open a context menu on a touch screen, press and hold: gesture-custom with ` +
              `a Down, then an Up after 800 ms.`);
    throw new InvalidToolInputError(
      renderFlagGated(`gesture-tap button "right" is a mouse right-click${refusal}`, isFlagOffered)
    );
  }
  if (params.modifiers?.length) {
    const refusal =
      device.platform === "chromium"
        ? `<flag:macos-apps>, which argent sends only to a Mac app</flag:macos-apps>: argent ` +
          `does not support modifier keys in a tap on a chromium app yet.`
        : `<flag:macos-apps>, which only a Mac app takes</flag:macos-apps>: ${device.platform} ` +
          `${device.kind} takes no modifier keys in a tap.`;
    throw new InvalidToolInputError(
      renderFlagGated(
        `gesture-tap modifiers hold keyboard keys through a mouse click${refusal}`,
        isFlagOffered
      )
    );
  }
}

async function tapAtPoint(
  services: Record<string, unknown>,
  params: PointParams,
  ctx?: ToolContext
): Promise<Result> {
  const device = resolveDevice(params.udid);
  const timestampMs = Date.now();
  const clickCount = params.clickCount ?? 1;
  refuseMouseOnlyOptions(device, params);
  if (device.platform === "macos") {
    const app = requireMacosApp(services, "gesture-tap", device);
    await macosClick(app, params.x, params.y, {
      clickCount,
      button: params.button,
      modifiers: params.modifiers,
    });
    return { tapped: true, timestampMs };
  }
  if (device.platform === "chromium") {
    const chromium = services.chromium as ChromiumCdpApi;
    // Mouse dispatch stalls at ~5s per event on a hidden window.
    await assertChromiumWindowVisible(chromium, "tap");
    await tapChromium(chromium, params.x, params.y, clickCount);
    return { tapped: true, timestampMs };
  }
  if (isIosPhysicalDevice(device)) {
    const runner = services.iosDeviceRunner as IosDeviceRunnerApi;
    const bundleId = requireCurrentIosDeviceApp(device.id);
    const viewport = await getViewport(runner, bundleId);
    const point = toPoints(viewport, params.x, params.y);
    // The whole count is one runner command: a double-tap must be the native one, and any loop
    // above 2 stays on-device (single taps either way, but without wire round trips between them).
    const tap = await tapAt(runner, bundleId, point, clickCount);
    // Either leg can be the one that re-fronted a backgrounded target: the
    // viewport read fronts it first, so the tap then finds it foreground.
    const reactivated = viewport.reactivated === true || tap.reactivated;
    return { tapped: true, timestampMs, ...(reactivated ? { reactivated: true as const } : {}) };
  }
  if (device.platform === "harmony") {
    await ensureDep("hdc");
    await tapHarmony(harmonyConnectKey(device.id), params.x, params.y, clickCount, ctx?.signal);
    return { tapped: true, timestampMs };
  }
  const api = services.simulatorServer as SimulatorServerApi;
  let warning: string | undefined;
  for (let i = 1; i <= clickCount; i++) {
    if (i > 1) await sleep(MULTI_TAP_GAP_MS);
    const down = await sendCommand(api, {
      cmd: "touch",
      type: "Down",
      x: params.x,
      y: params.y,
      second_x: null,
      second_y: null,
    });
    warning ??= down.warning;
    await sleep(TAP_HOLD_MS);
    await sendCommand(api, {
      cmd: "touch",
      type: "Up",
      x: params.x,
      y: params.y,
      second_x: null,
      second_y: null,
    });
  }
  return { tapped: true, timestampMs, ...(warning !== undefined ? { warning } : {}) };
}

export const gestureTapTool: ToolDefinition<Params, Result> = {
  id: "gesture-tap",
  description: `Press (tap, or click on Chromium<flag:macos-apps>/Mac</flag:macos-apps>) at normalized [0,1] \`x\`,\`y\` taken from \`describe\`, or at an element given by \`ref\` or \`selector\` (exactly one of the three), which a fresh read locates.
Use when tapping a button, link, or control. Returns { tapped: true, timestampMs, reactivated?, warning? } (on physical iOS, \`reactivated: true\` means re-fronted; re-describe). Fails with ELEMENT_REF_STALE or ELEMENT_REF_AMBIGUOUS (call \`describe\` again), ELEMENT_SELECTOR_NO_MATCH, ELEMENT_SELECTOR_AMBIGUOUS (narrow the selector or use a ref), ELEMENT_SWITCH_NO_POINT (tap the switch by x and y), ELEMENT_UNDER_KEYBOARD, ELEMENT_COVERED, or if the device backend is unreachable.`,
  zodSchema,
  alwaysLoad: true,
  // A physical iPhone's first call waits out the runner build, past the MCP fetch timeout,
  // whose abort replays the call: the gesture would land once per replay.
  longRunning: true,
  searchHint:
    "tap press button element device simulator emulator chromium<flag:macos-apps> mac</flag:macos-apps> touch down up click<flag:macos-apps> right-click context menu modifier command shift option control cmd-click shift-click multiple selection</flag:macos-apps>",
  interaction: {
    startedMsg: ({ params }) => tapDescription(params, "present"),
    completedMsg: ({ params }) => tapDescription(params, "past"),
    failedMsg: ({ params, failureSignal }) =>
      `Failed to tap at ${targetLabel(params)}: ${failureSignal.error_code}`,
  },
  capability,
  services: (params): Record<string, ServiceRef> => {
    const device = resolveDevice(params.udid);
    if (device.platform === "macos") {
      return macosAppServices(device);
    }
    // Refused in `execute`, without starting a backend for a tap that never runs.
    if (params.button === "right" || params.modifiers?.length) return {};
    if (device.platform === "chromium") {
      return { chromium: chromiumCdpRef(device) };
    }
    if (isIosPhysicalDevice(device)) {
      return { iosDeviceRunner: iosDeviceRunnerRef(device) };
    }
    // No simulator-server controller exists for HarmonyOS.
    if (device.platform === "harmony") return {};
    return { simulatorServer: simulatorServerRef(device) };
  },
  async execute(services, params, ctx) {
    assertOneTarget("gesture-tap", params);
    if (hasElementTarget(params)) {
      throw new InvalidToolInputError("This gesture-tap takes x and y only.");
    }
    return tapAtPoint(services, params as PointParams, ctx);
  },
};

/** gesture-tap with `ref` and `selector`, which a fresh read of the device's tree resolves. */
export function createGestureTapTool(registry: Registry): ToolDefinition<Params, Result> {
  return {
    ...gestureTapTool,
    async execute(services, params, ctx) {
      assertOneTarget("gesture-tap", params);
      const device = resolveDevice(params.udid);
      refuseMouseOnlyOptions(device, params);
      const point = await resolveTargetPoint(registry, device, services, params);
      return tapAtPoint(services, { ...params, ...point }, ctx);
    },
  };
}
