import { vegaDeviceSerial } from "./device-info";
import { discoverVegaConsolePort } from "./vega-vvd";

/**
 * The adb transport behind a Vega udid. A `vega-<serial>` id names its own serial
 * and has no emulator console. Any other Vega udid is the single running VVD,
 * `emulator-<console port>`.
 */
export type VegaTarget =
  { kind: "vvd"; serial: string; consolePort: number } | { kind: "device"; serial: string };

export async function resolveVegaTarget(udid: string | undefined): Promise<VegaTarget> {
  const serial = udid ? vegaDeviceSerial(udid) : null;
  if (serial) return { kind: "device", serial };
  // v1 drives exactly one VVD (`discoverVegaConsolePort` errors if more run).
  const consolePort = await discoverVegaConsolePort();
  return { kind: "vvd", serial: `emulator-${consolePort}`, consolePort };
}
