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
 * Holds the leases a call names until it finishes; returns its end. A call
 * that names no device holds nothing: what it does on a leased emulator goes
 * through adb, and that traffic keeps the lease in use (`adb-use.ts`). So an
 * `e2e-execute` on another platform's device, or a debugger call that names
 * only a Metro port, no longer holds an Android lease it does not touch.
 */
export function startCloudCall(tool: string, targets: string[], _args?: unknown): () => void {
  const finish = targets.map((id) => noteCloudAndroidCall(id));
  return () => {
    for (const end of finish) end();
  };
}
