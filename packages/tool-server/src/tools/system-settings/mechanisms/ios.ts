import { iosSettingFailure } from "../errors";
import type { Applies, IosSettingContext, OtherValue, SettingBackend } from "../types";

/**
 * Backend factories for the iOS simulator. Each one calls only the context, so
 * a new target (Argent Cloud simulators) needs a new context, not new
 * mechanisms.
 *
 * Preference writes go through `simctl spawn <udid> defaults`: a host-side
 * write to the simulator's plist files does not reach cfprefsd, so running
 * apps never see it.
 */

async function simctlChecked(ctx: IosSettingContext, args: string[]): Promise<string> {
  const { stdout, stderr } = await ctx.simctl(args);
  // `simctl ui` refuses some requests on stderr and still exits 0.
  if (stderr.trim()) throw iosSettingFailure(ctx.udid, `simctl ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

async function spawn(ctx: IosSettingContext, argv: string[]): Promise<string> {
  return simctlChecked(ctx, ["spawn", ctx.udid, ...argv]);
}

async function notify(ctx: IosSettingContext, name: string): Promise<void> {
  await spawn(ctx, ["notifyutil", "-p", name]);
}

/**
 * `defaults` on a key or domain that is not set: "The domain/default pair of
 * (d, k) does not exist" and "Domain (d) not found." up to iOS 26, "Could not
 * find key 'k' in domain 'd'." on iOS 27.
 */
const MISSING_KEY = /does not exist|domain \(.*\) not found|could not find key/i;

/** `defaults read`, or null when the key is not set. */
async function defaultsRead(
  ctx: IosSettingContext,
  domain: string,
  key: string
): Promise<string | null> {
  try {
    return await spawn(ctx, ["defaults", "read", domain, key]);
  } catch (err) {
    if (MISSING_KEY.test(err instanceof Error ? err.message : String(err))) return null;
    throw err;
  }
}

async function defaultsDelete(ctx: IosSettingContext, domain: string, key: string): Promise<void> {
  try {
    await spawn(ctx, ["defaults", "delete", domain, key]);
  } catch (err) {
    // Deleting a key that is not set fails; the key is gone either way.
    if (!MISSING_KEY.test(err instanceof Error ? err.message : String(err))) {
      throw err;
    }
  }
}

/** A `defaults` boolean prints as 1 or 0. */
function parseDefaultsBool(raw: string | null, unset: boolean): boolean | OtherValue {
  if (raw === null) return unset;
  if (raw === "1") return true;
  if (raw === "0") return false;
  return { other: raw };
}

/**
 * `simctl ui <udid> <option> [value]`: the option alone prints the current
 * value. `toDevice` and `fromDevice` translate when the tool's values differ
 * from simctl's.
 */
export function simctlUi<V extends string | boolean>(
  option: string,
  map: { toDevice?(value: V): string; fromDevice?(raw: string): V | undefined } = {}
): SettingBackend<IosSettingContext, V> {
  return {
    applies: "live",
    async read(ctx) {
      const raw = await simctlChecked(ctx, ["ui", ctx.udid, option]);
      const value = map.fromDevice ? map.fromDevice(raw) : (raw as V);
      return value === undefined ? { other: raw } : value;
    },
    async write(ctx, value) {
      await simctlChecked(ctx, [
        "ui",
        ctx.udid,
        option,
        map.toDevice ? map.toDevice(value) : String(value),
      ]);
    },
  };
}

/** A boolean in `com.apple.Accessibility`; unset reads as off. */
export function accessibilityFlag(key: string): SettingBackend<IosSettingContext, boolean> {
  const domain = "com.apple.Accessibility";
  return {
    applies: "live",
    async read(ctx) {
      return parseDefaultsBool(await defaultsRead(ctx, domain, key), false);
    },
    async write(ctx, value) {
      await spawn(ctx, ["defaults", "write", domain, key, "-bool", String(value)]);
    },
  };
}

/**
 * Parse `defaults read` of an array: `(\n    "de-DE",\n    en\n)`. Elements
 * are quoted only when they hold characters outside [A-Za-z0-9_].
 */
export function parseDefaultsArray(raw: string): string[] | undefined {
  const body = /^\(\s*([\s\S]*?)\s*\)$/.exec(raw.trim());
  if (!body) return undefined;
  if (!body[1]) return [];
  return body[1].split(",").map((item) => item.trim().replace(/^"(.*)"$/, "$1"));
}

/**
 * A key in the global domain (`defaults -g`), followed by the Darwin
 * notification the Settings app posts after changing it.
 */
export function globalPreference<V>(options: {
  key: string;
  type: "-string" | "-array";
  notification: string;
  applies: Applies;
  parse(raw: string): V | undefined;
}): SettingBackend<IosSettingContext, V> {
  return {
    applies: options.applies,
    async read(ctx) {
      const raw = await defaultsRead(ctx, "-g", options.key);
      if (raw === null) return { other: `${options.key} not set` };
      return options.parse(raw) ?? { other: raw };
    },
    async write(ctx, value) {
      const values = Array.isArray(value) ? value.map(String) : [String(value)];
      await spawn(ctx, ["defaults", "write", "-g", options.key, options.type, ...values]);
      await notify(ctx, options.notification);
    },
  };
}

export type ClockFormat = "12h" | "24h" | "default";

/**
 * The 12/24-hour override: two global booleans, the 24-hour one winning when
 * both are set; neither means the region's format.
 */
export function clockFormat(): SettingBackend<IosSettingContext, ClockFormat> {
  const force24 = "AppleICUForce24HourTime";
  const force12 = "AppleICUForce12HourTime";
  return {
    applies: "live",
    async read(ctx) {
      const [is24, is12] = await Promise.all([
        defaultsRead(ctx, "-g", force24),
        defaultsRead(ctx, "-g", force12),
      ]);
      if (is24 === "1") return "24h";
      if (is12 === "1") return "12h";
      return "default";
    },
    async write(ctx, value) {
      const set = value === "24h" ? force24 : value === "12h" ? force12 : null;
      for (const key of [force24, force12]) {
        if (key === set) await spawn(ctx, ["defaults", "write", "-g", key, "-bool", "true"]);
        else await defaultsDelete(ctx, "-g", key);
      }
      await notify(ctx, "AppleTimePreferencesChangedNotification");
    },
  };
}
