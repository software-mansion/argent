import {
  TypedEventEmitter,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { CHROMIUM_CDP_NAMESPACE, type ChromiumCdpApi } from "./chromium-cdp";
import type { ConsoleAPICalledParams } from "../utils/debugger/cdp-client";
import { SourceMapsRegistry } from "../utils/debugger/source-maps";
import type { SourceResolver } from "../utils/debugger/source-resolver";
import { LogFileWriter, detachedCopy, type RichLogEntry } from "../utils/debugger/log-file-writer";
import { consoleTimestampToIso } from "../utils/debugger/console-timestamp";
import { recordReapedSession } from "../utils/reaped-sessions";
import { createCachedAppSecretRedactor } from "../utils/app-secrets";
import type { JsRuntimeDebuggerApi } from "./js-runtime-debugger";

export const CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE = "ChromiumJsRuntimeDebugger";

type ChromiumJsdFactoryOptions = Record<string, unknown> & { device: DeviceInfo };

export function chromiumJsRuntimeDebuggerRef(device: DeviceInfo): {
  urn: string;
  options: ChromiumJsdFactoryOptions;
} {
  return {
    urn: `${CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE}:${device.id}`,
    options: { device },
  };
}

function stringifyConsoleValue(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }
  return String(value);
}

function formatConsoleArgs(params: ConsoleAPICalledParams): string {
  return params.args
    .map((arg) => {
      if (arg.value !== undefined) return stringifyConsoleValue(arg.value);
      if (arg.description) return arg.description;
      return `[${arg.type}]`;
    })
    .join(" ");
}

type StackTrace = RichLogEntry["stackTrace"];

/** Matches the entry cap of LogFileWriter. */
const MAX_REPLAY_KEYS = 50_000;
const REPLAY_KEY_PREFIX_CHARS = 64;

type RecordedFields = Omit<RichLogEntry, "marker" | "id" | "timestamp"> & {
  timestamp: number;
  /** Full multiline description before first-line slicing, so multiline secrets redact whole. */
  fullMessage?: string;
};

function replayKey(targetId: string, { timestamp, level, message }: RecordedFields): string {
  const prefix = detachedCopy(message.slice(0, REPLAY_KEY_PREFIX_CHARS));
  return `${targetId}|${timestamp}|${level}|${message.length}|${prefix}`;
}

type ReplayDomain = "Runtime" | "Log";

/**
 * Selecting a tab again replays its earlier messages with their original
 * timestamps, which Chrome gives to the microsecond. Chrome sends a domain's
 * replays before it answers that domain's `enable`, and may keep fewer copies
 * than were logged. After each attach and until that answer, a key counts as a
 * replay while it has come fewer times than it was recorded.
 */
function createReplayFilter() {
  const recorded = new Map<string, number>();
  const seenSinceAttach = new Map<string, number>();
  const replaying = new Set<ReplayDomain>();
  return {
    attached: () => {
      seenSinceAttach.clear();
      replaying.add("Runtime").add("Log");
    },
    enabled: (domain: string) => {
      replaying.delete(domain as ReplayDomain);
    },
    isReplay(domain: ReplayDomain, key: string): boolean {
      const seen = seenSinceAttach.get(key) ?? 0;
      const count = recorded.get(key) ?? 0;
      if (replaying.has(domain) && seen < count) {
        seenSinceAttach.set(key, seen + 1);
        return true;
      }
      if (count > 0 || recorded.size < MAX_REPLAY_KEYS) {
        recorded.set(key, count + 1);
        seenSinceAttach.set(key, seen + 1);
      }
      return false;
    },
  };
}

/** A failed load leads with its URL, so the log clusters failures per resource. */
function withEntryUrl(text: string, { source, url }: { source?: string; url?: string }): string {
  if (!url || text.includes(url)) return text;
  return source === "network" ? `${url} ${text}` : `${text} ${url}`;
}

/** A `Log.entryAdded` message the browser wrote itself, such as a failed resource load. */
function browserLogMessage(params: Record<string, unknown>): RecordedFields {
  const entry = (params.entry ?? {}) as {
    source?: string;
    level?: string;
    text?: string;
    url?: string;
    timestamp?: number;
  };
  const text = entry.text ?? "";
  return {
    level: entry.level === "verbose" ? "debug" : (entry.level ?? "info"),
    message: withEntryUrl(text, entry),
    timestamp: entry.timestamp ?? NaN,
  };
}

/** A `Runtime.exceptionThrown` message: an uncaught error or an unhandled rejection. */
function uncaughtExceptionMessage(params: Record<string, unknown>): RecordedFields {
  const details = (params.exceptionDetails ?? {}) as {
    text?: string;
    exception?: { description?: string; value?: unknown };
    stackTrace?: StackTrace;
  };
  const exception = details.exception;
  const fullDescription = exception?.description;
  const nl = fullDescription?.indexOf("\n") ?? -1;
  const thrown =
    fullDescription !== undefined
      ? nl === -1
        ? fullDescription
        : fullDescription.slice(0, nl)
      : exception && "value" in exception
        ? stringifyConsoleValue(exception.value)
        : undefined;
  const text = details.text ?? "Uncaught";
  return {
    level: "error",
    message: thrown ? `${text} ${thrown}` : text,
    ...(fullDescription !== undefined && nl > 0
      ? { fullMessage: `${text} ${fullDescription}` }
      : {}),
    timestamp: (params.timestamp as number | undefined) ?? NaN,
    stackTrace: details.stackTrace,
  };
}

function makeStubSourceResolver(): SourceResolver {
  const unsupported = () => {
    throw new Error(
      "SourceResolver is not implemented on Chromium debugger sessions — Metro symbolicate is the only backing implementation."
    );
  };
  return {
    resolveDebugStack: async () => null,
    symbolicate: async () => null,
    readSourceFragment: unsupported,
  };
}

export const chromiumJsRuntimeDebuggerBlueprint: ServiceBlueprint<JsRuntimeDebuggerApi, string> = {
  namespace: CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE,

  getURN(payload: string) {
    return `${CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE}:${payload}`;
  },

  getDependencies(_payload: string) {
    // The device id lives in the payload, not in options, so the registry can
    // compute this URN without the resolved DeviceInfo.
    return { chromium: `${CHROMIUM_CDP_NAMESPACE}:${_payload}` };
  },

  // Deliberately NO recoverable(): the registry's self-heal disposes the node
  // before retrying, and dispose unlinks the captured console log. It would
  // also buy nothing — the only failure window while this node and ChromiumCdp
  // both stay RUNNING is a tab switch, where CDPClient.reconnect() re-points
  // the same client object and the cached node heals itself; a genuinely dead
  // socket arrives instead as ChromiumCdp's terminated cascade.

  async factory(deps, payload, options) {
    const opts = options as ChromiumJsdFactoryOptions | undefined;
    const device = opts?.device;
    if (!device) {
      throw new Error(
        `${CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE}.factory requires a resolved DeviceInfo via options.device. ` +
          `Use chromiumJsRuntimeDebuggerRef(device) when registering the service ref.`
      );
    }
    if (device.id !== payload) {
      throw new Error(
        `${CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE}.factory: payload "${payload}" does not match options.device.id "${device.id}".`
      );
    }

    const chromium = deps.chromium as ChromiumCdpApi;
    const cdp = chromium.cdp;
    const port = chromium.port;

    // Bridges a post-factory `disconnected` to `terminated`, which the registry
    // only binds once factory returns; the disconnect-during-factory window is
    // covered by ChromiumCdp's own terminated event cascading into us. Both
    // listeners must come back off in dispose — `cdp.events` outlives us.
    const events = new TypedEventEmitter<ServiceEvents>();
    const onDisconnected = (error?: Error) => {
      events.emit("terminated", error ?? new Error("Chromium CDP disconnected"));
    };
    cdp.events.on("disconnected", onDisconnected);

    const getRedactor = createCachedAppSecretRedactor();
    const logWriter = new LogFileWriter(port, { getRedactor });
    let nextLogId = 0;

    const replays = createReplayFilter();
    cdp.events.on("connected", replays.attached);
    cdp.events.on("domainEnabled", replays.enabled);
    const isReplay = (domain: ReplayDomain, fields: RecordedFields): boolean =>
      Number.isFinite(fields.timestamp) &&
      replays.isReplay(domain, replayKey(chromium.server.tabs.activeTargetId(), fields));

    const record = (domain: ReplayDomain, fields: RecordedFields) => {
      if (isReplay(domain, fields)) return;
      let message = fields.message;
      if (fields.fullMessage !== undefined) {
        const redact = getRedactor();
        if (redact.names.size > 0) {
          const owner = redact.claims(fields.fullMessage);
          message = redact.render(fields.message, owner.subarray(0, fields.message.length));
        }
      }
      logWriter.write({
        id: nextLogId++,
        timestamp: consoleTimestampToIso(fields.timestamp),
        level: fields.level,
        message,
        stackTrace: fields.stackTrace,
      });
    };

    const onConsoleAPI = (params: ConsoleAPICalledParams) => {
      record("Runtime", {
        level: params.type,
        message: formatConsoleArgs(params),
        timestamp: params.timestamp,
        stackTrace: params.stackTrace as StackTrace,
      });
    };
    cdp.events.on("consoleAPICalled", onConsoleAPI);

    const onBrowserEvent = (method: string, params: Record<string, unknown>) => {
      if (method === "Log.entryAdded") {
        record("Log", browserLogMessage(params));
      } else if (method === "Runtime.exceptionThrown") {
        record("Runtime", uncaughtExceptionMessage(params));
      }
    };
    cdp.events.on("event", onBrowserEvent);

    // Best-effort: no Chromium-capable tool uses evaluateWithBinding today (its
    // only two callers are gated RN-only), so a failure here is not fatal.
    await cdp.addBinding("__argent_callback").catch(() => {});

    // The base registry IS the stub here. Nothing calls
    // `registerFromScriptParsed` on a Chromium session — page scripts carry
    // their own //# sourceMappingURL=data:... or rely on the browser
    // devtools' own resolution — so it holds no pending registrations and
    // `waitForPending()` resolves at once, which is what `debugger-status`
    // reports as `sourceMapReady`.
    const sourceMaps = new SourceMapsRegistry();
    const sourceResolver = makeStubSourceResolver();

    const api: JsRuntimeDebuggerApi = {
      port,
      // No Metro project root on Chromium; debugger-connect and debugger-status
      // document the field as empty here.
      projectRoot: "",
      deviceName: device.name ?? "Chromium",
      appName: "Chromium",
      logicalDeviceId: device.id,
      // No legacy RN inspector on Chromium.
      isNewDebugger: true,
      cdp,
      sourceResolver,
      sourceMaps,
      logWriter,
    };

    return {
      api,
      dispose: async () => {
        cdp.events.off("consoleAPICalled", onConsoleAPI);
        cdp.events.off("event", onBrowserEvent);
        cdp.events.off("connected", replays.attached);
        cdp.events.off("domainEnabled", replays.enabled);
        cdp.events.off("disconnected", onDisconnected);
        // `logWriter.close()` below unlinks the log file unless the socket
        // dropped (likely an app crash), and this dispose is routinely
        // triggered by another agent's `stop-all-simulator-servers`
        // (`ChromiumJsRuntimeDebugger` is in `DEVICE_OWNED_NAMESPACES`). The
        // breadcrumb is what keeps `debugger-log-registry`'s promise that an
        // empty result with no note means the app logged nothing. Only one key
        // to write, unlike Hermes: here `logicalDeviceId` IS `device.id`.
        const captured = logWriter.getStats().totalEntries;
        const connectionLost = !cdp.isConnected();
        // Past a file-size limit or on a full disk the file can exist yet hold nothing.
        const inFile = logWriter.getFileEntryCount();
        const stored = logWriter.hasFile() && inFile > 0;
        const keepFile = captured > 0 && connectionLost && stored;
        if (captured > 0) {
          const entries = `${captured} captured console ${captured === 1 ? "entry" : "entries"}`;
          recordReapedSession(
            "js-runtime-debugger",
            device.id,
            keepFile
              ? `The log file with ${inFile < captured ? `${inFile} of its` : "its"} ${entries} is kept at ${logWriter.getFilePath()}.`
              : stored
                ? `The ${entries} went with it: the log file is deleted on teardown. This ` +
                  `registry holds only what the app has logged since.`
                : `The ${entries} went with it: no log file held them. This ` +
                  `registry holds only what the app has logged since.`,
            connectionLost
          );
        }
        logWriter.close({ keepFile });
        // Deliberately no `cdp.disconnect()` (unlike the Hermes blueprint): the
        // session belongs to ChromiumCdp and its other consumers — screenshot,
        // describe, gesture-tap, ...
      },
      events,
    };
  },
};
