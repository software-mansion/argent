import { z } from "zod";
import type { ServiceRef, ToolCapability, ToolContext, ToolDefinition } from "@argent/registry";
import { simulatorServerRef, type SimulatorServerApi } from "../../blueprints/simulator-server";
import { iosDeviceRunnerRef, type IosDeviceRunnerApi } from "../../blueprints/ios-device-runner";
import { requireCurrentIosDeviceApp } from "../../utils/ios-device/app-session";
import { dragBetween, getViewport, toPoints } from "../../utils/ios-device/runner-commands";
import { isIosPhysicalDevice, resolveDevice, harmonyConnectKey } from "../../utils/device-info";
import { assertVegaTouch, flingEnd, injectVegaSwipe } from "../../utils/vega-input";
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
import { sendCommand } from "../../utils/simulator-client";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A swipe starts with one short step and a pause, so the scroll begins on the same
// sample every run. Sent straight after the Down, the ramp's first samples reach the
// app while the OS is still deciding who owns the touch, and the scroll loses the
// travel up to whichever sample it begins on: one of two on an iOS simulator (a
// momentum-free swipe stopped 250 or 297pt down, about evenly), a predicted position
// on an Android RecyclerView or ScrollView (14 stops in 15 runs).
//
// The step is a distance from the touch-down point along the swipe, as a fraction of
// the screen, because the tool has no point dimensions. It clears the scroll
// threshold of both platforms (10pt, 8dp) on the short axis of a phone, so the
// scroll begins on it.
const START_STEP = 0.03;
// The step goes out 40ms after the Down, counting the Down's own 16ms frame. That is
// past the 20ms inside which Android predicts a position from the last two samples,
// and before an iOS simulator decides who owns the touch, 50 to 100ms after the Down.
// A step that came after that decision would begin the scroll at the threshold, a
// different distance from the one it begins at when the decision comes after the step.
const START_STEP_WAIT_MS = 24;
// The ramp waits until that decision is made, 116ms after the Down.
const START_STEP_PAUSE_MS = 76;
// Travel under which a swipe keeps the plain ramp: the step would be most of it.
const START_STEP_MIN_TRAVEL = 2 * START_STEP;

// Ease-out exponent for a `momentum: false` swipe: cubic glides fast then
// flattens over the final frames; a higher exponent would linger longer at rest.
const MOMENTUM_FREE_EASE_EXPONENT = 3;

const DEFAULT_DURATION_MS = 300;

// Wall clock a `momentum: false` swipe needs. Both OS velocity trackers fit a
// curve to the last frames before the lift; given less elapsed time they read
// the ease-out as a flick and fling harder than a plain swipe - on Android,
// backwards. 150ms only makes that rare (2 of 47 runs); the quiet regime starts
// nearer 300ms. Refused rather than floored the way `gesture-drag` floors its
// step count, because every frame here is a real 16ms sleep and a floor would
// quietly stretch a 16ms gesture to 150ms.
const MOMENTUM_FREE_MIN_DURATION_MS = 150;

// Ceiling on the travel time. Every frame below is a real 16ms sleep with the
// finger held down, so durationMs is wall clock both the run and the device
// spend under a touch neither can shake off - and 1e21, finite and positive, is
// a loop that outlives the client and feeds the simulator until the tool-server
// restarts. 10s is the envelope `rotate:` derives MAX_DERIVED_ROTATE_MS from,
// applied to the same thing: one finger-down-to-lift stroke.
const MAX_DURATION_MS = 10_000;

interface Result {
  swiped: boolean;
  timestampMs: number;
  /**
   * Physical iOS only: the target app was backgrounded and the runner
   * re-fronted it to run this swipe, so the foreground screen changed as a
   * side effect. Set only when true.
   */
  reactivated?: true;
  /**
   * Foldable iOS simulators only: the panel the device renders to could not
   * be resolved, so the swipe went to the cover panel. Says why and what to check.
   */
  warning?: string;
}

// Touch platforms only: on a desktop renderer a mouse drag selects text instead
// of scrolling, so Chromium callers use `gesture-scroll` (wheel-based) instead.
const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  harmony: { device: true },
  // A Vega device without a touchscreen input is refused in `execute`.
  vega: { vvd: true, device: true },
};

const zodSchema = z
  .object({
    udid: z.string().describe("Target device id from `list-devices`."),
    fromX: z.number().min(0).max(1).describe("Start x [0,1]."),
    fromY: z.number().min(0).max(1).describe("Start y [0,1]."),
    toX: z.number().min(0).max(1).describe("End x [0,1]."),
    toY: z.number().min(0).max(1).describe("End y [0,1]."),
    durationMs: z
      .number()
      .max(MAX_DURATION_MS, {
        message: `durationMs must be at most ${MAX_DURATION_MS} (10s): every frame is a real 16ms sleep with the finger held down, so a larger value is that many milliseconds of wall clock spent holding a touch the device cannot shake off.`,
      })
      .optional()
      .describe("Travel time in ms (default 300), after a 100ms slow start."),
    momentum: z
      .boolean()
      .optional()
      .describe(
        `Default true (flinging swipe). Set false to ease out with no fling for deterministic scroll distance (requires durationMs >= ${MOMENTUM_FREE_MIN_DURATION_MS}).`
      ),
    // `momentum`'s shipped spelling, with the opposite polarity. Declared so this
    // non-strict object refuses it instead of stripping it and flinging - the exact
    // inverse of the gesture the caller asked for.
    settle: z
      .never({
        error:
          "gesture-swipe's `settle` was renamed to `momentum`, with the opposite sense — write `momentum: false` for the momentum-free swipe that `settle: true` used to mean (plain `settle: false` was the default, so just drop it)",
      })
      .optional()
      .describe(
        "Retired: renamed to `momentum` with the opposite sense. Pass `momentum: false` for what `settle: true` meant; `settle: false` was the default, so drop the key."
      ),
  })
  .refine(
    (p) =>
      p.momentum !== false ||
      (p.durationMs ?? DEFAULT_DURATION_MS) >= MOMENTUM_FREE_MIN_DURATION_MS,
    {
      message: `momentum: false needs durationMs of at least ${MOMENTUM_FREE_MIN_DURATION_MS}: below that the ease-out has too little wall clock for the OS velocity fit to read it as a stop rather than a flick, so it flings harder than a plain swipe and, on Android, backwards. Raise durationMs, or drop momentum: false for a plain flinging swipe at the duration you asked for.`,
      path: ["durationMs"],
    }
  );

type Params = z.infer<typeof zodSchema>;

export const gestureSwipeTool: ToolDefinition<Params, Result> = {
  id: "gesture-swipe",
  // Never interpolate into this description: extract-tools scans it statically,
  // so a `${}` in it drops the tool out of the scan.
  description: `Execute a swipe/drag between two normalized [0,1] points on touch devices (swipe up, fromY > toY, to scroll down).
Use when scrolling a list, dismissing a modal, or swiping between pages (not Chromium<flag:macos-apps>/Mac</flag:macos-apps>: use \`gesture-scroll\` / \`gesture-drag\`). Returns { swiped: true, timestampMs, reactivated?, warning? }. Fails if the touch backend is unreachable.
Physical iOS: an edge gesture (back-swipe) needs \`fromX: 0\` exactly; \`durationMs\` sets drag speed, not time; \`momentum: false\` only rests 300ms at the end and does not damp.<flag:harmonyos> HarmonyOS: \`durationMs\` sets drag speed, clamped to 200–40000 px/s.</flag:harmonyos> Vega: only where the \`describe\` header says the device takes touch; \`durationMs\` is ignored.`,
  zodSchema,
  alwaysLoad: true,
  // A physical iPhone's first call waits out the runner build, past the MCP fetch timeout,
  // whose abort replays the call: the gesture would land once per replay.
  longRunning: true,
  searchHint: "swipe scroll drag pan gesture device simulator emulator touch move",
  interaction: {
    startedMsg: ({ params }) =>
      `Swiping from (${Math.round(params.fromX * 100)}%, ${Math.round(params.fromY * 100)}%) to (${Math.round(params.toX * 100)}%, ${Math.round(params.toY * 100)}%)`,
    completedMsg: ({ params }) =>
      `Swiped from (${Math.round(params.fromX * 100)}%, ${Math.round(params.fromY * 100)}%) to (${Math.round(params.toX * 100)}%, ${Math.round(params.toY * 100)}%)`,
    failedMsg: ({ failureSignal }) => `Failed to swipe: ${failureSignal.error_code}`,
  },
  capability,
  services: (params): Record<string, ServiceRef> => {
    const device = resolveDevice(params.udid);
    // No simulator-server controller exists for HarmonyOS or Vega.
    if (device.platform === "harmony" || device.platform === "vega") return {};

    if (isIosPhysicalDevice(device)) {
      return { iosDeviceRunner: iosDeviceRunnerRef(device) };
    }

    return { simulatorServer: simulatorServerRef(device) };
  },
  async execute(services, params, ctx?: ToolContext) {
    const duration = params.durationMs ?? DEFAULT_DURATION_MS;
    const momentumFree = params.momentum === false;
    const timestampMs = Date.now();
    const device = resolveDevice(params.udid);

    // Vega: one `inputd-cli swipe`. inputd sets its own pace, so `durationMs` is not
    // used; `momentum` selects a fling or a drag. A fling travels far enough to reach
    // a fling speed.
    if (device.platform === "vega") {
      await ensureDep("vega-bridge");
      await assertVegaTouch(device.id, "gesture-swipe", ctx?.signal);
      const from = { x: params.fromX, y: params.fromY };
      const to = { x: params.toX, y: params.toY };
      await injectVegaSwipe(
        device.id,
        [{ from, to: momentumFree ? to : flingEnd(from, to) }],
        { fling: !momentumFree },
        ctx?.signal
      );
      return { swiped: true, timestampMs };
    }
    // HarmonyOS: one `uitest uiInput` call interpolates on-device.
    if (device.platform === "harmony") {
      await ensureDep("hdc");
      const connectKey = harmonyConnectKey(device.id);
      const deadline = Date.now() + HARMONY_INTERACTION_TIMEOUT_MS;
      // Prefilter without queueing; the trusted check is inside the hold.
      const display = await harmonyDisplay(connectKey);
      assertHarmonyDisplayReady(display, "swipe");
      await holdUitestQueue(
        connectKey,
        deadline,
        async (ui) => {
          // Re-read: the geometry of a foldable may have changed while queued.
          const live = await harmonyDisplay(
            connectKey,
            Math.min(
              HARMONY_DISPLAY_TIMEOUT_MS,
              remainingBudget(connectKey, deadline, "the display re-read")
            )
          );
          assertHarmonyDisplayReady(live, "swipe");
          const fromPx = toDevicePoint(params.fromX, params.fromY, live);
          const toPx = toDevicePoint(params.toX, params.toY, live);
          const distance = Math.hypot(toPx.x - fromPx.x, toPx.y - fromPx.y);
          const seconds = Math.max(duration, 1) / 1000;
          await ui.swipe(momentumFree ? "swipe" : "fling", fromPx, toPx, distance / seconds);
        },
        ctx?.signal
      );
      return { swiped: true, timestampMs };
    }

    if (isIosPhysicalDevice(device)) {
      // XCTest is one planned drag. momentum: false holds at the destination,
      // so the release velocity is then zero.
      const runner = services.iosDeviceRunner as IosDeviceRunnerApi;
      const bundleId = requireCurrentIosDeviceApp(device.id);
      const viewport = await getViewport(runner, bundleId);

      const drag = await dragBetween(
        runner,
        bundleId,
        toPoints(viewport, params.fromX, params.fromY),
        toPoints(viewport, params.toX, params.toY),
        { durationMs: duration, settle: momentumFree }
      );
      // Either leg can be the one that re-fronted a backgrounded target: the
      // viewport read fronts it first, so the drag then finds it foreground.
      const reactivated = viewport.reactivated === true || drag.reactivated;

      return {
        swiped: true,
        timestampMs,
        ...(reactivated ? { reactivated: true as const } : {}),
      };
    }

    const api = services.simulatorServer as SimulatorServerApi;
    // No sample floor on this ramp, unlike `momentum: false` above: a fast swipe
    // is delivered as fast as it was authored. At durationMs 16 the whole travel
    // is one Move, the hardest flick either OS can be handed, but the fling
    // saturates at the platform's own ceiling rather than at anything invented
    // here. Flooring the count would only turn durationMs into a lie.
    const steps = Math.max(1, Math.round(duration / 16));
    const vecX = params.toX - params.fromX;
    const vecY = params.toY - params.fromY;
    const travel = Math.hypot(vecX, vecY);
    // Where the ramp takes over from the start step, as a share of the travel. The
    // margin keeps a swipe of exactly the minimum on the plain ramp: 0.56 - 0.5 is
    // 0.06000000000000005, where 0.5 - 0.44 is 0.06.
    const rampFrom = travel > START_STEP_MIN_TRAVEL + 1e-9 ? START_STEP / travel : 0;
    // Last dispatched sample, so an abort can lift from where the finger is.
    let warning: string | undefined;
    let lastX = 0;
    let lastY = 0;
    // Neither touch backend delivers the Up's coordinates: on both, the finger
    // lifts wherever the last Move landed. So the end point has to be repeated as
    // a Move or the swipe lands short of where it was authored - a full step out
    // for a plain swipe (50% at durationMs 32), (1/steps)^n for a momentum-free
    // one. Unconditional, because the duplicate sample does not damp the iOS
    // fling it used to be withheld for (806px with against 803px without, n=14).
    for (let i = 0; i <= steps; i++) {
      // Every frame below is a 16ms sleep, so without this a cancelled run keeps
      // driving the device for the rest of the duration, its samples interleaving
      // into whatever gesture is sent to that device next.
      if (ctx?.signal?.aborted) {
        const err = new Error(
          `gesture-swipe aborted - cancelled mid-gesture after ${i} of ${steps + 1} frames`
        );
        err.name = "AbortError";
        // Down has already landed, so lift the finger before unwinding. Best
        // effort - a cancel is often the device going away - so a lift that is
        // refused rides along as the AbortError's `cause` rather than replacing
        // it, which callers key on by name.
        if (i > 0) {
          try {
            await sendCommand(api, {
              cmd: "touch",
              type: "Up",
              x: lastX,
              y: lastY,
              second_x: null,
              second_y: null,
            });
          } catch (liftErr) {
            err.cause = liftErr;
          }
        }
        throw err;
      }

      const t = i / steps;
      // A momentum-free swipe lifts at ~0 velocity, so the OS applies no fling.
      // Ease-out beats a train of identical "hold" samples: those get coalesced
      // away, leaving the fast pre-hold velocity to fling, and a beyond-the-end
      // hold would run off-screen for a swipe that already finishes at an edge.
      const progress = momentumFree ? 1 - Math.pow(1 - t, MOMENTUM_FREE_EASE_EXPONENT) : t;
      // The ramp covers what the start step left of the travel. The last sample is at 1
      // exactly: `rampFrom + (1 - rampFrom)` can round to just under it.
      const along = i === 0 ? 0 : i === steps ? 1 : rampFrom + (1 - rampFrom) * progress;
      const x = params.fromX + vecX * along;
      const y = params.fromY + vecY * along;
      const type = i === 0 ? "Down" : i === steps ? "Up" : "Move";
      // In the Up's own frame, with no added sleep, so the cadence is unchanged.
      if (type === "Up") {
        await sendCommand(api, {
          cmd: "touch",
          type: "Move",
          x,
          y,
          second_x: null,
          second_y: null,
        });
      }
      const sent = await sendCommand(api, {
        cmd: "touch",
        type,
        x,
        y,
        second_x: null,
        second_y: null,
      });
      // Only the Down resolves the panel; the rest of the sequence keeps it.
      if (type === "Down") warning = sent.warning;
      lastX = x;
      lastY = y;
      if (i < steps) await sleep(16);
      if (type === "Down" && rampFrom > 0) {
        await sleep(START_STEP_WAIT_MS);
        // An abort lifts from the touch-down point, at the top of the next frame.
        if (!ctx?.signal?.aborted) {
          lastX = params.fromX + vecX * rampFrom;
          lastY = params.fromY + vecY * rampFrom;
          await sendCommand(api, {
            cmd: "touch",
            type: "Move",
            x: lastX,
            y: lastY,
            second_x: null,
            second_y: null,
          });
          await sleep(START_STEP_PAUSE_MS);
        }
      }
    }

    return { swiped: true, timestampMs, ...(warning !== undefined ? { warning } : {}) };
  },
};
