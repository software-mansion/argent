import { RemoteAdbCloudError } from "../adapter";
import { GENYMOTION_TOKEN_ENV, type GenymotionConfig } from "./config";

/**
 * The Genymotion SaaS HTTP API (https://developer.genymotion.com/saas/), with
 * the `x-api-token` header:
 *
 * | Route | |
 * |---|---|
 * | `GET  /v3/recipes/` | recipes: a hardware profile and an Android image |
 * | `POST /v1/recipes/{uuid}/start-disposable` | starts an instance, in `CREATING` |
 * | `GET  /v1/instances/{uuid}` | the instance; `ONLINE` once it booted |
 * | `GET  /v2/instances` | the account's instances, filtered by `state` |
 * | `POST /v1/instances/{uuid}/stop-disposable` | stops the instance, which then is deleted |
 */

const REQUEST_TIMEOUT_MS = 15_000;
const RECIPE_PAGES = 5;
const ACTIVE_STATES = ["CREATING", "STARTING", "BOOTING", "ONLINE"];
const GONE_STATES = new Set([
  "STOPPING",
  "SAVING",
  "SAVED",
  "STOPPED",
  "DELETING",
  "DELETED",
  "RECYCLED",
  "ERROR",
  "REVOKED",
  "EXPIRED",
]);

export interface GenymotionRecipe {
  uuid: string;
  name: string;
  isOfficial: boolean;
  formFactor?: string;
  sdkVersion?: number;
  screen?: { width: number; height: number; density: number };
}

export interface GenymotionInstance {
  uuid: string;
  name: string;
  state: string;
  /** `timeouts.global`: minutes from boot to the stop; 0 or absent without a limit. */
  maxRunMinutes?: number;
}

export function isGoneState(state: string): boolean {
  return GONE_STATES.has(state);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorOf(status: number, body: unknown): RemoteAdbCloudError {
  const b = isRecord(body) ? body : {};
  const code = typeof b.code === "string" ? b.code : "";
  const text = [b.message, b.detail, b.error].find((v) => typeof v === "string" && v) as
    string | undefined;
  const message = `${text ?? `HTTP ${status}`}${code ? ` (${code})` : ""}`;
  if (status === 401) {
    return new RemoteAdbCloudError(
      `the API token was refused: ${message}. Check ${GENYMOTION_TOKEN_ENV}, then restart the tool server (\`argent server stop\`)`,
      "refused"
    );
  }
  if (/TOO_MANY_RUNNING_VDS|GROUP_ALLOCATION_REACHED|NO_SLOT_AVAILABLE/.test(code)) {
    return new RemoteAdbCloudError(message, "no_device");
  }
  if (code === "RECIPE_NOT_FOUND") return new RemoteAdbCloudError(message, "not_found");
  if (status === 403) return new RemoteAdbCloudError(message, "refused");
  return new RemoteAdbCloudError(message, "network");
}

async function request(
  config: GenymotionConfig,
  method: "GET" | "POST",
  path: string,
  options: { body?: unknown; signal?: AbortSignal; allow404?: boolean } = {}
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers: {
      "x-api-token": config.token,
      "accept": "application/json",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    redirect: "error",
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  }).catch((err: unknown) => {
    if (!(err instanceof TypeError)) throw err;
    throw new RemoteAdbCloudError(`no answer from ${config.baseUrl}`, "network");
  });
  const body: unknown = await res.json().catch(() => null);
  if (res.status === 404 && options.allow404) return null;
  if (res.status < 200 || res.status >= 300) throw errorOf(res.status, body);
  return body;
}

function parseInstance(raw: unknown): GenymotionInstance | null {
  if (!isRecord(raw) || typeof raw.uuid !== "string" || typeof raw.state !== "string") return null;
  const maxRun = isRecord(raw.timeouts) ? raw.timeouts.global : undefined;
  return {
    uuid: raw.uuid,
    name: typeof raw.name === "string" ? raw.name : "",
    state: raw.state,
    ...(typeof maxRun === "number" && maxRun > 0 ? { maxRunMinutes: maxRun } : {}),
  };
}

function parseRecipe(raw: unknown): GenymotionRecipe | null {
  if (!isRecord(raw) || typeof raw.uuid !== "string" || typeof raw.name !== "string") return null;
  if (raw.status !== undefined && raw.status !== "READY") return null;
  const hardware = isRecord(raw.hardware_profile) ? raw.hardware_profile : {};
  const display = isRecord(hardware.display_settings) ? hardware.display_settings : {};
  const first = Array.isArray(display.displays) ? (display.displays[0] as unknown) : undefined;
  const osImage = isRecord(raw.os_image) ? raw.os_image : {};
  const osVersion = isRecord(osImage.os_version) ? osImage.os_version : {};
  const sdk = Number(osVersion.sdk_version);
  return {
    uuid: raw.uuid,
    name: raw.name,
    isOfficial: raw.is_official === true,
    ...(typeof hardware.form_factor === "string" ? { formFactor: hardware.form_factor } : {}),
    ...(Number.isInteger(sdk) && sdk > 0 ? { sdkVersion: sdk } : {}),
    ...(isRecord(first) &&
    typeof first.width === "number" &&
    typeof first.height === "number" &&
    typeof first.density === "number"
      ? { screen: { width: first.width, height: first.height, density: first.density } }
      : {}),
  };
}

export async function listRecipes(
  config: GenymotionConfig,
  signal: AbortSignal
): Promise<GenymotionRecipe[]> {
  const recipes: GenymotionRecipe[] = [];
  for (let page = 1; page <= RECIPE_PAGES; page++) {
    const body = await request(config, "GET", `/v3/recipes/?page_size=100&page=${page}`, {
      signal,
    });
    const results = isRecord(body) && Array.isArray(body.results) ? body.results : [];
    recipes.push(...results.map(parseRecipe).filter((r): r is GenymotionRecipe => r !== null));
    const count = isRecord(body) && typeof body.count === "number" ? body.count : 0;
    if (results.length === 0 || page * 100 >= count) break;
  }
  return recipes;
}

/**
 * Starts an instance of `recipe`. The inactivity timeout is off: the cloud
 * counts only web player connections, not adb, so it would stop a device an
 * agent drives. The global timeout (minutes from boot) stops a device that
 * Argent lost, for example after a crash.
 */
export async function startInstance(
  config: GenymotionConfig,
  recipe: string,
  name: string
): Promise<GenymotionInstance> {
  const timeouts = { inactivity: 0, global: config.maxRunMinutes };
  const body = await request(
    config,
    "POST",
    `/v1/recipes/${encodeURIComponent(recipe)}/start-disposable`,
    { body: { instance_name: name, rename_on_conflict: true, timeouts } }
  );
  const instance = parseInstance(body);
  if (!instance) throw new RemoteAdbCloudError("the start answer named no instance", "network");
  return instance;
}

/** The instance, or null once Genymotion SaaS no longer knows it. */
export async function getInstance(
  config: GenymotionConfig,
  uuid: string,
  signal?: AbortSignal
): Promise<GenymotionInstance | null> {
  const body = await request(config, "GET", `/v1/instances/${encodeURIComponent(uuid)}`, {
    allow404: true,
    ...(signal ? { signal } : {}),
  });
  return body === null ? null : parseInstance(body);
}

export async function listActiveInstances(config: GenymotionConfig): Promise<GenymotionInstance[]> {
  const states = ACTIVE_STATES.map((s) => `state=${s}`).join("&");
  const body = await request(config, "GET", `/v2/instances?${states}&page_size=100`);
  const results = isRecord(body) && Array.isArray(body.results) ? body.results : [];
  return results.map(parseInstance).filter((i): i is GenymotionInstance => i !== null);
}

/** The active instance named `name`, or one the cloud renamed from it. */
export async function findInstanceByName(
  config: GenymotionConfig,
  name: string
): Promise<GenymotionInstance | null> {
  const active = await listActiveInstances(config);
  return active.find((i) => i.name === name || i.name.startsWith(`${name} `)) ?? null;
}

export async function stopInstance(config: GenymotionConfig, uuid: string): Promise<void> {
  await request(config, "POST", `/v1/instances/${encodeURIComponent(uuid)}/stop-disposable`, {
    body: {},
    allow404: true,
  });
}
