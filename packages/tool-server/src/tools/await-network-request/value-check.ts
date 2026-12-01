/**
 * A value criterion of await-network-request: a check of one value of a
 * request, such as a field of its JSON body or a claim of a JWT in it. The
 * comparators are those of an e2e `assert: { output: ... }`.
 */
import { z } from "zod";
import { SECRET_PLACEHOLDER_RE } from "@argent/configuration-core";
import type { ToolContext } from "@argent/registry";
import { resolveSecretPlaceholders } from "../../utils/secrets";
import { evaluateValueCheck, isValuePath, lookupPath, type Lookup } from "../flows/flow-output";
import type { BodyText } from "../network/network-request";

const COMPARATORS = ["equals", "contains", "matches", "exists"] as const;
type Comparator = (typeof COMPARATORS)[number];

const PATH_HELP = "keys and array indexes joined by dots, e.g. `data.items.0.id`";

const valueFields = {
  path: z
    .string()
    .optional()
    .describe(`JSON field specified as ${PATH_HELP}. Omit to use the whole body.`),
  claim: z
    .string()
    .optional()
    .describe(
      "Dot-separated JWT payload claim, such as `consents.analytics`. Accepts a `Bearer ` prefix and reads the payload without validating the signature."
    ),
  equals: z
    .union([z.string(), z.number(), z.boolean()])
    .optional()
    .describe("Exact, case-sensitive match. Compares numbers and booleans as text."),
  contains: z.string().optional().describe("Case-sensitive substring."),
  matches: z.string().optional().describe("Case-sensitive JavaScript regular expression."),
  exists: z
    .boolean()
    .optional()
    .describe("Use true for a present value or false for a missing or null value."),
};

function refineValueCheck(
  check: Partial<Record<Comparator | "path" | "claim", unknown>>,
  ctx: z.RefinementCtx
): void {
  const given = COMPARATORS.filter((name) => check[name] !== undefined);
  if (given.length !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `give exactly one of ${COMPARATORS.join(", ")}${given.length ? ` (got ${given.join(", ")})` : ""}`,
    });
  }
  for (const key of ["path", "claim"] as const) {
    if (check[key] !== undefined && !isValuePath(check[key])) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `${key} must be ${PATH_HELP}`,
      });
    }
  }
  if (typeof check.matches === "string") {
    const problem = regexProblem(check.matches);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["matches"], message: problem });
  }
}

export const valueCheckSchema = z.object(valueFields).strict().superRefine(refineValueCheck);

/** A check of one request header, by name; a header holds text, so it takes no JSON `path`. */
export const headerCheckSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "a header name, such as authorization")
      // A layer can list a header as an indexed name and value pair, under a key such as "0".
      .refine((name) => !/^\d+$/.test(name), "a header name, not a number")
      .describe(
        "Case-insensitive header name, such as `authorization`. Names of only digits are invalid."
      ),
    claim: valueFields.claim,
    equals: valueFields.equals,
    contains: valueFields.contains,
    matches: valueFields.matches,
    exists: valueFields.exists,
  })
  .strict()
  .superRefine(refineValueCheck);

export type ValueCheckParams = z.infer<typeof valueCheckSchema>;

/** Why `pattern` is not a valid regular expression; its secret placeholders stand for literal text. */
export function regexProblem(pattern: string): string | undefined {
  try {
    new RegExp(pattern.replace(SECRET_PLACEHOLDER_RE, "x"));
    return undefined;
  } catch (err) {
    return `not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** A value check with its secrets filled in, ready to compare. */
export interface ValueCheck {
  path?: string;
  claim?: string;
  test: Comparator;
  /** What the value is compared with, secrets filled in; a boolean for `exists`. */
  expected: string | boolean;
  /** The check as the caller wrote it, placeholders kept, for messages. */
  description: string;
}

type SecretOptions = { clientSecrets?: ToolContext["clientSecrets"] };

/**
 * `text` with each `{{secret:NAME}}` replaced by its value; in a regular
 * expression, by the value escaped, so it matches as literal text. Throws for
 * an unknown name, listing the names that exist.
 */
export function fillSecrets(text: string, regex: boolean, options: SecretOptions): string {
  if (!regex) return resolveSecretPlaceholders(text, options).text;
  return text.replace(SECRET_PLACEHOLDER_RE, (placeholder) =>
    escapeRegExp(resolveSecretPlaceholders(placeholder, options).text)
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

/** A header check with its secrets filled in; `sensitive` hides the header's value in messages. */
export interface HeaderCheck extends ValueCheck {
  /** Lowercase. */
  name: string;
  sensitive: boolean;
}

export function headerCheckOf(
  params: z.infer<typeof headerCheckSchema>,
  options: SecretOptions,
  sensitive: (name: string) => boolean
): HeaderCheck {
  const { name, ...check } = params;
  const lower = name.toLowerCase();
  return { ...valueCheckOf(check, options), name: lower, sensitive: sensitive(lower) };
}

/**
 * The value of header `name` in `headers`, the first map that has it winning.
 * whatwg-fetch gives a `[name, value]` pair as `"0": "name,value"`.
 */
function headerIn(
  headers: ReadonlyArray<Record<string, string>>,
  name: string
): string | undefined {
  for (const map of headers) {
    for (const [key, value] of Object.entries(map)) {
      if (key.toLowerCase() === name) return String(value);
      if (/^\d+$/.test(key) && typeof value === "string") {
        const comma = value.indexOf(",");
        if (comma > 0 && value.slice(0, comma).trim().toLowerCase() === name) {
          return value.slice(comma + 1);
        }
      }
    }
  }
  return undefined;
}

/**
 * Checks `check` against a record's request headers; undefined headers mean
 * the layer gave none, so the check is not judged. The value of a sensitive
 * header, such as an Authorization, stays out of the reason and the value,
 * unless the check reads a claim of it.
 */
export function checkHeader(
  check: HeaderCheck,
  headers: ReadonlyArray<Record<string, string>> | undefined
): ValueVerdict {
  const label = `header ${check.name}`;
  if (!headers) return { verdict: "unknown", reason: `${label}: the layer gave no headers` };
  const value = headerIn(headers, check.name);
  const source: BodyText = value === undefined ? { kind: "none" } : { kind: "text", text: value };
  const verdict = checkValue(check, source, label);
  if (value === undefined) {
    // Only `exists: false` holds for a header that was not sent, and there is no value to hide.
    const reason = `${label} was not sent`;
    return verdict.verdict === "pass"
      ? { verdict: "pass", reason, value: "" }
      : { verdict: "fail", reason };
  }
  if (!check.sensitive || check.claim !== undefined) return verdict;
  const hidden = `the value of the sensitive ${label} stays hidden`;
  return verdict.verdict === "pass"
    ? { verdict: "pass", reason: hidden, value: "[REDACTED]" }
    : { verdict: verdict.verdict, reason: `${label} does not match (${hidden})` };
}

export function valueCheckOf(params: ValueCheckParams, options: SecretOptions): ValueCheck {
  const test = COMPARATORS.find((name) => params[name] !== undefined)!;
  const raw = params[test]!;
  const expected =
    test === "exists" ? raw === true : fillSecrets(String(raw), test === "matches", options);
  const target = [params.path, params.claim !== undefined ? `JWT claim ${params.claim}` : undefined]
    .filter(Boolean)
    .join(" ");
  const wanted =
    test === "exists"
      ? raw === true
        ? "exists"
        : "is absent"
      : `${test} ${JSON.stringify(String(raw))}`;
  return {
    ...(params.path !== undefined ? { path: params.path } : {}),
    ...(params.claim !== undefined ? { claim: params.claim } : {}),
    test,
    expected,
    description: `${target ? `${target} ` : ""}${wanted}`,
  };
}

/** The payload of a JWS compact token, with an optional `Bearer ` scheme before it. */
export function jwtPayload(
  token: string
): { ok: true; payload: unknown } | { ok: false; why: string } {
  const compact = token.trim().replace(/^bearer\s+/i, "");
  const parts = compact.split(".");
  if (parts.length !== 3) {
    return {
      ok: false,
      why: `is not a JWT: it has ${parts.length} dot-separated part${parts.length === 1 ? "" : "s"}, a signed JWT has 3`,
    };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(parts[1]!)) {
    return { ok: false, why: "is not a JWT: its payload is not base64url" };
  }
  try {
    const payload = parseJson(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, why: "is not a JWT: its payload is not a JSON object" };
    }
    return { ok: true, payload };
  } catch {
    return { ok: false, why: "is not a JWT: its payload is not JSON" };
  }
}

/**
 * `pass` and `fail` judge the value; `unknown` says argent could not read the
 * whole value, so the check is not judged.
 */
export type ValueVerdict =
  | { verdict: "pass"; reason: string; value: string }
  | { verdict: "fail"; reason: string }
  | { verdict: "unknown"; reason: string };

/** The text of a looked-up value, for the result. */
type SourceReviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

/**
 * JSON text as values, where an integer too large for a number keeps its digits as a
 * string, so that a comparison sees the number the server sent.
 */
function parseJson(text: string): unknown {
  const keepDigits: SourceReviver = (_key, value, context) =>
    typeof value === "number" &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source) &&
    String(value) !== context.source
      ? context.source
      : value;
  return (JSON.parse as (text: string, reviver: SourceReviver) => unknown)(text, keepDigits);
}

function textOf(hit: Lookup): string {
  if (!hit.found) return "";
  return typeof hit.value === "string" ? hit.value : JSON.stringify(hit.value);
}

/**
 * Checks `check` against a value of a request: `source` is its text, as a body
 * gives it, and `label` names it in the reason, such as `response body`.
 */
export function checkValue(check: ValueCheck, source: BodyText, label: string): ValueVerdict {
  if (source.kind === "unknown")
    return { verdict: "unknown", reason: `${label}: ${source.reason}` };
  let at = label;
  let hit: Lookup;
  if (source.kind === "none") {
    hit = { found: false, why: `${label} is empty` };
  } else if (source.kind === "binary") {
    hit =
      check.path === undefined && check.claim === undefined
        ? { found: true, value: `[binary${source.mimeType ? ` ${source.mimeType}` : ""}]` }
        : {
            found: false,
            why: `${label} is binary${source.mimeType ? ` (${source.mimeType})` : ""}`,
          };
    if (check.test !== "exists" && hit.found) {
      return {
        verdict: "fail",
        reason: `${label} is binary${source.mimeType ? ` (${source.mimeType})` : ""}`,
      };
    }
  } else if (check.path !== undefined) {
    let json: unknown;
    try {
      json = parseJson(source.text);
      hit = lookupPath(json, check.path, label);
      at = `${label}.${check.path}`;
    } catch {
      hit = { found: false, why: `${label} is not JSON` };
    }
  } else {
    hit = { found: true, value: source.text };
  }
  if (check.claim !== undefined && hit.found) {
    if (typeof hit.value !== "string") {
      hit = { found: false, why: `${at} is not a string, so it is not a JWT` };
    } else {
      const decoded = jwtPayload(hit.value);
      hit = decoded.ok
        ? lookupPath(decoded.payload, check.claim, `${at} JWT`)
        : { found: false, why: `${at} ${decoded.why}` };
      at = `${at} JWT ${check.claim}`;
    }
  }
  const { ok, reason } = evaluateValueCheck(check.test, check.expected, hit, at);
  return ok ? { verdict: "pass", reason, value: textOf(hit) } : { verdict: "fail", reason };
}
