import { createHash } from "node:crypto";
import { cloudAndroidConfig, type CloudAndroidConfig } from "./config";
import { login } from "./router";

/**
 * Whether this tool-server may show Argent Cloud Android emulators at all.
 *
 * Android on Argent Cloud is unreleased and invitation-only. The only signal
 * the router gives a client is the login answer for a key the dashboard
 * accepts for Android alone (`android_only: true`). The dashboard issues that
 * answer only while the key's organization holds an Android invitation, and
 * the router re-checks it on every later request of that token.
 *
 * Everything else fails closed. No configuration, a refused key, an outage, a
 * router that predates the flag and a key that is also valid for iOS runners
 * are all "not granted". A runner subscription does not prove an Android
 * invitation, and the router offers no read of the grant for such a key short
 * of an acquire, which would lease and bill an emulator. So until the router
 * reports the grant for those keys, their users see nothing.
 *
 * Not granted means no entry, no note and no change in any tool's answer. The
 * router still enforces the grant on every acquire; this only decides what
 * Argent shows.
 */

export type CloudAndroidAccess =
  { granted: true; config: CloudAndroidConfig; token: string } | { granted: false };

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
  try {
    const { token, androidOnly } = await login(config, { timeoutMs: LOGIN_TIMEOUT_MS });
    return androidOnly ? { granted: true, config, token } : { granted: false };
  } catch {
    return { granted: false };
  }
}

/**
 * The current answer, from the cache when it is under a minute old. With no
 * configuration it answers at once and makes no request.
 */
export async function cloudAndroidAccess(
  options: { fresh?: boolean; env?: NodeJS.ProcessEnv } = {}
): Promise<CloudAndroidAccess> {
  const config = cloudAndroidConfig(options.env);
  if (!config) return { granted: false };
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
