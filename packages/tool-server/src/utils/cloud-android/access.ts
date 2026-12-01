import { createHash } from "node:crypto";
import { cloudAndroidConfig, type CloudAndroidConfig } from "./config";
import { CloudRouterError, androidAccess, login } from "./router";

/**
 * Whether this tool-server may show Argent Cloud Android emulators at all.
 *
 * Android on Argent Cloud is unreleased and invitation-only. Two answers from
 * the router confirm a grant:
 *
 * - `GET /android/access` answering `{"enabled": true}`, read with the token a
 *   login with the key gives. The router checks the same tenant policy as for
 *   an acquire, so this is what confirms the grant for a key that is also
 *   valid for iOS runners. A runner subscription alone proves nothing.
 * - A login answering `android_only: true`, for a key the dashboard accepts
 *   for Android alone. The dashboard gives that answer only while the
 *   organization holds an Android invitation, and the router re-checks it on
 *   every later request of the token. This is the only signal a router
 *   without `/android/access` (`0.0.24-android-pilot.5`) gives.
 *
 * Everything else fails closed: no configuration, a refused key, an outage, a
 * `/android/access` that is missing or answers anything but `enabled: true`.
 * `denied` is kept apart from `unknown` only so a held lease ends when the
 * grant is gone but survives a router that is briefly unreachable. Neither
 * shows anything.
 *
 * The router still enforces the grant on every acquire; this only decides what
 * Argent shows.
 */

export type CloudAndroidAccess =
  | { granted: true; config: CloudAndroidConfig; token: string }
  | { granted: false; denied: boolean };

/** How long one answer is reused, granted or not. */
const ACCESS_TTL_MS = 60_000;
const LOGIN_TIMEOUT_MS = 5_000;

interface CachedAccess {
  key: string;
  at: number;
  access: CloudAndroidAccess;
}

let cached: CachedAccess | null = null;
let inFlight: { key: string; promise: Promise<CloudAndroidAccess> } | null = null;

function cacheKey(config: CloudAndroidConfig): string {
  return `${config.baseUrl}\u0000${createHash("sha256").update(config.apiKey).digest("hex")}`;
}

async function check(config: CloudAndroidConfig): Promise<CloudAndroidAccess> {
  let token: string;
  let androidOnly: boolean;
  try {
    ({ token, androidOnly } = await login(config, { timeoutMs: LOGIN_TIMEOUT_MS }));
  } catch (err) {
    const refused = err instanceof CloudRouterError && (err.status === 401 || err.status === 403);
    return { granted: false, denied: refused };
  }
  if (androidOnly) return { granted: true, config, token };
  const answer = await androidAccess(config, token, { timeoutMs: LOGIN_TIMEOUT_MS });
  if (answer === "enabled") return { granted: true, config, token };
  return { granted: false, denied: answer === "denied" };
}

/**
 * The current answer, from the cache when it is under a minute old. With no
 * configuration it answers at once and makes no request.
 */
export async function cloudAndroidAccess(
  options: { fresh?: boolean; env?: NodeJS.ProcessEnv } = {}
): Promise<CloudAndroidAccess> {
  const config = cloudAndroidConfig(options.env);
  if (!config) return { granted: false, denied: false };
  const key = cacheKey(config);
  if (!options.fresh && cached?.key === key && Date.now() - cached.at < ACCESS_TTL_MS) {
    return cached.access;
  }
  if (inFlight?.key === key) return inFlight.promise;
  const promise = check(config).then((access) => {
    cached = { key, at: Date.now(), access };
    return access;
  });
  inFlight = { key, promise };
  try {
    return await promise;
  } finally {
    if (inFlight?.promise === promise) inFlight = null;
  }
}

/** Drops the cached answer, after the router refused its token. */
export function forgetCloudAndroidAccess(): void {
  cached = null;
}
