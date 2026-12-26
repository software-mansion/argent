import { readFile } from "node:fs/promises";
import { maxHeaderSize } from "node:http";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

import {
  callerFlagValues,
  encodeClientFlags,
  encodeClientSecrets,
  encodeSecretSourceSummaries,
  isFeatureEnabled,
  lookupPlaceholderSecret,
  placeholderNames,
  secretSources,
  secretsFileSource,
  summarizeSecretSources,
  getConsentState,
  type SecretSource,
  type SecretSourceSummary,
} from "@argent/configuration-core";
import {
  CALLER_DEADLINE_HEADER,
  CLIENT_FLAGS_HEADER,
  CLIENT_SECRETS_HEADER,
  CLIENT_SECRET_SOURCES_HEADER,
  CLIENT_TELEMETRY_HEADER,
  E2E_DIR_CLIENT_HEADER,
  E2E_DIRS,
  LATE_STREAM_HEADER,
  LEGACY_E2E_DIRS,
  LINKED_CALL_HEADER,
  SESSION_HEADER,
  ToolParamAliasError,
  isValidSession,
  canonicalToolArgs,
  canonicalToolId,
  describeParamIssues,
  flowYamlSource,
  toolParamAliases,
} from "@argent/registry";
import {
  assertPrivateArgentHome,
  ensureToolsServer,
  linkedCloudCredentialNotice,
  type ToolsServerHandle,
  type ToolsServerPaths,
} from "./launcher.js";
import { getResolvedToolsUrl } from "./link-config.js";
import {
  callerPath,
  prepareFileInputs,
  applyClientFileDirectives,
  FILE_INPUT_MARKER,
  type FileInputSpec,
  type FileInputWire,
  type PrepareFileInputsOptions,
} from "./file-inputs.js";
import {
  collectFlowMembers,
  collectStepMembers,
  e2eShadowWarningFor,
  filesLogEnabled,
  formerParamsForOlderServer,
  nameToE2ePathForOlderServer,
  stepForOlderServer,
} from "./flow-files.js";
import { ToolInvocationError } from "./errors.js";
import { signalDeadline } from "./auto-capture.js";

export interface ToolMeta {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputHint?: string;
  /** Args that name files on the CALLER's machine — see file-inputs.ts. */
  fileInputs?: FileInputSpec[];
  alwaysLoad?: boolean;
  searchHint?: string;
  longRunning?: boolean;
  /** Listed for programmatic callers only; the MCP adapter skips it. */
  hideFromMcp?: boolean;
  readOnly?: boolean;
  /** Sent by tool-servers that declare the MCP `destructiveHint`, for every tool. */
  destructive?: boolean;
  /** Sent by tool-servers that declare the MCP `openWorldHint`, for every tool. */
  openWorld?: boolean;
  /** Set on a former id of a tool: the tool's current id. */
  aliasOf?: string;
}

export interface ToolInvocationResult {
  data: unknown;
  note?: string;
  /** Set when a profiler was recording on the call's device as the call completed. */
  profiling?: boolean;
  /** The `outputHint` of the tool's listing entry, when it has one. */
  outputHint?: string;
  /**
   * Reason for a failure reported with the result, such as a failed e2e test,
   * an `await-ui-element` or `await-network-request` with `success: false`,
   * or a baseline the client could not write.
   */
  failure?: string;
}

export interface CallToolOptions {
  /**
   * Receive live progress events while the tool runs, by asking the server for
   * an NDJSON stream. A server that answers with plain JSON fires no events.
   */
  onProgress?: (event: unknown) => void;
  /**
   * Stop waiting for the call. Every request rejects with the signal's reason,
   * as `fetch` does, never with a ToolInvocationError.
   */
  signal?: AbortSignal;
  /** Extra per-call request headers (merged ahead of Argent's protocol headers). */
  headers?: Record<string, string>;
}

export interface ToolsClient {
  fetchTools(opts?: { signal?: AbortSignal }): Promise<ToolMeta[]>;
  fetchTool(name: string, opts?: { signal?: AbortSignal }): Promise<ToolMeta | null>;
  callTool(name: string, args: unknown, opts?: CallToolOptions): Promise<ToolInvocationResult>;
  /** Returns the tool-server base URL + auth token, spawning if needed. */
  baseUrl(): Promise<ToolsServerHandle>;
}

export interface CreateToolsClientOptions {
  /** Locations of bundled artifacts. Required unless a tool-server URL is configured. */
  paths?: ToolsServerPaths;
  /**
   * Override the resolution of the tool-server: its URL and token, and
   * `remote`, which says whether file inputs travel with a call (inlined
   * content and uploads). The MCP adapter freezes routing at startup and
   * updates the handle after a local respawn. When set, the client never reads
   * the link config and never spawns.
   */
  baseUrl?: () => Promise<ToolsServerHandle & { remote: boolean }>;
  /**
   * Override the fetch used for GET /tools and POST /tools/:name, so a caller
   * can wrap retries and a per-attempt timeout around each request.
   * `meta.longRunning` is the tool's flag from the listing (false for GET
   * /tools), so the caller can disable its timeout. `meta.carriesUpload` is true
   * when the body names an upload: the tool-server consumes an upload on the
   * first request that reaches it, so the caller must not time out or resend
   * that request. `init.signal` is the call's `signal`, which the request must
   * still follow. POST /upload keeps the global fetch.
   */
  fetchImpl?: (
    url: string,
    init: RequestInit,
    meta: { longRunning: boolean; carriesUpload: boolean }
  ) => Promise<Response>;
  /**
   * Receives each diagnostic line of the client, without a trailing newline:
   * the `[e2e-files]` lines that `ARGENT_E2E_FILES_LOG=1` turns on, and each
   * snapshot baseline a run returned that could not be written here.
   * Defaults to writing the line to stderr; `argent flow run --json` turns it
   * into a JSON record, since its stderr carries one JSON object per line.
   */
  onDiagnostic?: (message: string) => void;
  /**
   * Headers added to GET /tools and POST /tools/:name. Set here rather than in
   * `fetchImpl`, so they count toward the header limit a call that forwards
   * secrets is checked against. A session header here replaces `ARGENT_SESSION`.
   */
  headers?: () => Record<string, string>;
  /** Never send `ARGENT_SESSION`, for a client whose `headers` name its own session. */
  ignoreEnvSession?: boolean;
  /** The Argent home whose link and tool-server to use, in place of `ARGENT_HOME_DIR`. */
  homeDir?: string;
  /**
   * Refuse a relative `project_root` or `e2e_test_path` instead of resolving
   * it against `process.cwd()`. For a client whose working directory need not
   * be the project, such as the MCP server, which runs where the editor
   * started it: a recording would be saved there, or a same-named test run
   * from there, without any error.
   */
  refuseRelativeProjectPaths?: boolean;
  /**
   * A dotenv file named for this client's calls (`argent e2e run
   * --secrets-file`), looked up ahead of every other source. Over a link its
   * values are sent even with `forward-secrets` off, since naming the file is
   * the opt-in; the tool-server there resolves the names it lacks.
   */
  secretsFile?: string;
  /**
   * Fetch GET /tools once per tool-server URL for the life of this client.
   * For a short-lived client: a tool-server restart can change the list.
   */
  cacheToolList?: boolean;
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * The connection of a call closed before its result arrived, during its
 * stream or before its answer: the tool may have acted already, which a
 * caller must know before it runs the tool again.
 */
function brokenStream(
  name: string,
  reason: string,
  progress: number,
  cause?: unknown
): ToolInvocationError {
  const ran =
    progress > 0
      ? `${progress} progress update${progress === 1 ? "" : "s"} had arrived, so the tool ran at ` +
        `least in part`
      : `The tool may have run`;
  return new ToolInvocationError(
    `The connection to the tool-server closed before ${name} finished (${reason}). ${ran}; ` +
      `check its effect before you run it again.`,
    undefined,
    cause === undefined ? undefined : { cause }
  );
}

/** Read an NDJSON tool-invocation stream, mirroring the buffered path's contract. */
async function consumeToolStream(
  name: string,
  body: ReadableStream<Uint8Array>,
  onProgress: (event: unknown) => void,
  signal?: AbortSignal
): Promise<ToolInvocationResult> {
  let final: { data?: unknown; note?: string; profiling?: boolean; failure?: string } | undefined;
  let progress = 0;
  const reader = body.getReader();
  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as {
      event?: string;
      data?: unknown;
      note?: string;
      profiling?: boolean;
      failure?: string;
      error?: string;
      error_code?: string;
      error_kind?: string;
    };
    if (msg.event === "progress") {
      progress++;
      onProgress(msg.data);
    } else if (msg.event === "result") {
      final = {
        data: msg.data,
        note: msg.note,
        ...(msg.profiling === true ? { profiling: true } : {}),
        ...(typeof msg.failure === "string" ? { failure: msg.failure } : {}),
      };
    } else if (msg.event === "error") {
      throw new ToolInvocationError(msg.error ?? "tool invocation failed", {
        errorCode: msg.error_code,
        errorKind: msg.error_kind,
      });
    }
  };

  const decoder = new TextDecoder();
  // The pieces of the line that has not ended yet, joined once its newline
  // arrives. The result line can carry baselines as base64, tens of MB:
  // adding each chunk to one string and searching that string again would
  // copy and scan the whole line once per chunk.
  let pieces: string[] = [];
  const take = (text: string): void => {
    let start = 0;
    let newline: number;
    while ((newline = text.indexOf("\n", start)) !== -1) {
      // fetch errors the body on abort, but not a chunk it already handed over.
      signal?.throwIfAborted();
      pieces.push(text.slice(start, newline));
      const line = pieces.join("");
      pieces = [];
      start = newline + 1;
      handleLine(line);
    }
    if (start < text.length) pieces.push(text.slice(start));
  };
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // fetch errors the body on abort, which is not a closed connection.
        signal?.throwIfAborted();
        throw brokenStream(name, err instanceof Error ? err.message : String(err), progress, err);
      }
      const { done, value } = chunk;
      if (done) break;
      take(decoder.decode(value, { stream: true }));
    }
    take(decoder.decode());
    const last = pieces.join("");
    if (last.trim()) handleLine(last);
  } catch (err) {
    // Release the stream before surfacing the error.
    void reader.cancel().catch(() => {});
    throw err;
  }

  // Before the missing-result check: a trailing progress callback may abort.
  signal?.throwIfAborted();
  if (!final) {
    throw brokenStream(name, "the stream ended without a result", progress);
  }
  return {
    data: final.data,
    note: final.note,
    ...(final.profiling ? { profiling: true } : {}),
    ...(final.failure !== undefined ? { failure: final.failure } : {}),
  };
}

/**
 * A schema rejection sends the raw issue JSON in `error`, which is what a CLI
 * released before `issues` parses, and the prose in `message`. Every other error
 * body sends `error` alone.
 */
export function errorBodyMessage(body: {
  error?: string;
  message?: string;
  issues?: unknown;
}): string | undefined {
  if (Array.isArray(body.issues) && typeof body.message === "string") return body.message;
  return body.error ?? body.message;
}

/**
 * The tool `name` names: the one listed under it, else the one listed under
 * its current or former id, so an `e2e-*` call reaches an older tool-server
 * that lists only `flow-*`.
 */
function findTool(tools: readonly ToolMeta[], name: string): ToolMeta | null {
  const id = canonicalToolId(name);
  return (
    tools.find((t) => t.name === name) ?? tools.find((t) => canonicalToolId(t.name) === id) ?? null
  );
}

/**
 * Refuses a call that lacks a required argument, with the words the
 * tool-server uses for a missing argument. Over a link, file inputs travel
 * with the call, so a call the tool-server would refuse must not send them
 * first. Presence only: a present but invalid
 * value is the tool-server's call. A target that the client derives from other
 * arguments (`e2e_test_file` from `name`) is left to the tool-server.
 */
function assertRequiredPresent(meta: ToolMeta, args: unknown): void {
  const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const schema = meta.inputSchema as {
    required?: unknown;
    properties?: Record<string, { type?: unknown; enum?: unknown }>;
  };
  const derived = new Set(
    (meta.fileInputs ?? [])
      .filter((spec) => spec.path !== `\${${spec.target}}`)
      .map((spec) => spec.target)
  );
  const required = Array.isArray(schema.required) ? schema.required : [];
  const missing = required.filter(
    (name): name is string =>
      typeof name === "string" && !derived.has(name) && record[name] === undefined
  );
  if (missing.length === 0) return;
  // Issues in the shape the tool-server's zod check produces for an absent
  // field, so the message reads as it would from the tool-server. zod names an
  // integer field's type `number`.
  const issues = missing.map((name) => {
    const property = schema.properties?.[name];
    const type = property?.enum === undefined ? property?.type : undefined;
    const expected = type === "integer" ? "number" : typeof type === "string" ? type : undefined;
    return { code: "invalid_type", path: [name], message: "", expected };
  });
  throw new ToolInvocationError(
    describeParamIssues({ issues } as unknown as Parameters<typeof describeParamIssues>[0], record)
  );
}

/**
 * `args` with each former param name renamed ({@link canonicalToolArgs}). A
 * call that sets both names of one param is refused before anything is sent,
 * with the message and `issues` the tool-server answers it with, so a caller
 * reads it as a rejected input.
 */
function canonicalArgsOrRefuse(name: string, args: unknown): unknown {
  try {
    return canonicalToolArgs(name, args);
  } catch (err) {
    if (!(err instanceof ToolParamAliasError)) throw err;
    throw new ToolInvocationError(err.message, { errorKind: "validation", issues: err.issues });
  }
}

/** Cap on the numbers one refusal names: an array of them follows the caller's input. */
const MAX_NON_FINITE_ISSUES = 12;

/**
 * Refuses a call carrying a number that JSON cannot write. `JSON.stringify`
 * sends Infinity and NaN as `null`, and a tool that coerces its number reads
 * `null` as 0, so the tool would run on a value nobody passed. `1e999` in JSON
 * input parses to Infinity, so a CLI `--args` payload or an MCP call can carry one.
 */
function assertFiniteNumbers(args: unknown): void {
  const issues: { code: string; path: (string | number)[]; message: string }[] = [];
  // A queue, not recursion, and each object once: a value nested too deep or
  // in a cycle is left for `JSON.stringify` to refuse as it did before. A path
  // is built only for a number that is refused, so the walk stays linear.
  type Visit = { value: unknown; key: string | number; parent?: Visit };
  const seen = new WeakSet<object>();
  const pending: Visit[] = [{ value: args, key: "" }];
  for (let i = 0; i < pending.length && issues.length < MAX_NON_FINITE_ISSUES; i++) {
    const visit = pending[i]!;
    const { value } = visit;
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    for (const [key, item] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
      if (typeof item === "object" && item !== null) {
        pending.push({ value: item, key, parent: visit });
      } else if (typeof item === "number" && !Number.isFinite(item)) {
        const path = [key];
        for (let at = visit; at.parent; at = at.parent) path.push(at.key);
        path.reverse();
        issues.push({ code: "invalid_type", path, message: `expected a number, got ${item}` });
        if (issues.length === MAX_NON_FINITE_ISSUES) break;
      }
    }
  }
  if (issues.length === 0) return;
  throw new ToolInvocationError(
    describeParamIssues({ issues } as unknown as Parameters<typeof describeParamIssues>[0], args),
    { errorKind: "validation", issues }
  );
}

/** A rejected fetch's reason, with undici's cause ("other side closed") beside its "fetch failed". */
function fetchFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

function wiresOf(args: unknown): Partial<FileInputWire>[] {
  if (typeof args !== "object" || args === null) return [];
  return Object.values(args).filter(
    (value): value is Partial<FileInputWire> =>
      (value as Partial<FileInputWire> | null)?.[FILE_INPUT_MARKER] === true
  );
}

/**
 * True when a prepared argument carries `members`, an empty list included
 * (see file-inputs.ts `collect`): the call runs a flow over a link.
 */
function carriesMembers(args: unknown): boolean {
  return wiresOf(args).some((wire) => Array.isArray(wire.members));
}

/**
 * True when a prepared argument names an upload that the tool-server will
 * consume, or carries members: a call that runs a flow over a link is never
 * sent twice, so a run's steps never act on the device twice.
 */
function carriesUpload(args: unknown): boolean {
  return carriesMembers(args) || wiresOf(args).some((wire) => typeof wire.uploadId === "string");
}

/**
 * The value on this machine of each secret in `names` (as placeholders spell
 * them), looked up in `sources`. A name this machine lacks is left out, so the map
 * can be empty.
 */
function secretValues(names: ReadonlySet<string>, sources: SecretSource[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawName of names) {
    const { name, value } = lookupPlaceholderSecret(rawName, sources);
    if (value !== undefined) values.set(name, value);
  }
  return values;
}

/**
 * The headers that carry this machine's preferences with a call: the values of
 * the flags that follow the caller, and the telemetry opt-out. Read per call,
 * so a change on this machine holds from the next call, on a linked
 * tool-server too, and only for this caller's calls. `argentHome` replaces
 * `ARGENT_HOME_DIR` as the global scope.
 */
export function callerPreferenceHeaders(argentHome?: string): Record<string, string> {
  return {
    [CLIENT_FLAGS_HEADER]: encodeClientFlags(callerFlagValues({ argentHome })),
    ...(getConsentState(process.env, process.cwd(), argentHome).enabled
      ? {}
      : { [CLIENT_TELEMETRY_HEADER]: "off" }),
  };
}

/**
 * The secrets a call sends, and the sources it looked them up in.
 *
 * To a tool-server on this machine, always: the call's project and the
 * environment it runs in are this process's, while the shared tool-server's
 * are those of whichever client started it, so the tool-server resolves a
 * placeholder against these values alone. The map can be empty, and it is
 * sent anyway, so the tool-server knows to read none of its own.
 *
 * Over a link, only with `forward-secrets` on or a `secretsFile` (then only
 * that file's values), and undefined when the call names no secret or nothing
 * is found: the tool-server there resolves the rest itself.
 *
 * `scanned` is the call as read for its placeholders: over a link, the call
 * itself, whose `members` carry the e2e tests it runs; locally, a copy that
 * holds those tests (see `scanOnly`) and is never sent.
 */
async function callerSecrets(
  scanned: unknown,
  remote: boolean,
  secretsFile: string | undefined,
  argentHome: string | undefined
): Promise<{ values: Map<string, string>; sources?: SecretSourceSummary[] } | undefined> {
  const forward = !remote || isFeatureEnabled("forward-secrets", { argentHome });
  if (!forward && secretsFile === undefined) return undefined;
  const names = await placeholderNamesIn(scanned);
  if (remote) {
    if (names.size === 0) return undefined;
    if (!forward) {
      const values = secretValues(names, [secretsFileSource(secretsFile!)]);
      return values.size === 0 ? undefined : { values };
    }
    return { values: secretValues(names, secretSources({ secretsFile, argentHome })) };
  }
  // Most calls name no secret: they send an empty map, and read no file.
  if (names.size === 0) return { values: new Map() };
  const sources = secretSources({ secretsFile, argentHome });
  return { values: secretValues(names, sources), sources: summarizeSecretSources(sources) };
}

/**
 * The secret name of each placeholder in `args`: in its strings, and in the
 * e2e tests a wrapped file argument carries as content or `members`.
 */
async function placeholderNamesIn(args: unknown): Promise<Set<string>> {
  const names = new Set<string>();
  const scan = (text: string): void => {
    for (const name of placeholderNames(text)) names.add(name);
  };
  // A YAML alias can refer back to its own anchor, which parses to a cycle.
  const seen = new WeakSet<object>();
  const visit = async (value: unknown): Promise<void> => {
    if (typeof value === "string") return scan(value);
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    const wire = value as Partial<FileInputWire>;
    if (wire[FILE_INPUT_MARKER] !== true) {
      for (const nested of Object.values(value)) await visit(nested);
      return;
    }
    // Only a call that runs the file sends its closure as `members`; a tool
    // that merely reads a test types none of its placeholders.
    if (!Array.isArray(wire.members)) return;
    const yaml = [
      ...(/\.ya?ml$/i.test(wire.path ?? "") ? [wire] : []),
      ...wire.members.filter((member) => member.role === "flow"),
    ];
    for (const file of yaml) {
      let text: string | undefined;
      if (typeof file.content === "string") {
        text = Buffer.from(file.content, "base64").toString("utf8");
      } else if (file.uploadId !== undefined && file.canonical !== undefined) {
        // Sent through `POST /upload`, so read where it was sent from. Gone
        // since then, it leaves its names to the tool-server.
        text = await readFile(file.canonical, "utf8").catch(() => undefined);
      }
      // The parsed values, as the runner parses them: a long string can fold
      // inside a placeholder, and a comment is never typed. A file that does
      // not parse fails on the tool-server too, and its warnings belong to the
      // run, not to this terminal.
      let parsed: unknown;
      try {
        parsed =
          text === undefined ? undefined : parseYaml(flowYamlSource(text), { logLevel: "error" });
      } catch {
        continue;
      }
      await visit(parsed);
    }
  };
  await visit(args);
  return names;
}

/**
 * The call as a tool-server on this machine will read it, for its
 * placeholders only: each e2e test a `collect` argument runs, with the files
 * of its closure ({@link PrepareFileInputsOptions.scanOnly}), and, for a
 * recorder call, the recording file with the e2e tests its `run:` steps
 * reach. A recorder call resolves `{{var:...}}` against the recording's
 * `vars:`, and runs the deferred `shutdown:` of each fragment the recording
 * ran. The co-located call sends paths, so without this the client would see
 * none of the placeholders in those files.
 */
async function localScanArgs(
  meta: ToolMeta | null,
  args: unknown,
  prepare: (specs: FileInputSpec[]) => Promise<unknown>
): Promise<unknown> {
  const scanned: unknown[] = [args];
  const collecting = meta?.fileInputs?.filter((spec) => spec.collect !== undefined) ?? [];
  if (meta && RECORDING_TOOLS.has(canonicalToolId(meta.name))) {
    collecting.push(RECORDING_FILE_INPUT);
  }
  if (collecting.length > 0) {
    // What does not read here is the tool-server's to report.
    scanned.push(await prepare(collecting).catch(() => undefined));
  }
  return scanned;
}

/** The recorder tools that read the recording file of their `name` and `project_root`. */
const RECORDING_TOOLS = new Set([
  "e2e-start-recording",
  "e2e-add-script",
  "e2e-add-step",
  "e2e-finish-recording",
]);

/** The recording of a recorder call, collected as `e2e-execute` collects the test it runs. */
const RECORDING_FILE_INPUT: FileInputSpec = {
  target: "__recording",
  path: `\${project_root}/${E2E_DIRS[0]!.split(path.sep).join("/")}/\${name}.yaml`,
  paths: E2E_DIRS.map((dir) => `\${project_root}/${dir.split(path.sep).join("/")}/\${name}.yaml`),
  kind: "file",
  optional: true,
  collect: "flow",
};

/**
 * Why `forward-secrets` may not send values to `url`, and how to fix it; else
 * undefined. The values cross the wire as plain header text, so only over
 * verified TLS or to this machine.
 */
export function secretsTransportRefusal(url: string): string | undefined {
  if (!URL.canParse(url)) return `${url} is not a URL`;
  const { protocol, hostname } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, "");
  if (["127.0.0.1", "localhost", "::1"].includes(host)) return undefined;
  if (protocol !== "https:") {
    return (
      `${url} is reached neither over https:// nor at a loopback address. Link the tool-server ` +
      `through an https:// URL, or through an SSH tunnel to a 127.0.0.1 port`
    );
  }
  // The one value Node reads as "skip certificate checks", fetch included.
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    return (
      `NODE_TLS_REJECT_UNAUTHORIZED=0 turns off the certificate check of ${url}. Unset it, and ` +
      `trust a self-signed certificate through NODE_EXTRA_CA_CERTS instead`
    );
  }
  return undefined;
}

/** Upper bound of the head bytes fetch adds to a call's own headers and URL. */
const FETCH_HEAD_BYTES = 256;

/** How long Node's fetch waits for the head and for each chunk of the body (undici's defaults). */
const FETCH_IDLE_TIMEOUT_MS = 300_000;

/** Fetch's own idle timeout, or the time left of a nearer `withDeadline` on `signal`. */
function callerDeadlineMs(signal: AbortSignal | undefined): number {
  const deadline = signal ? signalDeadline(signal) : undefined;
  if (deadline === undefined) return FETCH_IDLE_TIMEOUT_MS;
  return Math.max(1, Math.min(FETCH_IDLE_TIMEOUT_MS, Math.ceil(deadline - performance.now())));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The advice each refused relative project path gets. */
const PROJECT_PATH_ADVICE: Record<string, string> = {
  project_root:
    "Pass the absolute path to the project root directory - the same cwd the calling agent is working in.",
  e2e_test_path: "Pass the absolute path to the e2e test file.",
};

/**
 * Throws when `args` sets a relative project path that a file input of `meta`
 * resolves, under its name or a former one (an older tool-server's).
 */
function assertAbsoluteProjectPaths(meta: ToolMeta | null, args: unknown): void {
  if (!meta || !isRecord(args)) return;
  const aliases = Object.entries(toolParamAliases(meta.name));
  for (const [param, advice] of Object.entries(PROJECT_PATH_ADVICE)) {
    const value = args[param];
    if (typeof value !== "string" || callerPath(value) === value) continue;
    const names = [param, ...aliases.filter(([, current]) => current === param).map(([f]) => f)];
    if (!meta.fileInputs?.some((spec) => names.some((n) => spec.path.includes(`\${${n}}`)))) {
      continue;
    }
    throw new Error(`${param} must be an absolute path (got "${value}"). ${advice}`);
  }
}

/**
 * `result` with its run marked failed: a run report's `ok`, or that of the
 * run `e2e-add-step` recorded (`toolResult`).
 */
function failedRun(result: unknown): unknown {
  if (!isRecord(result)) return result;
  if (result.ok === true) return { ...result, ok: false };
  if (isRecord(result.toolResult) && result.toolResult.ok === true) {
    return { ...result, toolResult: { ...result.toolResult, ok: false } };
  }
  return result;
}

function sessionFromEnv(): string | undefined {
  const session = process.env.ARGENT_SESSION?.trim();
  if (!session) return undefined;
  if (!isValidSession(session)) {
    throw new ToolInvocationError(
      "ARGENT_SESSION must be 1 to 128 printable ASCII characters without spaces."
    );
  }
  return session;
}

function hasSessionHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase() === SESSION_HEADER);
}

interface ToolList {
  tools: ToolMeta[];
  uploadFormats?: string[];
}

type Route = ToolsServerHandle & { remote: boolean };

export function createToolsClient(options: CreateToolsClientOptions = {}): ToolsClient {
  let cached: ToolsServerHandle | null = null;
  let linkedNoticeShown = false;
  let cachedToolList: { url: string; list: ToolList } | undefined;
  const doFetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const diagnose =
    options.onDiagnostic ?? ((message: string) => void process.stderr.write(`${message}\n`));

  // The handle and the file-input mode come from one resolution, so a call
  // never sends to one tool-server with the file rules of another.
  async function route(): Promise<Route> {
    if (options.baseUrl) return options.baseUrl();
    assertPrivateArgentHome(options.homeDir);
    // Precedence lives in getResolvedToolsUrl. An override without a token means
    // the caller owns an unauthenticated server; with no override, auto-spawn a
    // local, token-authenticated one.
    const resolved = await getResolvedToolsUrl(options.homeDir);
    if (resolved.url) {
      if (!linkedNoticeShown) {
        linkedNoticeShown = true;
        const notice = linkedCloudCredentialNotice();
        if (notice) diagnose(notice);
      }
      return { url: resolved.url, token: resolved.token ?? "", remote: true };
    }
    if (!cached) {
      if (!options.paths) {
        throw new Error(
          "tools-client: cannot spawn tool-server without `paths`; set ARGENT_TOOLS_URL or pass paths to createToolsClient()"
        );
      }
      cached = await ensureToolsServer(options.paths, process.env, options.homeDir);
    }
    return { ...cached, remote: false };
  }

  async function baseUrl(): Promise<ToolsServerHandle> {
    const { url, token } = await route();
    return { url, token };
  }

  /**
   * GET /tools, with the tool-server that answered it. Every call starts here,
   * so this is where a client learns that its local tool-server has stopped (it
   * does after 30 idle minutes) or restarted with a new token, and moves on to
   * the current one, starting it if needed. A listing is safe to send again; a
   * tool call is not.
   */
  async function fetchToolList(opts?: {
    signal?: AbortSignal;
  }): Promise<ToolList & { server: Route }> {
    opts?.signal?.throwIfAborted();
    const request = ({ url, token }: Route) =>
      doFetch(
        `${url}/tools`,
        { headers: { ...options.headers?.(), ...authHeaders(token) }, signal: opts?.signal },
        { longRunning: false, carriesUpload: false }
      );
    let server = await route();
    if (cachedToolList?.url === server.url) return { ...cachedToolList.list, server };
    const local = !options.baseUrl && !server.remote;
    let res = await request(server).catch((err: unknown) => {
      if (!local || opts?.signal?.aborted) throw err;
      return null;
    });
    if (res === null || (local && res.status === 401)) {
      cached = null;
      server = await route();
      res = await request(server);
    }
    if (!res.ok) throw new Error(`GET /tools failed: ${res.status} ${res.statusText}`);
    const list = (await res.json()) as ToolList;
    if (options.cacheToolList) cachedToolList = { url: server.url, list };
    return { ...list, server };
  }

  async function fetchTools(opts?: { signal?: AbortSignal }): Promise<ToolMeta[]> {
    return (await fetchToolList(opts)).tools;
  }

  async function fetchTool(
    name: string,
    opts?: { signal?: AbortSignal }
  ): Promise<ToolMeta | null> {
    return findTool(await fetchTools(opts), name);
  }

  async function callTool(
    name: string,
    args: unknown,
    opts?: CallToolOptions
  ): Promise<ToolInvocationResult> {
    // An aborted signal, or a call refused here, must not start a tool-server.
    opts?.signal?.throwIfAborted();
    assertFiniteNumbers(args);
    let finalArgs = canonicalArgsOrRefuse(name, args);
    const envSession =
      options.ignoreEnvSession || hasSessionHeader({ ...options.headers?.(), ...opts?.headers })
        ? undefined
        : sessionFromEnv();
    const { tools, uploadFormats, server } = await fetchToolList({ signal: opts?.signal });
    const { url, token, remote } = server;

    // File boundary, outbound: wrap args the tool declares as file paths so the
    // server can read them in place (local) or from inlined content (routed).
    const meta = findTool(tools, name);
    if (options.refuseRelativeProjectPaths) assertAbsoluteProjectPaths(meta, finalArgs);
    // An older tool-server reads saved tests only from `.argent/flows/`, and
    // lists its tools by their `flow-*` ids only.
    const olderServer = meta !== null && !tools.some((t) => t.name === canonicalToolId(meta.name));
    if (meta) {
      finalArgs = await nameToE2ePathForOlderServer(meta.name, meta.fileInputs, finalArgs);
      finalArgs = formerParamsForOlderServer(meta, finalArgs);
    }
    if (olderServer && canonicalToolId(meta.name) === "e2e-add-step") {
      finalArgs = await stepForOlderServer(finalArgs, (tool) => findTool(tools, tool)?.name);
    }
    // Picked here when the tool-server does not read the test in place.
    const shadowWarning = await e2eShadowWarningFor(name, args);
    // Where a baseline the result returns may be written (see file-inputs.ts).
    const baselineDirs: string[] = [];
    let unwrittenBaselines: string[] = [];
    const memberOptions = {
      collectMembers: collectFlowMembers,
      collectStepMembers: olderServer
        ? (record: Record<string, unknown>, o: PrepareFileInputsOptions) =>
            collectStepMembers(record, o, (root) => path.join(root, LEGACY_E2E_DIRS[0]!))
        : collectStepMembers,
      toolFileInputs: (tool: string) => findTool(tools, tool)?.fileInputs,
      signal: opts?.signal,
    };
    // Before the args are wrapped: the scan wraps them its own way.
    const scanned = remote
      ? undefined
      : await localScanArgs(meta, finalArgs, (specs) =>
          prepareFileInputs(specs, finalArgs ?? {}, {
            includeContent: true,
            scanOnly: true,
            log: () => {},
            ...memberOptions,
          })
        );
    if (meta?.fileInputs?.length) {
      if (remote) assertRequiredPresent(meta, finalArgs);
      finalArgs = await prepareFileInputs(meta.fileInputs, finalArgs ?? {}, {
        includeContent: remote,
        uploadEndpoint: remote ? { url, token, formats: uploadFormats } : undefined,
        log: diagnose,
        baselineDirs,
        ...memberOptions,
      });
    }
    // File boundary, inbound: persist client-write directives (recorded flow
    // YAMLs, a run's new baselines) and rewrite them to the written paths. A
    // baseline that could not be written is said here, and stays in the
    // result as `{ path, error }`. A shadowed legacy test the tool-server did
    // not see is said in the result's `warning`, as it says one it sees.
    const settle = async (data: unknown): Promise<unknown> => {
      const applied = await applyClientFileDirectives(data, { allowedDirs: baselineDirs });
      unwrittenBaselines = applied.failed.map((f) => f.path);
      for (const { path: file, error } of applied.failed) {
        diagnose(`The baseline ${file} was not written on this client: ${error}`);
      }
      if (filesLogEnabled()) {
        // A recorded flow YAML is written here too; only baselines are logged.
        for (const file of applied.written) {
          if (baselineDirs.includes(path.dirname(file))) {
            diagnose(`[e2e-files] baseline ${file}: written`);
          }
        }
      }
      const result = applied.failed.length > 0 ? failedRun(applied.result) : applied.result;
      if (
        shadowWarning === undefined ||
        typeof result !== "object" ||
        result === null ||
        Array.isArray(result) ||
        typeof (result as { warning?: unknown }).warning === "string"
      ) {
        return result;
      }
      return { ...result, warning: shadowWarning };
    };

    const unwrittenFailure = (): string | undefined =>
      unwrittenBaselines.length > 0
        ? `Baselines not written on this client: ${unwrittenBaselines.join(", ")}`
        : undefined;

    // A call that sends a flow's closure runs that flow over a link, and its
    // progress lines keep the connection busy through a proxy's idle timeout.
    // Every e2e run streams too: a buffered reply sends nothing until the test
    // ends, and fetch gives up on a reply that sends nothing for 300 s.
    const stream =
      opts?.onProgress !== undefined ||
      carriesMembers(finalArgs) ||
      canonicalToolId(meta?.name ?? name) === "e2e-execute";
    const sentOnce = carriesUpload(finalArgs);
    const sent = await callerSecrets(
      remote ? finalArgs : scanned,
      remote,
      options.secretsFile,
      options.homeDir
    );
    // Sent even when empty: an unknown-secret error can then say the client
    // was asked and had no value, and a tool-server on this machine knows to
    // read none of its own sources.
    const encodedSecrets = sent ? encodeClientSecrets(sent.values) : undefined;
    const clientSecrets = sent?.values.size ? sent.values : undefined;
    const refusal = clientSecrets ? secretsTransportRefusal(url) : undefined;
    if (refusal !== undefined) {
      throw new Error(
        `argent sends secret values only over https:// with the certificate checked, or to ` +
          `a loopback address, so the call was not sent (it names ` +
          `${[...clientSecrets!.keys()].join(", ")}): ${refusal}.`
      );
    }
    const toolUrl = `${url}/tools/${encodeURIComponent(meta?.name ?? name)}`;
    const headers: Record<string, string> = {
      ...(envSession ? { [SESSION_HEADER]: envSession } : {}),
      ...options.headers?.(),
      ...opts?.headers,
      "Content-Type": "application/json",
      // Tells the tool-server the call came over a link, a link to
      // 127.0.0.1 included, which nothing else in the request shows.
      ...(remote ? { [LINKED_CALL_HEADER]: "1" } : {}),
      // Tells the tool-server this client writes recordings under
      // `.argent/e2e/`; an older client writes only `.argent/flows/`.
      [E2E_DIR_CLIENT_HEADER]: "1",
      // Lets a long-running call that outlasts the keep-alive interval turn
      // into a stream, which stays alive through fetch's and a proxy's idle
      // timeouts.
      ...(meta?.longRunning === true ? { [LATE_STREAM_HEADER]: "1" } : {}),
      // So the tool-server reads a hang-up at this time as a timeout, not a cancel.
      [CALLER_DEADLINE_HEADER]: String(callerDeadlineMs(opts?.signal)),
      ...(encodedSecrets ? { [CLIENT_SECRETS_HEADER]: encodedSecrets } : {}),
      ...callerPreferenceHeaders(options.homeDir),
      // A proxy that compresses the stream holds each line until its buffer
      // fills. `identity` keeps the stream uncompressed end to end.
      ...(stream ? { "Accept": "application/x-ndjson", "Accept-Encoding": "identity" } : {}),
      ...authHeaders(token),
    };
    // Node's limit counts the whole head, fetch's own headers included. Past
    // it the tool-server refuses the call, and with a large body the socket
    // closes mid-send instead of answering 431.
    const headBytes = (): number =>
      toolUrl.length +
      FETCH_HEAD_BYTES +
      Object.entries(headers).reduce((sum, [key, value]) => sum + key.length + value.length + 4, 0);
    if (sent?.sources) {
      // Only an unknown-name error reads the sources, so they give way to the
      // values: first their names, then the whole header.
      headers[CLIENT_SECRET_SOURCES_HEADER] = encodeSecretSourceSummaries(sent.sources);
      if (headBytes() > maxHeaderSize) {
        headers[CLIENT_SECRET_SOURCES_HEADER] = encodeSecretSourceSummaries(
          sent.sources.map((source) => ({ ...source, names: [] }))
        );
      }
      if (headBytes() > maxHeaderSize) delete headers[CLIENT_SECRET_SOURCES_HEADER];
    }
    if (
      clientSecrets !== undefined &&
      encodedSecrets !== undefined &&
      headBytes() > maxHeaderSize
    ) {
      const names = [...clientSecrets.keys()].join(", ");
      throw new Error(
        remote
          ? `This call would send ${names} in an ${CLIENT_SECRETS_HEADER} header of ` +
              `${encodedSecrets.length} bytes, which takes the request headers to about ` +
              `${headBytes()} bytes, past the ${maxHeaderSize} bytes a tool-server accepts, so ` +
              `the call was not sent. Define a secret this large only on the machine running the ` +
              `tool-server instead.`
          : `The values of ${names} take the ${CLIENT_SECRETS_HEADER} header to ` +
              `${encodedSecrets.length} bytes and the request headers to about ${headBytes()} ` +
              `bytes, past the ${maxHeaderSize} bytes the tool-server accepts, so the call was ` +
              `not sent. One call can send about 11 KiB of secret values: split the text across ` +
              `several calls.`
      );
    }
    const res = await doFetch(
      toolUrl,
      {
        method: "POST",
        headers,
        body: JSON.stringify(finalArgs ?? {}),
        signal: opts?.signal,
        // A followed redirect would re-send the values to wherever it points.
        ...(clientSecrets ? { redirect: "manual" as const } : {}),
      },
      { longRunning: meta?.longRunning === true, carriesUpload: sentOnce }
    ).catch((err: unknown) => {
      // An abort rejects with the signal's reason, not as a closed connection.
      opts?.signal?.throwIfAborted();
      // A call that is sent once may have reached the tool-server before its
      // connection closed, and nothing sends it again.
      if (!sentOnce) throw err;
      throw brokenStream(name, fetchFailure(err), 0, err);
    });
    // The server commits to streaming only after every pre-invoke gate passes —
    // validation errors stay plain JSON with their status codes — so Content-Type
    // is the authoritative mode signal.
    const contentType = res.headers.get("content-type") ?? "";
    if (res.ok && res.body && contentType.includes("application/x-ndjson")) {
      const streamed = await consumeToolStream(
        name,
        res.body,
        opts?.onProgress ?? (() => {}),
        opts?.signal
      );
      const data = await settle(streamed.data);
      const failure = streamed.failure ?? unwrittenFailure();
      return {
        data,
        note: streamed.note,
        outputHint: meta?.outputHint,
        ...(streamed.profiling ? { profiling: true } : {}),
        ...(failure !== undefined ? { failure } : {}),
      };
    }
    let json: {
      data?: unknown;
      error?: string;
      message?: string;
      note?: string;
      profiling?: boolean;
      failure?: string;
      error_code?: string;
      error_kind?: string;
      issues?: unknown;
    };
    try {
      json = (await res.json()) as typeof json;
    } catch (err) {
      // An abort while reading the body is not an empty body.
      opts?.signal?.throwIfAborted();
      // A 2xx whose body cannot be read (a proxy's own page, a connection cut
      // mid-answer) is not a result: the tool may have run, but its outcome is
      // lost. An error status keeps its `<status> <statusText>` fallback below.
      if (res.ok) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `The tool-server answered ${res.status} ${res.statusText} to ${name}, but the answer could not be read (${reason}). ` +
            `The tool may have run; check its effect before you run it again.`,
          { cause: err }
        );
      }
      json = {};
    }
    if (clientSecrets && res.status >= 300 && res.status < 400) {
      throw new ToolInvocationError(
        `The tool-server answered ${res.status} ${res.statusText} to ${name}. argent does not follow ` +
          `a redirect with secret values, so the call was not sent on; link the URL it points to ` +
          `instead.`
      );
    }
    // nginx answers an oversized header with a 400 page, which carries no error body.
    const headersRefused =
      res.status === 431 || (res.status === 400 && errorBodyMessage(json) === undefined);
    if (clientSecrets && headersRefused) {
      throw new ToolInvocationError(
        `The tool-server, or a proxy in front of it, refused the request headers (${res.status}), ` +
          `as it does when they are too large. The ${CLIENT_SECRETS_HEADER} header carried ` +
          `${[...clientSecrets.keys()].join(", ")}; ` +
          (remote
            ? `define a secret this large on the machine running the tool-server instead.`
            : `split the text across several calls.`)
      );
    }
    if (!res.ok) {
      throw new ToolInvocationError(errorBodyMessage(json) ?? `${res.status} ${res.statusText}`, {
        errorCode: json.error_code,
        errorKind: json.error_kind,
        issues: Array.isArray(json.issues) ? json.issues : undefined,
      });
    }
    opts?.signal?.throwIfAborted();
    const data = await settle(json.data);
    const failure =
      (typeof json.failure === "string" ? json.failure : undefined) ?? unwrittenFailure();
    return {
      data,
      note: json.note,
      outputHint: meta?.outputHint,
      ...(json.profiling === true ? { profiling: true } : {}),
      ...(failure !== undefined ? { failure } : {}),
    };
  }

  return { fetchTools, fetchTool, callTool, baseUrl };
}
