import {
  isLiveServiceState,
  type DeviceInfo,
  type Registry,
  type ToolCapability,
} from "@argent/registry";
import { deviceLogCaptureRef, type DeviceLogCaptureApi } from "../../blueprints/device-log-capture";
import { InvalidToolInputError } from "../../utils/capability";

export const deviceLogsCapability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  // The system log (`loggingctl`, else `journalctl`) of the VVD or a `vega-<serial>` device.
  vega: { vvd: true, device: true },
};

export const udidSchemaText =
  "iOS simulator UDID, Android serial, or Vega device id from `list-devices`.";

export function grepPattern(grep: string): RegExp {
  try {
    return new RegExp(grep, "i");
  } catch (err) {
    throw new InvalidToolInputError(
      `\`grep\` is not a valid regular expression: ${(err as Error).message}`
    );
  }
}

function isCapturing(registry: Registry, device: DeviceInfo): boolean {
  try {
    return isLiveServiceState(registry.getServiceState(deviceLogCaptureRef(device).urn));
  } catch {
    return false;
  }
}

export async function startCapture(
  registry: Registry,
  device: DeviceInfo,
  filter?: string
): Promise<DeviceLogCaptureApi> {
  const ref = deviceLogCaptureRef(device, filter);
  return registry.resolveService<DeviceLogCaptureApi>(ref.urn, ref.options);
}

export async function runningCapture(
  registry: Registry,
  device: DeviceInfo
): Promise<DeviceLogCaptureApi> {
  if (!isCapturing(registry, device)) {
    throw new InvalidToolInputError(
      `No log capture runs on ${device.id}. Call device-logs-start first.`
    );
  }
  return startCapture(registry, device);
}

export async function stopCapture(registry: Registry, device: DeviceInfo): Promise<boolean> {
  if (!isCapturing(registry, device)) return false;
  await registry.disposeService(deviceLogCaptureRef(device).urn);
  return true;
}
