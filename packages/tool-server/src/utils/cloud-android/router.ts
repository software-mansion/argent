import * as http from "node:http";
import * as https from "node:https";
import type { Duplex } from "node:stream";
import type { CloudAndroidConfig } from "./config";

/**
 * The Argent Cloud router's Android routes, as the router at
 * `0.0.24-android-pilot.5` serves them:
 *
 * | Route | |
 * |---|---|
 * | `POST /auth/login` `{api_key, allow_android_only}` | a bearer token, `android_only: true` when the key is valid for Android alone |
 * | `GET  /android/access` | `{"enabled": true}` with the tenant's Android grant, `403` without it; read-only, newer than pilot.5 |
 * | `POST /android/acquire` `{adb_pubkey, wait_secs, queue_ticket}` | a wiped emulator authorized for that adb key |
 * | `POST /android/heartbeat` | keep the lease (header `x-android-lease-id`) |
 * | `POST /android/release` | end the lease |
 * | `GET  /android/adb` | HTTP/1.1 `Upgrade: radon-adb` to the emulator's adbd |
 *
 * Errors are `{error, code}` JSON. The router checks the Android grant on
 * every acquire, so this client never decides who may lease an emulator.
 */

const LEASE_HEADER = "x-android-lease-id";
const ADB_UPGRADE_PROTOCOL = "radon-adb";

/** The router caps one acquire request's wait at 20 s. */
const MAX_ACQUIRE_WAIT_SECS = 20;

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

interface ErrorBody {
  error?: unknown;
  code?: unknown;
  queue_ticket?: unknown;
  instance_limit?: unknown;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function routerError(status: number, body: unknown): CloudRouterError {
  const b = (body ?? {}) as ErrorBody;
  const message = typeof b.error === "string" && b.error ? b.error : `HTTP ${status}`;
  return new CloudRouterError(message, status, typeof b.code === "string" ? b.code : "");
}

async function post(
  config: CloudAndroidConfig,
  path: string,
  options: {
    token?: string;
    leaseId?: string;
    body?: unknown;
    timeoutMs?: number;
    /**
     * Ends the request until the router's answer arrives, and no later: from
     * its headers on, what the router did is decided, and the body says what.
     */
    signal?: AbortSignal;
  }
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.leaseId) headers[LEASE_HEADER] = options.leaseId;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const beforeAnswer = new AbortController();
  const caller = options.signal;
  const onAbort = () => beforeAnswer.abort(caller!.reason);
  if (caller?.aborted) onAbort();
  else caller?.addEventListener("abort", onAbort, { once: true });
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        beforeAnswer.signal,
      ]),
    });
  } finally {
    caller?.removeEventListener("abort", onAbort);
  }
  return { status: res.status, body: res.status === 204 ? null : await readJson(res) };
}

export interface CloudLogin {
  token: string;
  /** True only when the router said the key is valid for Android alone. */
  androidOnly: boolean;
}

/** Exchanges the API key for a bearer token, accepting a key valid for Android alone. */
export async function login(
  config: CloudAndroidConfig,
  options: { timeoutMs?: number } = {}
): Promise<CloudLogin> {
  const { status, body } = await post(config, "/auth/login", {
    body: { api_key: config.apiKey, allow_android_only: true },
    timeoutMs: options.timeoutMs,
  });
  if (status !== 200) throw routerError(status, body);
  const b = (body ?? {}) as { token?: unknown; android_only?: unknown };
  if (typeof b.token !== "string" || b.token === "") {
    throw new CloudRouterError("the router answered the login without a token", status, "");
  }
  return { token: b.token, androidOnly: b.android_only === true };
}

/** What `GET /android/access` says about the token's tenant. */
export type AccessAnswer = "enabled" | "denied" | "unknown";

/**
 * Reads the Android grant without leasing anything. Only a `200` whose body
 * has `enabled` exactly `true` is a grant and only a `403` is a refusal.
 * Anything else, a router that predates the route (`404`) included, says
 * nothing either way.
 */
export async function androidAccess(
  config: CloudAndroidConfig,
  token: string,
  options: { timeoutMs?: number } = {}
): Promise<AccessAnswer> {
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}/android/access`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch {
    return "unknown";
  }
  const body = (await readJson(res)) as { enabled?: unknown } | null;
  if (res.status === 200) return body?.enabled === true ? "enabled" : "unknown";
  // Only the router's own refusal: a gateway's 403 says nothing about the plan.
  const code = (body as { code?: unknown } | null)?.code;
  return res.status === 403 && code === "android_access_not_enabled" ? "denied" : "unknown";
}

export type AcquireAnswer =
  | { kind: "acquired"; leaseId: string; instanceId: string }
  | { kind: "waiting"; ticket: string | null; instanceLimit: number | null };

/**
 * One ask of the router's queue. `signal` ends the request itself, which is
 * what makes the router drop the ask: a client that is gone gets no lease.
 */
export async function acquire(
  config: CloudAndroidConfig,
  token: string,
  request: { adbPubkey: string; waitSecs: number; ticket: string | null },
  signal?: AbortSignal
): Promise<AcquireAnswer> {
  const waitSecs = Math.max(0, Math.min(MAX_ACQUIRE_WAIT_SECS, Math.floor(request.waitSecs)));
  const { status, body } = await post(config, "/android/acquire", {
    token,
    body: {
      adb_pubkey: request.adbPubkey,
      wait_secs: waitSecs,
      ...(request.ticket ? { queue_ticket: request.ticket } : {}),
    },
    // The router may also spend time wiping and assigning the emulator.
    timeoutMs: (waitSecs + 150) * 1000,
    signal,
  });
  if (status === 200) {
    const b = (body ?? {}) as { lease_id?: unknown; instance_id?: unknown };
    if (typeof b.lease_id !== "string" || typeof b.instance_id !== "string") {
      throw new CloudRouterError("the router answered the acquire without a lease", status, "");
    }
    return { kind: "acquired", leaseId: b.lease_id, instanceId: b.instance_id };
  }
  const b = (body ?? {}) as ErrorBody;
  if (
    (status === 503 || status === 429) &&
    (b.code === "no_available_instance" || b.code === "instance_limit_reached")
  ) {
    return {
      kind: "waiting",
      ticket: typeof b.queue_ticket === "string" ? b.queue_ticket : null,
      instanceLimit:
        b.code === "instance_limit_reached" && typeof b.instance_limit === "number"
          ? b.instance_limit
          : null,
    };
  }
  throw routerError(status, body);
}

export async function heartbeat(
  config: CloudAndroidConfig,
  token: string,
  leaseId: string
): Promise<void> {
  const { status, body } = await post(config, "/android/heartbeat", { token, leaseId });
  if (status !== 204 && status !== 200) throw routerError(status, body);
}

export async function release(
  config: CloudAndroidConfig,
  token: string,
  leaseId: string,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  const { status, body } = await post(config, "/android/release", {
    token,
    leaseId,
    timeoutMs: options.timeoutMs,
  });
  if (status !== 204 && status !== 200) throw routerError(status, body);
}

/**
 * One adb connection to the leased emulator: `GET /android/adb` upgraded to a
 * raw byte stream. Resolves once the router answered `101`; any other answer
 * rejects with the router's error.
 */
export function openAdbTunnel(
  config: CloudAndroidConfig,
  token: string,
  leaseId: string,
  options: { timeoutMs?: number } = {}
): Promise<Duplex> {
  const url = new URL(`${config.baseUrl}/android/adb`);
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      method: "GET",
      // One connection per tunnel: a pooled one the router already closed
      // after refusing an earlier upgrade would hang this request.
      agent: false,
      headers: {
        authorization: `Bearer ${token}`,
        [LEASE_HEADER]: leaseId,
        connection: "Upgrade",
        upgrade: ADB_UPGRADE_PROTOCOL,
      },
      timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
    });
    req.on("upgrade", (_res, socket, head) => {
      req.setTimeout(0);
      socket.setTimeout(0);
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        if (chunks.length < 16) chunks.push(chunk);
      });
      res.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          // Not the router's JSON; the status alone is reported.
        }
        reject(routerError(res.statusCode ?? 0, body));
      });
      res.on("error", reject);
    });
    req.on("timeout", () =>
      req.destroy(new Error("the router did not open the adb tunnel in time"))
    );
    req.on("error", reject);
    req.end();
  });
}
