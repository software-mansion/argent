import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import { isCloudAndroidDeviceId } from "../../utils/cloud-android/leases";
import {
  CLAIM_DEVICE_TOOL_ID,
  DeviceInUseError,
  claimKey,
  deviceClaims,
} from "../../utils/device-claims";
import { resolveDevice } from "../../utils/device-info";
import { listIosSimulators } from "../../utils/ios-devices";
import { parseWebDriverBootId } from "../../utils/webdriver/sessions";
import { LIST_DEVICES_TOOL_ID } from "./list-devices";

const MAX_WAIT_SECONDS = 240;

const zodSchema = z
  .object({
    udid: z.string().describe("The device to claim, as list-devices names it."),
    hold: z
      .boolean()
      .default(false)
      .describe("Keep the claim until release-device or 60 idle minutes."),
    waitSeconds: z
      .number()
      .int()
      .min(0)
      .max(MAX_WAIT_SECONDS)
      .default(0)
      .describe(
        `How long to wait, at most ${MAX_WAIT_SECONDS} s, for another session to free the device before DEVICE_IN_USE.`
      ),
  })
  .strict();

type Params = z.infer<typeof zodSchema>;

interface ClaimDeviceResult {
  claimed: string;
  hold: boolean;
}

interface ListedIds {
  udid?: string;
  serial?: string;
  id?: string;
}

async function localSimulators(udid: string, device: string): Promise<string[]> {
  if (udid.toLowerCase() !== device.toLowerCase()) return [];
  const { platform, kind } = resolveDevice(udid);
  if (platform !== "ios" || kind !== "simulator") return [];
  return (await listIosSimulators().catch(() => [])).map((sim) => sim.udid);
}

async function listedIds(registry: Registry): Promise<string[]> {
  const { devices } = await registry.invokeTool<{ devices: ListedIds[] }>(LIST_DEVICES_TOOL_ID);
  return devices.flatMap((listed) =>
    [listed.udid, listed.serial, listed.id].filter((id): id is string => typeof id === "string")
  );
}

async function isListed(registry: Registry, udid: string, device: string): Promise<boolean> {
  const wanted = device.toLowerCase();
  const matches = (ids: string[]) => ids.some((id) => claimKey(id).toLowerCase() === wanted);
  return matches(await localSimulators(udid, device)) || matches(await listedIds(registry));
}

async function assertClaimable(registry: Registry, udid: string, device: string): Promise<void> {
  if (isCloudAndroidDeviceId(udid)) {
    throw new InvalidToolInputError(`claim-device cannot claim the Argent Cloud emulator ${udid}.`);
  }
  if (parseWebDriverBootId(udid)) {
    throw new InvalidToolInputError(
      `${udid} is a WebDriver hub. Open a device on it with boot-device: this session then has the claim.`
    );
  }
  if (!(await isListed(registry, udid, device))) {
    throw new InvalidToolInputError(
      `No device ${udid} in list-devices. Pass the udid, serial, or id of a listed device.`
    );
  }
}

function afterWaiting(error: DeviceInUseError, waitedMs: number): DeviceInUseError {
  error.message = `Still in use after waiting ${Math.round(waitedMs / 1_000)} s. ${error.message}`;
  return error;
}

export function createClaimDeviceTool(
  registry: Registry
): ToolDefinition<Params, ClaimDeviceResult> {
  return {
    id: CLAIM_DEVICE_TOOL_ID,
    description:
      "Claim a device for this session. Set hold to keep it until release-device or 60 idle minutes, and waitSeconds to wait while another session holds it.",
    zodSchema,
    hideFromMcp: true,
    longRunning: true,
    interaction: {
      startedMsg: () => "Claiming device",
      completedMsg: ({ result }) => `Claimed ${result.claimed}`,
      failedMsg: ({ failureSignal }) => `Failed to claim device: ${failureSignal.error_code}`,
    },
    services: () => ({}),
    async execute(_services, params, ctx) {
      if (!ctx?.session) {
        throw new InvalidToolInputError(
          "claim-device needs a session. Set ARGENT_SESSION to name the session."
        );
      }
      const startedAt = Date.now();
      const device = claimKey(params.udid);
      await assertClaimable(registry, params.udid, device);
      ctx.signal?.throwIfAborted();
      const waitMs = Math.max(0, params.waitSeconds * 1_000 - (Date.now() - startedAt));
      const claim = await deviceClaims.claimWithin(ctx.session, [device], waitMs, ctx.signal);
      if (!claim.ok) {
        const error = new DeviceInUseError(claim.device, ctx.session, claim.hold);
        throw params.waitSeconds > 0 ? afterWaiting(error, Date.now() - startedAt) : error;
      }
      // A claim alone does not use the device.
      claim.done(true, undefined, false);
      if (params.hold) deviceClaims.holdUntilRelease(ctx.session, device);
      return { claimed: device, hold: deviceClaims.isHeldUntilRelease(device) };
    },
  };
}
