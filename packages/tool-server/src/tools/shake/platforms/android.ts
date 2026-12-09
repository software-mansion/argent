import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { consolePortFromAdbSerial, isAndroidTv } from "../../../utils/adb";
import { runEmuConsole } from "../../../utils/emulator-console";
import { UnsupportedOperationError } from "../../../utils/capability";
import type { ShakeParams, ShakeResult, ShakeServices } from "../types";

/**
 * Android has no OS-level shake event — every shake feature (React Native's dev
 * menu, bug reporters) is an app-side accelerometer detector, so a shake here
 * means driving the sensor hard enough, with enough direction changes, to fire
 * them.
 *
 * `adb emu sensor set` OVERRIDES the virtual sensor until set again, so the
 * resting vector is captured up front and always restored — otherwise the device
 * is left permanently tilted and auto-rotation misbehaves for every later test.
 */

/** Peak |acceleration| per Z-axis swing in portrait/default poses, in m/s². */
const SHAKE_AMPLITUDE = 30;

/**
 * Dominant-axis hold and perpendicular swing amplitudes (in m/s²) used when the
 * device rests inside one of the emulator host's non-default orientation cones
 * (+X landscape, -X reverse landscape, -Y reverse portrait).
 *
 * `35 / hypot(35, 15) ≈ 0.919 > 0.9` keeps every sample inside the resting host
 * cone (preventing both dimension changes and 180° flips), `15 > 13.04` clears
 * React Native's and Expo's 1.33g shake threshold on every swing, and
 * `hypot(35, 15) ≈ 38.1 < 4g` stays within a 4g accelerometer range.
 */
const CONE_HOLD_AMPLITUDE = 35;
const CONE_SWING_AMPLITUDE = 15;

/**
 * Dot-product threshold from the emulator host's `ScreenshotUtils::deriveRotation`
 * (`fabs(dot(normalize(accel), axis) - 1) < 0.1`, i.e., `dot > 0.9`, ~25.8°).
 */
const HOST_ORIENTATION_DOT_THRESHOLD = 0.9;

/**
 * Direction changes per gesture. Detectors want several reversals inside a short
 * window (React Native's among them), not one spike.
 */
const SWINGS_PER_SHAKE = 8;

/** Sample spacing. 50ms ≈ 20Hz, inside every detector's window. */
const SWING_INTERVAL_MS = 50;

/** Fallback resting vector (upright portrait) when the console read can't be trusted. */
const DEFAULT_REST = { x: 0, y: 9.81, z: 0 };

/**
 * Plausible resting magnitude band, in m/s². Gravity reads ~9.81 whichever way
 * the device is held, so a vector outside the band is an override some other
 * process left behind (a swung sample reads ~31.6). Restoring it would pin the
 * device in a nonsense attitude that every later read re-captures; falling back
 * heals the stuck state.
 */
const MIN_REST_MAGNITUDE = 5;
const MAX_REST_MAGNITUDE = 15;

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/**
 * Signed decimal with an optional exponent. A rotated emulator reports near-zero
 * axes in scientific notation (`acceleration = 9.81:-1.90735e-06:0`); leave the
 * `-` of `e-06` out of the pattern and the read fails into the portrait
 * fallback, which then rotates a landscape device back to portrait.
 */
const DECIMAL = String.raw`[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?`;
const ACCELERATION_RE = new RegExp(
  String.raw`acceleration\s*=\s*(${DECIMAL}):(${DECIMAL}):(${DECIMAL})`
);

/** Parse `acceleration = 0:9.77631:0.812349` (the console echoes `OK` on the next line). */
export function parseAcceleration(stdout: string): Vec3 | null {
  const match = ACCELERATION_RE.exec(stdout);
  if (!match) return null;
  const [x, y, z] = [match[1]!, match[2]!, match[3]!].map(Number);
  if (![x, y, z].every((n) => Number.isFinite(n))) return null;
  return { x: x!, y: y!, z: z! };
}

/** A read is only usable as a resting pose if it looks like gravity and nothing else. */
function restingVectorFrom(stdout: string): Vec3 {
  const read = parseAcceleration(stdout);
  if (!read) return DEFAULT_REST;
  const magnitude = Math.hypot(read.x, read.y, read.z);
  if (magnitude < MIN_REST_MAGNITUDE || magnitude > MAX_REST_MAGNITUDE) return DEFAULT_REST;
  return read;
}

/**
 * Classifies a resting acceleration vector into the same coarse orientation cone
 * the emulator host uses for display capture (`ScreenshotUtils::deriveRotation`):
 * vectors with `dot(normalize(v), axis) > 0.9` (~25.8°) around `+X`, `-X`, or
 * `-Y` render landscape, reverse landscape, or reverse portrait respectively;
 * everything else renders upright portrait.
 */
type HostOrientation = "portrait" | "landscape" | "reverse-landscape" | "reverse-portrait";

function hostOrientationFor(v: Vec3): HostOrientation {
  const threshold = Math.hypot(v.x, v.y, v.z) * HOST_ORIENTATION_DOT_THRESHOLD;
  if (v.x > threshold) return "landscape";
  if (-v.x > threshold) return "reverse-landscape";
  if (-v.y > threshold) return "reverse-portrait";
  return "portrait";
}

function swingSampleFor(rest: Vec3, orientation: HostOrientation, direction: 1 | -1): Vec3 {
  switch (orientation) {
    case "landscape":
      return { x: CONE_HOLD_AMPLITUDE, y: direction * CONE_SWING_AMPLITUDE, z: 0 };
    case "reverse-landscape":
      return { x: -CONE_HOLD_AMPLITUDE, y: direction * CONE_SWING_AMPLITUDE, z: 0 };
    case "reverse-portrait":
      return { x: direction * CONE_SWING_AMPLITUDE, y: -CONE_HOLD_AMPLITUDE, z: 0 };
    case "portrait":
      // Assign `direction * SHAKE_AMPLITUDE` directly (rather than offsetting
      // `rest.z`) so both halves clear React Native's `13.04 m/s²` threshold
      // (including `az = z - g` when resting face-down) while staying within 4g.
      return { x: rest.x, y: rest.y, z: direction * SHAKE_AMPLITUDE };
  }
}

/** `emu sensor set` wants plain decimals; toFixed keeps exponent notation out of the wire format. */
const fmt = (v: Vec3) => `${v.x.toFixed(4)}:${v.y.toFixed(4)}:${v.z.toFixed(4)}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Serializes shakes per device.
 *
 * A burst is not atomic: it overrides the accelerometer, then restores the
 * vector it read at the start. An overlapping shake captures a *swung* sample as
 * its resting vector and, finishing last, leaves the device permanently tilted —
 * a state every later shake re-captures and re-restores. Agents share an
 * emulator here, so overlap is ordinary. Queueing costs a waiter the burst ahead
 * of it and makes capture-burst-restore atomic within this process.
 */
const inFlightByDevice = new Map<string, Promise<unknown>>();

function withDeviceLock<T>(serial: string, fn: () => Promise<T>): Promise<T> {
  const previous = inFlightByDevice.get(serial) ?? Promise.resolve();
  // Run `fn` whether the previous holder resolved or rejected — a failed shake
  // must not wedge the queue.
  const run = previous.then(fn, fn);
  const settled = run.catch(() => {});
  inFlightByDevice.set(serial, settled);
  void settled.then(() => {
    if (inFlightByDevice.get(serial) === settled) inFlightByDevice.delete(serial);
  });
  return run;
}

export const androidImpl: PlatformImpl<ShakeServices, ShakeParams, ShakeResult> = {
  requires: ["adb"],
  async handler(_services, params, device): Promise<ShakeResult> {
    const serial = params.udid;
    const count = params.count ?? 1;

    // An Android TV emulator is an ordinary `android`/`emulator` serial, so the
    // capability matrix can't exclude it. A TV has no accelerometer: its console
    // would accept the sensor writes and change nothing observable, reporting a
    // shake that never happened.
    if (await isAndroidTv(serial)) {
      throw new UnsupportedOperationError(
        "shake",
        device,
        "Android TV has no shake gesture — a TV is focus-driven, use tv-remote"
      );
    }

    // Physical phones expose no emulator console. Reject up front: `adb emu`
    // against a device serial fails with an opaque console error, and the
    // capability matrix lets a serial that resolved as `unknown` through.
    if (consolePortFromAdbSerial(serial) === null) {
      throw new FailureError(
        `Cannot shake ${serial}: sensor injection needs an Android emulator.`,
        {
          error_code: FAILURE_CODES.ANDROID_SHAKE_FAILED,
          failure_stage: "android_shake_not_emulator",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }

    const setAcceleration = async (v: Vec3) => {
      await runEmuConsole(serial, ["sensor", "set", "acceleration", fmt(v)]);
    };

    // Capture, burst and restore are one critical section: a concurrent shake
    // would read a mid-burst sample as its resting vector and restore that.
    return withDeviceLock(serial, async () => {
      let rest: Vec3;
      try {
        rest = restingVectorFrom(await runEmuConsole(serial, ["sensor", "get", "acceleration"]));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new FailureError(
          `Failed to read the accelerometer on ${serial}: ${detail.trim()}`,
          {
            error_code: FAILURE_CODES.ANDROID_SHAKE_FAILED,
            failure_stage: "android_shake_sensor_get",
            failure_area: "tool_server",
            error_kind: "subprocess",
          },
          { cause: err instanceof Error ? err : new Error(String(err)) }
        );
      }

      // Keep every swung sample inside the resting pose's emulator-host capture
      // orientation so host-side captures and screen recordings neither resize
      // (portrait <-> landscape) nor flash upside down mid-shake.
      const hostOrientation = hostOrientationFor(rest);

      try {
        for (let gesture = 0; gesture < count; gesture++) {
          for (let swing = 0; swing < SWINGS_PER_SHAKE; swing++) {
            const direction = swing % 2 === 0 ? 1 : -1;
            await setAcceleration(swingSampleFor(rest, hostOrientation, direction));
            await sleep(SWING_INTERVAL_MS);
          }
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new FailureError(
          `Failed to shake ${serial}: ${detail.trim()}`,
          {
            error_code: FAILURE_CODES.ANDROID_SHAKE_FAILED,
            failure_stage: "android_shake_sensor_set",
            failure_area: "tool_server",
            error_kind: "subprocess",
          },
          { cause: err instanceof Error ? err : new Error(String(err)) }
        );
      } finally {
        // Hand the device back at rest even if a swing failed midway — a stuck
        // override outlives this tool call and would skew every later one.
        await setAcceleration(rest).catch(() => {});
      }

      return { shaken: true, count };
    });
  },
};
