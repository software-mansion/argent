import { isRetiredField, type JsonSchema } from "./flag-parser.js";

const DEVICE_ENV_VAR = "ARGENT_UDID";

const DEVICE_FIELDS = ["udid", "device_id"] as const;

const BOOT_TARGET_FIELDS = [
  "udid",
  "avdName",
  "vvdImage",
  "harmonyInstance",
  "electronAppPath",
  "browser",
  "macosAppPath",
] as const;

const NON_UDID_BOOT_OPTIONS = [
  "port",
  "sound",
  "guestVulkan",
  "readOnly",
  "electronPort",
  "electronArgs",
] as const;

const DEVICE_FLAG_SPELLINGS = new Set(["udid", "deviceid", "device", "serial", "id", "uuid"]);

const LEADING_DASH = /^[-\u2013\u2014]/;

function requiredDeviceField(schema: JsonSchema | undefined): string | undefined {
  const properties = schema?.properties ?? {};
  const required = schema?.required ?? [];
  return DEVICE_FIELDS.find(
    (name) => required.includes(name) && properties[name] && !isRetiredField(properties[name])
  );
}

export function envDeviceField(
  toolName: string,
  schema: JsonSchema | undefined
): string | undefined {
  if (toolName === "boot-device" && schema?.properties?.udid) return "udid";
  return requiredDeviceField(schema);
}

export function envDeviceWhen(toolName: string): string {
  return toolName === "boot-device"
    ? "when the call passes no target"
    : "when the call leaves it out";
}

function choosesTarget(toolName: string, payload: Record<string, unknown>, field: string): boolean {
  const fields: readonly string[] =
    toolName === "boot-device" ? [...BOOT_TARGET_FIELDS, ...NON_UDID_BOOT_OPTIONS] : [field];
  return fields.some((name) => Object.hasOwn(payload, name));
}

function isDeviceFlagSpelling(name: string): boolean {
  return DEVICE_FLAG_SPELLINGS.has(name.toLowerCase().replace(/[^a-z]/g, ""));
}

function findMistypedDeviceFlag(
  payload: Record<string, unknown>,
  positional: readonly string[],
  schema: JsonSchema | undefined
): string | undefined {
  const properties = schema?.properties ?? {};
  const mistypedKey = Object.keys(payload).find(
    (key) => !Object.hasOwn(properties, key) && isDeviceFlagSpelling(key)
  );
  if (mistypedKey) return `--${mistypedKey}`;
  return positional.find(
    (token) => LEADING_DASH.test(token) && isDeviceFlagSpelling(token.split("=")[0]!)
  );
}

// Optional device fields stay untouched: leaving one out has its own meaning. `boot-device`
// takes the variable as `udid` only when the call names no other target or option of one,
// such as `avdName` or `port`, and has no stray arguments.
export function applyDeviceFromEnv(
  toolName: string,
  payload: Record<string, unknown>,
  schema: JsonSchema | undefined,
  positional: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const deviceId = env[DEVICE_ENV_VAR]?.trim();
  if (!deviceId) return undefined;
  const field = envDeviceField(toolName, schema);
  if (!field || choosesTarget(toolName, payload, field)) return undefined;
  const mistyped = findMistypedDeviceFlag(payload, positional, schema);
  if (mistyped) return mistyped;
  if (toolName === "boot-device" && positional.length > 0) return undefined;
  payload[field] = deviceId;
  return undefined;
}
