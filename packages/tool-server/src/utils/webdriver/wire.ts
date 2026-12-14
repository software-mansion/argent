import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";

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
    const user = decodeURIComponent(url.username);
    const key = decodeURIComponent(url.password);
    auth.Authorization = basicAuth(user, key);
    url.username = "";
    url.password = "";
  }
  return { url: url.toString().replace(/\/+$/, ""), headers: auth };
}

function basicAuth(user: string, key: string): string {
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
function networkReason(err: unknown): string {
  const cause = (err as Error).cause;
  if (cause instanceof Error) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

interface WireResponse {
  value?: unknown;
  sessionId?: string;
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
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${hub.url}${path}`, {
      method,
      headers: {
        ...hub.headers,
        ...(method === "POST" ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    const timedOut = timeout.aborted && !signal?.aborted;
    throw new FailureError(
      timedOut
        ? `The WebDriver hub at ${hostOf(hub)} did not answer ${method} ${path} within ${Math.round(timeoutMs / 1000)} s.`
        : `Cannot reach the WebDriver hub at ${hostOf(hub)}: ${networkReason(err)}`,
      {
        error_code: FAILURE_CODES.WEBDRIVER_HUB_UNREACHABLE,
        failure_stage: "webdriver_fetch",
        failure_area: "tool_server",
        error_kind: timedOut ? "timeout" : "network",
      },
      { cause: err as Error }
    );
  }
  const text = await response.text();
  let parsed: WireResponse | undefined;
  try {
    parsed = text ? (JSON.parse(text) as WireResponse) : {};
  } catch {
    parsed = undefined;
  }
  const value = parsed?.value as { error?: string; message?: string } | undefined;
  if (!response.ok || (value && typeof value === "object" && typeof value.error === "string")) {
    const wireError = typeof value?.error === "string" ? value.error : `http ${response.status}`;
    const detail =
      typeof value?.message === "string"
        ? firstLine(value.message)
        : text.slice(0, 200) || response.statusText;
    throw new WebDriverCommandError(
      response.status,
      wireError,
      `WebDriver ${method} ${path} failed (${wireError}): ${detail}`,
      wireError === "invalid session id"
        ? FAILURE_CODES.WEBDRIVER_SESSION_NOT_FOUND
        : FAILURE_CODES.WEBDRIVER_COMMAND_FAILED
    );
  }
  if (parsed === undefined) {
    throw new WebDriverCommandError(
      response.status,
      "invalid response",
      `WebDriver ${method} ${path} answered with a body that is not JSON: ${text.slice(0, 200)}`,
      FAILURE_CODES.WEBDRIVER_COMMAND_FAILED
    );
  }
  return parsed.value;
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
  timeoutMs: number,
  signal?: AbortSignal
): Promise<NewSessionResult> {
  const value = (await wireCommand(
    hub,
    "POST",
    "/session",
    { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } },
    timeoutMs,
    signal
  )) as { sessionId?: string; capabilities?: Capabilities } | undefined;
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
