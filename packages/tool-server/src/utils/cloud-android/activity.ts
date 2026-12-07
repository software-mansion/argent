import { canonicalDeviceId } from "../debugger/device-alias";
import { noteCloudAndroidCall } from "./leases";

/** Include every explicit target, including the tool arguments a recorder step wraps. */
export function cloudCallTargets(tool: string, args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const { udid, device_id, device, devices, args: nested } = args as Record<string, unknown>;
  const debuggerDevice = typeof device_id === "string" ? canonicalDeviceId(device_id) : undefined;
  const targets = [udid, debuggerDevice, device, ...(Array.isArray(devices) ? devices : [])].filter(
    (id): id is string => typeof id === "string"
  );
  if (tool === "e2e-add-step") {
    try {
      targets.push(
        ...cloudCallTargets("", typeof nested === "string" ? JSON.parse(nested) : nested)
      );
    } catch {
      /* The recorder reports malformed step arguments. */
    }
  }
  return [...new Set(targets)];
}

/**
 * Marks the leases a call names as in use until it finishes, so `force` does
 * not replace an emulator under it; returns its end. The Argent Cloud
 * client's daemon keeps the lease alive from its own adb and screen traffic.
 */
export function startCloudCall(tool: string, targets: string[], _args?: unknown): () => void {
  const finish = targets.map((id) => noteCloudAndroidCall(id));
  return () => {
    for (const end of finish) end();
  };
}
