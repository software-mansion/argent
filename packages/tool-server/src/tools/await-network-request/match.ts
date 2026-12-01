/**
 * The request matcher of await-network-request: which records satisfy the
 * call's criteria, and which come closest when none does.
 */
import type { HeaderCheck, ValueCheck } from "./value-check";

/** The layers the wait reads, as network-capture-start names them. */
export type WaitLayer = "js" | "ios-native" | "android-native" | "macos-native" | "chromium";

/** A request as every layer gives it to the wait: the list fields, never a body. */
export interface WaitRecord {
  /** Opens in view-network-request-details. */
  id: string;
  layer: WaitLayer;
  method: string;
  /** The request's URL; on Chromium, the final URL after a redirect. */
  url: string;
  status?: number;
  /**
   * `headers`: the response arrived and its body has not ended. `lost`: argent
   * stopped seeing the request before it ended (a stop, a dropped agent
   * connection or the app's exit came first), so its outcome is unknown.
   */
  state: "pending" | "headers" | "complete" | "failed" | "lost";
  durationMs?: number;
  errorText?: string;
}

/**
 * A request as a layer read it. `startedAt` is when it started, in epoch
 * milliseconds of the device's clock, which every layer of a device shares:
 * it orders the near misses across layers, and stays out of the result.
 */
export interface LayerRecord extends WaitRecord {
  startedAt?: number;
  /**
   * The request headers, as the layer read them: the ones sent on the wire
   * first, then the ones the app set. They stay out of the result.
   */
  requestHeaders?: Array<Record<string, string>>;
  /** The headers sent on the wire may still come, so a header check is not judged yet. */
  headersPending?: true;
  /** The JS interceptor that recorded the request: a reload counts its ids from 1 again. */
  install?: string;
}

/** The record as the result shows it, without what only the matcher reads. */
export function withoutStart({
  startedAt: _,
  requestHeaders: __,
  install: ___,
  headersPending: ____,
  ...record
}: LayerRecord): WaitRecord {
  return record;
}

type UrlMatch = "contains" | "equals" | "matches";
export type StatusClass = "1xx" | "2xx" | "3xx" | "4xx" | "5xx";
type Outcome = "complete" | "failed" | "any" | "sent";

export interface RequestCriteria {
  /** With its secrets filled in. */
  url: string;
  /** `url` as the caller wrote it, placeholders kept, for messages; when it differs from `url`. */
  urlShown?: string;
  urlMatch: UrlMatch;
  /** `url` compiled, for `matches`: at the first test, as each poll tests every record again. */
  regex?: RegExp;
  method?: string;
  status?: number | StatusClass;
  outcome: Outcome;
  /** Checks of a request header and the bodies, judged only for a record that meets every other criterion. */
  header?: HeaderCheck;
  requestBody?: ValueCheck;
  responseBody?: ValueCheck;
}

export type Criterion = "url" | "method" | "status" | "outcome" | BodyCriterion;
/** The value checks, judged after the other criteria: a header's, and the bodies'. */
export type BodyCriterion = "header" | "requestBody" | "responseBody";
export const BODY_CRITERIA: readonly BodyCriterion[] = ["header", "requestBody", "responseBody"];

/** What the body checks found of a record that met the other criteria. */
export interface BodyJudgement {
  /** The body checks that failed, or could not be judged. */
  mismatch: BodyCriterion[];
  /** Why, in a few words; it quotes the app's data. */
  reason?: string;
}

export interface NearMiss extends WaitRecord {
  /** The criteria the request does not meet. */
  mismatch: Criterion[];
  /** Why a body check failed, or was not judged. */
  reason?: string;
}

export const STATUS_CLASSES: readonly StatusClass[] = ["1xx", "2xx", "3xx", "4xx", "5xx"];

function urlMatches(criteria: RequestCriteria, url: string): boolean {
  switch (criteria.urlMatch) {
    case "equals":
      return url.toLowerCase() === criteria.url.toLowerCase();
    case "matches":
      return (criteria.regex ??= new RegExp(criteria.url)).test(url);
    default:
      return url.toLowerCase().includes(criteria.url.toLowerCase());
  }
}

function statusMatches(wanted: number | StatusClass, status: number | undefined): boolean {
  if (status === undefined) return false;
  if (typeof wanted === "number") return status === wanted;
  return Math.floor(status / 100) === Number(wanted[0]);
}

function outcomeMatches(outcome: Outcome, state: WaitRecord["state"]): boolean {
  // Any request that started, whether it ended, is still open, or argent lost its end.
  if (outcome === "sent") return true;
  if (outcome === "complete") return state === "complete";
  if (outcome === "failed") return state === "failed";
  return state === "complete" || state === "failed";
}

/** The criteria `record` fails, in the order the call names them; empty for a match. */
export function mismatches(criteria: RequestCriteria, record: WaitRecord): Criterion[] {
  const failed: Criterion[] = [];
  if (!urlMatches(criteria, record.url)) failed.push("url");
  if (
    criteria.method !== undefined &&
    record.method.toLowerCase() !== criteria.method.toLowerCase()
  ) {
    failed.push("method");
  }
  // A failed request has a status only when its response arrived before it failed.
  if (criteria.status !== undefined && !statusMatches(criteria.status, record.status)) {
    failed.push("status");
  }
  if (!outcomeMatches(criteria.outcome, record.state)) failed.push("outcome");
  return failed;
}

/** The first request, oldest first, that meets every criterion but the body checks. */
export function firstMatch(
  criteria: RequestCriteria,
  records: readonly LayerRecord[]
): WaitRecord | undefined {
  const found = records.find((record) => mismatches(criteria, record).length === 0);
  return found && withoutStart(found);
}

const MAX_NEAR_MISSES = 3;

/** How far apart two layers' starts of one request can be: they record it within milliseconds. */
const SAME_REQUEST_MS = 1_000;

/** The same request as another layer recorded it, which also gives it the same mismatch. */
function sameRequest(a: LayerRecord, b: LayerRecord): boolean {
  return (
    a.layer !== b.layer &&
    a.method.toLowerCase() === b.method.toLowerCase() &&
    a.url === b.url &&
    a.status === b.status &&
    a.state === b.state &&
    // A retry with the same fields starts later.
    (a.startedAt === undefined ||
      b.startedAt === undefined ||
      Math.abs(a.startedAt - b.startedAt) <= SAME_REQUEST_MS)
  );
}

/**
 * The requests that come closest: a matching URL first, then the fewest failed
 * criteria, then the newest by start, across layers. A request that the js
 * layer and a native layer both recorded is listed once: a listed record
 * stands for one record of the other layer at most. `records` is each layer's
 * list, oldest first.
 */
export function nearMisses(
  criteria: RequestCriteria,
  records: readonly LayerRecord[],
  judged: (record: LayerRecord) => BodyJudgement | undefined = () => undefined
): NearMiss[] {
  const ranked = records
    .map((record, index) => {
      const mismatch: Criterion[] = mismatches(criteria, record);
      const body = mismatch.length === 0 ? judged(record) : undefined;
      if (body) mismatch.push(...body.mismatch);
      return { record, mismatch, index, reason: body?.reason };
    })
    .sort(
      (a, b) =>
        Number(a.mismatch.includes("url")) - Number(b.mismatch.includes("url")) ||
        a.mismatch.length - b.mismatch.length ||
        // A record without a start counts as the oldest; NaN, when neither has one, falls through.
        (b.record.startedAt ?? -Infinity) - (a.record.startedAt ?? -Infinity) ||
        b.index - a.index
    );
  const listed: {
    record: LayerRecord;
    mismatch: Criterion[];
    reason?: string;
    twin: boolean;
  }[] = [];
  for (const { record, mismatch, reason } of ranked) {
    if (listed.length === MAX_NEAR_MISSES) break;
    const of = listed.find((entry) => !entry.twin && sameRequest(entry.record, record));
    if (of) of.twin = true;
    else listed.push({ record, mismatch, reason, twin: false });
  }
  return listed.map(({ record, mismatch, reason }) => ({
    ...withoutStart(record),
    mismatch,
    ...(reason !== undefined ? { reason } : {}),
  }));
}

/** URLs in the note are cut to this many characters. */
const NOTE_URL_CHARS = 120;

function shortUrl(url: string): string {
  return url.length > NOTE_URL_CHARS ? `${url.slice(0, NOTE_URL_CHARS)}...` : url;
}

/** What the call asked for, in a few words: `POST, URL containing "/v1/login", status 2xx, complete`. */
export function describeCriteria(criteria: RequestCriteria): string {
  const wanted = shortUrl(criteria.urlShown ?? criteria.url);
  const url =
    criteria.urlMatch === "matches"
      ? `URL matching the regular expression "${wanted}"`
      : `URL ${criteria.urlMatch === "equals" ? "equal to" : "containing"} "${wanted}"`;
  return [
    criteria.method ? criteria.method.toUpperCase() : undefined,
    url,
    criteria.status !== undefined ? `status ${criteria.status}` : undefined,
    criteria.outcome === "any"
      ? "complete or failed"
      : criteria.outcome === "sent"
        ? "sent (in any state)"
        : criteria.outcome,
    criteria.header
      ? `header ${criteria.header.name}${criteria.header.description ? ` ${criteria.header.description}` : ""}`
      : undefined,
    criteria.requestBody ? `request body ${criteria.requestBody.description}` : undefined,
    criteria.responseBody ? `response body ${criteria.responseBody.description}` : undefined,
  ]
    .filter(Boolean)
    .join(", ");
}

/** One request in short form: `GET http://.../json 500 complete (mismatch: status)`. */
export function describeRecord(record: WaitRecord | NearMiss): string {
  const parts = [
    `${record.method || "?"} ${shortUrl(record.url)}`,
    record.status !== undefined ? String(record.status) : undefined,
    record.state,
    record.errorText ? `"${shortUrl(record.errorText)}"` : undefined,
    `[${record.layer} ${record.id}]`,
  ];
  const mismatch =
    "mismatch" in record
      ? ` (mismatch: ${record.mismatch.join(", ")}${record.reason ? `: ${shortUrl(record.reason)}` : ""})`
      : "";
  return `${parts.filter(Boolean).join(" ")}${mismatch}`;
}
