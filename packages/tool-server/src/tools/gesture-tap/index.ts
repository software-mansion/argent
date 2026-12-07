import { z } from "zod";
import type { Registry, ServiceRef, ToolCapability, ToolDefinition } from "@argent/registry";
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
  resolveTargetOnDevice,
  targetSchema,
  type ResolvedTarget,
} from "../../utils/resolve-target";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Result {
  tapped: boolean;
  timestampMs: number;
  /** Set when `target` resolved to a concrete element on screen. */
  resolved?: ResolvedTarget;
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

function targetLabel(params: Params): string {
  if (params.target) {
    const label = params.target.text ?? params.target.identifier ?? params.target.role ?? "element";
    return `"${label}"`;
  }
  if (typeof params.x === "number" && typeof params.y === "number") {
    return `(${Math.round(params.x * 100)}%, ${Math.round(params.y * 100)}%)`;
  }
  return "element";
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
  const preposition = params.target ? " " : " at ";
  return `${action}${preposition}${targetLabel(params)}${button}${modifiers}`;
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

const zodSchema = z.object({
  udid: z.string().describe("Target device id from `list-devices`."),
  x: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Horizontal screen fraction [0,1]. Pass both `x` and `y`, or pass `target` instead."),
  y: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Vertical screen fraction [0,1]. Pass both `x` and `y`, or pass `target` instead."),
  target: targetSchema
    .optional()
    .describe(
      "Semantic element selector `{ text?, identifier?, role?, index? }` resolved live server-side (cannot combine with `x`/`y`). Fails fast with candidates when ambiguous."
    ),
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
});

type Params = z.infer<typeof zodSchema>;

export function createGestureTapTool(registry?: Registry): ToolDefinition<Params, Result> {
  return {
    id: "gesture-tap",
    description: `Press (tap, or click on Chromium<flag:macos-apps>/Mac</flag:macos-apps>) either at normalized [0,1] coordinates (\`x\`, \`y\`) or by semantic \`target\` (\`{ text?, identifier?, role?, index? }\`) resolved live server-side.
Use when tapping a button, link, or control; prefer \`target\` when the element has a clear label/id or when batching known steps in \`run-sequence\` (gate delayed screen transitions with \`await-ui-element\`). Returns { tapped: true, timestampMs, resolved?, reactivated?, warning? } (on physical iOS, \`reactivated: true\` means re-fronted; re-describe). Fails fast with candidates when \`target\` is ambiguous, or if the device backend is unreachable.`,
    zodSchema,
    alwaysLoad: true,
    // A physical iPhone's first call waits out the runner build, past the MCP fetch timeout,
    // whose abort replays the call: the gesture would land once per replay.
    longRunning: true,
    searchHint:
      "tap press button element target selector text identifier device simulator emulator chromium<flag:macos-apps> mac</flag:macos-apps> touch down up click<flag:macos-apps> right-click context menu modifier command shift option control cmd-click shift-click multiple selection</flag:macos-apps>",
    interaction: {
      startedMsg: ({ params }) => tapDescription(params, "present"),
      completedMsg: ({ params }) => tapDescription(params, "past"),
      failedMsg: ({ params, failureSignal }) =>
        `Failed to tap${params.target ? " " : " at "}${targetLabel(params)}: ${failureSignal.error_code}`,
    },
    capability,
    services: (params): Record<string, ServiceRef> => {
      // Refused in `execute`, without starting a backend for a tap that never runs.
      const hasCoords = params.x !== undefined || params.y !== undefined;
      const validPosition = params.target
        ? !hasCoords
        : params.x !== undefined && params.y !== undefined;
      if (!validPosition) return {};
      const device = resolveDevice(params.udid);
      if (device.platform === "macos") {
        return macosAppServices(device);
      }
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
      const device = resolveDevice(params.udid);
      const clickCount = params.clickCount ?? 1;

      const hasCoords = params.x !== undefined || params.y !== undefined;
      if (params.target && hasCoords) {
        throw new InvalidToolInputError(
          "gesture-tap accepts either (`x`, `y`) or `target`, not both — nothing was tapped.",
          { failure_stage: "gesture_tap_target_and_coords_combined" }
        );
      }
      if (!params.target && (params.x === undefined || params.y === undefined)) {
        throw new InvalidToolInputError(
          "gesture-tap requires either both `x` and `y` coordinates [0,1] or a `target` selector — nothing was tapped.",
          { failure_stage: "gesture_tap_missing_position" }
        );
      }

      if (device.platform !== "macos") {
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
            renderFlagGated(
              `gesture-tap button "right" is a mouse right-click${refusal}`,
              isFlagOffered
            )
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

      let x: number;
      let y: number;
      let resolved: ResolvedTarget | undefined;
      if (params.target) {
        if (!registry) {
          throw new InvalidToolInputError(
            "gesture-tap `target` resolution requires a live tool registry."
          );
        }
        resolved = await resolveTargetOnDevice(registry, device, params.target, {
          services,
          signal: ctx?.signal,
          mode: "tap",
        });
        if (ctx?.signal?.aborted) {
          const err = new Error("Tap was cancelled.");
          err.name = "AbortError";
          throw err;
        }
        x = resolved.x;
        y = resolved.y;
      } else {
        x = params.x!;
        y = params.y!;
      }

      const timestampMs = Date.now();

      if (device.platform === "macos") {
        const app = requireMacosApp(services, "gesture-tap", device);
        await macosClick(app, x, y, {
          clickCount,
          button: params.button,
          modifiers: params.modifiers,
        });
        return { tapped: true, timestampMs, ...(resolved ? { resolved } : {}) };
      }
      if (device.platform === "chromium") {
        const chromium = services.chromium as ChromiumCdpApi;
        // Mouse dispatch stalls at ~5s per event on a hidden window.
        await assertChromiumWindowVisible(chromium, "tap");
        await tapChromium(chromium, x, y, clickCount);
        return { tapped: true, timestampMs, ...(resolved ? { resolved } : {}) };
      }
      if (isIosPhysicalDevice(device)) {
        const runner = services.iosDeviceRunner as IosDeviceRunnerApi;
        const bundleId = requireCurrentIosDeviceApp(device.id);
        const viewport = await getViewport(runner, bundleId);
        const point = toPoints(viewport, x, y);
        // The whole count is one runner command: a double-tap must be the native one, and any loop
        // above 2 stays on-device (single taps either way, but without wire round trips between them).
        const tap = await tapAt(runner, bundleId, point, clickCount);
        // Either leg can be the one that re-fronted a backgrounded target: the
        // viewport read fronts it first, so the tap then finds it foreground.
        const reactivated = viewport.reactivated === true || tap.reactivated;
        return {
          tapped: true,
          timestampMs,
          ...(resolved ? { resolved } : {}),
          ...(reactivated ? { reactivated: true as const } : {}),
        };
      }
      if (device.platform === "harmony") {
        await ensureDep("hdc");
        await tapHarmony(harmonyConnectKey(device.id), x, y, clickCount, ctx?.signal);
        return { tapped: true, timestampMs, ...(resolved ? { resolved } : {}) };
      }
      const api = services.simulatorServer as SimulatorServerApi;
      let warning: string | undefined;
      for (let i = 1; i <= clickCount; i++) {
        if (i > 1) await sleep(MULTI_TAP_GAP_MS);
        const down = await sendCommand(api, {
          cmd: "touch",
          type: "Down",
          x,
          y,
          second_x: null,
          second_y: null,
        });
        warning ??= down.warning;
        await sleep(TAP_HOLD_MS);
        await sendCommand(api, {
          cmd: "touch",
          type: "Up",
          x,
          y,
          second_x: null,
          second_y: null,
        });
      }
      return {
        tapped: true,
        timestampMs,
        ...(resolved ? { resolved } : {}),
        ...(warning !== undefined ? { warning } : {}),
      };
    },
  };
}

export const gestureTapTool = createGestureTapTool();
