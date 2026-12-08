import type { CDPClient } from "../utils/debugger/cdp-client";
import type { CdpNetworkConditions } from "../utils/network-conditions";

/**
 * Backs `view-network-logs` and `view-network-request-details` on Chromium:
 * recorded passively from CDP `Network` events, with no injected interceptor
 * as on the RN path.
 */
export interface NetworkRequestRecord {
  requestId: string;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  /** The latest hop's: the ones the page set, with the ones Chrome sent on the wire over them. */
  requestHeaders?: Record<string, string>;
  /**
   * The headers Chrome sent on the wire for the latest hop (Cookie and the
   * others the page does not set) may still come in a requestWillBeSentExtraInfo
   * event, or the one that came may belong to the next hop, so `requestHeaders`
   * may not be the ones this hop sent.
   */
  wireHeadersPending?: boolean;
  responseHeaders?: Record<string, string>;
  postData?: string;
  /** The request has a body, which `postData` lacks when Chrome left it out. */
  hasPostData?: boolean;
  initiator?: {
    type: string;
    url?: string;
    lineNumber?: number;
    requestId?: string;
    stack?: string[];
  };
  /** ISO timestamp, from CDP wallTime. */
  startedDateTime: string;
  /** Monotonic CDP timestamp of requestWillBeSent, in seconds. */
  startTs: number;
  durationMs?: number;
  fromCache?: boolean;
  encodedDataLength?: number;
  /**
   * The whole response was received: Network.loadingFinished arrived, or the
   * page got every byte of a no-store fetch() body that the response declared.
   */
  finished?: boolean;
  failed?: boolean;
  errorText?: string;
}

interface CdpCallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface CdpStackTrace {
  callFrames?: CdpCallFrame[];
  parent?: CdpStackTrace;
}

interface CdpInitiator {
  type?: string;
  url?: string;
  lineNumber?: number;
  requestId?: string;
  stack?: CdpStackTrace;
}

const MAX_INITIATOR_FRAMES = 10;

/**
 * The initiator with its call stack cut to the first frames that have a URL.
 * Line and column numbers are 1-based; CDP's are 0-based.
 */
export function initiatorSummary(raw: unknown): NetworkRequestRecord["initiator"] {
  if (!raw || typeof raw !== "object") return undefined;
  const initiator = raw as CdpInitiator;
  const frames = framesWithUrl(initiator.stack);
  return {
    type: initiator.type ?? "other",
    url: initiator.url || undefined,
    lineNumber: initiator.lineNumber != null ? initiator.lineNumber + 1 : undefined,
    requestId: initiator.requestId,
    stack: frames.length ? frames.map(formatFrame) : undefined,
  };
}

function framesWithUrl(stack: CdpStackTrace | undefined): CdpCallFrame[] {
  const frames: CdpCallFrame[] = [];
  for (let trace = stack; trace && frames.length < MAX_INITIATOR_FRAMES; trace = trace.parent) {
    frames.push(...(trace.callFrames ?? []).filter((f) => f.url));
  }
  return frames.slice(0, MAX_INITIATOR_FRAMES);
}

function formatFrame(frame: CdpCallFrame): string {
  const line = (frame.lineNumber ?? 0) + 1;
  const column = (frame.columnNumber ?? 0) + 1;
  return `${frame.functionName || "(anonymous)"} ${frame.url}:${line}:${column}`;
}

/**
 * Where the last network-capture-start began in this tab's log, as a sequence
 * number: a record numbered higher was created after it. A stop keeps the
 * mark and adds where it ended, so a wait reads only the records between.
 */
interface ChromiumCaptureMark {
  lastSeq: number;
  stoppedSeq?: number;
}

export interface NetworkManager {
  /** Oldest first; capped at MAX_RECORDS, evicting the oldest. */
  requests(): NetworkRequestRecord[];
  /** The kept records created after sequence number `seq`, oldest first, each with its number. */
  requestsAfter(seq: number): Array<{ seq: number; record: NetworkRequestRecord }>;
  /** The sequence number of the newest record evicted, 0 before the first: every record up to it is gone. */
  evictedThrough(): number;
  get(requestId: string): NetworkRequestRecord | undefined;
  /** Marks where a capture starts: the records created from now on come after it. */
  startCapture(): ChromiumCaptureMark;
  /** Marks where the started capture ends; undefined when it was never started. */
  stopCapture(): ChromiumCaptureMark | undefined;
  captureMark(): ChromiumCaptureMark | undefined;
  /** Enables the Network domain; called on connect and after a tab switch. */
  reattach(): Promise<void>;
  /** Conditions are per target, so `reattach` applies them again to the new tab. */
  setConditions(conditions: CdpNetworkConditions): Promise<void>;
  /** True while the stored conditions shape traffic, false after a reset. */
  throttled(): boolean;
  dispose(): void;
}

const MAX_RECORDS = 1000;

const shapesTraffic = (c: CdpNetworkConditions): boolean =>
  c.offline || c.latency > 0 || c.downloadThroughput >= 0 || c.uploadThroughput >= 0;

/**
 * The length of a body that Chrome may never report the end of, as the page gets it.
 * Chrome sends loadingFinished for a no-store response only once the page reads its
 * body. The length is the Content-Length, unless a Transfer-Encoding frames the body
 * instead or a Content-Encoding makes the page get it decoded, in another length.
 */
function unreadBodyLength(headers: Record<string, string> | undefined): number | undefined {
  let length: string | undefined;
  let noStore = false;
  for (const [name, value] of Object.entries(headers ?? {})) {
    const header = name.toLowerCase();
    if (header === "transfer-encoding") return undefined;
    if (header === "content-encoding" && value.trim().toLowerCase() !== "identity") {
      return undefined;
    }
    if (header === "content-length") length = value.trim();
    if (header === "cache-control") {
      noStore ||= value.split(/[,\n]/).some((d) => d.trim().toLowerCase() === "no-store");
    }
  }
  return noStore && length !== undefined && /^\d+$/.test(length) ? Number(length) : undefined;
}

export function createNetworkManager(deps: { cdp: CDPClient }): NetworkManager {
  const { cdp } = deps;
  const order: string[] = [];
  const byId = new Map<string, NetworkRequestRecord>();
  // The sequence number of each kept record, in creation order.
  const seqOf = new Map<string, number>();
  let lastSeq = 0;
  let evictedSeq = 0;
  let mark: ChromiumCaptureMark | undefined;
  let conditions: CdpNetworkConditions | null = null;
  /** The bytes of each declared body that the page has not got yet. */
  const bodyBytesLeft = new WeakMap<NetworkRequestRecord, number>();
  /**
   * The request headers of each hop (a redirect starts the next one under the same
   * requestId): `set`, the ones the page set, from each requestWillBeSent, and `wire`,
   * the ones sent on the wire, from each ExtraInfo event, both in arrival order. Either
   * may come first. The hops in `noWire` never reached the network, as an internal
   * HSTS redirect, so get no ExtraInfo; the others get one each, in order. Whether the
   * latest hop reached the network is known only from its response (`responded`,
   * `none` when it said no ExtraInfo comes, as for one from the cache) or its end:
   * until then, an ExtraInfo event may belong to the hop after it.
   */
  const hopsOf = new WeakMap<
    NetworkRequestRecord,
    {
      set: Array<Record<string, string>>;
      wire: Array<Record<string, string>>;
      noWire: Set<number>;
      responded?: true;
      none?: true;
    }
  >();

  function noteHeaders(
    rec: NetworkRequestRecord,
    change:
      | { kind: "set"; headers: Record<string, string> | undefined; previousHasWire?: boolean }
      | { kind: "wire"; headers: Record<string, string> | undefined }
      | { kind: "response"; hasExtraInfo: boolean | undefined }
      | { kind: "ended" }
  ): void {
    const of = hopsOf.get(rec) ?? { set: [], wire: [], noWire: new Set<number>() };
    hopsOf.set(rec, of);
    if (change.kind === "set") {
      of.set.push(change.headers ?? {});
      if (change.previousHasWire === false) of.noWire.add(of.set.length - 2);
    } else if (change.kind === "wire") {
      of.wire.push(change.headers ?? {});
    } else if (change.kind === "response") {
      of.responded = true;
      if (change.hasExtraInfo === false) of.none = true;
    }
    // Only the hop whose request event came, which the record's URL names: an
    // ExtraInfo event that came first waits for its hop.
    const hop = of.set.length - 1;
    if (hop < 0) return;
    let index = hop;
    for (const skipped of of.noWire) if (skipped < hop) index--;
    const wire = of.wire[index];
    rec.requestHeaders = { ...of.set[hop], ...wire };
    // A request that ended gets no more of them, whatever it was owed.
    const ended = rec.finished || rec.failed;
    const pending = !ended && !of.none && (wire === undefined || !of.responded);
    if (pending) rec.wireHeadersPending = true;
    else delete rec.wireHeadersPending;
  }

  function record(requestId: string): NetworkRequestRecord {
    let rec = byId.get(requestId);
    if (!rec) {
      rec = { requestId, method: "", url: "", startedDateTime: "", startTs: 0 };
      byId.set(requestId, rec);
      seqOf.set(requestId, ++lastSeq);
      order.push(requestId);
      if (order.length > MAX_RECORDS) {
        const evicted = order.shift();
        if (evicted) {
          evictedSeq = seqOf.get(evicted) ?? evictedSeq;
          byId.delete(evicted);
          seqOf.delete(evicted);
        }
      }
    }
    return rec;
  }

  function onEvent(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case "Network.requestWillBeSent": {
        const r = (params.request ?? {}) as {
          method?: string;
          url?: string;
          headers?: Record<string, string>;
          postData?: string;
          hasPostData?: boolean;
        };
        const rec = record(params.requestId as string);
        rec.method = r.method ?? rec.method;
        rec.url = r.url ?? rec.url;
        if (r.postData != null) rec.postData = r.postData;
        if (r.hasPostData) rec.hasPostData = true;
        rec.resourceType = (params.type as string) ?? rec.resourceType;
        rec.initiator = initiatorSummary(params.initiator) ?? rec.initiator;
        rec.startTs = (params.timestamp as number) ?? rec.startTs;
        if (params.wallTime) {
          rec.startedDateTime = new Date((params.wallTime as number) * 1000).toISOString();
        }
        noteHeaders(rec, {
          kind: "set",
          headers: r.headers,
          ...(params.redirectResponse
            ? { previousHasWire: params.redirectHasExtraInfo as boolean | undefined }
            : {}),
        });
        break;
      }
      case "Network.responseReceived": {
        const resp = (params.response ?? {}) as {
          status?: number;
          statusText?: string;
          mimeType?: string;
          headers?: Record<string, string>;
          fromDiskCache?: boolean;
        };
        const rec = record(params.requestId as string);
        rec.status = resp.status;
        rec.statusText = resp.statusText;
        rec.mimeType = resp.mimeType;
        if (resp.headers) rec.responseHeaders = { ...(rec.responseHeaders ?? {}), ...resp.headers };
        rec.fromCache = resp.fromDiskCache;
        rec.resourceType = (params.type as string) ?? rec.resourceType;
        noteHeaders(rec, {
          kind: "response",
          hasExtraInfo: params.hasExtraInfo as boolean | undefined,
        });
        // Only a fetch(): Chrome reads the body of any other request itself.
        const length = params.type === "Fetch" ? unreadBodyLength(resp.headers) : undefined;
        if (length !== undefined) bodyBytesLeft.set(rec, length);
        break;
      }
      // For a fetch() whose response is not stored (Cache-Control: no-store), Chrome
      // sends loadingFinished only once the page reads the body to its end, and never
      // for a body the page leaves unread. Such a body ended once the page got all of it.
      case "Network.dataReceived": {
        const rec = byId.get(params.requestId as string);
        const left = rec ? bodyBytesLeft.get(rec) : undefined;
        if (rec && left !== undefined) {
          const after = left - (params.dataLength as number);
          bodyBytesLeft.set(rec, after);
          if (after <= 0 && !rec.finished) {
            rec.finished = true;
            noteHeaders(rec, { kind: "ended" });
            // Chrome stamps the loadingFinished of a body read later with when its
            // last byte arrived, so this is the duration it reports then.
            const at = params.timestamp as number | undefined;
            if (rec.startTs && at !== undefined) rec.durationMs = (at - rec.startTs) * 1000;
          }
        }
        break;
      }
      // The *ExtraInfo events carry on-the-wire headers (Authorization, Set-Cookie, …)
      // the base events omit, and may arrive before them — hence `record()`, not `get()`.
      case "Network.requestWillBeSentExtraInfo": {
        const rec = record(params.requestId as string);
        noteHeaders(rec, {
          kind: "wire",
          headers: params.headers as Record<string, string> | undefined,
        });
        break;
      }
      case "Network.responseReceivedExtraInfo": {
        const h = params.headers as Record<string, string> | undefined;
        if (h) {
          const rec = record(params.requestId as string);
          rec.responseHeaders = { ...(rec.responseHeaders ?? {}), ...h };
        }
        break;
      }
      case "Network.loadingFinished": {
        const rec = byId.get(params.requestId as string);
        if (rec) {
          rec.finished = true;
          noteHeaders(rec, { kind: "ended" });
          rec.encodedDataLength = params.encodedDataLength as number;
          if (rec.startTs) rec.durationMs = ((params.timestamp as number) - rec.startTs) * 1000;
        }
        break;
      }
      case "Network.loadingFailed": {
        const rec = byId.get(params.requestId as string);
        if (rec) {
          rec.failed = true;
          noteHeaders(rec, { kind: "ended" });
          rec.errorText = params.errorText as string;
          rec.resourceType = (params.type as string) ?? rec.resourceType;
        }
        break;
      }
    }
  }

  cdp.events.on("event", onEvent);

  return {
    requests: () => order.map((id) => byId.get(id)).filter((r): r is NetworkRequestRecord => !!r),
    requestsAfter: (seq) =>
      order.flatMap((id) => {
        const at = seqOf.get(id);
        const rec = byId.get(id);
        return at !== undefined && at > seq && rec ? [{ seq: at, record: rec }] : [];
      }),
    evictedThrough: () => evictedSeq,
    get: (requestId: string) => byId.get(requestId),
    startCapture: () => (mark = { lastSeq }),
    stopCapture: () => {
      if (mark && mark.stoppedSeq === undefined) mark = { ...mark, stoppedSeq: lastSeq };
      return mark;
    },
    captureMark: () => mark,
    reattach: async () => {
      await cdp.send("Network.enable").catch(() => {});
      if (conditions) {
        await cdp.send("Network.emulateNetworkConditions", conditions).catch(() => {});
      }
    },
    setConditions: async (next) => {
      await cdp.send("Network.emulateNetworkConditions", next);
      conditions = next;
    },
    throttled: () => conditions !== null && shapesTraffic(conditions),
    dispose: () => {
      cdp.events.off("event", onEvent);
      cdp.send("Network.disable").catch(() => {});
    },
  };
}
