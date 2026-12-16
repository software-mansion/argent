import { canonicalDeviceId } from "../debugger/device-alias";
import { RELEASE_DEVICE_TOOL_ID } from "../device-claims";
import { noteRemoteAdbCall } from "../remote-adb/leases";
import { noteCloudAndroidCall } from "./leases";

/** Include every explicit target. */
export function cloudCallTargets(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const { udid, device_id, device, devices } = args as Record<string, unknown>;
  const debuggerDevice = typeof device_id === "string" ? canonicalDeviceId(device_id) : undefined;
  const targets = [udid, debuggerDevice, device, ...(Array.isArray(devices) ? devices : [])].filter(
    (id): id is string => typeof id === "string"
  );
  return [...new Set(targets)];
}

const STOPPING_TOOLS = new Set([RELEASE_DEVICE_TOOL_ID, "shutdown-device"]);

/** A call that stops its device does not keep that device in use. */
function noteRemoteCall(tool: string, id: string): () => void {
  return STOPPING_TOOLS.has(tool) ? () => {} : noteRemoteAdbCall(id);
}

/**
 * Marks the leases a call names as in use until it finishes, so `force` does
 * not replace an emulator under it; returns its end. The Argent Cloud
 * client's daemon keeps the lease alive from its own adb and screen traffic.
 */
export function startCloudCall(tool: string, targets: string[], _args?: unknown): () => void {
  const finish = targets.flatMap((id) => [noteCloudAndroidCall(id), noteRemoteCall(tool, id)]);
  return () => {
    for (const end of finish) end();
  };
}
