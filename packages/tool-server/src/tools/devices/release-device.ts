import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import { releaseWebDriverDevice } from "../../utils/webdriver/sessions";
import { RELEASE_DEVICE_TOOL_ID, claimKey, deviceClaims } from "../../utils/device-claims";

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

export const releaseDeviceTool: ToolDefinition<Params, ReleaseDeviceResult> = {
  id: RELEASE_DEVICE_TOOL_ID,
  description:
    "Release a device you are done with, so that another Argent session can use it. A WebDriver device's session ends on its hub.",
  zodSchema,
  interaction: {
    startedMsg: () => "Releasing devices",
    completedMsg: ({ result }) =>
      `Released ${result.released.length} ${result.released.length === 1 ? "device" : "devices"}`,
    failedMsg: ({ failureSignal }) => `Failed to release devices: ${failureSignal.error_code}`,
  },
  services: () => ({}),
  async execute(_services, params, ctx) {
    const closedSession = params.udid !== undefined && (await releaseWebDriverDevice(params.udid));
    if (!ctx?.session) {
      if (closedSession) return { released: [params.udid!] };
      throw new InvalidToolInputError(
        "release-device needs a session. Set ARGENT_SESSION to the value the session used."
      );
    }
    const device = params.udid === undefined ? undefined : claimKey(params.udid);
    const released = deviceClaims.release(ctx.session, device);
    await Promise.all(released.map(releaseWebDriverDevice));
    return {
      released:
        closedSession && !released.includes(params.udid!) ? [...released, params.udid!] : released,
    };
  },
};
