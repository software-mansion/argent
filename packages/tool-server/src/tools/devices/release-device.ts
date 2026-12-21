import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import { WEBDRIVER_ID_PREFIX } from "../../utils/device-info";
import {
  endedSessionHint,
  listWebDriverDevices,
  releaseWebDriverDevice,
  requireWebDriverDevice,
  type WebDriverRelease,
} from "../../utils/webdriver/sessions";
import {
  DeviceInUseError,
  RELEASE_DEVICE_TOOL_ID,
  claimKey,
  deviceClaims,
  heldByAnotherSession,
} from "../../utils/device-claims";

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
  /** WebDriver sessions the hub may still run because ending them failed. */
  warnings?: string[];
}

function withWarnings(
  released: string[],
  closed: (WebDriverRelease | null)[]
): ReleaseDeviceResult {
  const warnings = closed.flatMap((entry) => (entry?.problem ? [entry.problem] : []));
  return { released, ...(warnings.length > 0 ? { warnings } : {}) };
}

function openerOf(udid: string): string | undefined {
  return listWebDriverDevices().find((device) => device.id === udid)?.openedBy;
}

function openedByAnother(session: string, udid: string): boolean {
  const openedBy = openerOf(udid);
  return openedBy !== undefined && openedBy !== session;
}

/** A caller without a session may release any device. */
async function refuseOthersWebDriverDevice(session: string | undefined, udid: string) {
  if (!session || openerOf(udid) === session) return;
  if (openedByAnother(session, udid)) {
    throw new DeviceInUseError(
      udid,
      session,
      undefined,
      `Device ${udid} was opened by another Argent session. Release only devices you opened. ` +
        `Pick another device from list-devices, or ask the user. ${endedSessionHint(udid)}`
    );
  }
  if (await heldByAnotherSession(session, udid)) throw new DeviceInUseError(udid, session);
}

/** The session's WebDriver devices: the ones it opened, also after their claim lapsed. */
function openedDevices(session: string): string[] {
  return listWebDriverDevices()
    .filter((device) => device.openedBy === session)
    .map((device) => device.id);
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
    if (params.udid?.startsWith(WEBDRIVER_ID_PREFIX)) {
      await refuseOthersWebDriverDevice(ctx?.session, params.udid);
    }
    const closed = params.udid === undefined ? null : await releaseWebDriverDevice(params.udid);
    if (!ctx?.session) {
      if (closed) return withWarnings([closed.id], [closed]);
      if (params.udid?.startsWith(WEBDRIVER_ID_PREFIX)) requireWebDriverDevice(params.udid);
      throw new InvalidToolInputError(
        "release-device needs a session. Set ARGENT_SESSION to the value the session used."
      );
    }
    const { session } = ctx;
    const device = params.udid === undefined ? undefined : claimKey(params.udid);
    const claimed = deviceClaims.release(session, device);
    const opened = device === undefined ? openedDevices(session) : [];
    const released = [...new Set([...claimed, ...opened])];
    const own = released.filter((id) => !openedByAnother(session, id));
    const closedClaims = await Promise.all(own.map(releaseWebDriverDevice));
    return withWarnings(
      closed && !released.includes(closed.id) ? [...released, closed.id] : released,
      [closed, ...closedClaims]
    );
  },
};
