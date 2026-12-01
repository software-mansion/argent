import { canonicalDeviceId } from "../debugger/device-alias";
import { cloudAndroidLeases, noteCloudAndroidCall } from "./leases";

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
 * Whether a call that names no device may still run on a leased emulator:
 * `e2e-execute` picks the booted device itself unless `platform` points it
 * elsewhere, and a recorder step without a target runs on the recording's
 * device. Nothing else counts: a debugger or profiler call names its device
 * in `device_id` (a Metro port alone may be another platform's app), and
 * Lens does not drive cloud emulators.
 */
function mayRunOnLease(tool: string, args: unknown): boolean {
  const platform = (args as { platform?: unknown } | null)?.platform;
  if (tool === "e2e-execute") return platform === undefined || platform === "android";
  return tool === "e2e-add-step";
}

/** Holds the leases a call runs on until it finishes; returns its end. */
export function startCloudCall(tool: string, targets: string[], args?: unknown): () => void {
  const ids =
    !targets.length && mayRunOnLease(tool, args)
      ? cloudAndroidLeases().map((l) => l.serial)
      : targets;
  const finish = ids.map((id) => noteCloudAndroidCall(id));
  return () => {
    for (const end of finish) end();
  };
}
