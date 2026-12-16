import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import {
  RELEASE_DEVICE_TOOL_ID,
  claimKey,
  deviceClaims,
  heldByAnotherSession,
} from "../../utils/device-claims";
import { REMOTE_ADB_CLOUDS } from "../../utils/remote-adb/clouds";
import {
  cancelRemoteAdbBoots,
  remoteAdbSerialsHeldBy,
  stopReleasedRemoteAdbDevice,
} from "../../utils/remote-adb/leases";

const zodSchema = z
  .object({
    udid: z
      .string()
      .optional()
      .describe("The device to release. Omit it to release every device of the session."),
  })
  .strict();

type Params = z.infer<typeof zodSchema>;

interface ReleaseDeviceResult {
  /** The devices this call released, by their udid or serial. */
  released: string[];
  /** The cloud devices this call stopped, by serial, or by cloud device id for a boot it cancelled. */
  stopped?: string[];
}

const remoteAdbClouds = REMOTE_ADB_CLOUDS.map((cloud) => cloud.label).join(" or ");

/** Cancels the session's cloud boots and stops its cloud devices. */
async function stopCloudDevices(
  session: string | undefined,
  udid: string | undefined,
  released: readonly string[]
): Promise<{ cancelled: string[]; stopped: string[] }> {
  const boots = await cancelRemoteAdbBoots(session, udid);
  const stopped = boots.filter((boot) => boot.startSent).map((boot) => boot.udid);
  for (const serial of remoteAdbSerialsHeldBy(session, udid, released)) {
    if (await heldByAnotherSession(session, serial)) continue;
    await stopReleasedRemoteAdbDevice(serial);
    stopped.push(serial);
  }
  return { cancelled: boots.map((boot) => boot.udid), stopped };
}

function resultOf(released: readonly string[], stopped: string[]): ReleaseDeviceResult {
  const all = [...new Set([...released, ...stopped])];
  return stopped.length > 0 ? { released: all, stopped } : { released: all };
}

export const releaseDeviceTool: ToolDefinition<Params, ReleaseDeviceResult> = {
  id: RELEASE_DEVICE_TOOL_ID,
  description:
    "Release a device you are done with, so that another Argent session can use it. " +
    `Also stops a ${remoteAdbClouds} device this session started, which the cloud bills until it stops.`,
  zodSchema,
  interaction: {
    startedMsg: () => "Releasing devices",
    completedMsg: ({ result }) =>
      `Released ${result.released.length} ${result.released.length === 1 ? "device" : "devices"}`,
    failedMsg: ({ failureSignal }) => `Failed to release devices: ${failureSignal.error_code}`,
  },
  services: () => ({}),
  async execute(_services, params, ctx) {
    const session = ctx?.session;
    if (!session) {
      const { cancelled, stopped } = await stopCloudDevices(undefined, params.udid, []);
      if (cancelled.length > 0 || stopped.length > 0) return resultOf(cancelled, stopped);
      throw new InvalidToolInputError(
        "release-device needs a session. Set ARGENT_SESSION to the value the session used."
      );
    }
    const device = params.udid === undefined ? undefined : claimKey(params.udid);
    const released = deviceClaims.release(session, device);
    const { cancelled, stopped } = await stopCloudDevices(session, params.udid, released);
    return resultOf([...released, ...cancelled], stopped);
  },
};
