import { secretSources } from "@argent/configuration-core";
import type { ToolContext } from "@argent/registry";
import { MIN_FRAGMENT, secretRedactor, type SecretRedactor } from "./secrets";
import { receivedSecrets, receivedSecretsVersion } from "./received-secrets";
import { typedSecrets, typedSecretsVersion } from "./typed-secrets";

/**
 * App-data tool results (network captures, debugger console logs, JS evaluation
 * results, and Chromium storage/cookies) can carry a secret value an agent typed
 * or passed via `{{secret:NAME}}`. These helpers put the placeholder back in
 * place of the value while keeping Argent's own identifiers and error text out
 * of ambient redaction.
 */

type AppSecret = { name: string; value: string };

/**
 * The values of every secret exposed to argent: the secrets the client sent
 * with this call (an e2e run passes them to each step), every value of every
 * secret source of this process (also one an earlier source shadows), the
 * values clients sent with earlier calls (see `receivedSecrets`: a client on
 * this machine looks secrets up itself, so this process's sources may not hold
 * them), and the values typed on each device (see `typedSecrets`), so an edit
 * of a secrets file does not bring back a value already in a field. Read fresh
 * on each call, so an edited secrets file applies to the next one.
 */
export function appSecrets(ctx?: Pick<ToolContext, "clientSecrets">): AppSecret[] {
  const secrets: AppSecret[] = [];
  for (const [name, value] of ctx?.clientSecrets ?? []) secrets.push({ name, value });
  for (const source of secretSources()) {
    for (const [name, value] of source.values) secrets.push({ name, value });
  }
  return [...secrets, ...receivedSecrets(), ...typedSecrets()];
}

export interface AppRedactorOptions {
  /**
   * Also redact individual lines of multi-line secrets (such as PEM keys) when
   * redacting line-oriented output like native device logs. Only lines with at
   * least `MIN_FRAGMENT` non-whitespace characters are added, avoiding false
   * positives on short punctuation or digits.
   */
  splitMultiline?: boolean;
}

function expandMultilineSecrets(secrets: readonly AppSecret[]): AppSecret[] {
  const expanded: AppSecret[] = [];
  for (const secret of secrets) {
    expanded.push(secret);
    if (!/[\r\n]/.test(secret.value)) continue;
    for (const part of secret.value.split(/\r?\n/)) {
      const trimmed = part.trim();
      if (trimmed.length < MIN_FRAGMENT) continue;
      expanded.push({ name: secret.name, value: part });
      if (trimmed !== part) expanded.push({ name: secret.name, value: trimmed });
    }
  }
  return expanded;
}

/**
 * One whole-value redactor over `secrets`, so the longest value wins where two
 * overlap. A value under 2 names is named by the first: for `appSecrets`,
 * the client, then the sources in the order a placeholder resolves, then typing.
 */
export function appRedactorOf(
  secrets: readonly AppSecret[],
  options: AppRedactorOptions = {}
): SecretRedactor {
  const source = options.splitMultiline ? expandMultilineSecrets(secrets) : secrets;
  const byValue = new Map<string, string>();
  for (const { name, value } of source) {
    if (value.length > 0 && !byValue.has(value)) byValue.set(value, name);
  }
  return secretRedactor(
    [...byValue].map(([value, name]) => ({ name, value })),
    { wholeValues: true }
  );
}

/** A fresh redactor for `appSecrets(ctx)`. */
export function appSecretRedactor(
  ctx?: Pick<ToolContext, "clientSecrets">,
  options?: AppRedactorOptions
): SecretRedactor {
  return appRedactorOf(appSecrets(ctx), options);
}

const DEFAULT_CACHE_TTL_MS = 1_000;

/**
 * A cached redactor for high-frequency event streams such as debugger console
 * logs, avoiding a filesystem walk and dotenv parse on every event. Rebuilds
 * immediately whenever `receivedSecrets` or `typedSecrets` changes, and
 * refreshes file/env sources after `ttlMs`.
 */
export function createCachedAppSecretRedactor(
  ttlMs = DEFAULT_CACHE_TTL_MS,
  options?: AppRedactorOptions
): () => SecretRedactor {
  let cached: SecretRedactor | undefined;
  let cachedAt = 0;
  let cachedReceivedVersion = -1;
  let cachedTypedVersion = -1;
  return () => {
    const now = Date.now();
    const recVer = receivedSecretsVersion();
    const typVer = typedSecretsVersion();
    if (
      cached !== undefined &&
      recVer === cachedReceivedVersion &&
      typVer === cachedTypedVersion &&
      now - cachedAt < ttlMs
    ) {
      return cached;
    }
    cached = appSecretRedactor(undefined, options);
    cachedAt = now;
    cachedReceivedVersion = recVer;
    cachedTypedVersion = typVer;
    return cached;
  };
}

/**
 * A copy of `result` with every string value and every object key redacted,
 * except the values at `keep`: dotted paths from the root, `*` for any array
 * index, naming the tool's own ids or fixed enum values, which a short secret
 * would otherwise break (`rn-net-4821` with a PIN of `4821`). Numbers and
 * booleans are left untouched. The copy matters: a result can share objects
 * with stored records, such as Chromium's `initiator`. A key that redacts to
 * one already present overwrites it.
 */
export function redactAppResult<T>(
  result: T,
  redact: SecretRedactor,
  keep: readonly string[] = []
): T {
  if (redact.names.size === 0) return result;
  const kept = keep.map((path) => path.split("."));
  const walk = (node: unknown, path: string[]): unknown => {
    if (typeof node === "string") {
      return kept.some(
        (k) =>
          k.length === path.length &&
          k.every((p, i) => (p === "*" ? /^\d+$/.test(path[i]) : p === path[i]))
      )
        ? node
        : redact(node);
    }
    if (Array.isArray(node)) return node.map((item, i) => walk(item, [...path, String(i)]));
    if (node === null || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      Object.defineProperty(out, redact(key), {
        value: walk(value, [...path, key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  };
  return walk(result, []) as T;
}
