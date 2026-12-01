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

/** For calls whose device is chosen during execution, hold this caller's
 * lease until the recording, replay, Lens wait, or debugger call finishes. */
export function startCloudCall(tool: string, targets: string[]): () => void {
  const implicit =
    tool.startsWith("e2e-") ||
    tool.startsWith("debugger-") ||
    tool.startsWith("react-profiler-") ||
    tool === "await_user_selection" ||
    tool === "propose_variant";
  const ids = !targets.length && implicit ? cloudAndroidLeases().map((l) => l.serial) : targets;
  const finish = ids.map((id) => noteCloudAndroidCall(id));
  return () => {
    for (const end of finish) end();
  };
}
