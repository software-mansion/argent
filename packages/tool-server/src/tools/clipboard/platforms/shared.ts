import type { DeviceInfo, Registry } from "@argent/registry";
import { simulatorServerRef, type SimulatorServerApi } from "../../../blueprints/simulator-server";
import { setSimulatorClipboardText } from "../../../utils/simulator-client";

export async function writeClipboard(
  registry: Registry,
  device: DeviceInfo,
  text: string
): Promise<void> {
  const ref = simulatorServerRef(device);
  const api = await registry.resolveService<SimulatorServerApi>(ref.urn, ref.options);
  await setSimulatorClipboardText(api, text);
}
