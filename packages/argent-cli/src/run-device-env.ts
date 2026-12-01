import { isRetiredField, type JsonSchema } from "./flag-parser.js";

const DEVICE_ENV_VAR = "ARGENT_UDID";

const DEVICE_FIELDS = ["udid", "device_id"] as const;

const DEVICE_FLAG_SPELLINGS = new Set(["udid", "deviceid", "device", "serial", "id", "uuid"]);

const LEADING_DASH = /^[-\u2013\u2014]/;

export function requiredDeviceField(schema: JsonSchema | undefined): string | undefined {
  const properties = schema?.properties ?? {};
  const required = schema?.required ?? [];
  return DEVICE_FIELDS.find(
    (name) => required.includes(name) && properties[name] && !isRetiredField(properties[name])
  );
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

// Optional device fields stay untouched: leaving one out has its own meaning, such as
// `boot-device` booting an AVD instead of a simulator.
export function applyDeviceFromEnv(
  payload: Record<string, unknown>,
  schema: JsonSchema | undefined,
  positional: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const deviceId = env[DEVICE_ENV_VAR]?.trim();
  if (!deviceId) return undefined;
  const field = requiredDeviceField(schema);
  if (!field || Object.hasOwn(payload, field)) return undefined;
  const mistyped = findMistypedDeviceFlag(payload, positional, schema);
  if (mistyped) return mistyped;
  payload[field] = deviceId;
  return undefined;
}
