import { FAILURE_CODES, withFailureSignal, type DeviceInfo } from "@argent/registry";
import {
  CAPTURE_HOLD_MS,
  claimKey,
  deviceClaims,
  DeviceInUseError,
} from "../../utils/device-claims";
import { hasStatusBar, keepsUserStatusBar } from "../../utils/status-bar";
import {
  __resetStatusBarHoldsForTesting,
  holdStatusBar,
  type StatusBarRelease,
} from "../../utils/status-bar-pins";

/** What holds a binding: a recording session. */
interface BindingHolder {
  binding?: DeviceBinding;
}

/**
 * A live recording's hold on its device: one recording for each device, the
 * status bar pinned as a replay pins it, and the caller's device claim kept
 * as a capture keeps it. It ends at the finish, at a restart on another
 * device, when the recording is dropped, after {@link CAPTURE_HOLD_MS}
 * without a recording call, and at shutdown.
 */
export interface DeviceBinding {
  device: DeviceInfo;
  /** The recording's name, for the refusal of another recording. */
  name: string;
  /**
   * The recording that holds it, the only one that can release it. Absent
   * while a start that took it has not registered its recording yet.
   */
  owner?: BindingHolder;
  /** The session (`x-argent-session`) whose device claim the recording keeps. */
  claimSession?: string;
  /** Null when nothing was pinned. Absent until the recording starts. */
  statusBar?: Promise<StatusBarRelease | null>;
  lapse?: NodeJS.Timeout;
  released?: boolean;
}

/** The live bindings, by {@link claimKey}. */
const bindings = new Map<string, DeviceBinding>();

/** Set at shutdown: no recording takes a device after it. */
let closed = false;

/** Refuses a device another live recording holds; the HTTP layer answers it with 409. */
class DeviceBoundError extends DeviceInUseError {
  constructor(device: string, other: string) {
    super(device);
    this.name = "DeviceBoundError";
    this.message =
      `Device ${device} is bound to the live recording "${other}". Finish it first, or use a ` +
      `different device.`;
    withFailureSignal(this, {
      error_code: FAILURE_CODES.DEVICE_IN_USE,
      failure_stage: "flow_recording_device_bound",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
}

/**
 * Takes `device` for the recording `name` in one synchronous step, so two
 * starts cannot both take it. A device that another live recording holds is
 * refused. `replaced` is the take a restart discards: a restart on its device
 * takes that binding over, pin included, so dropping the old take meanwhile
 * does not release it.
 */
export function reserveRecordingDevice(
  name: string,
  device: DeviceInfo,
  replaced?: BindingHolder | null
): DeviceBinding {
  if (closed) throw new Error("The tool-server is shutting down. Nothing ran.");
  const deviceKey = claimKey(device.id);
  const held = bindings.get(deviceKey);
  if (held && replaced && held === replaced.binding) {
    delete replaced.binding;
    clearTimeout(held.lapse);
    held.owner = undefined;
    held.name = name;
    return held;
  }
  if (held) throw new DeviceBoundError(device.id, held.name);
  const binding: DeviceBinding = { device, name };
  bindings.set(deviceKey, binding);
  return binding;
}

/** Makes `holder` the recording that holds its binding: from here on, only it releases it. */
export function ownRecordingDevice(holder: BindingHolder): void {
  if (holder.binding && !holder.binding.released) holder.binding.owner = holder;
}

/**
 * Gives back a reservation whose start failed. One taken over from a restarted
 * take is released: that take's next step line takes the device again.
 */
export function cancelReservation(binding: DeviceBinding): void {
  if (binding.owner === undefined) void releaseBinding(binding);
}

/**
 * Pins the status bar for the binding `holder` holds, and keeps the caller's
 * device claim. `replaced` is the take a restart discards: its binding, on
 * another device, is released first. Resolves `pinned`, `failed` when the
 * device has a status bar that could not be pinned, or `none`.
 */
export async function holdRecordingDevice(
  holder: BindingHolder,
  opts: { replaced?: BindingHolder | null; session?: string; signal?: AbortSignal }
): Promise<"pinned" | "failed" | "none"> {
  if (opts.replaced) await releaseRecordingDevice(opts.replaced);
  ownRecordingDevice(holder);
  const binding = holder.binding;
  if (!binding || binding.released) return "none";
  // A restart from another session ends the hold on the earlier session's claim.
  if (binding.claimSession && binding.claimSession !== opts.session) {
    deviceClaims.endRecordingHold(binding.device.id);
  }
  binding.claimSession = opts.session;
  const statusBar = (binding.statusBar ??= holdStatusBar(binding.device, opts.signal));
  touchRecordingDevice(holder);
  if ((await statusBar) !== null) return "pinned";
  // A cancelled call, or a failed pin of a status bar: the next recording call
  // tries again.
  const failed =
    !opts.signal?.aborted &&
    (await hasStatusBar(binding.device)) &&
    !(await keepsUserStatusBar(binding.device));
  if ((failed || opts.signal?.aborted) && binding.statusBar === statusBar) {
    delete binding.statusBar;
  }
  return failed ? "failed" : "none";
}

/**
 * Restarts the idle time of the recording's hold: a recording call keeps its
 * device for another {@link CAPTURE_HOLD_MS}.
 */
export function touchRecordingDevice(holder: BindingHolder): void {
  const binding = holder.binding;
  if (!binding || binding.released || binding.owner !== holder) return;
  clearTimeout(binding.lapse);
  binding.lapse = setTimeout(() => void releaseRecordingDevice(holder), CAPTURE_HOLD_MS);
  binding.lapse.unref?.();
  if (binding.claimSession) {
    deviceClaims.holdForRecording(
      binding.claimSession,
      binding.device.id,
      Date.now() + CAPTURE_HOLD_MS
    );
  }
}

/**
 * Ends the recording's hold on its device, when the recording still holds it.
 * The device is free for another recording at once; the returned promise
 * settles when the status bar is restored.
 */
export function releaseRecordingDevice(holder: BindingHolder): Promise<void> {
  const binding = holder.binding;
  delete holder.binding;
  if (!binding || binding.owner !== holder) return Promise.resolve();
  return releaseBinding(binding);
}

function releaseBinding(binding: DeviceBinding): Promise<void> {
  if (binding.released) return Promise.resolve();
  binding.released = true;
  clearTimeout(binding.lapse);
  if (binding.owner?.binding === binding) delete binding.owner.binding;
  const deviceKey = claimKey(binding.device.id);
  if (bindings.get(deviceKey) === binding) bindings.delete(deviceKey);
  if (binding.claimSession) deviceClaims.endRecordingHold(binding.device.id);
  const pinned = binding.statusBar ?? Promise.resolve(null);
  return pinned.then((release) => release?.());
}

/** Ends every recording's hold, for a shutdown. */
export function releaseAllRecordingDevices(): Promise<void> {
  closed = true;
  return Promise.all([...bindings.values()].map(releaseBinding)).then(() => {});
}

export function __resetRecordingDevicesForTesting(): void {
  closed = false;
  for (const binding of bindings.values()) clearTimeout(binding.lapse);
  bindings.clear();
  __resetStatusBarHoldsForTesting();
}
