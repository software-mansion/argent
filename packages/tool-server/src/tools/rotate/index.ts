import { z } from "zod";
import type { Registry, ToolCapability, ToolDefinition } from "@argent/registry";
import { simulatorServerRef, type SimulatorServerApi } from "../../blueprints/simulator-server";
import { resolveDevice } from "../../utils/device-info";
import { sendCommand } from "../../utils/simulator-client";
import { ADB_DEVICES_TIMEOUT_MS, isAndroidTv } from "../../utils/adb";
import { UnsupportedOperationError } from "../../utils/capability";
import { androidDevtoolsRotationPeek } from "../../utils/android-devtools-rotation-peek";
import { readAndroidSurfaceRotation, type RotationPeek } from "../../utils/device-orientation";
import { settleWithin, sleepOrAbort } from "../../utils/timing";

interface Result {
  orientation: string;
  note?: string;
}

const capability: ToolCapability = {
  apple: { simulator: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
};

const zodSchema = z.object({
  udid: z.string().describe("Target device id from `list-devices` (iOS UDID or Android serial)."),
  orientation: z
    .enum(["Portrait", "LandscapeLeft", "LandscapeRight", "PortraitUpsideDown"])
    .describe("Target orientation"),
});

type Params = z.infer<typeof zodSchema>;
type Orientation = Params["orientation"];

/**
 * The display rotation (`Surface.ROTATION_*`) simulator-server asks an Android
 * device for, per orientation (`send_rotate` and `SetDeviceOrientationMessage`).
 */
const ANDROID_SURFACE_ROTATION: Readonly<Record<Orientation, number>> = {
  Portrait: 0,
  LandscapeLeft: 1,
  PortraitUpsideDown: 2,
  LandscapeRight: 3,
};

/**
 * simulator-server answers an Android rotate once it has sent it, and the device
 * turns its display later: an emulator's turn goes through the orientation
 * sensor, about 0.6 s on a busy host. Until then the screen holds
 * still in the old orientation, so a settle check after `rotate` would settle
 * on the old screen. The display never turns for an app locked to one
 * orientation or with auto-rotate off, so the wait is bounded.
 */
export const ANDROID_ROTATION_TIMEOUT_MS = 3_000;
const ANDROID_ROTATION_POLL_MS = 100;

/**
 * Wait until the Android display reports `rotation`. True once it does, false
 * when it stays at another rotation through the timeout, and null when the
 * rotation cannot be read or the call is aborted.
 */
async function awaitAndroidRotation(
  serial: string,
  rotation: number,
  peek: RotationPeek,
  signal?: AbortSignal
): Promise<boolean | null> {
  const deadline = Date.now() + ANDROID_ROTATION_TIMEOUT_MS;
  let sawReading = false;
  for (;;) {
    if (signal?.aborted) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return sawReading ? false : null;
    const read = await settleWithin(readAndroidSurfaceRotation(serial, peek), remaining, signal);
    if (read.type === "aborted") return null;
    if (read.type === "timeout") return sawReading ? false : null;
    if (read.type === "error" || read.value === null) return null;
    sawReading = true;
    if (read.value === rotation) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    if (!(await sleepOrAbort(Math.min(ANDROID_ROTATION_POLL_MS, left), signal))) return null;
  }
}

/**
 * A wedged adb server must not hold a phone's rotate for the 30 s `adb devices`
 * default, so that listing is capped and a failed probe counts as not a TV. The
 * device-side probe is not capped: cutting it short would rotate a slow TV.
 */
async function isAndroidTvForRotate(serial: string): Promise<boolean> {
  return isAndroidTv(serial, { devicesTimeoutMs: ADB_DEVICES_TIMEOUT_MS }).catch(() => false);
}

export function createRotateTool(registry: Registry): ToolDefinition<Params, Result> {
  return {
    id: "rotate",
    description: `Set the device orientation.
Use when testing layout in a different orientation. Re-run \`describe\` afterwards: frame coordinates change with the orientation.
On an unfolded foldable iOS simulator (the iPhone Duo), the value sets the orientation of the device, not of the UI: \`Portrait\` gives a landscape UI and \`LandscapeLeft\` gives a portrait UI. To fold or unfold the device, use \`fold\`.
Returns { orientation, note? }. Fails on a TV target, or if the target device is not booted.`,
    zodSchema,
    interaction: {
      startedMsg: ({ params }) => `Rotating device to ${params.orientation}`,
      completedMsg: ({ params }) => `Rotated device to ${params.orientation}`,
      failedMsg: ({ failureSignal }) => `Failed to rotate device: ${failureSignal.error_code}`,
    },
    capability,
    // The simulator-server is resolved in execute, after the Android TV check, so a
    // TV is refused without first starting one.
    services: () => ({}),
    async execute(_services, params, ctx) {
      const device = resolveDevice(params.udid);
      if (device.platform === "android" && (await isAndroidTvForRotate(device.id)))
        throw new UnsupportedOperationError("rotate", device, "Android TV has a fixed orientation");
      const ref = simulatorServerRef(device);
      const api = await registry.resolveService<SimulatorServerApi>(ref.urn, ref.options);
      await sendCommand(api, { cmd: "rotate", direction: params.orientation });
      if (device.platform === "android") {
        const turned = await awaitAndroidRotation(
          device.id,
          ANDROID_SURFACE_ROTATION[params.orientation],
          androidDevtoolsRotationPeek(registry, device),
          ctx?.signal
        );
        if (turned === false) {
          return {
            orientation: params.orientation,
            note: `The display did not turn to ${params.orientation} within ${ANDROID_ROTATION_TIMEOUT_MS / 1000} s. The app on screen may be locked to one orientation, or auto-rotate may be off.`,
          };
        }
      }
      return { orientation: params.orientation };
    },
  };
}
