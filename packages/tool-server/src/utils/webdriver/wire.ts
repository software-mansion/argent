import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import type { WebDriverHubError } from "./provider";

export type Capabilities = Record<string, unknown>;

/** Where a session's commands go, and the headers each one carries (credentials). */
export interface WebDriverHub {
  /** The hub's base URL, path included (`/wd/hub` on most clouds), without a trailing slash. */
  url: string;
  headers: Record<string, string>;
}

/** An error the hub answered with, in the W3C `{ value: { error, message } }` shape. */
class WebDriverCommandError extends FailureError {
  readonly status: number;
  /** The W3C error code, such as `invalid session id` or `no such element`. */
  readonly wireError: string;

  constructor(status: number, wireError: string, message: string, code: FailureCode) {
    super(message, {
      error_code: code,
      failure_stage: "webdriver_command",
      failure_area: "tool_server",
      error_kind: status === 404 ? "not_found" : "unknown",
    });
    this.status = status;
    this.wireError = wireError;
  }
}

/** The hub's answer to a failed command, or null for any other error. */
export function hubError(err: unknown): WebDriverHubError | null {
  if (!(err instanceof WebDriverCommandError)) return null;
  return { status: err.status, error: err.wireError, message: err.message };
}

/** The hub refused the credentials (HTTP 401 or 403). */
export function isAuthRejected(err: unknown): boolean {
  return err instanceof WebDriverCommandError && (err.status === 401 || err.status === 403);
}

/** The hub no longer knows the session: it timed out, crashed, or someone ended it. */
export function isSessionGone(err: unknown): boolean {
  return (
    err instanceof WebDriverCommandError &&
    (err.wireError === "invalid session id" || err.wireError === "session not created")
  );
}

/**
 * Splits `https://user:key@hub/wd/hub` into a URL `fetch` accepts and a basic
 * auth header, the form most clouds document.
 */
export function hubFromUrl(rawUrl: string, headers: Record<string, string> = {}): WebDriverHub {
  const url = new URL(rawUrl);
  const auth = { ...headers };
  if (url.username || url.password) {
    const user = decodeOrRaw(url.username);
    const key = decodeOrRaw(url.password);
    auth.Authorization = basicAuth(user, key);
    url.username = "";
    url.password = "";
  }
  return { url: url.toString().replace(/\/+$/, ""), headers: auth };
}

/** A `%` that starts no escape is kept as typed. */
function decodeOrRaw(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function basicAuth(user: string, key: string): string {
  return `Basic ${Buffer.from(`${user}:${key}`).toString("base64")}`;
}

function hostOf(hub: WebDriverHub): string {
  try {
    return new URL(hub.url).host;
  } catch {
    return hub.url;
  }
}

/** fetch puts the useful part (`ECONNREFUSED 127.0.0.1:4723`) in `cause`. */
export function networkReason(err: unknown): string {
  const cause = (err as Error).cause;
  if (cause instanceof Error) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

interface WireResponse {
  value?: unknown;
  sessionId?: string;
}

interface RawResponse {
  status: number;
  statusText: string;
  text: string;
}

function unreachable(hub: WebDriverHub, err: unknown, timedOut: boolean, message?: string) {
  return new FailureError(
    message ?? `Cannot reach the WebDriver hub at ${hostOf(hub)}: ${networkReason(err)}`,
    {
      error_code: FAILURE_CODES.WEBDRIVER_HUB_UNREACHABLE,
      failure_stage: "webdriver_fetch",
      failure_area: "tool_server",
      error_kind: timedOut ? "timeout" : "network",
    },
    { cause: err as Error }
  );
}

async function fetchRaw(
  hub: WebDriverHub,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<RawResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(`${hub.url}${path}`, {
      method,
      headers: {
        ...hub.headers,
        ...(method === "POST" ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return {
      status: response.status,
      statusText: response.statusText,
      text: await response.text(),
    };
  } catch (err) {
    const timedOut = timeout.aborted && !signal?.aborted;
    throw unreachable(
      hub,
      err,
      timedOut,
      timedOut
        ? `The WebDriver hub at ${hostOf(hub)} did not answer ${method} ${path} within ${Math.round(timeoutMs / 1000)} s.`
        : undefined
    );
  }
}

class NewSessionTimeout extends Error {}

/**
 * POST without fetch: fetch gives up after 300 s without response headers, and
 * a cloud can queue a new session for longer while all its devices are busy.
 */
function postWithoutHeadersLimit(
  hub: WebDriverHub,
  path: string,
  body: unknown,
  timeoutMs: number
): Promise<RawResponse> {
  const url = new URL(`${hub.url}${path}`);
  const payload = JSON.stringify(body);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        method: "POST",
        headers: {
          ...hub.headers,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? "",
            text: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    const timer = setTimeout(() => req.destroy(new NewSessionTimeout()), timeoutMs);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(payload);
  });
}

function readResponse(method: string, path: string, raw: RawResponse): unknown {
  const { status, text } = raw;
  let parsed: WireResponse | undefined;
  try {
    parsed = text ? (JSON.parse(text) as WireResponse) : {};
  } catch {
    parsed = undefined;
  }
  const value = parsed?.value as { error?: string; message?: string } | undefined;
  const ok = status >= 200 && status < 300;
  if (!ok || (value && typeof value === "object" && typeof value.error === "string")) {
    const wireError = typeof value?.error === "string" ? value.error : `http ${status}`;
    const detail =
      typeof value?.message === "string"
        ? firstLine(value.message)
        : text.slice(0, 200) || raw.statusText;
    throw new WebDriverCommandError(
      status,
      wireError,
      `WebDriver ${method} ${path} failed (${wireError}): ${detail}`,
      wireError === "invalid session id"
        ? FAILURE_CODES.WEBDRIVER_SESSION_NOT_FOUND
        : FAILURE_CODES.WEBDRIVER_COMMAND_FAILED
    );
  }
  if (parsed === undefined) {
    throw new WebDriverCommandError(
      status,
      "invalid response",
      `WebDriver ${method} ${path} answered with a body that is not JSON: ${text.slice(0, 200)}`,
      FAILURE_CODES.WEBDRIVER_COMMAND_FAILED
    );
  }
  return parsed.value;
}

/**
 * Sends one W3C WebDriver command. `path` starts with `/`; the result is the
 * response's `value`.
 */
export async function wireCommand(
  hub: WebDriverHub,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<unknown> {
  return readResponse(method, path, await fetchRaw(hub, method, path, body, timeoutMs, signal));
}

function firstLine(message: string): string {
  const line = message.split("\n", 1)[0] ?? message;
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

export interface NewSessionResult {
  sessionId: string;
  capabilities: Capabilities;
}

export async function newSession(
  hub: WebDriverHub,
  capabilities: Capabilities,
  timeoutMs: number
): Promise<NewSessionResult> {
  const raw = await postWithoutHeadersLimit(
    hub,
    "/session",
    { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } },
    timeoutMs
  ).catch((err: unknown) => {
    if (!(err instanceof NewSessionTimeout)) throw unreachable(hub, err, false);
    throw unreachable(
      hub,
      err,
      true,
      `The WebDriver hub at ${hostOf(hub)} did not start a session within ` +
        `${Math.round(timeoutMs / 60_000)} min. A cloud queues new sessions while all its ` +
        "devices are busy: try again later."
    );
  });
  const value = readResponse("POST", "/session", raw) as
    { sessionId?: string; capabilities?: Capabilities } | undefined;
  if (!value?.sessionId) {
    throw new FailureError(
      "The WebDriver hub answered the new session request without a session id.",
      {
        error_code: FAILURE_CODES.WEBDRIVER_SESSION_START_FAILED,
        failure_stage: "webdriver_new_session",
        failure_area: "tool_server",
        error_kind: "unknown",
      }
    );
  }
  return { sessionId: value.sessionId, capabilities: value.capabilities ?? {} };
}
