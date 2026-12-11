import { createHash } from "node:crypto";
import { cloudAndroidConfig, type CloudAndroidConfig } from "./config";
import { sessionAllowsAndroid } from "./cli";
import { CloudRouterError, androidAccess, login } from "./router";

/**
 * Whether this tool-server may show Argent Cloud Android emulators at all.
 *
 * A shared CLI login uses the platforms reported by status. For legacy
 * pilot credentials, two answers from
 * the router confirm a grant:
 *
 * - `GET /leases` listing `android` in its `platforms`, read with the token a
 *   login with the key gives. The router checks the same tenant policy as for
 *   an acquire, so this is what confirms the grant for a key that is also
 *   valid for iOS runners. A runner subscription alone proves nothing.
 * - A login answering `android_only: true`, for a key the dashboard accepts
 *   for Android alone. The dashboard gives that answer only while the
 *   organization holds an Android invitation, and the router re-checks it on
 *   every later request of the token.
 *
 * Everything else fails closed: no configuration, a refused key, an outage, a
 * `GET /leases` that fails or has no `platforms`.
 * None of those shows anything or leases anything new.
 *
 * A refusal counts only with the router's own codes; an answer without them
 * (a gateway's `403`, a proxy's `401`) is unknown:
 *
 * - `keyRefused`: the login answered `401 authentication_failed` or
 *   `403 forbidden`. The key is gone, so a held lease is released.
 * - `denied` alone: `GET /leases` listed platforms without `android`. The
 *   router gives that answer when the organization's plan reads as absent,
 *   which a dashboard outage past the router's grace window also produces. So
 *   a held lease is kept until it idles out; only new leases stop.
 *
 * The router still enforces the grant on every acquire; this only decides what
 * Argent shows.
 */

export type CloudAndroidAccess =
  | { granted: true; config: CloudAndroidConfig }
  | { granted: false; denied: boolean; keyRefused: boolean };

const UNKNOWN: CloudAndroidAccess = { granted: false, denied: false, keyRefused: false };

/** How long one answer is reused, granted or not. */
const ACCESS_TTL_MS = 60_000;
/** The default bound on one check, login and `GET /leases` together. */
const ACCESS_BUDGET_MS = 8_000;
/** Answers kept, one per caller configuration. */
const MAX_CACHED = 32;

interface CachedAccess {
  at: number;
  access: CloudAndroidAccess;
  token?: string;
}

const cache = new Map<string, CachedAccess>();
const inFlight = new Map<string, Promise<CloudAndroidAccess>>();

/** Returns the cached bearer token from the last successful access check, if fresh. */
export function cachedCloudAndroidToken(config: CloudAndroidConfig): string | undefined {
  if ("session" in config) return undefined;
  const hit = cache.get(cloudAndroidConfigKey(config));
  if (!hit || Date.now() - hit.at >= ACCESS_TTL_MS) return undefined;
  return hit.token;
}

/** Identifies one caller configuration: the router and a digest of the key. */
export function cloudAndroidConfigKey(config: CloudAndroidConfig): string {
  if ("session" in config) return `session:${config.session}`;
  return `${config.baseUrl}\u0000${createHash("sha256").update(config.apiKey).digest("hex")}`;
}

async function check(
  config: CloudAndroidConfig,
  budgetMs: number
): Promise<{ access: CloudAndroidAccess; token?: string }> {
  if ("session" in config) {
    try {
      return {
        access: (await sessionAllowsAndroid(config, budgetMs))
          ? { granted: true, config }
          : { granted: false, denied: true, keyRefused: false },
      };
    } catch {
      return { access: UNKNOWN };
    }
  }
  const deadline = Date.now() + budgetMs;
  let token: string;
  let androidOnly: boolean;
  try {
    ({ token, androidOnly } = await login(config, { timeoutMs: budgetMs }));
  } catch (err) {
    const refused =
      err instanceof CloudRouterError &&
      ((err.status === 401 && err.code === "authentication_failed") ||
        (err.status === 403 && err.code === "forbidden"));
    return { access: refused ? { granted: false, denied: true, keyRefused: true } : UNKNOWN };
  }
  if (androidOnly) return { access: { granted: true, config }, token };
  const left = deadline - Date.now();
  if (left <= 0) return { access: UNKNOWN };
  const answer = await androidAccess(config, token, { timeoutMs: left });
  if (answer === "enabled") return { access: { granted: true, config }, token };
  return {
    access: answer === "denied" ? { granted: false, denied: true, keyRefused: false } : UNKNOWN,
  };
}

/**
 * The answer for `options.config`, else for the caller's configuration, from
 * the cache when it is under a minute old. With no configuration it answers
 * at once and makes no request. `budgetMs` bounds the whole check; one that
 * runs out is unknown.
 */
export async function cloudAndroidAccess(
  options: {
    fresh?: boolean;
    env?: NodeJS.ProcessEnv;
    config?: CloudAndroidConfig;
    budgetMs?: number;
    /**
     * How long to wait for the answer. The check itself still runs to its
     * budget and caches what it learns; a caller that stops waiting gets
     * "unknown", which is not cached.
     */
    waitMs?: number;
  } = {}
): Promise<CloudAndroidAccess> {
  const config = options.config ?? cloudAndroidConfig(options.env);
  if (!config) return UNKNOWN;
  const key = cloudAndroidConfigKey(config);
  const hit = cache.get(key);
  if (!options.fresh && hit && Date.now() - hit.at < ACCESS_TTL_MS) return hit.access;
  const running = inFlight.get(key);
  const wait = options.waitMs ?? options.budgetMs;
  if (running) return wait === undefined ? running : within(running, wait);
  const promise = check(config, options.budgetMs ?? ACCESS_BUDGET_MS).then(({ access, token }) => {
    // A user can log out or switch accounts without restarting Argent.
    if ("session" in config) return access;
    cache.delete(key);
    cache.set(key, { at: Date.now(), access, ...(token ? { token } : {}) });
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
    return access;
  });
  inFlight.set(key, promise);
  void promise.finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  return options.waitMs === undefined ? promise : within(promise, options.waitMs);
}

/** `check`'s answer, or unknown once `budgetMs` passed; the check runs on and still caches. */
async function within(
  check: Promise<CloudAndroidAccess>,
  budgetMs: number
): Promise<CloudAndroidAccess> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unknown = new Promise<CloudAndroidAccess>((resolve) => {
    timer = setTimeout(() => resolve(UNKNOWN), Math.max(0, budgetMs));
    timer.unref?.();
  });
  try {
    return await Promise.race([check, unknown]);
  } finally {
    clearTimeout(timer);
  }
}

let accessEpoch = 0;

/** Monotonic counter bumped whenever cached access answers are forgotten. */
export function cloudAndroidAccessEpoch(): number {
  return accessEpoch;
}

/** Drops the cached answer for `config`, or every answer without one. */
export function forgetCloudAndroidAccess(config?: CloudAndroidConfig): void {
  accessEpoch++;
  if (config) cache.delete(cloudAndroidConfigKey(config));
  else cache.clear();
}
