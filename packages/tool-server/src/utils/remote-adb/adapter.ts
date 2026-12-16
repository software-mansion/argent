/**
 * A device cloud that hands out Android devices Argent drives over adb.
 *
 * To add a cloud, implement this interface in `remote-adb/<cloud>/` and add
 * it to `REMOTE_ADB_CLOUDS` in `clouds.ts`. The lease manager (`leases.ts`)
 * does the rest: `boot-device` with `<id>:<target>`, the adb connection and
 * boot wait, markers that hide the serial from other tool-servers, idle and
 * shutdown stops, and the `list-devices` entries.
 *
 * Argent Cloud Android keeps its own lease manager (`cloud-android/`) for its
 * plan queue, presets, and shared CLI logins; it shares the adb connection in
 * `connection.ts`.
 */
export interface RemoteAdbCloud {
  /** Prefix of the `boot-device` udid, `<id>:<target>`. Lowercase, no colon. */
  readonly id: string;
  /** The cloud's product name, for messages: "Genymotion SaaS". */
  readonly label: string;
  /** What a target is, for the agent: "recipe UUID". */
  readonly targetName: string;
  /** What the user sets to configure it, for the message when it is not configured. */
  readonly setupHint: string;
  /** How the user changes the run limit, for the message when the cloud stops a device at it. */
  readonly runLimitHint: string;
  /** Reads the credentials once, at tool-server start, and removes them from its environment. */
  capture(): void;
  configured(): boolean;
  /** What `boot-device` can start, for `list-devices`. */
  targets(signal: AbortSignal): Promise<RemoteAdbTarget[]>;
  /** Starts a device from `target` and resolves once the cloud reports it ready for adb. */
  start(target: string, name: string, signal: AbortSignal): Promise<RemoteAdbInstance>;
  /** Opens adb to a started device: the serial `adb connect` reaches it at. */
  connect(instance: RemoteAdbInstance, signal: AbortSignal): Promise<string>;
  /** Whether the cloud still runs the device. Throws when the cloud cannot be asked. */
  status(instance: RemoteAdbInstance): Promise<"running" | "gone">;
  /** The devices the credentials run, to stop the ones a crashed tool-server left behind. */
  running(): Promise<RemoteAdbInstance[]>;
  /** Stops the device and closes its adb tunnel; resolves when it is already gone. */
  stop(instance: RemoteAdbInstance): Promise<void>;
}

export interface RemoteAdbTarget {
  /** The part of the `boot-device` udid after `<cloud id>:`. */
  id: string;
  name: string;
  apiLevel?: number;
  screen?: { width: number; height: number; density: number };
}

export interface RemoteAdbInstance {
  /** The cloud's id of the running device. */
  id: string;
  /** The name Argent gave it at start. */
  name: string;
  /** The cloud stops the device this many minutes after its boot; absent without a limit. */
  runLimitMinutes?: number;
}

/** A failure a cloud reports, with what it means for the agent. */
export class RemoteAdbCloudError extends Error {
  constructor(
    message: string,
    readonly kind: "refused" | "no_device" | "dependency_missing" | "network" | "not_found"
  ) {
    super(message);
    this.name = "RemoteAdbCloudError";
  }
}
