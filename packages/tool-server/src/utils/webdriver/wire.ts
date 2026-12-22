import { FAILURE_CODES, FailureError, type FailureCode } from "@argent/registry";
import { sendWithoutFetch, type HttpResponse } from "./http-request";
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

/** UiAutomator2's answer to every command after its helper on the phone died, such as when the phone disconnected. */
const ANDROID_HELPER_DIED = "instrumentation process is not running";

/** The session takes no more commands: it timed out, crashed, or someone ended it. */
export function isSessionGone(err: unknown): boolean {
  if (!(err instanceof WebDriverCommandError)) return false;
  return err.wireError === "invalid session id" || err.message.includes(ANDROID_HELPER_DIED);
}

/**
 * Splits `https://user:key@hub/wd/hub` into a URL `fetch` accepts and a basic
 * auth header, the form most clouds document.
 */
export function hubFromUrl(rawUrl: string): WebDriverHub {
  const url = new URL(rawUrl);
  const headers: Record<string, string> = {};
  if (url.username || url.password) {
    const user = decodeOrRaw(url.username);
    const key = decodeOrRaw(url.password);
    headers.Authorization = basicAuth(user, key);
    url.username = "";
    url.password = "";
  }
  return { url: url.toString().replace(/\/+$/, ""), headers };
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

/**
 * fetch puts the useful part (`ECONNREFUSED 127.0.0.1:4723`) in `cause`, whose
 * message is empty when a host name has several addresses and all refuse.
 */
export function networkReason(err: unknown): string {
  const reason = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  if (!(reason instanceof Error)) return String(reason);
  return reason.message || (reason as NodeJS.ErrnoException).code || reason.name;
}

interface WireResponse {
  value?: unknown;
}

function unreachable(err: unknown, message: string, timedOut: boolean): FailureError {
  return new FailureError(
    message,
    {
      error_code: FAILURE_CODES.WEBDRIVER_HUB_UNREACHABLE,
      failure_stage: "webdriver_fetch",
      failure_area: "tool_server",
      error_kind: timedOut ? "timeout" : "network",
    },
    { cause: err as Error }
  );
}

/** Runs `request` for at most `timeoutMs`, then fails with `timeoutMessage`. */
async function reachHub(
  hub: WebDriverHub,
  request: (signal: AbortSignal) => Promise<HttpResponse>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<HttpResponse> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await request(signal);
  } catch (err) {
    const host = new URL(hub.url).host;
    const message = signal.aborted
      ? `The WebDriver hub at ${host} ${timeoutMessage}`
      : `Cannot reach the WebDriver hub at ${host}: ${networkReason(err)}. Check that it runs and that its URL is correct.`;
    throw unreachable(err, message, signal.aborted);
  }
}

function readResponse(method: string, path: string, raw: HttpResponse): unknown {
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
        ? shortened(value.message)
        : text.slice(0, 200) || "no details";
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

const JSON_BODY = { "Content-Type": "application/json; charset=utf-8" };

/**
 * Sends one W3C WebDriver command. `path` starts with `/`; the result is the
 * response's `value`.
 */
export async function wireCommand(
  hub: WebDriverHub,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body: unknown,
  timeoutMs: number
): Promise<unknown> {
  const isPost = method === "POST";
  const raw = await reachHub(
    hub,
    async (signal) => {
      const response = await fetch(`${hub.url}${path}`, {
        method,
        headers: { ...hub.headers, ...(isPost ? JSON_BODY : {}) },
        body: isPost ? JSON.stringify(body ?? {}) : undefined,
        signal,
      });
      return { status: response.status, text: await response.text() };
    },
    timeoutMs,
    `did not answer ${method} ${path} within ${Math.round(timeoutMs / 1000)} s.`
  );
  return readResponse(method, path, raw);
}

/** An adb command that Appium quotes. It holds the typed text in adb's encoding, which secret redaction does not match. */
const ADB_TYPED_TEXT = /\binput\W+text\b.*/;

/** On one line. Appium puts the cause last, after the command that failed. */
function shortened(message: string): string {
  const line = message.trim().replace(/\s+/g, " ").replace(ADB_TYPED_TEXT, "input text …");
  return line.length > 1000 ? `${line.slice(0, 300)} … ${line.slice(-700)}` : line;
}

/** A hub such as Sauce Labs answers 303 until the session is ready, and ends it when nobody follows. */
async function followRedirects(
  hub: WebDriverHub,
  first: HttpResponse,
  signal: AbortSignal
): Promise<HttpResponse> {
  let response = first;
  let url = new URL(`${hub.url}/session`);
  const { origin } = url;
  while (response.status === 303 && response.location) {
    url = new URL(response.location, url);
    response = await sendWithoutFetch(url.href, {
      method: "GET",
      headers: url.origin === origin ? hub.headers : {},
      body: [],
      signal,
    });
  }
  return response;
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
  const payload = Buffer.from(
    JSON.stringify({ capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } })
  );
  const raw = await reachHub(
    hub,
    async (signal) => {
      const response = await sendWithoutFetch(`${hub.url}/session`, {
        method: "POST",
        headers: { ...hub.headers, ...JSON_BODY, "Content-Length": String(payload.length) },
        body: [payload],
        signal,
      });
      return followRedirects(hub, response, signal);
    },
    timeoutMs,
    `did not start a session within ${Math.round(timeoutMs / 60_000)} min. A cloud queues new ` +
      "sessions while all its devices are busy: try again later."
  );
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
