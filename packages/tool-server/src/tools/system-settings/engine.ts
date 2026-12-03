import { isDeepStrictEqual } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  type FailureSignal,
} from "@argent/registry";
import { InvalidToolInputError } from "../../utils/capability";
import { withKeyedLock } from "../../utils/keyed-lock";
import { SettingDeviceNotReadyError } from "./errors";
import { SETTINGS } from "./settings";
import {
  isOtherValue,
  type SettingBackend,
  type SettingChange,
  type SettingDescriptor,
  type SettingsPlatform,
  type SystemSettingsReadResult,
  type SystemSettingsResult,
  type SystemSettingsWriteResult,
} from "./types";

/**
 * One holder per device: two calls on the same device never interleave their
 * reads and writes, so each call's `previous` is what it found, not a value
 * another call is halfway through changing.
 */
const deviceLocks = new Map<string, Promise<unknown>>();

const PLATFORM_LABEL: Record<SettingsPlatform, string> = { ios: "iOS", android: "Android" };

export interface EngineOptions<C> {
  platform: SettingsPlatform;
  /** Device id, the lock key and the name errors use. */
  deviceId: string;
  ctx: C;
  /** The tool's `settings` argument; undefined reads every setting. */
  requested: Record<string, unknown> | undefined;
  /** Android API level, for `minApi`. Absent on iOS. */
  apiLevel?: () => Promise<number>;
  /** Registry override for tests. */
  settings?: readonly SettingDescriptor[];
}

export function runSystemSettings<C>(options: EngineOptions<C>): Promise<SystemSettingsResult> {
  return withKeyedLock<SystemSettingsResult>(deviceLocks, options.deviceId, () =>
    options.requested === undefined ? readAll(options) : writeRequested(options, options.requested)
  );
}

function backendFor<C>(
  descriptor: SettingDescriptor,
  platform: SettingsPlatform
): SettingBackend<C, unknown> | undefined {
  return descriptor[platform] as SettingBackend<C, unknown> | undefined;
}

/** Why this device cannot use the setting at all, or null. */
async function unavailableReason<C>(
  descriptor: SettingDescriptor,
  options: EngineOptions<C>
): Promise<string | null> {
  const backend = backendFor<C>(descriptor, options.platform);
  if (!backend) {
    const other: SettingsPlatform = options.platform === "ios" ? "android" : "ios";
    return descriptor[other] ? `${PLATFORM_LABEL[other]} only` : "not supported";
  }
  if (backend.minApi !== undefined && options.apiLevel) {
    const level = await options.apiLevel();
    if (level < backend.minApi) {
      return `needs Android API ${backend.minApi} or later, the device runs API ${level}`;
    }
  }
  return (await backend.unavailable?.(options.ctx)) ?? null;
}

async function readAll<C>(options: EngineOptions<C>): Promise<SystemSettingsReadResult> {
  const settings = options.settings ?? SETTINGS;
  const results = await Promise.all(
    settings.map(async (descriptor) => {
      try {
        // Inside the try: an `unavailable` probe runs device commands too.
        const reason = await unavailableReason(descriptor, options);
        if (reason !== null) return { key: descriptor.key, unsupported: reason };
        const value = await backendFor<C>(descriptor, options.platform)!.read(options.ctx);
        return { key: descriptor.key, value };
      } catch (err) {
        // A command the device refused means this setting cannot be read here.
        // Anything else (adb lost the device, a timeout) would fail every other
        // read too, so it fails the call instead of filling `unsupported`.
        if (!isSettingCommandRefusal(err)) throw err;
        return { key: descriptor.key, unsupported: errorMessage(err) };
      }
    })
  );

  const current: Record<string, unknown> = {};
  const unsupported: Record<string, string> = {};
  for (const result of results) {
    if ("unsupported" in result) unsupported[result.key] = result.unsupported!;
    else current[result.key] = result.value;
  }
  return { current, unsupported };
}

function isSettingCommandRefusal(err: unknown): boolean {
  if (err instanceof SettingDeviceNotReadyError) return false;
  const signal = getFailureSignal(err);
  return (
    (signal?.error_code === FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED ||
      signal?.error_code === FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED) &&
    signal.error_kind !== "timeout"
  );
}

async function writeRequested<C>(
  options: EngineOptions<C>,
  requested: Record<string, unknown>
): Promise<SystemSettingsWriteResult> {
  const registry = options.settings ?? SETTINGS;
  const byKey = new Map(registry.map((descriptor) => [descriptor.key, descriptor]));
  // Registry order, whatever order `requested` came in: some settings must
  // change before others (airplane mode before the radios it switches off).
  const rank = new Map(registry.map((descriptor, index) => [descriptor.key, index]));
  const keys = Object.keys(requested)
    .filter((key) => requested[key] !== undefined)
    .sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
  if (keys.length === 0) {
    throw new InvalidToolInputError(
      "`settings` names no setting. Pass at least one setting to change, or omit `settings` to read them all."
    );
  }

  // Every check runs before the first write, so a refusal changes nothing.
  const refusals: string[] = [];
  const plan: Array<{ descriptor: SettingDescriptor; backend: SettingBackend<C, unknown> }> = [];
  for (const key of keys) {
    const descriptor = byKey.get(key);
    if (!descriptor) {
      refusals.push(`${key}: unknown setting`);
      continue;
    }
    const reason =
      (await unavailableReason(descriptor, options)) ??
      (await backendFor<C>(descriptor, options.platform)!.check?.(options.ctx, requested[key])) ??
      null;
    if (reason !== null) refusals.push(`${key}: ${reason}`);
    else plan.push({ descriptor, backend: backendFor<C>(descriptor, options.platform)! });
  }
  if (refusals.length > 0) {
    throw new InvalidToolInputError(
      `Cannot change ${refusals.length === 1 ? "this setting" : "these settings"} on ${options.deviceId}, so nothing was changed: ${refusals.join("; ")}.`,
      {
        error_code: FAILURE_CODES.SYSTEM_SETTING_UNSUPPORTED,
        failure_stage: `${options.platform}_system_setting_check`,
        failure_area: "tool_server",
        error_kind: "unsupported",
      }
    );
  }

  // Every previous value is read before the first write: one setting can
  // change another (airplane mode turns Wi-Fi off), and `restore` must put
  // back the device as the call found it.
  const previousValues: unknown[] = [];
  for (const { backend } of plan) previousValues.push(await backend.read(options.ctx));

  const settings: Record<string, SettingChange> = {};
  const restore: Record<string, unknown> = {};
  const notes: string[] = [];

  for (const [index, { descriptor, backend }] of plan.entries()) {
    const { key } = descriptor;
    const value = requested[key];
    const previous = previousValues[index];
    try {
      await backend.write(options.ctx, value);
      const readBack = await readBackSettled(backend, options.ctx, value);
      if (!isDeepStrictEqual(readBack, value)) {
        throw new FailureError(
          `${key} was set to ${JSON.stringify(value)} without an error, but the device reads back ${JSON.stringify(readBack)}.`,
          {
            error_code: FAILURE_CODES.SYSTEM_SETTING_NOT_APPLIED,
            failure_stage: `${options.platform}_system_setting_verify`,
            failure_area: "tool_server",
            error_kind: "subprocess",
          }
        );
      }
      settings[key] = { value: readBack, previous, applies: backend.applies };
      if (isOtherValue(previous)) {
        notes.push(
          `${key} was ${previous.other} before, which this tool cannot set, so restore leaves it out.`
        );
      } else {
        restore[key] = previous;
      }
      notes.push(...(backend.notes?.(value) ?? []));
    } catch (err) {
      const touched = Object.keys(settings);
      // The failed setting may be half written (reduceMotion sets three
      // values), so its old value belongs in the undo too.
      const undo = { ...restore };
      if (!isOtherValue(previous)) undo[key] = previous;
      throw withAppliedSettings(err, key, touched, undo, options.platform);
    }
  }

  return notes.length > 0 ? { settings, restore, notes } : { settings, restore };
}

const SETTLE_POLL_MS = 250;

async function readBackSettled<C>(
  backend: SettingBackend<C, unknown>,
  ctx: C,
  expected: unknown
): Promise<unknown> {
  const deadline = Date.now() + (backend.settleMs ?? 0);
  for (;;) {
    const value = await backend.read(ctx);
    if (isDeepStrictEqual(value, expected) || Date.now() >= deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

function withAppliedSettings(
  err: unknown,
  failedKey: string,
  touched: string[],
  undo: Record<string, unknown>,
  platform: SettingsPlatform
): unknown {
  const parts: string[] = [];
  if (touched.length > 0) parts.push(`Already changed: ${touched.join(", ")}.`);
  parts.push(`${failedKey} may be partly changed.`);
  if (Object.keys(undo).length > 0) {
    parts.push(`To undo, call system-settings with settings ${JSON.stringify(undo)}.`);
  }
  const signal: FailureSignal = getFailureSignal(err) ?? {
    error_code:
      platform === "ios"
        ? FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED
        : FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED,
    failure_stage: `${platform}_system_setting_write`,
    failure_area: "tool_server",
    error_kind: "subprocess",
  };
  return new FailureError(`${errorMessage(err)} ${parts.join(" ")}`, signal, {
    cause: err instanceof Error ? err : new Error(String(err)),
  });
}

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).trim();
}
