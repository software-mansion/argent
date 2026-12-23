import express, { Request, Response } from "express";
import bytesUtil from "bytes";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeClientSecrets,
  decodeSecretSourceSummaries,
  isFlagEnabled,
  decodeClientFlags,
} from "@argent/configuration-core";
import { randomUUID, createHash } from "node:crypto";
import { ARCHIVE_FORMATS } from "@argent/archive";
import {
  FAILURE_CODES,
  CALLER_DEADLINE_HEADER,
  CLIENT_FLAGS_HEADER,
  CLIENT_SECRETS_HEADER,
  CLIENT_TELEMETRY_HEADER,
  CLIENT_SECRET_SOURCES_HEADER,
  type ClientSecrets,
  E2E_DIR_CLIENT_HEADER,
  LATE_STREAM_HEADER,
  LINKED_CALL_HEADER,
  REUSE_SETTLED_TREE_HEADER,
  SESSION_HEADER,
  ToolParamAliasError,
  callerDeadlineReason,
  canonicalToolArgs,
  describeParamIssues,
  getFailureSignal,
  withFormerParamSpecs,
  type FailureSignal,
  type FileInputSpec,
  type Registry,
  type ResolvedFileInput,
} from "@argent/registry";
import {
  AI_CLIENTS,
  type AiTelemetryProps,
  type Platform as TelemetryPlatform,
  type TelemetryDeviceKind,
} from "@argent/telemetry";
import { ToolNotFoundError } from "@argent/registry";
import { createIdleTimer, IDLE_CHECK_INTERVAL_MS } from "./utils/idle-timer";
import { DependencyMissingError, ensureDeps } from "./utils/check-deps";
import { findInCauseChain, formatErrorForAgent } from "./utils/format-error";
import { getUpdateState, isUpdateNoteSuppressed, suppressUpdateNote } from "./utils/update-checker";
import { isUpdatingAutomatically } from "./tools/system/update-argent";
import { buildUpdateNote } from "./update-utils";
import { buildScreenRecordingNote, getScreenRecordingsOf } from "./utils/screen-recording-reminder";
import { consumePendingSigningDetectionNote } from "./utils/ios-device/team-detect";
import { createPreviewRouter } from "./preview";
import { makeArtifactListRoute, makeArtifactRoute } from "./artifacts";
import { FileInputError, resolveFileInputs, type UploadEntry } from "./file-inputs";
import {
  assertSupported,
  InvalidToolInputError,
  isFlagOffered,
  isToolExposed,
  NotImplementedOnPlatformError,
  UnsupportedOperationError,
} from "./utils/capability";
import { isIosPhysicalDevice, resolveDevice } from "./utils/device-info";
import { isForeignCloudAndroidSerial } from "./utils/cloud-android/config";
import { cloudCallTargets, startCloudCall } from "./utils/cloud-android/activity";
import { endedCloudAndroidReason } from "./utils/cloud-android/leases";
import {
  enforceExternalDeviceGrant,
  externalProviderLabel,
  externalSupportHint,
  isExternalId,
} from "./utils/external-devices";
import { canonicalDeviceId, isLogicalKeyedDevice } from "./utils/debugger/device-alias";
import { isProfiling } from "./utils/profiling-devices";
import { attributeDeviceForTelemetry, type DeviceAttribution } from "./utils/telemetry-platform";
import { deriveInvalidParams } from "./utils/invalid-params";
import {
  CLAIM_DEVICE_TOOL_ID,
  DeviceInUseError,
  RELEASE_DEVICE_TOOL_ID,
  type EndCall,
  claimKey,
  claimTargets,
  deviceClaims,
  deviceInUseMessage,
  parseSession,
} from "./utils/device-claims";
import {
  DeviceNotConnectedError,
  asDeviceNotConnected,
  presenceTarget,
  whileDevicePresent,
} from "./utils/device-presence";
import type { Server as HttpServer } from "node:http";
import {
  CHROMIUM_CDP_NAMESPACE,
  chromiumCdpRef,
  type ChromiumCdpApi,
} from "./blueprints/chromium-cdp";
import {
  attachChromiumServerWebsocket,
  createChromiumServerRouter,
} from "./chromium-server/http-api";
import { resolveDevice as resolveDeviceForWs } from "./utils/device-info";
import { RESULT_NOTE_KEY } from "./tools/screenshot/dropped-geometry";
import { deviceUsage } from "./tools/simulator/device-services";
import { renderFlagGated } from "./utils/flag-gated-text";
import { directCallFailure } from "./utils/tool-result-verdict";
import { ARGENT_HOME_HEADER, argentHomeId, isLocalConnection } from "./utils/argent-home-id";
import { noteReceivedSecrets } from "./utils/received-secrets";
import {
  deviceIdForInvalidation,
  invalidateSettledTree,
  shouldInvalidateSettledTree,
} from "./utils/settled-tree-cache";

const AUTO_SUPPRESS_MS = 30 * 60 * 1000; // 30 minutes

// The caller's deadline clock starts before its request arrives, by the time
// it takes to connect and send the request head.
const CALLER_DEADLINE_SLACK_MS = 2_000;

// Under the 60 s a default nginx waits for each read from the tool-server,
// and the 300 s Node's fetch waits for each chunk of the reply.
const REPLY_KEEP_ALIVE_MS = 30_000;

const AUTH_TOKEN_ENV = "ARGENT_AUTH_TOKEN";
const BEARER_PREFIX = "Bearer ";
const ARTIFACTS_LIST_ENDPOINT_FLAG = "artifacts-list-endpoint";

const TOKEN_FILE_HINT =
  "tool-server-*.json in the Argent home of the server's machine (~/.argent unless ARGENT_HOME_DIR is set)";

// Constant-time comparison so a leaked token can't be recovered byte-by-byte
// via response-timing measurements.
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith(BEARER_PREFIX)) return null;
  return authHeader.slice(BEARER_PREFIX.length).trim() || null;
}

function findDependencyMissing(err: unknown): DependencyMissingError | null {
  return findErrorInCauseChain(err, DependencyMissingError);
}

function omitKeys(args: unknown, keys: readonly string[]): unknown {
  if (keys.length === 0 || args === null || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const copy = { ...(args as Record<string, unknown>) };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * Wire-safe failure classification, so a caller can tell a per-request rejection
 * (e.g. `error_kind: "validation"`) from an infra fault without parsing the
 * message.
 */
function errorSignalFields(err: unknown): { error_code?: string; error_kind?: string } {
  const signal = getFailureSignal(err);
  return signal ? { error_code: signal.error_code, error_kind: signal.error_kind } : {};
}

/**
 * Flatten a tool failure to the message the status-mapped JSON response would
 * have carried: in NDJSON mode the 200 is already on the wire, so the error must
 * travel in-band as the stream's terminal line.
 */
function streamErrorMessage(err: unknown): string {
  if (err instanceof ToolNotFoundError) return err.message;
  const depErr = findDependencyMissing(err);
  if (depErr) return depErr.message;
  const unsupportedErr = findErrorInCauseChain(err, UnsupportedOperationError);
  if (unsupportedErr) return unsupportedErr.message;
  const notImplementedErr = findErrorInCauseChain(err, NotImplementedOnPlatformError);
  if (notImplementedErr) return notImplementedErr.message;
  return formatErrorForAgent(err);
}

function mayBeDeviceFault(err: unknown): boolean {
  const notFromDevice = [
    DeviceInUseError,
    InvalidToolInputError,
    UnsupportedOperationError,
    NotImplementedOnPlatformError,
  ];
  const signal = getFailureSignal(err);
  return (
    !(err instanceof ToolNotFoundError) &&
    signal?.error_code !== FAILURE_CODES.TOOL_INPUT_INVALID &&
    signal?.error_kind !== "unsupported" &&
    !findDependencyMissing(err) &&
    notFromDevice.every((ctor) => !findErrorInCauseChain(err, ctor))
  );
}

function findErrorInCauseChain<T extends Error>(
  err: unknown,
  ctor: new (...args: never[]) => T
): T | null {
  return findInCauseChain(err, (e): e is T => e instanceof ctor) ?? null;
}

function extractDeviceArg(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record.udid === "string") return record.udid;
  if (typeof record.device_id === "string") return record.device_id;
  // `devices: string[]` is a third spelling, used only by
  // `stop-all-simulator-servers`' scoped teardown. A call can name several
  // devices of different platforms; the first is enough for the coarse
  // telemetry platform.
  if (Array.isArray(record.devices) && typeof record.devices[0] === "string") {
    return record.devices[0];
  }
  return null;
}

/**
 * The physical iPhone the call names as the device it acts on, if any. Reads
 * `device` and `device_map` as well as the three spellings above: `e2e-execute`
 * names its targets that way, and a session that only replays e2e tests on the
 * phone must still be handed the signing note.
 */
function targetedIosPhysicalDevice(data: unknown): string | null {
  const record = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const flowDevice = typeof record?.device === "string" ? record.device : null;
  const map = record?.device_map;
  // A multi-device e2e test names its devices in `device_map`.
  const mapped =
    map && typeof map === "object" && !Array.isArray(map)
      ? Object.values(map).filter((id): id is string => typeof id === "string" && id !== "")
      : [];
  const deviceArg = extractDeviceArg(data) ?? flowDevice;
  for (const id of deviceArg === null ? mapped : [deviceArg]) {
    const device = resolveDevice(id);
    if (isIosPhysicalDevice(device)) return device.id;
  }
  return null;
}

type InvocationMeta = {
  /** Coarse vendor label only — see {@link externalProviderLabel}. */
  device_provider?: string;
  platform?: TelemetryPlatform;
  device_kind?: TelemetryDeviceKind;
  /** The caller opted out of telemetry: the listener records nothing for the invocation. */
  telemetryOff?: true;
} & AiTelemetryProps;
// Coarse context only: the raw device id (UDID / serial) infers a platform and is
// never stored or forwarded; invalid_params carries schema-declared parameter
// NAMES only (see deriveInvalidParams), never values or user-typed keys.
type HttpFailureMeta = {
  /** The call named the tool by a former id; `toolId` is the current one. */
  alias_used?: boolean;
  device_provider?: string;
  platform?: TelemetryPlatform;
  device_kind?: TelemetryDeviceKind;
  invalid_params?: string[];
} & AiTelemetryProps;

function inferDeviceAttribution(deviceId: string | null): DeviceAttribution | null {
  if (!deviceId) return null;
  try {
    // Telemetry-only: rewrite a forwarded Metro logicalDeviceId back to the id
    // the caller connected with, so `tool:*` and `debugger:tool_outcome` report
    // the same platform for one invocation — the opaque hex handle would
    // otherwise shape-classify as android. Unaliased ids pass through unchanged.
    const canonical = canonicalDeviceId(deviceId) ?? deviceId;
    const attribution = attributeDeviceForTelemetry(canonical);
    // A session addressable only by its logicalDeviceId has no device id to
    // derive a kind from. The handle's shape already fails the hardware-serial
    // gate today, but Metro ids are opaque and their shape is not contractual.
    if (attribution.device_kind && isLogicalKeyedDevice(canonical)) {
      return { platform: attribution.platform };
    }
    return attribution;
  } catch {
    return null;
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parseCallerDeadlineMs(value: string | undefined): number | undefined {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

// The MCP server (a different process) forwards the coarse AI-client identity as
// a request header. Re-validated here against the same allowlist the sanitizer
// enforces, so a misbehaving client can't inject an arbitrary value into
// telemetry; the raw client name is never recorded.
function extractAiTelemetryMeta(req: Request): AiTelemetryProps {
  const meta: AiTelemetryProps = {};
  const client = firstHeader(req.headers["x-argent-ai-client"]);
  if (client && (AI_CLIENTS as readonly string[]).includes(client)) {
    meta.ai_client = client as AiTelemetryProps["ai_client"];
  }
  return meta;
}

function extractInvocationMeta(
  hasCapability: boolean,
  data: unknown,
  aiMeta: AiTelemetryProps
): InvocationMeta | null {
  const meta: InvocationMeta = { ...aiMeta };
  if (hasCapability && data && typeof data === "object") {
    const attribution = deviceAttributionFromArgs(data);
    if (attribution) Object.assign(meta, attribution);
  }
  const deviceArg = extractDeviceArg(data);
  const provider = deviceArg ? externalProviderLabel(deviceArg) : undefined;
  if (provider) meta.device_provider = provider;
  return Object.keys(meta).length > 0 ? meta : null;
}

/**
 * Telemetry platform and device kind from a tool call's device arg, else from
 * the boot target it names (`avdName`, `harmonyInstance`, `electronAppPath`,
 * `browser`, `vvdImage`, `macosAppPath`), or null when it carries neither. A
 * device id refines to `tvos` / `android-tv` once the runtime-kind cache is warm
 * (coarse `ios` / `android` until then); a boot target is always coarse and
 * carries no kind.
 * Exported for tests (http-platform-alias.test.ts).
 */
export function deviceAttributionFromArgs(data: unknown): DeviceAttribution | null {
  if (!data || typeof data !== "object") return null;
  const deviceArg = extractDeviceArg(data);
  if (deviceArg) return inferDeviceAttribution(deviceArg);
  // An `avdName`-only call (boot-device before the emulator exists) has no serial
  // to resolve a runtime kind from, so it stays coarse `android`; later `udid` /
  // `device_id` calls refine an Android TV AVD once the cache is warm.
  // An empty field names no target: boot-device skips it too (an empty `browser` fails its enum).
  const { avdName, harmonyInstance, electronAppPath, browser, vvdImage, macosAppPath } =
    data as Record<string, unknown>;
  const named = (v: unknown) => typeof v === "string" && v !== "";
  if (named(avdName)) return { platform: "android" };
  // HarmonyOS twin: an instance is named, not addressed.
  if (named(harmonyInstance)) return { platform: "harmony" };
  // Electron apps and browsers boot as Chromium devices.
  if (named(electronAppPath) || named(browser)) return { platform: "chromium" };
  if (named(vvdImage)) return { platform: "vega" };
  if (named(macosAppPath)) return { platform: "macos" };
  return null;
}

/** Platform half of {@link deviceAttributionFromArgs}. */
export function platformFromArgs(data: unknown): TelemetryPlatform | null {
  return deviceAttributionFromArgs(data)?.platform ?? null;
}

/**
 * Attribution for a sub-tool an orchestrator dispatches: the AI client is
 * inherited, but platform, device kind and provider label are re-derived from
 * the child's OWN device arg. Orchestrators like flow-execute carry no platform
 * (and a flow can span several devices), so the parent's trio is the fallback
 * only when the child names no device.
 */
function deriveChildInvocationMeta(parentMeta: InvocationMeta, childArgs: unknown): InvocationMeta {
  const childAttribution = deviceAttributionFromArgs(childArgs);
  if (!childAttribution) return parentMeta;
  const childDeviceArg = extractDeviceArg(childArgs);
  /**
   * Re-derived like the platform. A flow can dispatch across several devices,
   * so inheriting the parent's label would misattribute them.
   */
  const childProvider = childDeviceArg ? externalProviderLabel(childDeviceArg) : undefined;
  // The child named its own device, so its attribution replaces the parent's
  // wholesale: an `avdName`-only child must not report the parent's kind next
  // to its own platform, nor an `ext:` parent's label next to a native device.
  const { platform: _p, device_kind: _k, device_provider: _d, ...inherited } = parentMeta;
  return {
    ...inherited,
    ...(childProvider ? { device_provider: childProvider } : {}),
    ...childAttribution,
  };
}

interface HttpAppOptions {
  idleTimeoutMs?: number;
  onIdle?: () => void;
  onShutdown?: () => void;
  /**
   * Address the server is bound to (the launcher's `ARGENT_HOST`). Defaults to
   * loopback. A routable bind host (`argent server start --host <ip>`) is added to
   * the Host-header allow-list so legitimate remote clients aren't mistaken for
   * DNS-rebinding. A wildcard bind (0.0.0.0 / ::) disables the guard for
   * token-authenticated routes; /preview still needs a token or a local client
   * (see checkTokenExemptAccess), and the Chromium WebSocket always needs the token.
   */
  bindHost?: string;
  /** Max bytes accepted by a single `POST /upload` (tar-upload inputs). Defaults to 2 GiB. */
  maxUploadBytes?: number;
  /** Max total bytes of unconsumed uploads held on disk. Defaults to 8 GiB. */
  maxPendingUploadBytes?: number;
  /** Optional telemetry hook for per-invocation platform/device metadata. */
  recordInvocation?: (toolInvocationId: string, meta: InvocationMeta) => () => void;
  /** Optional telemetry hook for HTTP failures that happen before registry invocation. */
  recordFailure?: (
    toolId: string,
    meta: HttpFailureMeta,
    signal: FailureSignal,
    durationMs: number
  ) => void;
  /** How often a long-running call's reply sends a keep-alive while its tool runs. */
  replyKeepAliveMs?: number;
}

export interface HttpAppHandle {
  app: express.Application;
  /** Clears the idle timer. Call on server shutdown. */
  dispose: () => void;
  /** When a tool call last started or finished (ms since epoch). Unlike the
   * idle timeout, listing tools (the MCP health check) does not count. */
  getLastToolCallAt: () => number;
  /** Tool calls that have started and not yet finished. */
  getToolCallsInFlight: () => number;
  /** Attach the per-Chromium-device WebSocket upgrade handler to the live
   * http.Server, once it is bound. Split out of `createHttpApp` so construction
   * stays synchronous — the WS upgrade is the only part needing the Node server
   * instance rather than the Express app. */
  attachChromiumWebsockets: (server: HttpServer) => void;
}

// Loopback hostnames the browser is allowed to address us by. A public attacker
// page that briefly DNS-rebinds its own hostname to 127.0.0.1 still reaches us,
// and the Host header is the only signal separating that traffic from a
// legitimate same-origin request.
const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "::1"];

function isLoopbackHost(host: string): boolean {
  return host === "" || LOOPBACK_HOSTNAMES.includes(host);
}

// A wildcard bind is reachable via any of the machine's addresses, which we can't
// enumerate — so the Host guard can't be applied and is disabled for that case.
function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "::0";
}

function extractHostname(host: string): string {
  // IPv6 literals are bracketed: "[::1]:8080" → "::1"
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(1, end);
  }
  const colon = host.indexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}

// Hostname of an `Origin` request header ("http://127.0.0.1:5173" → "127.0.0.1").
// Opaque origins (the literal "null") and malformed values return null so they
// fail the allow-list check.
function hostnameFromOrigin(origin: string): string | null {
  const schemeEnd = origin.indexOf("://");
  if (schemeEnd === -1) return null;
  return extractHostname(origin.slice(schemeEnd + 3));
}

// Host + Origin check for a request that carries no token. The Host allow-list
// closes the DNS-rebinding bypass, and the Origin check (anti-CSWSH / CSRF)
// accepts only our own origin — a non-browser client sends no Origin.
export function isWebsocketUpgradeAllowed(
  headers: { host?: string; origin?: string },
  policy: { allowedHostnames: ReadonlySet<string> }
): boolean {
  return isHostAllowed(headers.host, policy.allowedHostnames) && isOriginAllowed(headers, policy);
}

function isHostAllowed(host: string | undefined, allowed: ReadonlySet<string>): boolean {
  return host !== undefined && allowed.has(extractHostname(host).toLowerCase());
}

// The page must come from the origin the request addresses: same host and
// port as the Host header (so another local server's page on a different port
// is refused, while an SSH tunnel on another local port still works), with a
// hostname on the allow-list (so a DNS-rebound Host can't vouch for itself).
function isOriginAllowed(
  headers: { host?: string; origin?: string },
  policy: { allowedHostnames: ReadonlySet<string> }
): boolean {
  const { origin, host } = headers;
  if (origin === undefined) return true;
  const originHost = hostnameFromOrigin(origin);
  if (originHost === null || !policy.allowedHostnames.has(originHost.toLowerCase())) return false;
  if (host === undefined) return false;
  try {
    const o = new URL(origin);
    if (o.protocol !== "http:" && o.protocol !== "https:") return false;
    return o.host === new URL(`${o.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

// A reverse proxy or tunnel (ngrok, cloudflared) connects from loopback, so a
// request it forwards looks local. These headers mark it as remote.
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip"];

export interface TokenExemptRequest {
  headers: { host?: string; origin?: string; authorization?: string } & Record<
    string,
    string | string[] | undefined
  >;
  socket: { remoteAddress?: string; localAddress?: string };
}

export type TokenExemptDenial = { status: 401 | 403; error: string };

/**
 * Gate for the routes a browser loads without a token: `/preview/*`. The
 * Chromium WebSocket applies it too, then requires the token. A cross-origin
 * browser request is always refused. Past that, a valid Bearer token is
 * enough; without one, the request must come from this machine (not through a
 * proxy) and address us by an allowed Host.
 * Returns null when the request may proceed.
 */
export function checkTokenExemptAccess(
  req: TokenExemptRequest,
  policy: { allowedHostnames: ReadonlySet<string>; expectedToken: string }
): TokenExemptDenial | null {
  const { headers } = req;
  if (!isOriginAllowed(headers, policy)) {
    return {
      status: 403,
      error:
        `Refusing cross-origin request from Origin "${headers.origin}". /preview and ` +
        `the Chromium WebSocket accept only pages served by this tool-server.`,
    };
  }
  const provided = extractBearerToken(headers.authorization);
  if (policy.expectedToken && provided && constantTimeEqual(provided, policy.expectedToken)) {
    return null;
  }

  // Without a token (or with auth off), the Host check still applies: a
  // WebSocket upgrade never passes the Express Host middleware.
  const forwarded = FORWARDING_HEADERS.some((h) => headers[h] !== undefined);
  if (!policy.expectedToken || (isLocalConnection(req.socket) && !forwarded)) {
    if (isHostAllowed(headers.host, policy.allowedHostnames)) return null;
    return {
      status: 403,
      error:
        `Refusing request with Host "${headers.host ?? ""}" without a token. Open the ` +
        `preview at http://127.0.0.1:<port>/preview/, or send ` +
        "`Authorization: Bearer <token>`.",
    };
  }
  const from = forwarded ? "through a proxy" : `from ${req.socket.remoteAddress ?? "the network"}`;
  return {
    status: 401,
    error:
      `This request came ${from}. Without a token, the tool-server serves /preview ` +
      `and its WebSocket only to clients on its own machine. Send ` +
      "`Authorization: Bearer <token>`, or reach the server through an SSH tunnel to " +
      `127.0.0.1. \`argent server start\` prints the token and saves it to ${TOKEN_FILE_HINT}.`,
  };
}

/**
 * Gate for the Chromium control WebSocket. It drives the browser like the
 * token-gated REST routes, and no browser page opens it (Lens streams only
 * simulator-server), so it needs the token whenever auth is on. The Origin and
 * Host checks of checkTokenExemptAccess still apply, since an upgrade never
 * passes the Express middleware. Returns null when the upgrade may proceed.
 */
export function checkChromiumWebsocketAccess(
  req: TokenExemptRequest,
  policy: { allowedHostnames: ReadonlySet<string>; expectedToken: string }
): TokenExemptDenial | null {
  const denial = checkTokenExemptAccess(req, policy);
  if (denial || !policy.expectedToken) return denial;
  const provided = extractBearerToken(req.headers.authorization);
  if (provided && constantTimeEqual(provided, policy.expectedToken)) return null;
  return {
    status: 401,
    error:
      "Missing or invalid Authorization header. The Chromium WebSocket requires " +
      `\`Authorization: Bearer <token>\` where <token> matches the value in ${TOKEN_FILE_HINT}.`,
  };
}

// A wildcard bind is reachable at every local interface address. They can
// change (DHCP, VPN), so they're listed per request; this machine's own browser
// may use any of them to reach the preview.
function interfaceAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) out.push(a.address.split("%")[0]!);
  }
  return out;
}

// This machine's own name, which a local browser may use under a wildcard bind
// (`http://<name>.local:<port>/preview/`). Lowercase, like the Host check.
function machineHostnames(): string[] {
  const name = hostname().toLowerCase();
  if (!name) return [];
  const bare = name.endsWith(".local") ? name.slice(0, -".local".length) : name;
  return [bare, `${bare}.local`];
}

// The tool call that consumes an upload arrives right after it, so the TTL only
// has to outlive that gap.
const UPLOAD_TTL_MS = 15 * 60 * 1000; // 15 minutes
// Bounds a single tar-upload so a bad client can't fill the host disk.
const MAX_UPLOAD_STREAM_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
// Bounds the total of unconsumed uploads, so many small ones can't do the same.
const MAX_PENDING_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB

/**
 * Pull a tool's per-call note off its result so it can ride the response
 * envelope. Mutates `data` so the reserved key never reaches the client, where
 * it would otherwise surface in `--json` output and in non-image results. The
 * key is stripped whatever its value; only a non-empty string becomes a note.
 */
function takeToolNote(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const bag = data as Record<string, unknown>;
  if (!(RESULT_NOTE_KEY in bag)) return undefined;
  const note = bag[RESULT_NOTE_KEY];
  delete bag[RESULT_NOTE_KEY];
  return typeof note === "string" && note.length > 0 ? note : undefined;
}

/**
 * Appends a note to the message of a failed call. Clients show only `error`
 * for a failure, so a note there rides the message rather than the envelope.
 */
function withNote(message: string, note: string | undefined): string {
  return note ? `${message}\n\n${note}` : message;
}

export function createHttpApp(registry: Registry, options?: HttpAppOptions): HttpAppHandle {
  const app = express();
  // Before the body is read: a caller's own timer, unlike fetch's, runs while it sends one.
  const arrivedAt = new WeakMap<Request, number>();
  app.use((req, _res, next) => {
    arrivedAt.set(req, performance.now());
    next();
  });
  // 48mb: file-input wrappers may inline base64 file content when the client is
  // remote. Bounds the whole encoded request; the decoded per-file ceiling is
  // enforced in file-inputs.ts.
  app.use(express.json({ limit: "48mb" }));

  const maxUploadBytes = options?.maxUploadBytes ?? MAX_UPLOAD_STREAM_BYTES;
  const maxPendingUploadBytes = options?.maxPendingUploadBytes ?? MAX_PENDING_UPLOAD_BYTES;

  // Consumed by the first tool call that references them; the TTL sweeper clears
  // orphans from aborted or failed calls.
  const uploads = new Map<string, UploadEntry & { expireAt: number; bytes: number }>();
  // Settled bytes plus bytes of streams still in flight, so the cap holds against
  // a burst of parallel uploads instead of only settled ones.
  let inFlightUploadBytes = 0;
  const pendingUploadBytes = (): number =>
    inFlightUploadBytes + [...uploads.values()].reduce((total, e) => total + e.bytes, 0);
  const uploadSweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of uploads) {
      if (entry.expireAt < now) {
        uploads.delete(id);
        rm(entry.tarPath, { force: true }).catch(() => {});
      }
    }
  }, 60_000);
  uploadSweeper.unref();

  const idleTimer = createIdleTimer(options?.idleTimeoutMs ?? 0, options?.onIdle, () =>
    deviceClaims.hasHeld()
  );
  let toolCallsInFlight = 0;
  // A connected MCP session lists tools every 30 s as a health check, which
  // keeps the idle timer warm. The automatic update waits for tool calls alone.
  let lastToolCallAt = Date.now();

  // A non-loopback bind host is added so its legitimate clients pass the guard;
  // a wildcard bind disables the guard.
  const bindHost = options?.bindHost ?? "127.0.0.1";
  const hostGuardDisabled = isWildcardHost(bindHost);
  const allowedHostnames = new Set<string>(LOOPBACK_HOSTNAMES);
  if (!isLoopbackHost(bindHost) && !isWildcardHost(bindHost)) {
    allowedHostnames.add(bindHost);
  }
  // The Host guard above can't cover a wildcard bind, but the token-exempt
  // routes still need an allow-list: under a wildcard it is this machine's own
  // addresses, so a local browser may use the LAN address the CLI prints.
  const tokenExemptHostnames = (): ReadonlySet<string> =>
    hostGuardDisabled
      ? new Set([...allowedHostnames, ...interfaceAddresses(), ...machineHostnames()])
      : allowedHostnames;

  // Closes the DNS-rebinding bypass, where a public origin's hostname briefly
  // resolves to 127.0.0.1 and the browser forwards that origin's cookies/CSRF
  // state to us. Runs before the auth gate so a rebound public origin doesn't even
  // reach the token check.
  app.use((req, res, next) => {
    if (hostGuardDisabled) {
      next();
      return;
    }
    const host = req.headers.host;
    if (!host) {
      res.status(400).json({ error: "Missing Host header" });
      return;
    }
    const hostname = extractHostname(host);
    if (!allowedHostnames.has(hostname)) {
      res.status(403).json({
        error:
          `Refusing request with Host "${host}". The tool-server accepts ` +
          `loopback hostnames (127.0.0.1, localhost, ::1)` +
          (isLoopbackHost(bindHost) ? "" : ` and its bind host (${bindHost})`) +
          ` to defend against DNS-rebinding. If you are reaching this from ` +
          `your own client, use one of those instead of a public hostname.`,
      });
      return;
    }
    next();
  });

  // Sent on a 401 too, so the EADDRINUSE probe, which has no token, can tell
  // whose peer holds the port.
  const homeId = argentHomeId();
  app.use((req, res, next) => {
    if (isLocalConnection(req.socket)) res.setHeader(ARGENT_HOME_HEADER, homeId);
    next();
  });

  // Snapshotted at startup; the launcher generates it and passes it in via env
  // (see ensureToolsServer). Empty or absent ⇒ auth disabled (`--no-auth`,
  // `bun run dev`), hence the one-shot stderr warning.
  const expectedToken = process.env[AUTH_TOKEN_ENV] ?? "";
  if (!expectedToken) {
    process.stderr.write(
      `[tool-server] WARNING: ${AUTH_TOKEN_ENV} is empty or not set; running with authentication disabled. ` +
        `Any local process can drive the tool-server. This is only safe for development.\n`
    );
  }

  // Runs after Host validation and before any handler. The /preview subtree is
  // the browser-loaded UI, with no token available client-side, so this gate
  // lets it through and the /preview mount below applies checkTokenExemptAccess
  // instead. The exemption is an exact `/preview` or `/preview/`-prefixed match
  // so a future route like `/preview-status` can't be silently un-gated; other
  // spellings (Express matches mounts case-insensitively) need the token here
  // and still pass the /preview gate.
  app.use((req, res, next) => {
    if (req.path === "/preview" || req.path.startsWith("/preview/")) {
      next();
      return;
    }
    if (!expectedToken) {
      next();
      return;
    }
    const provided = extractBearerToken(req.headers.authorization);
    if (!provided || !constantTimeEqual(provided, expectedToken)) {
      res.status(401).json({
        error:
          "Missing or invalid Authorization header. Tool-server requires " +
          `\`Authorization: Bearer <token>\` where <token> matches the value in ${TOKEN_FILE_HINT}.`,
      });
      return;
    }
    next();
  });

  // Preview UI plus its device/variant endpoints. Not registered as tools, so an
  // agent never sees this subtree.
  // The gate is mounted with the router so Express's own path matching decides
  // which requests it covers.
  app.use(
    "/preview",
    (req, res, next) => {
      const denial = checkTokenExemptAccess(req, {
        allowedHostnames: tokenExemptHostnames(),
        expectedToken,
      });
      if (denial) {
        res.status(denial.status).json({ error: denial.error });
        return;
      }
      next();
    },
    createPreviewRouter(registry)
  );

  // Streams tool-produced files (screenshots, profiler exports) so a remote client
  // can fetch them over TOOLS_URL instead of an unreachable host path.
  if (isFlagEnabled(ARTIFACTS_LIST_ENDPOINT_FLAG)) {
    app.get("/artifacts", makeArtifactListRoute(registry));
  }
  app.get("/artifacts/:id", makeArtifactRoute(registry));

  // Per-Chromium-device HTTP surface mirroring sim-server's API:
  // `/chromium-server/:id/api/*` plus `/stream.mjpeg` and `/viewport`. The first
  // request for a given id resolves the registry service (kicking off the CDP
  // connection); later ones reuse that warm session. Like /preview, not advertised
  // to agents — tools stay the canonical way to drive Chromium from an LLM, and
  // this is for non-agent consumers (preview UI, integration tests, dashboards).
  app.use("/chromium-server/:deviceId", async (req: Request, res: Response, next) => {
    idleTimer.touch();
    const deviceId = req.params.deviceId as string;
    const device = resolveDevice(deviceId);
    if (device.platform !== "chromium") {
      res.status(400).json({
        error: `Device id "${deviceId}" is not a Chromium device. Use list-devices to find one.`,
      });
      return;
    }
    let server: ChromiumCdpApi;
    try {
      const ref = chromiumCdpRef(device);
      server = await registry.resolveService<ChromiumCdpApi>(ref.urn, ref.options);
    } catch (err) {
      res.status(502).json({
        error: `Could not resolve Chromium CDP session for ${deviceId}: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    // Each ChromiumServer is stable for the lifetime of its registry entry, so
    // caching the router would only save a few allocations per request.
    const router = createChromiumServerRouter(server.server);
    router(req, res, next);
  });

  app.get("/registry/snapshot", (_req: Request, res: Response) => {
    const snapshot = registry.getSnapshot();
    const services: Record<string, { state: string; dependents: string[] }> = {};
    for (const [urn, data] of snapshot.services) {
      services[urn] = { state: data.state, dependents: [...data.dependents] };
    }
    res.json({
      services,
      namespaces: snapshot.namespaces,
      tools: snapshot.tools,
    });
  });

  // Not activity, so a program that polls it keeps no tool-server alive.
  app.get("/device-usage", (_req: Request, res: Response) => {
    const { services } = registry.getSnapshot();
    res.json({
      devices: deviceUsage(services, deviceClaims.heldUntilRelease(), deviceClaims.used()),
    });
  });

  // Not activity either, for the same reason.
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", version: getUpdateState().currentVersion });
  });

  // The client tars a file or dir and streams it here before the tool call.
  // express.json() ignores the body (a compressed tar), so we pipe it to disk.
  app.post("/upload", (req: Request, res: Response) => {
    idleTimer.touch();
    if (pendingUploadBytes() >= maxPendingUploadBytes) {
      res.status(507).json({
        error:
          `Pending uploads exceed the ${bytesUtil(maxPendingUploadBytes, { unitSeparator: " " })} ` +
          `storage limit; retry once earlier uploads are consumed.`,
      });
      return;
    }
    const id = randomUUID();
    const tarPath = join(tmpdir(), `argent-upload-${id}.tar.gz`);
    const ws = createWriteStream(tarPath);

    let received = 0;
    let released = false;
    // Drop this stream's in-flight contribution exactly once (on success it moves
    // into the Map), so the running total can't leak or double-count.
    const releaseInFlight = (): void => {
      if (released) return;
      released = true;
      inFlightUploadBytes -= received;
    };

    const abort = (status: number, message: string): void => {
      releaseInFlight();
      ws.destroy();
      rm(tarPath, { force: true }).catch(() => {});
      if (!res.headersSent) res.status(status).json({ error: message });
    };

    const digest = createHash("sha256");
    req.on("data", (chunk: Buffer) => {
      // The socket may keep flowing after ws.destroy(); re-counting would leak the
      // in-flight total upward and eventually 507 every upload.
      if (released) return;
      received += chunk.length;
      inFlightUploadBytes += chunk.length;
      digest.update(chunk);
      if (received > maxUploadBytes) {
        abort(
          413,
          `Upload exceeds the ${bytesUtil(maxUploadBytes, { unitSeparator: " " })} limit.`
        );
      } else if (pendingUploadBytes() > maxPendingUploadBytes) {
        abort(
          507,
          `Pending uploads exceed the ${bytesUtil(maxPendingUploadBytes, { unitSeparator: " " })} ` +
            `storage limit; retry once earlier uploads are consumed.`
        );
      }
    });
    req.pipe(ws);
    // pipe() leaves ws open if the client disconnects mid-upload.
    req.on("close", () => {
      if (req.readableEnded) return;
      releaseInFlight();
      ws.destroy();
      rm(tarPath, { force: true }).catch(() => {});
    });
    ws.on("finish", () => {
      releaseInFlight();
      if (res.headersSent) return;
      uploads.set(id, {
        tarPath,
        sha256: digest.digest("hex"),
        expireAt: Date.now() + UPLOAD_TTL_MS,
        bytes: received,
      });
      res.json({ uploadId: id });
    });
    ws.on("error", (err: Error) => abort(500, err.message));
  });

  app.get("/tools", (_req: Request, res: Response) => {
    idleTimer.touch();
    const snapshot = registry.getSnapshot();
    const tools = snapshot.tools
      .map((id) => registry.getTool(id))
      .filter((def): def is NonNullable<typeof def> => isToolExposed(def))
      .flatMap((def) => {
        const entry: {
          name: string;
          description: string;
          inputSchema: Record<string, unknown>;
          outputHint?: string;
          fileInputs?: FileInputSpec[];
          alwaysLoad?: boolean;
          searchHint?: string;
          longRunning?: boolean;
          hideFromMcp?: boolean;
          readOnly?: boolean;
          destructive: boolean;
          openWorld: boolean;
          aliasOf?: string;
        } = {
          name: def.id,
          description: renderFlagGated(def.description ?? "", isFlagOffered),
          inputSchema: renderFlagGated(
            def.inputSchema ?? { type: "object", properties: {} },
            isFlagOffered
          ),
          // Always sent, so the MCP adapter can tell `false` from a tool-server
          // that predates these fields.
          destructive: def.destructive === true,
          openWorld: def.openWorld === true,
        };
        if (def.outputHint) entry.outputHint = renderFlagGated(def.outputHint, isFlagOffered);
        if (def.fileInputs && def.fileInputs.length > 0) {
          entry.fileInputs = withFormerParamSpecs(def.id, def.fileInputs);
        }
        if (def.alwaysLoad) entry.alwaysLoad = true;
        if (def.searchHint) entry.searchHint = renderFlagGated(def.searchHint, isFlagOffered);
        if (def.longRunning) entry.longRunning = true;
        if (def.hideFromMcp) entry.hideFromMcp = true;
        if (def.readOnly) entry.readOnly = true;
        // A former id is listed too, so a client that calls by it finds the
        // tool's file inputs. Hidden from MCP, so agents see one name.
        const aliases = (def.aliases ?? []).map((alias) => ({
          ...entry,
          name: alias,
          hideFromMcp: true,
          aliasOf: def.id,
        }));
        return [entry, ...aliases];
      });
    // Formats `POST /upload` reads; a client sends zstd only when listed.
    res.json({ tools, uploadFormats: ARCHIVE_FORMATS });
  });

  app.post(
    "/tools/:name",
    (req, _res, next) => {
      idleTimer.touch();
      lastToolCallAt = Date.now();
      next();
    },
    async (req: Request, res: Response) => {
      const name = req.params.name as string;
      const requestStartedAt = performance.now();
      const aiMeta = extractAiTelemetryMeta(req);
      // A caller that opted out of telemetry has nothing recorded for its call,
      // its failures and sub-tool calls included. Other callers keep this
      // tool-server's own consent. Node joins a repeated header with ", ", and
      // an "off" anywhere in it counts.
      const telemetryOff = [req.headers[CLIENT_TELEMETRY_HEADER] ?? []]
        .flat()
        .flatMap((value) => value.split(","))
        .some((value) => value.trim().toLowerCase() === "off");
      // "close" fires once. A caller that hangs up during the awaits below
      // (file inputs, the device grant, the dependency preflight) is gone
      // before the listeners further down exist, so it is noted from here.
      let callerGone = false;
      res.once("close", () => {
        if (!res.writableFinished) callerGone = true;
      });

      const emitHttpFailure = (
        signal: FailureSignal,
        parsedDataForMeta: unknown = req.body,
        extraMeta?: Pick<HttpFailureMeta, "invalid_params">
      ): void => {
        if (!options?.recordFailure || telemetryOff) return;
        const failedDeviceArg = extractDeviceArg(parsedDataForMeta);
        const provider = failedDeviceArg ? externalProviderLabel(failedDeviceArg) : undefined;
        const attribution = inferDeviceAttribution(failedDeviceArg);
        const toolId = registry.getTool(name)?.id ?? name;
        options.recordFailure(
          toolId,
          {
            ...(toolId !== name ? { alias_used: true } : {}),
            ...(provider ? { device_provider: provider } : {}),
            ...attribution,
            ...(extraMeta?.invalid_params?.length
              ? { invalid_params: extraMeta.invalid_params }
              : {}),
            ...aiMeta,
          },
          signal,
          performance.now() - requestStartedAt
        );
      };

      const def = registry.getTool(name);
      if (!def) {
        emitHttpFailure({
          error_code: FAILURE_CODES.HTTP_TOOL_NOT_FOUND,
          failure_stage: "http_lookup_tool",
          failure_area: "http",
          error_kind: "not_found",
        });
        res.status(404).json({ error: `Tool "${name}" not found` });
        return;
      }
      // A tool hidden from /tools must not be invocable either — report it as not
      // found, re-checked per call so the gate needs no restart.
      if (!isToolExposed(def)) {
        res.status(404).json({ error: `Tool "${name}" not found` });
        return;
      }

      const session = parseSession(firstHeader(req.headers[SESSION_HEADER]));
      if (session === null) {
        res.status(400).json({
          error: `The ${SESSION_HEADER} header (ARGENT_SESSION for the CLI and the SDK) must be 1 to 128 printable ASCII characters without spaces.`,
        });
        return;
      }

      let clientSecrets: ClientSecrets | undefined;
      const clientSecretsHeader = firstHeader(req.headers[CLIENT_SECRETS_HEADER]);
      if (clientSecretsHeader !== undefined) {
        const sourcesHeader = firstHeader(req.headers[CLIENT_SECRET_SOURCES_HEADER]);
        let header = CLIENT_SECRETS_HEADER;
        try {
          const values = decodeClientSecrets(clientSecretsHeader);
          header = CLIENT_SECRET_SOURCES_HEADER;
          const sources =
            sourcesHeader === undefined ? undefined : decodeSecretSourceSummaries(sourcesHeader);
          // Every client since this header existed marks a call it sends over
          // a link, so an unmarked call with secrets came from a client on
          // this machine, which looked them up where the call started.
          clientSecrets = Object.assign(values, {
            exclusive: firstHeader(req.headers[LINKED_CALL_HEADER]) !== "1",
            ...(sources ? { sources } : {}),
          });
        } catch (err) {
          res.status(400).json({
            error: `The ${header} header ${err instanceof Error ? err.message : String(err)}.`,
          });
          return;
        }
        noteReceivedSecrets(clientSecrets);
      }

      let clientFlags: Record<string, boolean> | undefined;
      const clientFlagsHeader = firstHeader(req.headers[CLIENT_FLAGS_HEADER]);
      if (clientFlagsHeader !== undefined) {
        try {
          clientFlags = decodeClientFlags(clientFlagsHeader);
        } catch (err) {
          res.status(400).json({
            error: `The ${CLIENT_FLAGS_HEADER} header ${err instanceof Error ? err.message : String(err)}.`,
          });
          return;
        }
      }

      // File boundary: turn client file-input wrappers back into plain
      // server-readable paths BEFORE schema validation, so the tool's zod schema
      // only ever sees the string params it declares. 422 on a file reachable
      // neither in place nor via uploaded content.
      let body: unknown;
      try {
        body = canonicalToolArgs(def.id, req.body);
      } catch (err) {
        if (!(err instanceof ToolParamAliasError)) throw err;
        emitHttpFailure(
          {
            error_code: FAILURE_CODES.HTTP_ZOD_VALIDATION_FAILED,
            failure_stage: "http_param_alias",
            failure_area: "http",
            error_kind: "validation",
          },
          req.body
        );
        // `error` in the zod issue shape: older CLIs `JSON.parse` it (see below).
        const { issues } = err;
        res.status(400).json({ error: JSON.stringify(issues), message: err.message, issues });
        return;
      }

      let bodyArgs: any;
      let resolvedFileInputs: Record<string, ResolvedFileInput> | undefined;
      let derivedTargets: string[];
      try {
        const resolved = await resolveFileInputs(def, body, (id) => {
          const entry = uploads.get(id);
          if (entry) uploads.delete(id);
          return entry;
        });
        bodyArgs = resolved.args;
        resolvedFileInputs = resolved.fileInputs;
        derivedTargets = resolved.derivedTargets;
        // Materialized uploads are call-scoped: remove them once the response
        // settles, however it ends.
        if (callerGone) void resolved.cleanup();
        else res.once("close", () => void resolved.cleanup());
      } catch (err) {
        if (err instanceof FileInputError) {
          res.status(422).json({ error: err.message });
          return;
        }
        throw err;
      }

      let parsedData = bodyArgs;
      if (def.zodSchema) {
        const parseResult = def.zodSchema.safeParse(bodyArgs);
        if (!parseResult.success) {
          const declared = new Set(Object.keys(def.zodSchema.shape ?? {}));
          emitHttpFailure(
            {
              error_code: FAILURE_CODES.HTTP_ZOD_VALIDATION_FAILED,
              failure_stage: "http_zod_validation",
              failure_area: "http",
              error_kind: "validation",
            },
            req.body,
            { invalid_params: deriveInvalidParams(parseResult.error, declared) }
          );
          // `error` keeps the raw issue JSON. Every CLI released before
          // `issues` existed reads this field and `JSON.parse`s it; prose here
          // makes that parse throw, and the CLI then loses the flag
          // attribution, the help block, exit 2, and `--json`'s object.
          res.status(400).json({
            error: parseResult.error.message,
            message: describeParamIssues(parseResult.error, omitKeys(bodyArgs, derivedTargets)),
            issues: parseResult.error.issues,
          });
          return;
        }
        parsedData = parseResult.data;
      }

      // Capability gate fires BEFORE the global requires preflight: an android
      // serial calling an iOS-only tool should get a clean "unsupported on android"
      // error, not a misleading "xcrun missing". Cross-platform tools re-check
      // inside `dispatchByPlatform`, so non-HTTP callers are covered too.
      //
      // `extractDeviceArg` honours all three device spellings, so an Android serial
      // reaching an iOS-only device_id-tool is rejected here instead of falling
      // through to a deeper blueprint error (a generic 500). Only `udid` and
      // `device_id` reach this gate today — `stop-all-simulator-servers`, the one
      // tool spelling it `devices`, declares no capability.
      const deviceArg = extractDeviceArg(parsedData);
      const toolId = def.id ?? name;
      const cloudTargets = cloudCallTargets(parsedData);
      // Another tool-server's leased emulator (another credential's, or the
      // shared server asked about one) is not a device here.
      if (cloudTargets.some(isForeignCloudAndroidSerial)) {
        res.status(404).json({ error: "Device not found." });
        return;
      }
      // One of this server's own emulators that ended (another client's
      // `force`, the idle release): say why, not just that it is gone.
      const endedTarget = cloudTargets.find((id) => endedCloudAndroidReason(id) !== undefined);
      if (endedTarget) {
        res.status(404).json({
          error:
            `${endedTarget} was an Argent Cloud emulator of this tool server; it was released: ` +
            `${endedCloudAndroidReason(endedTarget)}. Call list-devices for the current one.`,
        });
        return;
      }
      if (def.capability && deviceArg) {
        try {
          const device = resolveDevice(deviceArg);
          assertSupported(def.id, def.capability, device);
        } catch (err) {
          if (err instanceof UnsupportedOperationError) {
            emitHttpFailure(
              {
                error_code: FAILURE_CODES.HTTP_CAPABILITY_UNSUPPORTED_OPERATION,
                failure_stage: "http_capability_gate",
                failure_area: "http",
                error_kind: "unsupported",
              },
              parsedData
            );
            res.status(400).json({ error: err.message });
            return;
          }
          // Anything else (today only a custom supports() refiner can throw one)
          // is an internal fault, not a client validation error: 500/unknown
          // rather than 400/validation.
          emitHttpFailure(
            {
              error_code: FAILURE_CODES.HTTP_DEVICE_RESOLUTION_FAILED,
              failure_stage: "http_capability_device_resolution",
              failure_area: "http",
              error_kind: "unknown",
            },
            parsedData
          );
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }

      // Revocation. Factories re-read the provider's declaration, but the
      // registry caches the resolved service, so a withdrawn or narrowed device
      // would keep working through a warm handle. Dropping the cached services
      // here makes the next resolve re-run the gates against the current grant.
      // Uncached (one small local file read, like the per-request feature-flag
      // read above) so a change bites on the next call. Not gated on the `ext:`
      // spelling, a provider's device is reachable by its raw udid or serial
      // too and that spelling caches its own service. Skipping the check there
      // let a narrowed or withdrawn grant keep being served from a warm handle.
      if (deviceArg) {
        let revocation: { reason?: string; stale: boolean };

        try {
          revocation = await enforceExternalDeviceGrant(registry, deviceArg);
        } catch (err) {
          /**
           * Fail closed. A handle that would not tear down is a handle that
           * can still serve the grant the provider just took back and the
           * next line would hand it the call. Refusing costs a retry, the
           * alternative spends the revocation.
           */
          emitHttpFailure(
            {
              error_code: FAILURE_CODES.EXTERNAL_DEVICE_REVOCATION_INCOMPLETE,
              failure_stage: "external_device_revocation",
              failure_area: "http",
              error_kind: "unknown",
            },
            parsedData
          );
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }

        if (revocation.stale) {
          process.stderr.write(
            `[device-providers] dropped cached services for ${deviceArg}: ${revocation.reason}\n`
          );
        }
      }

      // Host-binary preflight: `requires: ['xcrun' | 'adb', ...]` yields a 424 with
      // an install hint instead of a deep ENOENT from a child-process call. When
      // the requirement differs per branch, leave `def.requires` empty and let the
      // per-platform `PlatformImpl.requires` fire inside `dispatchByPlatform`,
      // after the device is classified.
      if (def.requires && def.requires.length > 0) {
        try {
          await ensureDeps(def.requires);
        } catch (err) {
          if (err instanceof DependencyMissingError) {
            emitHttpFailure(
              {
                error_code: FAILURE_CODES.HTTP_DEPENDENCY_PREFLIGHT_MISSING,
                failure_stage: "http_dependency_preflight",
                failure_area: "http",
                error_kind: "dependency_missing",
              },
              parsedData
            );
            res.status(424).json({ error: err.message, missing: err.missing });
            return;
          }
          throw err;
        }
      }

      // Nobody is left to read the result.
      if (callerGone) return;

      // Consuming the note when the caller already hung up would drop it before anyone reads it.
      const takeHandOverNote = (): string | undefined =>
        callerGone ? undefined : deviceClaims.handOverNote(def.id, claimTargets(parsedData));

      let endClaim: EndCall | undefined;
      const managesClaims = def.id === RELEASE_DEVICE_TOOL_ID || def.id === CLAIM_DEVICE_TOOL_ID;
      if (session && !managesClaims) {
        const claim = await deviceClaims.claim(
          session,
          claimTargets(parsedData),
          def.id,
          parsedData
        );
        if (!claim.ok) {
          emitHttpFailure(
            {
              error_code: FAILURE_CODES.DEVICE_IN_USE,
              failure_stage: "http_device_claim",
              failure_area: "http",
              error_kind: "validation",
            },
            parsedData
          );
          res.status(409).json({
            error: withNote(
              deviceInUseMessage(claim.device, session, claim.hold),
              takeHandOverNote()
            ),
            error_code: FAILURE_CODES.DEVICE_IN_USE,
            error_kind: "validation",
          });
          return;
        }
        endClaim = claim.done;
      } else if (!session && !managesClaims) {
        endClaim = await deviceClaims.callWithoutSession(
          claimTargets(parsedData),
          def.id,
          parsedData
        );
      }
      // Ends the claim if the setup below throws before the call's own `finally`
      // does; express then answers 500 and closes the response.
      let dispatched = false;
      res.once("close", () => {
        if (!dispatched) endClaim?.(false, undefined, false);
      });
      if (callerGone) {
        // Never dispatched, so the device was not used.
        endClaim?.(false, undefined, false);
        return;
      }

      const controller = new AbortController();
      const deadlineMs = parseCallerDeadlineMs(firstHeader(req.headers[CALLER_DEADLINE_HEADER]));
      // The declared deadline counts from the last line written, else from the
      // request's arrival: Node's fetch times out the wait for the head and
      // each gap in the body alike, and `writeHead` below sends nothing before
      // the first line.
      let lastSentAt = arrivedAt.get(req)!;
      res.on("close", () => {
        if (res.writableFinished) return;
        const atDeadline =
          deadlineMs !== undefined &&
          performance.now() - lastSentAt >= deadlineMs - CALLER_DEADLINE_SLACK_MS;
        controller.abort(atDeadline ? callerDeadlineReason() : undefined);
      });

      // A long-running tool (e.g. await_user_selection) can hold the request open
      // for many minutes. An in-flight invocation IS activity, so keep the idle
      // timer warm for its whole duration — otherwise auto-shutdown reaps the
      // server out from under the still-open request.
      const keepAlive =
        def.longRunning && options?.idleTimeoutMs && options.idleTimeoutMs > 0
          ? setInterval(() => idleTimer.touch(), Math.max(1_000, IDLE_CHECK_INTERVAL_MS / 2))
          : null;
      if (keepAlive) keepAlive.unref?.();

      const toolInvocationId = randomUUID();
      let releaseInvocationMeta: (() => void) | undefined;
      // A recorder bound to THIS request's attribution, handed to orchestrator
      // tools (run-sequence, flow-execute) so the sub-tools they dispatch directly
      // through the registry inherit the same ai_client / platform instead of being
      // recorded as anonymous.
      let recordChildInvocation:
        ((childInvocationId: string, childArgs?: unknown) => () => void) | undefined;
      const recordInvocation = options?.recordInvocation;
      if (recordInvocation) {
        const extracted = extractInvocationMeta(Boolean(def.capability), parsedData, aiMeta);
        const invocationMeta = telemetryOff
          ? { ...extracted, telemetryOff: true as const }
          : extracted;
        if (invocationMeta) {
          releaseInvocationMeta = recordInvocation(toolInvocationId, invocationMeta);
          recordChildInvocation = (childInvocationId, childArgs) =>
            recordInvocation(
              childInvocationId,
              deriveChildInvocationMeta(invocationMeta, childArgs)
            );
        }
      }

      // Progress streaming, opted into per request: a client that accepts NDJSON
      // gets each `ctx.emitProgress` event as its own line, then a terminal
      // `result` (or in-band `error`) line. The gates above still answer with
      // plain-JSON status codes — streaming is committed to only once they pass.
      const wantsStream = Boolean(req.headers.accept?.includes("application/x-ndjson"));
      let streaming = false;
      const startStream = (): void => {
        // Every line must reach the client as soon as it is written.
        // `no-transform` asks intermediaries not to compress the stream, and
        // `X-Accel-Buffering: no` makes nginx pass each chunk through instead
        // of holding it in its buffers.
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
        });
        streaming = true;
      };
      const writeLine = (payload: unknown): void => {
        res.write(`${JSON.stringify(payload)}\n`);
        lastSentAt = performance.now();
      };
      if (wantsStream) startStream();
      // A client that sends the late-stream header also reads a stream in
      // reply to a buffered call. Stream readers skip the empty lines.
      const sendKeepAlive = (): void => {
        if (!streaming) startStream();
        res.write("\n");
        lastSentAt = performance.now();
      };
      const keepsReplyAlive =
        def.longRunning === true &&
        (wantsStream || firstHeader(req.headers[LATE_STREAM_HEADER]) === "1");
      const replyKeepAlive = keepsReplyAlive
        ? setInterval(sendKeepAlive, options?.replyKeepAliveMs ?? REPLY_KEEP_ALIVE_MS)
        : undefined;
      res.once("close", () => clearInterval(replyKeepAlive));

      toolCallsInFlight++;
      const endCloudCall = startCloudCall(toolId, cloudTargets, parsedData);
      const invalidatesTree = shouldInvalidateSettledTree(toolId);
      const invalidationTarget = invalidatesTree ? deviceIdForInvalidation(parsedData) : undefined;
      if (invalidatesTree) invalidateSettledTree(invalidationTarget);
      let succeeded = false;
      let result: unknown;
      /** The call failed because its device is not connected, so it did not use it. */
      let deviceGone = false;
      const presenceDevice = presenceTarget(toolId, parsedData);
      dispatched = true;
      try {
        const invoke = () =>
          registry.invokeTool(name, parsedData, {
            signal: controller.signal,
            ...(resolvedFileInputs ? { fileInputs: resolvedFileInputs } : {}),
            // The argent client marks every call it sends over a link. A false
            // mark makes the recorder stricter for that caller and keeps its
            // recording in memory, sent back in client-file directives.
            ...(firstHeader(req.headers[LINKED_CALL_HEADER]) === "1" ? { linked: true } : {}),
            // A client released before the rename writes client files only under
            // `.argent/flows/`, so the recorder keeps its recordings there.
            ...(firstHeader(req.headers[E2E_DIR_CLIENT_HEADER]) === "1"
              ? {}
              : { legacyE2eDir: true }),
            ...(firstHeader(req.headers[REUSE_SETTLED_TREE_HEADER]) === "1"
              ? { reuseSettledTree: true }
              : {}),
            ...(clientSecrets ? { clientSecrets } : {}),
            ...(clientFlags ? { clientFlags } : {}),
            ...(telemetryOff ? { telemetryOff: true } : {}),
            ...(session ? { session } : {}),
            toolInvocationId,
            ...(recordChildInvocation ? { recordChildInvocation } : {}),
            ...(wantsStream
              ? { emitProgress: (event: unknown) => writeLine({ event: "progress", data: event }) }
              : {}),
          });
        const data = presenceDevice
          ? await whileDevicePresent(presenceDevice, controller, invoke)
          : await invoke();
        succeeded = true;
        result = data;
        // Gate on `updateInstallable`, not `updateAvailable`, and advertise the
        // version the resolver would install: both honour the release-age policy.
        const { updateInstallable, currentVersion, installableVersion } = getUpdateState();
        const shouldNotify =
          updateInstallable &&
          !isUpdatingAutomatically(installableVersion) &&
          !isUpdateNoteSuppressed();
        if (shouldNotify) {
          suppressUpdateNote(AUTO_SUPPRESS_MS);
        }
        const notes: string[] = shouldNotify
          ? [buildUpdateNote(currentVersion, installableVersion ?? "unknown")]
          : [];
        // Per-call and never suppressed, unlike the update note: an in-flight (or
        // ended-but-unretrieved) recording still owes a `screen-recording-stop`.
        const activeRecordings = getScreenRecordingsOf(session);
        if (activeRecordings.length > 0) {
          notes.push(buildScreenRecordingNote(activeRecordings, Date.now(), session));
        }
        // Staged once per phone and team when keychain team detection signs the
        // on-device runner (utils/ios-device/team-detect); drained here into the
        // first completed call that targets that phone, so the agent driving it
        // learns which team was picked and how to override, and a caller on
        // another phone or platform sharing this tool-server never does.
        const targetedPhone = targetedIosPhysicalDevice(parsedData);
        const signingNote = targetedPhone
          ? consumePendingSigningDetectionNote(targetedPhone)
          : null;
        if (signingNote) {
          notes.push(signingNote);
        }
        const handOverNote = takeHandOverNote();
        if (handOverNote) notes.push(handOverNote);
        // A tool can raise a per-call note by returning this reserved key. It
        // rides the envelope rather than the result body because clients render
        // image results as image blocks plus a "Saved:" line and drop every
        // other field — a note inside `data` would never be seen.
        const toolNote = takeToolNote(data);
        if (toolNote) notes.push(toolNote);
        const notePayload = notes.length > 0 ? { note: notes.join("\n\n") } : {};
        // For the MCP adapter: its post-action capture would load the app a
        // profiler is recording on this device. Read at completion.
        const profilingPayload =
          deviceArg && isProfiling(canonicalDeviceId(deviceArg) ?? deviceArg)
            ? { profiling: true }
            : {};
        // A failure the tool returned rather than threw, so a client that only
        // checks for an error (`argent run`'s exit status) still sees it.
        const failure = directCallFailure(name, data);
        const failurePayload = failure !== undefined ? { failure } : {};
        if (streaming) {
          writeLine({
            event: "result",
            data,
            ...notePayload,
            ...profilingPayload,
            ...failurePayload,
          });
          res.end();
        } else {
          res.json({ data, ...notePayload, ...profilingPayload, ...failurePayload });
        }
      } catch (caught: unknown) {
        const err = mayBeDeviceFault(caught)
          ? await asDeviceNotConnected(caught, presenceDevice, controller.signal)
          : caught;
        if (err instanceof DeviceNotConnectedError) {
          deviceGone = true;
          // What ran on a device that left is gone with it.
          deviceClaims.endCaptures([err.device]);
          if (session) deviceClaims.release(session, claimKey(err.device), { keepHeld: true });
        }
        /**
         * Attribution, applied once here rather than at ~30 throw sites. A
         * failure on a provider-supplied device names the provider and points
         * at ITS issue tracker, keeping those reports out of argent's queue.
         */
        const attribute = (message: string): string => {
          if (!deviceArg || !isExternalId(deviceArg)) return message;
          const hint = externalSupportHint(deviceArg);
          if (!hint) return message;
          /**
           * Not every thrown message ends in punctuation and appending to one
           * that doesn't runs the two sentences together.
           */
          const separator = /[.!?]$/.test(message.trimEnd()) ? " " : ". ";
          return `${message.trimEnd()}${separator}${hint}`;
        };
        // A failed call learns of a hand-over as a successful one does.
        const handOverNote = takeHandOverNote();
        const explain = (message: string): string => withNote(attribute(message), handOverNote);
        if (streaming) {
          writeLine({
            event: "error",
            error: explain(streamErrorMessage(err)),
            ...errorSignalFields(err),
          });
          res.end();
          return;
        }
        if (err instanceof ToolNotFoundError) {
          res.status(404).json({ error: explain(err.message), ...errorSignalFields(err) });
          return;
        }
        // Walk the cause chain so a ToolExecutionError wrapping a
        // DependencyMissingError still maps to 424 instead of a generic 500. Tools
        // that ensureDep() inside execute() bypass the global preflight; this is
        // their fall-back surface.
        const depErr = findDependencyMissing(err);
        if (depErr) {
          res.status(424).json({
            error: explain(depErr.message),
            missing: depErr.missing,
            ...errorSignalFields(err),
          });
          return;
        }
        // Unwrap the cause chain: thrown inside execute() / a service factory, these
        // arrive wrapped in ToolExecutionError, so a top-level instanceof would miss
        // them and fall through to a 500.
        const unsupportedErr = findErrorInCauseChain(err, UnsupportedOperationError);
        if (unsupportedErr) {
          res
            .status(400)
            .json({ error: explain(unsupportedErr.message), ...errorSignalFields(err) });
          return;
        }
        if (err instanceof DeviceNotConnectedError) {
          res.status(409).json({ error: err.message, ...errorSignalFields(err) });
          return;
        }
        const deviceInUseErr = findErrorInCauseChain(err, DeviceInUseError);
        if (deviceInUseErr) {
          res
            .status(409)
            .json({ error: explain(deviceInUseErr.message), ...errorSignalFields(err) });
          return;
        }
        // A tool rejecting its arguments is a client input error, not an internal
        // fault — 400, matching the zod-validation path, instead of a misleading 500.
        //
        // Ordering invariant: this runs AFTER `findDependencyMissing`, which walks
        // the entire cause chain. Unambiguous only because `InvalidToolInputError`
        // is always thrown as a leaf — nesting a `DependencyMissingError` under one
        // would map the response to 424 first. Keep it causeless, or reorder these
        // two checks. That precedence is pinned by the dual-class-chain case in
        // http-dep-gate.test.ts.
        const invalidInputErr = findErrorInCauseChain(err, InvalidToolInputError);
        if (invalidInputErr) {
          res
            .status(400)
            .json({ error: explain(invalidInputErr.message), ...errorSignalFields(err) });
          return;
        }
        if (getFailureSignal(err)?.error_code === FAILURE_CODES.TOOL_INPUT_INVALID) {
          res.status(400).json({
            error: withNote(formatErrorForAgent(err), handOverNote),
            ...errorSignalFields(err),
          });
          return;
        }
        const notImplementedErr = findErrorInCauseChain(err, NotImplementedOnPlatformError);
        if (notImplementedErr) {
          res.status(501).json({
            error: explain(notImplementedErr.message),
            toolId: notImplementedErr.toolId,
            platform: notImplementedErr.platform,
            hint: notImplementedErr.hint,
            ...errorSignalFields(err),
          });
          return;
        }
        res
          .status(500)
          .json({ error: explain(formatErrorForAgent(err)), ...errorSignalFields(err) });
      } finally {
        if (invalidatesTree) invalidateSettledTree(invalidationTarget);
        toolCallsInFlight--;
        endCloudCall();
        lastToolCallAt = Date.now();
        idleTimer.touch();
        if (keepAlive) clearInterval(keepAlive);
        clearInterval(replyKeepAlive);
        releaseInvocationMeta?.();
        // Claiming or releasing a device does not use it, nor does a call on one that is not connected.
        endClaim?.(succeeded, result, !managesClaims && !deviceGone);
      }
    }
  );

  if (options?.onShutdown) {
    const onShutdown = options.onShutdown;
    app.post("/shutdown", (_req: Request, res: Response) => {
      res.json({ ok: true });
      onShutdown();
    });
  }

  return {
    app,
    dispose: () => {
      idleTimer.dispose();
      clearInterval(uploadSweeper);
      for (const entry of uploads.values()) rm(entry.tarPath, { force: true }).catch(() => {});
      uploads.clear();
    },
    getLastToolCallAt: () => lastToolCallAt,
    getToolCallsInFlight: () => toolCallsInFlight,
    attachChromiumWebsockets: (httpServer: HttpServer) => {
      attachChromiumServerWebsocket(
        httpServer,
        "/chromium-server/",
        (req) => {
          // URL shape: /chromium-server/<deviceId>/ws
          const match = (req.url ?? "").match(/^\/chromium-server\/([^/]+)\/ws(?:[?#]|$)/);
          if (!match) return null;
          const deviceId = decodeURIComponent(match[1]!);
          const device = resolveDeviceForWs(deviceId);
          if (device.platform !== "chromium") return null;
          // The CDP session must already be resolved (the per-device REST routes do
          // that lazily on first hit). If none is open, refuse the upgrade rather
          // than trigger a slow CDP connect inside the upgrade handler, which would
          // block the TCP socket.
          const urn = `${CHROMIUM_CDP_NAMESPACE}:${deviceId}`;
          const snapshot = registry.getSnapshot();
          if (!snapshot.services.has(urn)) return null;
          const node = (
            registry as unknown as {
              services: Map<string, { instance: { api: ChromiumCdpApi } | null }>;
            }
          ).services.get(urn);
          const api = node?.instance?.api;
          if (!api) return null;
          return api.server;
        },
        (req) =>
          checkChromiumWebsocketAccess(req, {
            allowedHostnames: tokenExemptHostnames(),
            expectedToken,
          })
      );
    },
  };
}
