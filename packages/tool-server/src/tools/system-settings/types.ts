import type { z } from "zod";

/** When a running app sees the change. */
export type Applies = "live" | "relaunch";

/**
 * A value the device holds that the setting's schema cannot express, such as an
 * Android font_scale of 1.15. It is reported as found and never put in
 * `restore`, since writing it back is not a legal input.
 */
export interface OtherValue {
  other: string;
}

export function isOtherValue(value: unknown): value is OtherValue {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as OtherValue).other === "string"
  );
}

/**
 * The only code that runs subprocesses on an iOS simulator. Backends build on
 * it and never call `xcrun` themselves.
 */
export interface IosSettingContext {
  udid: string;
  /**
   * `xcrun simctl <args>`, scoped to the simulator's device set. Throws
   * IOS_SYSTEM_SETTING_FAILED on a non-zero exit. Resolves with both streams:
   * `simctl ui` refuses some requests on stderr with exit 0.
   */
  simctl(args: string[]): Promise<{ stdout: string; stderr: string }>;
}

/**
 * The only code that runs subprocesses on an Android target. Backends build on
 * it and never call `adb` themselves.
 */
export interface AndroidSettingContext {
  serial: string;
  /**
   * `adb shell <command>`. Resolves with stdout. Throws
   * ANDROID_SYSTEM_SETTING_FAILED when the device command exits non-zero or
   * writes to stderr, and rethrows adb transport failures unchanged.
   */
  shell(command: string): Promise<string>;
  /** `ro.build.version.sdk`, read once per call. */
  sdkLevel(): Promise<number>;
  /** adb reaches the device over the network, so a change to its radios can cut the link. */
  isWireless: boolean;
  /** A physical device rather than an emulator. */
  isPhysical: boolean;
}

export interface SettingBackend<C, V> {
  read(ctx: C): Promise<V | OtherValue>;
  write(ctx: C, value: V): Promise<void>;
  applies: Applies;
  /**
   * How long the read-back may lag the write, in ms. Radios switch
   * asynchronously, so their state is polled until it matches or this runs out.
   */
  settleMs?: number;
  /** Lowest Android API level the mechanism works on. */
  minApi?: number;
  /**
   * Why the setting cannot be used on this device at all, or null. Runs for
   * reads and writes.
   */
  unavailable?(ctx: C): Promise<string | null>;
  /** Why this particular value cannot be written, or null. Runs before any write. */
  check?(ctx: C, value: V): Promise<string | null>;
  /** Side effects and hints for the result's `notes`. */
  notes?(value: V): string[];
}

export interface SettingDescriptor<V = unknown> {
  key: string;
  schema: z.ZodType<V>;
  /** One line for the schema description and the docs table. */
  summary: string;
  ios?: SettingBackend<IosSettingContext, V>;
  android?: SettingBackend<AndroidSettingContext, V>;
}

/** Identity helper that ties a descriptor's backends to its schema's value type. */
export function defineSetting<V>(descriptor: SettingDescriptor<V>): SettingDescriptor<V> {
  return descriptor;
}

export type SettingsPlatform = "ios" | "android";

export interface SettingChange {
  /** The read-back after the write, never the requested value echoed. */
  value: unknown;
  /** The value before the call: every setting is read before the first write. */
  previous: unknown;
  applies: Applies;
}

export interface SystemSettingsWriteResult {
  settings: Record<string, SettingChange>;
  /** The `settings` argument that undoes this call, minus settings whose previous value was `{ other }`. */
  restore: Record<string, unknown>;
  notes?: string[];
}

export interface SystemSettingsReadResult {
  current: Record<string, unknown>;
  /** Settings this device cannot read, each with the reason. */
  unsupported: Record<string, string>;
}

export type SystemSettingsResult = SystemSettingsWriteResult | SystemSettingsReadResult;

export type SystemSettingsServices = Record<string, never>;
