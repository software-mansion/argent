import { isRetiredField, type JsonSchema } from "./flag-parser.js";

const DEVICE_ENV_VAR = "ARGENT_UDID";

const DEVICE_FIELDS = ["udid", "device_id"] as const;

const DEVICE_FLAG_SPELLINGS = new Set(["udid", "deviceid"]);

export function requiredDeviceField(schema: JsonSchema | undefined): string | undefined {
  const properties = schema?.properties ?? {};
  const required = schema?.required ?? [];
  return DEVICE_FIELDS.find(
    (name) => required.includes(name) && properties[name] && !isRetiredField(properties[name])
  );
}

function findMistypedDeviceFlag(
  payload: Record<string, unknown>,
  schema: JsonSchema | undefined
): string | undefined {
  const properties = schema?.properties ?? {};
  return Object.keys(payload).find(
    (key) =>
      !Object.hasOwn(properties, key) &&
      DEVICE_FLAG_SPELLINGS.has(key.toLowerCase().replace(/[^a-z]/g, ""))
  );
}

// Optional device fields stay untouched: leaving one out has its own meaning, such as
// `boot-device` booting an AVD instead of a simulator.
export function applyDeviceFromEnv(
  payload: Record<string, unknown>,
  schema: JsonSchema | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const deviceId = env[DEVICE_ENV_VAR]?.trim();
  if (!deviceId) return undefined;
  const field = requiredDeviceField(schema);
  if (!field || Object.hasOwn(payload, field)) return undefined;
  const mistyped = findMistypedDeviceFlag(payload, schema);
  if (mistyped) return mistyped;
  payload[field] = deviceId;
  return undefined;
}
