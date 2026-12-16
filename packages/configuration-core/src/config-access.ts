// Schema-driven read/write for scoped configuration values: `getConfigValue`
// reads every scope the value's schema entry allows, merges them under the
// entry's policy and falls back to its default; `setConfigValue` /
// `unsetConfigValue` validate against the schema before writing. `argent config`
// and the lens getters wrap these.

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveProjectRoot, type FlagScope } from "./flags.js";
import {
  argentHomeDir,
  canonicalPath,
  configFilePath,
  isHomeDir,
  resolveHomeDir,
  type ConfigPathOptions,
} from "./paths.js";
import { readConfigObject, updateConfig, getAtPath, setAtPath, deleteAtPath } from "./config.js";
import { applyMergePolicy } from "./merge.js";
import {
  CONFIG_SCHEMA,
  describeExpectedValue,
  getConfigDefinition,
  type ConfigDefinition,
  type SauceLabsRegion,
} from "./config-schema.js";

/** Read + parse one scope's value for a definition (no merge, no default). */
function readScopeValue<T>(
  def: ConfigDefinition<T>,
  scope: FlagScope,
  options: ConfigPathOptions
): T | undefined {
  if (!def.scopes.includes(scope)) return undefined;
  const raw = getAtPath(readConfigObject(scope, options), def.key);
  return raw === undefined ? undefined : def.parse(raw);
}

/**
 * The effective value: the project and global scopes read, validated, merged
 * under the entry's policy, then defaulted. A `userHomeOptOut` entry also keeps
 * an opt-out in ~/.argent when ARGENT_HOME_DIR moves the global scope.
 */
export function getConfigValue<T>(
  def: ConfigDefinition<T>,
  options: ConfigPathOptions = {}
): T | undefined {
  const local = readScopeValue(def, "project", options);
  const global = readScopeValue(def, "global", options);
  const merged = applyMergePolicy(def.merge, local, global) ?? def.default;
  if (!def.userHomeOptOut) return merged;
  // `homeDir` pins the global scope to the user's own ~/.argent. Without a
  // moved home that is the global scope merged above.
  const userHome = { homeDir: resolveHomeDir(options) };
  if (argentHomeDir(options) === argentHomeDir(userHome)) return merged;
  return readScopeValue(def, "global", userHome) === false ? (false as T) : merged;
}

/** The raw parsed value stored at a single scope (no merge/default). Throws on
 * an unknown key. Backs `argent config get --scope`. */
export function getConfigValueAtScope(
  key: string,
  scope: FlagScope,
  options: ConfigPathOptions = {},
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): unknown {
  const def = requireDefinition(key, registry);
  return readScopeValue(def, scope, options);
}

/** Same as `getConfigValue` but looked up by key; throws on an unknown key. */
export function getConfigValueByKey(
  key: string,
  options: ConfigPathOptions = {},
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): unknown {
  const def = requireDefinition(key, registry);
  return getConfigValue(def, options);
}

function requireDefinition(
  key: string,
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): ConfigDefinition {
  const def = getConfigDefinition(key, registry);
  if (!def) {
    throw new UnknownConfigKeyError(key);
  }
  return def;
}

/** Thrown when a key is not present in the schema. */
export class UnknownConfigKeyError extends Error {
  constructor(public readonly key: string) {
    super(`Unknown configuration key "${key}".`);
    this.name = "UnknownConfigKeyError";
  }
}

/** Thrown when a write targets a scope the value's schema does not allow. */
export class ConfigScopeError extends Error {
  constructor(
    public readonly key: string,
    public readonly scope: FlagScope,
    public readonly allowed: readonly FlagScope[]
  ) {
    super(`Config key "${key}" cannot be set at ${scope} scope (allowed: ${allowed.join(", ")}).`);
    this.name = "ConfigScopeError";
  }
}

/**
 * Thrown when a value fails the schema's `parse` validator. Carries what the key
 * accepts and an example, so a caller can tell the user what to type instead.
 */
export class ConfigValidationError extends Error {
  constructor(
    public readonly key: string,
    public readonly expected?: string,
    public readonly example?: string
  ) {
    super(
      expected
        ? `Invalid value for config key "${key}": expected ${expected}.`
        : `Invalid value for config key "${key}".`
    );
    this.name = "ConfigValidationError";
  }
}

/**
 * Thrown when a key is delegated to a dedicated command (`manageCommand`) and
 * must not be written through the generic `argent config` path.
 */
export class ConfigManagedElsewhereError extends Error {
  constructor(
    public readonly key: string,
    public readonly command: string
  ) {
    super(`Config key "${key}" is managed by \`${command}\`.`);
    this.name = "ConfigManagedElsewhereError";
  }
}

/**
 * Validate and persist a configuration value at a scope. `rawValue` is a
 * pre-parsed JSON value (the CLI coerces its string argument first). Returns the
 * normalized value written, so callers can report what landed on disk rather
 * than the raw input.
 */
export function setConfigValue(
  key: string,
  rawValue: unknown,
  scope: FlagScope = "global",
  options: ConfigPathOptions = {},
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): unknown {
  const def = requireDefinition(key, registry);
  if (def.manageCommand) throw new ConfigManagedElsewhereError(key, def.manageCommand);
  if (!def.scopes.includes(scope)) throw new ConfigScopeError(key, scope, def.scopes);
  const parsed = def.parse(rawValue);
  if (parsed === undefined)
    throw new ConfigValidationError(def.key, describeExpectedValue(def), def.example);
  updateConfig((config) => setAtPath(config, key, parsed), scope, options);
  return parsed;
}

/**
 * Remove a value at a scope. Returns true when an entry was removed. Refuses
 * keys delegated to a dedicated command.
 */
export function unsetConfigValue(
  key: string,
  scope: FlagScope = "global",
  options: ConfigPathOptions = {},
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): boolean {
  const def = requireDefinition(key, registry);
  if (def.manageCommand) throw new ConfigManagedElsewhereError(key, def.manageCommand);
  if (!def.scopes.includes(scope)) throw new ConfigScopeError(key, scope, def.scopes);
  // Skip the write path when the key is absent: `updateConfig` would mkdir the
  // scope's `.argent` dir and rewrite an unchanged config.json, materializing a
  // project file (and dirtying git status) for an unset that removed nothing.
  if (getAtPath(readConfigObject(scope, options), key) === undefined) return false;
  let removed = false;
  updateConfig(
    (config) => {
      removed = deleteAtPath(config, key);
    },
    scope,
    options
  );
  return removed;
}

/** A schema entry plus its current per-scope and effective values, for display. */
export interface ConfigEntryView {
  key: string;
  description: string;
  scopes: readonly FlagScope[];
  manageCommand?: string;
  /** What a valid value looks like, in words. */
  expected?: string;
  /** An example of a valid value, as it would be typed. */
  example?: string;
  /** Effective (merged + defaulted) value. */
  effective: unknown;
  /** Raw parsed value stored at the project scope, or undefined. */
  project: unknown;
  /** Raw parsed value stored at the global scope, or undefined. */
  global: unknown;
}

/** Every schema entry with its current values — backs `argent config list`. */
export function listConfig(
  options: ConfigPathOptions = {},
  registry: readonly ConfigDefinition[] = CONFIG_SCHEMA
): ConfigEntryView[] {
  // A home-rooted project's file is the global one: list its values once, as global.
  const projectIsHome = isHomeDir(resolveProjectRoot(options.cwd ?? process.cwd()), options);
  return registry.map((def) => ({
    key: def.key,
    description: def.description,
    scopes: def.scopes,
    ...(def.manageCommand ? { manageCommand: def.manageCommand } : {}),
    ...(describeExpectedValue(def) ? { expected: describeExpectedValue(def)! } : {}),
    ...(def.example ? { example: def.example } : {}),
    effective: getConfigValue(def, options),
    project: projectIsHome ? undefined : readScopeValue(def, "project", options),
    global: readScopeValue(def, "global", options),
  }));
}

/**
 * Coerce a raw CLI string into a JSON value for `setConfigValue`. JSON first (so
 * `true`, `42`, `["a","b"]` keep their types), falling back to the literal
 * string so bare paths like `/tmp/set` don't need quoting.
 */
export function coerceCliValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const LENS_AGENT_KEY = "lens.agent";

/** The remembered `argent lens` agent id, or null when none is stored. */
export function getRememberedAgent(options: ConfigPathOptions = {}): string | null {
  const value = getConfigValueByKey(LENS_AGENT_KEY, options);
  return typeof value === "string" && value.trim() ? value : null;
}

/** Persist the chosen `argent lens` agent id so later runs skip the picker. */
export function setRememberedAgent(agentId: string, options: ConfigPathOptions = {}): void {
  setConfigValue(LENS_AGENT_KEY, agentId, "global", options);
}

/**
 * Forget the remembered `argent lens` agent in both scopes (so the picker shows
 * again). Returns the scopes it changed; throws naming the file it could not write.
 */
export function clearRememberedAgent(options: ConfigPathOptions = {}): FlagScope[] {
  const cleared: FlagScope[] = [];
  for (const scope of ["global", "project"] as const) {
    const file = configFilePath(scope, options);
    try {
      if (unsetConfigValue(LENS_AGENT_KEY, scope, options)) cleared.push(scope);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not write ${file}: ${reason}`, { cause: err });
    }
  }
  return cleared;
}

const ANDROID_SDK_ROOT_KEY = "android.sdkRoot";

/** The configured Android SDK root as an absolute path (`~` expanded), or null when unset. */
export function getAndroidSdkRoot(options: ConfigPathOptions = {}): string | null {
  const value = getConfigValueByKey(ANDROID_SDK_ROOT_KEY, options);
  if (typeof value !== "string") return null;
  const home = resolveHomeDir(options);
  if (value === "~") return path.resolve(home);
  if (value.startsWith("~/")) return path.resolve(home, value.slice(2));
  return path.resolve(value);
}

const ANDROID_ADB_SERVER_PORT_KEY = "android.adbServerPort";

/** The configured adb server port, or null when unset. */
export function getAndroidAdbServerPort(options: ConfigPathOptions = {}): number | null {
  const value = getConfigValueByKey(ANDROID_ADB_SERVER_PORT_KEY, options);
  return typeof value === "number" ? value : null;
}

const APPIUM_URL_ENV = "ARGENT_APPIUM_URL";

/** The Appium server URL: `ARGENT_APPIUM_URL`, else `appium.url`, else null. */
export function getAppiumUrl(options: ConfigPathOptions = {}): string | null {
  const fromEnv = process.env[APPIUM_URL_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const value = getConfigValueByKey("appium.url", options);
  return typeof value === "string" ? value : null;
}

/** The `appium.capabilities` object, or null when unset. */
export function getAppiumCapabilities(
  options: ConfigPathOptions = {}
): Record<string, unknown> | null {
  const value = getConfigValueByKey("appium.capabilities", options);
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/** The `sauceLabs.region` data center (its schema default when unset). */
export function getSauceLabsRegion(options: ConfigPathOptions = {}): SauceLabsRegion {
  return getConfigValueByKey("sauceLabs.region", options) as SauceLabsRegion;
}

/** The stored `sauceLabs.region` when it names no data center, else undefined. */
export function getInvalidSauceLabsRegion(options: ConfigPathOptions = {}): unknown {
  const def = requireDefinition("sauceLabs.region");
  const stored = (["project", "global"] as const)
    .map((scope) => getAtPath(readConfigObject(scope, options), def.key))
    .find((value) => value !== undefined);
  return stored !== undefined && def.parse(stored) === undefined ? stored : undefined;
}

/** The `sauceLabs.capabilities` object, or null when unset. */
export function getSauceLabsCapabilities(
  options: ConfigPathOptions = {}
): Record<string, unknown> | null {
  const value = getConfigValueByKey("sauceLabs.capabilities", options);
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

const E2E_BASELINES_DIRECTORY_KEY = "e2e.baselinesDirectory";

/**
 * The `e2e.baselinesDirectory` of the project at `projectRoot` as an absolute
 * path, or null when unset. Throws when its real path leads out of the Git
 * work tree that holds the project (or out of the project, outside one).
 */
export function getE2eBaselinesDirectory(projectRoot: string): string | null {
  const value = getConfigValueByKey(E2E_BASELINES_DIRECTORY_KEY, { cwd: projectRoot });
  if (typeof value !== "string") return null;
  const dir = path.resolve(projectRoot, value);
  const boundary = canonicalPath(gitWorkTree(projectRoot) ?? projectRoot);
  const inside = path.relative(boundary, realPathOfNearest(dir));
  if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
    throw new Error(
      `The ${E2E_BASELINES_DIRECTORY_KEY} "${value}" of ${projectRoot} leads to a directory ` +
        `outside ${boundary}. Use a directory inside the Git repository of the project.`
    );
  }
  return dir;
}

/** The nearest ancestor of `dir` (inclusive) that has a `.git` entry, or null. */
function gitWorkTree(dir: string): string | null {
  if (fs.existsSync(path.join(dir, ".git"))) return dir;
  const parent = path.dirname(dir);
  return parent === dir ? null : gitWorkTree(parent);
}

/** The real path of `p`, or, when it does not exist, of its nearest existing ancestor plus the rest. */
function realPathOfNearest(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPathOfNearest(parent), path.basename(p));
  }
}

const AUTO_UPDATE_ENABLED_KEY = "autoUpdate.enabled";

/**
 * Whether automatic updates are on: the value `argent config get` prints, which
 * keeps an opt-out in ~/.argent when ARGENT_HOME_DIR moves the home.
 */
export function isAutoUpdateEnabled(): boolean {
  return getConfigValueByKey(AUTO_UPDATE_ENABLED_KEY) === true;
}

const IOS_ADDITIONAL_DEVICE_SETS_KEY = "ios.additionalDeviceSets";

/**
 * Radon IDE keeps its iOS simulators in this device set, relative to home. It is
 * added without configuration whenever the directory exists, so a simulator
 * Radon IDE already booted is listed and reused instead of argent booting a
 * second one.
 */
const RADON_IDE_IOS_DEVICE_SET = "Library/Caches/com.swmansion.radon-ide/Devices/iOS";

/**
 * The extra CoreSimulator device-set directories, as normalized absolute paths.
 * Relative entries resolve per scope — project root for project, home for global
 * — and `~`/`~/…` expands to home in either. Order follows the `union` preset
 * (global first, project after), then Radon IDE's set when it exists on disk,
 * duplicates dropped after normalization.
 */
export function getAdditionalIosDeviceSets(options: ConfigPathOptions = {}): string[] {
  const def = requireDefinition(IOS_ADDITIONAL_DEVICE_SETS_KEY) as ConfigDefinition<string[]>;
  // Path resolution must happen per scope *before* deduplication, so the union
  // is re-implemented here instead of going through `applyMergePolicy` — keep
  // the order in sync with the schema entry's `union` preset.
  if (def.merge !== "union") {
    throw new Error(
      `Expected "${IOS_ADDITIONAL_DEVICE_SETS_KEY}" to use the "union" merge preset; ` +
        "update getAdditionalIosDeviceSets to match the new policy."
    );
  }
  const home = resolveHomeDir(options);
  const projectRoot = resolveProjectRoot(options.cwd ?? process.cwd());
  const global = resolveDeviceSetEntries(readScopeValue(def, "global", options), home, home);
  const project = resolveDeviceSetEntries(
    readScopeValue(def, "project", options),
    // A home-rooted project reads the global file; HOME's spelling lets the dedupe drop it.
    isHomeDir(projectRoot, options) ? home : projectRoot,
    home
  );
  const radon = path.resolve(home, RADON_IDE_IOS_DEVICE_SET);
  const detected = fs.existsSync(radon) ? [radon] : [];
  return Array.from(new Set([...global, ...project, ...detected]));
}

/** Resolve one scope's entries against its base. `path.resolve` rather than
 * join/normalize in every branch, so trailing separators are stripped and the
 * post-resolution dedup collapses equivalent spellings. */
function resolveDeviceSetEntries(
  entries: string[] | undefined,
  baseDir: string,
  home: string
): string[] {
  if (!entries || entries.length === 0) return [];
  return entries.map((entry) => {
    if (entry === "~") return path.resolve(home);
    if (entry.startsWith("~/")) return path.resolve(home, entry.slice(2));
    return path.resolve(baseDir, entry);
  });
}
