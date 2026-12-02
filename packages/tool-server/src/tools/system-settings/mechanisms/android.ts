import { shellQuote } from "../../../utils/adb";
import { androidSettingFailure } from "../errors";
import type { AndroidSettingContext, Applies, OtherValue, SettingBackend } from "../types";

/**
 * Backend factories for Android. Each one calls only the context; none runs
 * `adb` itself.
 */

export type SettingsNamespace = "system" | "secure" | "global";

/** `settings get`, or null when the key is not set. */
export async function settingsGet(
  ctx: AndroidSettingContext,
  namespace: SettingsNamespace,
  key: string
): Promise<string | null> {
  const raw = (await ctx.shell(`settings get ${namespace} ${shellQuote(key)}`)).trim();
  return raw === "null" || raw === "" ? null : raw;
}

export async function settingsPut(
  ctx: AndroidSettingContext,
  namespace: SettingsNamespace,
  key: string,
  value: string | null
): Promise<void> {
  const command =
    value === null
      ? `settings delete ${namespace} ${shellQuote(key)}`
      : `settings put ${namespace} ${shellQuote(key)} ${shellQuote(value)}`;
  const out = (await ctx.shell(command)).trim();
  // `settings put` is silent on success; `settings delete` prints "Deleted N rows".
  if (out && !/^Deleted \d+ rows?$/i.test(out)) {
    throw androidSettingFailure(ctx.serial, `\`${command}\`: ${out}`);
  }
}

/**
 * One key in the settings provider. `toDevice` returns null to delete the key;
 * `fromDevice` gets null for an unset key and returns undefined for a value the
 * schema cannot express.
 */
export function settingsKey<V>(options: {
  namespace: SettingsNamespace;
  key: string;
  toDevice(value: V): string | null;
  fromDevice(raw: string | null): V | undefined;
  applies?: Applies;
}): SettingBackend<AndroidSettingContext, V> {
  return {
    applies: options.applies ?? "live",
    async read(ctx) {
      const raw = await settingsGet(ctx, options.namespace, options.key);
      const value = options.fromDevice(raw);
      return value === undefined ? { other: `${options.key}=${raw}` } : value;
    },
    async write(ctx, value) {
      await settingsPut(ctx, options.namespace, options.key, options.toDevice(value));
    },
  };
}

/** Settings value 1/0 (unset reads as `unset`). */
export function settingsFlag(options: {
  namespace: SettingsNamespace;
  key: string;
  on: string;
  off: string;
  unset: boolean;
}): SettingBackend<AndroidSettingContext, boolean> {
  return settingsKey<boolean>({
    namespace: options.namespace,
    key: options.key,
    toDevice: (value) => (value ? options.on : options.off),
    fromDevice: (raw) => {
      if (raw === null) return options.unset;
      if (Number(raw) === Number(options.on)) return true;
      if (Number(raw) === Number(options.off)) return false;
      return undefined;
    },
  });
}

/**
 * A pair of shell commands, one to change the value and one to print it.
 * `write` output that `writeOk` rejects is a refusal: several `cmd` services
 * print their error and exit 0.
 */
export function shellCommand<V>(options: {
  write(value: V): string;
  writeOk?(output: string): boolean;
  read: string;
  parse(output: string): V | undefined;
  applies?: Applies;
  settleMs?: number;
}): SettingBackend<AndroidSettingContext, V> {
  return {
    applies: options.applies ?? "live",
    settleMs: options.settleMs,
    async read(ctx) {
      const out = (await ctx.shell(options.read)).trim();
      const value = options.parse(out);
      return value === undefined ? { other: out } : value;
    },
    async write(ctx, value) {
      const command = options.write(value);
      const out = (await ctx.shell(command)).trim();
      const ok = options.writeOk ? options.writeOk(out) : out === "";
      if (!ok) throw androidSettingFailure(ctx.serial, `\`${command}\`: ${out}`);
    },
  };
}

const ANIMATION_SCALES = [
  "window_animation_scale",
  "transition_animation_scale",
  "animator_duration_scale",
] as const;

/**
 * Reduce motion: the three global animation scales at 0, or all back at 1
 * (Developer options' "Animation off" and "1x"). Unset reads as 1.
 */
export function animationScales(): SettingBackend<AndroidSettingContext, boolean> {
  return {
    applies: "live",
    async read(ctx) {
      const raw = await Promise.all(ANIMATION_SCALES.map((key) => settingsGet(ctx, "global", key)));
      const scales = raw.map((value) => (value === null ? 1 : Number(value)));
      if (scales.every((scale) => scale === 0)) return true;
      if (scales.every((scale) => scale === 1)) return false;
      return {
        other: ANIMATION_SCALES.map((key, i) => `${key}=${raw[i]}`).join(", "),
      } satisfies OtherValue;
    },
    async write(ctx, value) {
      for (const key of ANIMATION_SCALES) {
        await settingsPut(ctx, "global", key, value ? "0" : "1");
      }
    },
  };
}
