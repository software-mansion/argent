import type { CloudAndroidCredential } from "@argent/configuration-core";
import { parseAndroidCatalog, type AndroidCatalog } from "./types";

/**
 * The Argent Cloud router routes Argent reads itself, to decide whether to
 * show Android emulators and which presets are available. Leasing goes through
 * the Argent Cloud client (`cli.ts`).
 *
 * | Route | |
 * |---|---|
 * | `POST /auth/login` `{api_key, allow_android_only}` | a bearer token, `android_only: true` when the key is valid for Android alone |
 * | `GET  /leases` | the login's leases, and `platforms`: what an acquire of this login would be served on |
 * | `GET  /android/configs` | the tenant's available Android presets and API levels |
 *
 * Errors are `{error, code}` JSON. The router checks the Android grant on
 * every acquire, so this client never decides who may lease an emulator.
 */

const REQUEST_TIMEOUT_MS = 10_000;

export class CloudRouterError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string
  ) {
    super(message);
    this.name = "CloudRouterError";
  }
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function routerError(status: number, body: unknown): CloudRouterError {
  const b = (body ?? {}) as { error?: unknown; code?: unknown };
  const message = typeof b.error === "string" && b.error ? b.error : `HTTP ${status}`;
  return new CloudRouterError(message, status, typeof b.code === "string" ? b.code : "");
}

export interface CloudLogin {
  token: string;
  /** True only when the router said the key is valid for Android alone. */
  androidOnly: boolean;
}

/** Exchanges the API key for a bearer token, accepting a key valid for Android alone. */
export async function login(
  config: CloudAndroidCredential,
  options: { timeoutMs?: number } = {}
): Promise<CloudLogin> {
  const res = await fetch(`${config.baseUrl}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: config.apiKey, allow_android_only: true }),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
  });
  const body = await readJson(res);
  if (res.status !== 200) throw routerError(res.status, body);
  const b = (body ?? {}) as { token?: unknown; android_only?: unknown };
  if (typeof b.token !== "string" || b.token === "") {
    throw new CloudRouterError("the router answered the login without a token", res.status, "");
  }
  return { token: b.token, androidOnly: b.android_only === true };
}

/** What `GET /leases` says about the token's Android grant. */
export type AccessAnswer = "enabled" | "denied" | "unknown";

/**
 * Reads the Android grant without leasing anything. Only a `200` whose
 * `platforms` lists `android` is a grant, and only one that lists other
 * platforms but not `android` is a refusal. Anything else, a router that
 * predates the field (no or empty `platforms`) included, says nothing either
 * way.
 */
export async function androidAccess(
  config: CloudAndroidCredential,
  token: string,
  options: { timeoutMs?: number } = {}
): Promise<AccessAnswer> {
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}/leases`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch {
    return "unknown";
  }
  if (res.status !== 200) return "unknown";
  const platforms = ((await readJson(res)) as { platforms?: unknown } | null)?.platforms;
  if (!Array.isArray(platforms) || platforms.length === 0) return "unknown";
  return platforms.includes("android") ? "enabled" : "denied";
}

/** Outcome of reading `GET /android/configs`. */
export type AndroidConfigsResult =
  | { status: "ok"; catalog: AndroidCatalog }
  | { status: "unsupported" }
  | { status: "unauthorized" }
  | { status: "unavailable" };

/**
 * Reads the tenant's Android emulator configuration catalog, distinguishing a
 * router that predates `/android/configs` (`404`/`405`/`501`, safe to cache as
 * unsupported) and an expired token (`401`, retryable after re-login) from a
 * transient network/server failure or timeout.
 */
export async function androidConfigs(
  config: CloudAndroidCredential,
  token: string,
  options: { timeoutMs?: number } = {}
): Promise<AndroidConfigsResult> {
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}/android/configs`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { status: "unavailable" };
  }
  if (res.status === 401) return { status: "unauthorized" };
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    return { status: "unsupported" };
  }
  if (res.status !== 200) return { status: "unavailable" };
  const catalog = parseAndroidCatalog(await readJson(res));
  return catalog ? { status: "ok", catalog } : { status: "unavailable" };
}
