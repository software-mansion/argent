import { canonicalDeviceId } from "./debugger/device-alias";
import { externalNativeId } from "./external-devices";

/**
 * The request records of the native network layers, Android's in-app agent and
 * the one of iOS and Mac apps alike: one record per request, in the same shape
 * on every platform, so a reader handles one type.
 */

export type NativeRecordState = "pending" | "headers" | "complete" | "failed";

/** One hop before the final response: what was asked, and what came back. */
interface NativeRedirect {
  /** The URL that answered with the redirect. */
  url: string;
  method: string;
  status: number;
  statusText: string;
  /** The redirect response's headers. */
  headers: Record<string, string>;
  /** As this hop's request went on the wire, when the agent reported them. */
  requestHeaders?: Record<string, string>;
}

export interface NativeNetworkRecord {
  id: string;
  layer: "android-native" | "ios-native" | "macos-native";
  layerId: string;
  connection: number;
  rnRequestId?: number;
  state: NativeRecordState;
  request: {
    /** The URL the app requested. */
    url: string;
    method: string;
    /** As the app set them. */
    headers: Record<string, string>;
    /** As they went on the wire for the latest hop, when the agent reported them. */
    wireHeaders?: Record<string, string>;
    hasPostData?: boolean;
  };
  /** The hops before the final response, oldest first. */
  redirects?: NativeRedirect[];
  response?: {
    /** The final URL, after any redirects. */
    url: string;
    status: number;
    statusText: string;
    headers: Record<string, string>;
    mimeType: string;
    fromCache?: boolean;
  };
  timing: { startedAt: number; durationMs?: number };
  resourceType?: string;
  encodedDataLength?: number;
  errorText?: string;
}

export interface NativeNetworkBody {
  available: boolean;
  body: string;
  base64Encoded: boolean;
  truncated: boolean;
  /**
   * Set on a request body whose upload ended before the app's body stream
   * reached its end, for example as the app cancelled the task: `body` is
   * only what the app wrote by then, and `truncated` is set too.
   */
  incomplete?: boolean;
  reason?: string;
  /**
   * Set on a request body that came with the request itself and that the host
   * holds: the whole body's length in chars, of which `body` keeps the start.
   * The agent sends a body this way only when it is UTF-8 text, as this field
   * has no base64 flag; it gives any other body by Network.getRequestPostData.
   */
  inlineChars?: number;
}

/**
 * One device, whichever id names it: an `ext:` id and the native id behind
 * it, or a Metro logicalDeviceId and the id it was connected with, all key the
 * same capture.
 */
export function deviceKeyOf(deviceId: string): string {
  return externalNativeId(canonicalDeviceId(deviceId) ?? deviceId);
}

/** The number in a native id `<layer>-<run tag>-<n>`, which counts up across every app of the tool-server. */
export function recordNumber(id: string): number {
  return Number(id.slice(id.lastIndexOf("-") + 1));
}

/** Record memory is bounded by count and by size, whichever binds first. */
export const MAX_RECORDS = 2000;
export const RECORD_CHARS_BUDGET = 32 * 1024 * 1024;
/** One URL, header value or text field; longer ones keep their start. */
export const MAX_VALUE_CHARS = 64 * 1024;
const MAX_HEADERS = 256;
const MAX_HEADER_MAP_CHARS = 256 * 1024;
export const MAX_LAYER_ID_CHARS = 200;
/**
 * The most bodies that one app's store keeps from its reads, so that a later
 * read of a kept body does not ask the app again. Each layer has its own rule
 * for which ones it keeps.
 */
export const MAX_CACHED_BODIES = 64;

export const NOT_RECONNECTED =
  "the agent did not reconnect after its connection dropped, so this request's final events never arrived";
export const PROCESS_ENDED = "the app process ended before the request finished";
/** A body that was never read before the app process that made the request ended. */
export const PROCESS_GONE = "the app process that made the request is gone";

/** The most redirect hops one record keeps. */
const MAX_REDIRECTS = 32;

/** The URL and method of the latest hop of a request. */
export interface RedirectHop {
  url: string;
  method: string;
}

/**
 * Takes the hop that a `Network.requestWillBeSent` with `redirectResponse`
 * reports: the hop it answered goes into the record's `redirects`, at most
 * {@link MAX_REDIRECTS}, and the next hop's URL and method come back. The
 * record keeps the URL the app requested. `statusText` picks the hop's status
 * text from its status and the text the agent sent.
 */
export function appendRedirect(
  record: NativeNetworkRecord,
  previous: RedirectHop,
  p: Record<string, unknown>,
  statusText: (status: number, reported: string) => string,
  requestHeaders?: Record<string, string>
): RedirectHop {
  const response = asObject(p.redirectResponse);
  const next = asObject(p.request);
  const redirects = (record.redirects ??= []);
  if (redirects.length < MAX_REDIRECTS) {
    const status = typeof response.status === "number" ? response.status : 0;
    redirects.push({
      url: capString(asString(response.url)) || previous.url,
      method: previous.method,
      status,
      statusText: statusText(status, capString(asString(response.statusText))),
      headers: headerMap(response.headers),
      ...(requestHeaders ? { requestHeaders } : {}),
    });
  }
  return {
    url: capString(asString(next.url)) || previous.url,
    method: capString(asString(next.method), 100) || previous.method,
  };
}

export function isOpen(record: NativeNetworkRecord): boolean {
  return record.state === "pending" || record.state === "headers";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The Android emulator's address for the host's loopback; a real address anywhere else. */
const ANDROID_EMULATOR_HOST = "10.0.2.2";
/** `URL.port` is empty for the protocol's default port, even when the URL names it. */
const DEFAULT_PORTS: Record<string, number> = {
  "http:": 80,
  "ws:": 80,
  "https:": 443,
  "wss:": 443,
};

/**
 * Metro's own traffic on `metroPort`: the bundle, HMR, symbolication, the
 * inspector socket. Keyed on the caller's port. `androidEmulatorHost` also
 * counts 10.0.2.2 as the host, for Android callers only.
 */
export function isMetroTraffic(
  url: string,
  metroPort: number,
  { androidEmulatorHost = false }: { androidEmulatorHost?: boolean } = {}
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const port = parsed.port === "" ? DEFAULT_PORTS[parsed.protocol] : Number(parsed.port);
  const host = parsed.hostname;
  const isHost =
    LOOPBACK_HOSTS.has(host) || (androidEmulatorHost && host === ANDROID_EMULATOR_HOST);
  return isHost && port === metroPort;
}

/** Keeps the start of an absurdly long value and says how much was left out. */
export function capString(value: string, max = MAX_VALUE_CHARS): string {
  return value.length > max ? `${value.slice(0, max)}…[${value.length - max} more chars]` : value;
}

/**
 * A header map with every value capped, bounded in count and in total size.
 * The headers left out are counted in an entry that says so.
 */
export function headerMap(value: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  let kept = 0;
  let chars = 0;
  let left = 0;
  for (const [name, v] of Object.entries(asObject(value))) {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    const key = capString(name, 1024);
    const text = capString(String(v));
    if (kept >= MAX_HEADERS || chars + key.length + text.length > MAX_HEADER_MAP_CHARS) {
      left++;
      continue;
    }
    headers[key] = text;
    kept++;
    chars += key.length + text.length;
  }
  if (left > 0) headers["(not kept)"] = `${left} more headers`;
  return headers;
}

function mapChars(map: Record<string, string> | undefined): number {
  let chars = 0;
  for (const [name, value] of Object.entries(map ?? {})) chars += name.length + value.length;
  return chars;
}

/** What a record holds in strings, which is what its memory scales with. */
export function recordSize(record: NativeNetworkRecord): number {
  let chars =
    record.request.url.length +
    record.request.method.length +
    mapChars(record.request.headers) +
    mapChars(record.request.wireHeaders) +
    (record.errorText?.length ?? 0) +
    256;
  if (record.response) {
    chars +=
      record.response.url.length +
      record.response.statusText.length +
      record.response.mimeType.length +
      mapChars(record.response.headers);
  }
  for (const hop of record.redirects ?? []) {
    chars +=
      hop.url.length + hop.statusText.length + mapChars(hop.headers) + mapChars(hop.requestHeaders);
  }
  return chars;
}

/**
 * A body reply of an in-app agent: `{body | postData, base64Encoded, wasTruncated}`.
 * A request body reply of the iOS agent can also have `incomplete`.
 */
export function toBody(result: unknown, kind: "response" | "post"): NativeNetworkBody {
  const r = asObject(result);
  const text = kind === "response" ? r.body : r.postData;
  if (r.bodyAvailable === false || typeof text !== "string") {
    return unavailable(
      kind === "response"
        ? "the agent holds no body for this response"
        : "the agent holds no body for this request"
    );
  }
  const incomplete = kind === "post" && r.incomplete === true;
  return {
    available: true,
    body: text,
    base64Encoded: r.base64Encoded === true,
    truncated: r.wasTruncated === true || incomplete,
    ...(incomplete ? { incomplete } : {}),
  };
}

export function unavailable(reason: string): NativeNetworkBody {
  return { available: false, body: "", base64Encoded: false, truncated: false, reason };
}

export function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
