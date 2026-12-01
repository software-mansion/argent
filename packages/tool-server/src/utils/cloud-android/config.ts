import { AsyncLocalStorage } from "node:async_hooks";

const caller = new AsyncLocalStorage<CloudAndroidConfig | null>();
const owners = new Map<string, CloudAndroidConfig>();

/**
 * Where an invited user's Argent Cloud Android emulators come from: the
 * router's URL and a reusable dashboard API key, both read from the
 * calling client's environment.
 *
 * Android on Argent Cloud is invitation-only. Nothing here is advertised:
 * without both variables the integration does nothing, makes no request and
 * adds nothing to any tool's output. See `access.ts` for how a configured
 * key is checked before anything is shown.
 */

const CLOUD_URL_ENV = "ARGENT_CLOUD_URL";
const CLOUD_API_KEY_ENV = "ARGENT_CLOUD_API_KEY";

export interface CloudAndroidConfig {
  /** The router's origin and any path prefix, without a trailing slash. */
  baseUrl: string;
  apiKey: string;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The configured router, or `null` when either variable is missing or the URL
 * is unusable. Plain `http:` is accepted for a loopback router only, so the
 * API key never crosses a network unencrypted.
 */
export function cloudAndroidConfig(env?: NodeJS.ProcessEnv): CloudAndroidConfig | null {
  const scoped = caller.getStore();
  if (!env && scoped !== undefined) return scoped;
  env ??= process.env;
  const rawUrl = env[CLOUD_URL_ENV]?.trim();
  const apiKey = env[CLOUD_API_KEY_ENV]?.trim();
  if (!rawUrl || !apiKey) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    return null;
  }
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, apiKey };
}

/** Even a missing or invalid header installs an empty scope: the shared
 * server must never substitute the environment of the client that started it. */
export function withCloudAndroidCaller<T>(header: string | undefined, run: () => T): T {
  let config: CloudAndroidConfig | null = null;
  if (header) {
    try {
      const pair: unknown = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
      if (Array.isArray(pair) && pair.length === 2 && pair.every((s) => typeof s === "string")) {
        config = cloudAndroidConfig({ ARGENT_CLOUD_URL: pair[0], ARGENT_CLOUD_API_KEY: pair[1] });
      }
    } catch {
      /* A malformed credential never enables the provider. */
    }
  }
  return caller.run(config, run);
}

/** Runs `run` as the caller `config` names, for work that outlives the request that started it. */
export function withCloudAndroidConfig<T>(config: CloudAndroidConfig | null, run: () => T): T {
  return caller.run(config, run);
}

export function registerCloudAndroidSerial(serial: string, config: CloudAndroidConfig): void {
  owners.set(serial, config);
}

export function unregisterCloudAndroidSerial(serial: string): void {
  owners.delete(serial);
}

export function isForeignCloudAndroidSerial(serial: string): boolean {
  const owner = owners.get(serial);
  if (!owner) return false;
  const config = cloudAndroidConfig();
  return config?.baseUrl !== owner.baseUrl || config.apiKey !== owner.apiKey;
}
