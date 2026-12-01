/**
 * Where an invited user's Argent Cloud Android emulators come from: the
 * router's URL and a reusable dashboard API key, both read from the
 * tool-server's environment.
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
export function cloudAndroidConfig(
  env: NodeJS.ProcessEnv = process.env
): CloudAndroidConfig | null {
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
