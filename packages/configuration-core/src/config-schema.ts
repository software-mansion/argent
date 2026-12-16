// Every recognized config value: its shape, where it may be set, and how the
// two scopes merge. `argent config`, the merged reader (config-access.ts) and
// validation all read this registry.

import { isAbsolute, win32 } from "node:path";
import type { FlagScope } from "./flags.js";
import type { MergePolicy } from "./merge.js";

/** One recognized configuration value. */
export interface ConfigDefinition<T = unknown> {
  /** Dotted path into config.json. */
  readonly key: string;
  /** One-line summary shown by `argent config` / `argent config list`. */
  readonly description: string;
  /** Scopes this value may be written to. Reads only merge the listed scopes. */
  readonly scopes: readonly FlagScope[];
  /** Validate + normalize a raw JSON value; `undefined` means absent/invalid. */
  readonly parse: (raw: unknown) => T | undefined;
  /** How the project and global values combine into the effective value. */
  readonly merge: MergePolicy<T>;
  /** Effective value when no scope contributes one. */
  readonly default?: T;
  /**
   * `argent config set/unset` refuses this key and points at this command
   * instead — for values whose command does lifecycle work beyond writing the
   * file (telemetry drains the running client on opt-out). Still readable
   * through `argent config`.
   */
  readonly manageCommand?: string;
  /**
   * When ARGENT_HOME_DIR moves the global scope, a `false` opt-out stored in
   * the user's own ~/.argent still holds. For booleans about something every
   * Argent home shares.
   */
  readonly userHomeOptOut?: boolean;
  /** Example value, shown by `argent config list` and when a value is rejected. */
  readonly example?: string;
  /**
   * What a valid value looks like, in words, for the message shown when one is
   * rejected. Only needed for a bespoke `parse` — a shared helper describes
   * itself, see {@link describeExpectedValue}.
   */
  readonly expected?: string;
}

/** Accept a JSON boolean. */
export function asBoolean(raw: unknown): boolean | undefined {
  return typeof raw === "boolean" ? raw : undefined;
}

/** Accept a non-blank string, trimmed. Blank/whitespace reads as unset. */
export function asString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Accept a finite JSON number. */
export function asNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

export function asPositiveInteger(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

export const MIN_SCRIPT_HEAP_LIMIT_MB = 32;

/**
 * The smallest ceiling a flow `script` step can run under and still report on
 * the script rather than on the host. The step starts a Node process before
 * the script runs, and that start alone costs tens of milliseconds, so under
 * this the same script passes or times out according to how busy the machine
 * was. Floored rather than defaulted for the reason the heap limit is: the
 * step that loses the race errors, and names neither this bound nor the value
 * that caused it.
 */
export const MIN_SCRIPT_TIMEOUT_MS = 100;

/** Accept an array of non-blank strings (blank entries dropped). */
export function asStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
  }
  return out;
}

/** Accept a JSON object (not an array). */
function asPlainObject(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

/** Sauce Labs data centers, the default first. */
export const SAUCE_LABS_REGIONS = [
  "us-west-1",
  "eu-central-1",
  "us-east-4",
  "asia-south-2",
] as const;

export type SauceLabsRegion = (typeof SAUCE_LABS_REGIONS)[number];

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * How each shared validator describes the value it accepts. Keyed on the
 * validator itself, so swapping a key's `parse` swaps its description with it
 * instead of letting a per-entry wording drift from what is enforced.
 */
const PARSER_EXPECTATIONS = new Map<ConfigDefinition["parse"], string>([
  [asBoolean, "a boolean (true or false)"],
  [asString, "a non-empty string"],
  [asNumber, "a number"],
  [asPositiveInteger, "a whole number greater than zero"],
  [asStringArray, "an array of strings"],
]);

/**
 * What a valid value for this key looks like, in words — undefined for a bespoke
 * validator that set no `expected`, so callers describe nothing rather than guess.
 */
export function describeExpectedValue(def: ConfigDefinition): string | undefined {
  return def.expected ?? PARSER_EXPECTATIONS.get(def.parse);
}

export const CONFIG_SCHEMA: readonly ConfigDefinition[] = [
  {
    key: "telemetry.enabled",
    description:
      "Whether anonymous opt-out telemetry is enabled (on by default; environment opt-outs " +
      "like DO_NOT_TRACK are not reflected here — `argent telemetry status` shows effective consent). " +
      "`false` in either scope wins, so a committed project opt-out holds for every teammate.",
    scopes: ["project", "global"],
    parse: asBoolean,
    merge: "prioritize-restrictive",
    // Opt-out: consent.ts reads an unstored value as enabled, so the config
    // surface must show the same rather than "(unset)".
    default: true,
    // Opt-in/out goes through the dedicated command so the live client is
    // drained/reset, not just the file rewritten.
    manageCommand: "argent telemetry",
    // consent.ts keeps a ~/.argent opt-out under a moved home; show the same.
    userHomeOptOut: true,
  },
  {
    key: "autoUpdate.enabled",
    description:
      "Automatically update the global Argent installation. Project-local installs require confirmation.",
    scopes: ["global"],
    parse: asBoolean,
    merge: "prioritize-local",
    default: true,
    // The global install is shared by every Argent home.
    userHomeOptOut: true,
    example: "false",
  },
  {
    key: "lens.agent",
    description: "Coding-agent id remembered by `argent lens` to skip the picker.",
    scopes: ["project", "global"],
    parse: asString,
    merge: "prioritize-local",
    example: "claude",
  },
  {
    key: "ios.additionalDeviceSets",
    description:
      "Additional CoreSimulator device-set directories whose simulators argent should see " +
      "alongside the default set. Absolute paths (or ~/…); relative entries resolve against " +
      "the project root (project scope) or home (global scope).",
    scopes: ["project", "global"],
    parse: asStringArray,
    // Additive rather than shadowing: global baseline first, project extras
    // after, deduplicated. `getAdditionalIosDeviceSets` re-implements this union
    // (path resolution must precede dedup) and guards on the preset staying "union".
    merge: "union",
    example: '["~/DeviceSets/ci"]',
  },
  {
    key: "android.sdkRoot",
    description:
      "Android SDK root argent uses instead of `ANDROID_HOME`, for hosts whose SDK is not " +
      "where the environment says (Nix, custom layouts). Absolute or `~/`-prefixed. Applies " +
      "to the tool-server and to the simulator-server it starts. `adb` on PATH still wins, " +
      "as it does with the environment variable.",
    scopes: ["project", "global"],
    parse: (raw) => {
      const value = asString(raw);
      return value !== undefined && (value === "~" || value.startsWith("~/") || isAbsolute(value))
        ? value
        : undefined;
    },
    expected: "an absolute path, or one starting with `~/`",
    merge: "prioritize-local",
    example: "~/Library/Android/sdk",
  },
  {
    key: "android.adbServerPort",
    description:
      "Port of the adb server argent uses, for hosts that run Android devices on a server other " +
      "than the default 5037 (a device pool with its own server, for example). Applies when the " +
      "tool-server starts, to the tool-server and every adb and simulator-server it runs. " +
      "`ANDROID_ADB_SERVER_PORT` or `ADB_SERVER_SOCKET` in the tool-server's environment still " +
      "wins, as it does for adb itself.",
    scopes: ["project", "global"],
    parse: (raw) => {
      const value = asPositiveInteger(raw);
      return value !== undefined && value < 65536 ? value : undefined;
    },
    expected: "a TCP port, 1-65535",
    merge: "prioritize-local",
    example: "5038",
  },
  {
    key: "appium.url",
    description:
      "URL of an Appium server (2 or later) that argent opens WebDriver sessions on, with its " +
      "base path if it has one. `boot-device` with `webdriver:appium` then drives a device of " +
      "that server. `ARGENT_APPIUM_URL` in the tool-server's environment wins.",
    scopes: ["project", "global"],
    parse: (raw) => {
      const value = asString(raw);
      return value !== undefined && isHttpUrl(value) ? value : undefined;
    },
    expected:
      "an http:// or https:// URL; percent-encode `@`, `:`, `/`, `%`, and `#` in the user name and key",
    merge: "prioritize-local",
    example: "http://127.0.0.1:4723",
  },
  {
    key: "appium.capabilities",
    description:
      "Appium capabilities sent with every `webdriver:appium` session, such as " +
      "`platformName`, `appium:automationName`, and `appium:udid`. The capabilities " +
      "`boot-device` passes win key by key, also inside `<vendor>:options` objects.",
    scopes: ["project", "global"],
    parse: asPlainObject,
    expected: "a JSON object",
    merge: "prioritize-local",
    example: '{"platformName":"Android","appium:automationName":"UiAutomator2"}',
  },
  {
    key: "sauceLabs.region",
    description:
      "Sauce Labs data center that `webdriver:saucelabs` sessions and app uploads go to. " +
      "Credentials come from `SAUCE_USERNAME` and `SAUCE_ACCESS_KEY` in the tool-server's " +
      "environment.",
    scopes: ["project", "global"],
    parse: (raw) => {
      const value = asString(raw);
      return SAUCE_LABS_REGIONS.find((region) => region === value);
    },
    expected: `one of ${SAUCE_LABS_REGIONS.join(", ")}`,
    merge: "prioritize-local",
    default: SAUCE_LABS_REGIONS[0],
    example: "eu-central-1",
  },
  {
    key: "sauceLabs.capabilities",
    description:
      "Appium capabilities sent with every `webdriver:saucelabs` session, such as " +
      "`platformName`, `appium:deviceName`, and `sauce:options`. The capabilities " +
      "`boot-device` passes win key by key, also inside `sauce:options`.",
    scopes: ["project", "global"],
    parse: asPlainObject,
    expected: "a JSON object",
    merge: "prioritize-local",
    example:
      '{"platformName":"Android","appium:automationName":"UiAutomator2","appium:deviceName":"Google Pixel.*"}',
  },
  {
    key: "recordings.directory",
    description:
      "Directory where finished screen recordings (mp4) are saved on the client host. " +
      "Absolute, `~`-prefixed, or relative to the project root (home dir when not in a project). " +
      "Unset ⇒ `.argent/recordings` under the project root.",
    scopes: ["project", "global"],
    parse: asString,
    // Resolved on the client (the machine the mp4 is persisted to), so with a
    // remote `argent link` tool-server it is the *client's* config that decides.
    merge: "prioritize-local",
    example: "~/Movies/argent",
  },
  {
    key: "e2e.baselinesDirectory",
    description:
      "Directory, relative to the project root, that holds the snapshot baselines of the e2e " +
      "tests in `.argent/e2e`: `<dir>/<test path in .argent/e2e without .yaml>/`. Must stay " +
      "inside the Git repository of the project. Unset ⇒ `__baselines__/<test>/` beside each test.",
    scopes: ["project"],
    parse: (raw) => {
      const value = asString(raw);
      if (value === undefined || value.startsWith("~")) return undefined;
      return isAbsolute(value) || win32.isAbsolute(value) ? undefined : value;
    },
    expected: "a path relative to the project root",
    merge: "prioritize-local",
    example: "e2e-baselines",
  },
  // Global-scope only: a checked-in `.argent/config.json` must not raise the
  // ceiling on how much of the machine a script step may occupy. `merge` is
  // nominal here — the project scope of a global-only key is never read.
  {
    key: "scripts.maxTimeoutMs",
    description:
      "Upper bound, in milliseconds, on the time limit an e2e test `script` step may ask for " +
      "(default 300000 — five minutes). Bounds how long one script can occupy the host. " +
      `Values below ${MIN_SCRIPT_TIMEOUT_MS} ms are refused: the step starts a Node process ` +
      "before the script runs, so a smaller ceiling ends a script that did nothing wrong.",
    scopes: ["global"],
    parse: (raw) => {
      const value = asPositiveInteger(raw);
      return value !== undefined && value >= MIN_SCRIPT_TIMEOUT_MS ? value : undefined;
    },
    expected: `a whole number of milliseconds, at least ${MIN_SCRIPT_TIMEOUT_MS}`,
    merge: "prioritize-global",
    default: 5 * 60_000,
    example: "300000",
  },
  {
    key: "scripts.heapLimitMb",
    description:
      "Old-space heap limit, in MiB, given to each e2e test `script` process (default 512). " +
      `Values below ${MIN_SCRIPT_HEAP_LIMIT_MB} MiB are refused: that is already below what ` +
      "importing a real npm dependency needs, and under about 5 MiB the process dies inside " +
      "V8's own startup before any script runs.",
    scopes: ["global"],
    parse: (raw) => {
      const value = asPositiveInteger(raw);
      return value !== undefined && value >= MIN_SCRIPT_HEAP_LIMIT_MB ? value : undefined;
    },
    expected: `a whole number of MiB, at least ${MIN_SCRIPT_HEAP_LIMIT_MB}`,
    merge: "prioritize-global",
    default: 512,
    example: "512",
  },
] as const;

/** Look up a schema entry by key, or `undefined` when the key is unknown. */
export function getConfigDefinition(
  key: string,
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): ConfigDefinition | undefined {
  return registry.find((def) => def.key === key);
}
