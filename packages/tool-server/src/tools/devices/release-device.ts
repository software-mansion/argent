import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import {
  RELEASE_DEVICE_TOOL_ID,
  claimKey,
  deviceClaims,
  heldByAnotherSession,
} from "../../utils/device-claims";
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
}

/**
 * Cancels the session's cloud boots and stops its cloud devices. Returns the
 * cloud device ids of the boots and the serials of the devices.
 */
async function stopCloudDevices(
  session: string | undefined,
  udid: string | undefined,
  released: readonly string[]
): Promise<string[]> {
  const stopped = await cancelRemoteAdbBoots(session, udid);
  for (const serial of remoteAdbSerialsHeldBy(session, udid, released)) {
    if (await heldByAnotherSession(session, serial)) continue;
    await stopReleasedRemoteAdbDevice(serial);
    stopped.push(serial);
  }
  return stopped;
}

export const releaseDeviceTool: ToolDefinition<Params, ReleaseDeviceResult> = {
  id: RELEASE_DEVICE_TOOL_ID,
  description:
    "Release a device you are done with, so that another Argent session can use it. Also stops a Genymotion SaaS device this session started.",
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
      const stopped = await stopCloudDevices(undefined, params.udid, []);
      if (stopped.length > 0) return { released: stopped };
      throw new InvalidToolInputError(
        "release-device needs a session. Set ARGENT_SESSION to the value the session used."
      );
    }
    const device = params.udid === undefined ? undefined : claimKey(params.udid);
    const released = deviceClaims.release(session, device);
    const stopped = await stopCloudDevices(session, params.udid, released);
    return { released: [...new Set([...released, ...stopped])] };
  },
};
