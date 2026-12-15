import type { DeviceInfo, Registry } from "@argent/registry";
import { simulatorServerRef, type SimulatorServerApi } from "../../../blueprints/simulator-server";
import { UnsupportedOperationError } from "../../../utils/capability";
import { setSimulatorClipboardText } from "../../../utils/simulator-client";

export async function writeClipboard(
  registry: Registry,
  device: DeviceInfo,
  text: string
): Promise<void> {
  const ref = simulatorServerRef(device);
  const api = await registry.resolveService<SimulatorServerApi>(ref.urn, ref.options);
  if (api.transport) {
    throw new UnsupportedOperationError(
      "clipboard",
      device,
      "apksim has no device clipboard to set. Use `paste` to type the text into the focused field"
    );
  }
  await setSimulatorClipboardText(api, text, { toolLabel: "Clipboard" });
}
