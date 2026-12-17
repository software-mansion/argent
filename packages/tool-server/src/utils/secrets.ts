import { FAILURE_CODES, type ClientSecrets } from "@argent/registry";
import { InvalidToolInputError } from "./capability";
import {
  callerSecretPlacementAdvice,
  clientSecretPlacementAdvice,
  clientSecretSource,
  describeSecretSources,
  lookupPlaceholderSecret,
  secretNames,
  secretPlacementAdvice,
  secretSources,
  SECRET_PLACEHOLDER_RE,
  type SecretSource,
  type SecretSourceOptions,
} from "@argent/configuration-core";

/**
 * Server-side secret placeholders for text-entry tools.
 *
 * A plaintext credential in an agent-composed tool call enters the model's
 * context, the MCP call log, the event log and any recorded flow YAML.
 * `{{secret:NAME}}` crosses those boundaries verbatim and is substituted only
 * in the tool's `execute`, the last hop before the device.
 *
 * Which names resolve is owned by {@link secretSources}: only values the user
 * deliberately exposed to argent, so a prompt-injected agent cannot exfiltrate
 * arbitrary host secrets through the mechanism.
 */

export type { SecretSourceOptions };

/** Copied in packages/argent-tools-client/src/auto-capture.ts, which cannot depend on this package. */
export const SECRET_PLACEHOLDER_MARKER = "{{secret:";

/** Names (never values) of all secrets currently exposed to argent. */
export function availableSecretNames(options: SecretSourceOptions = {}): string[] {
  return secretNames(secretSources(options));
}

interface ResolvedSecretText {
  /** The input with every placeholder replaced by its secret value. */
  text: string;
  /** The substituted secrets; empty when the input had none. */
  secrets: Array<{ name: string; value: string }>;
}

/**
 * Replace every `{{secret:NAME}}` in `text` with its value. An unknown name
 * rejects with the *names* of available secrets and the sources consulted —
 * never a value — so an agent can self-correct.
 *
 * The source chain is built lazily and once per call: text with no placeholder
 * never touches the filesystem, and several placeholders resolve against one
 * snapshot. `clientSecrets` (a tool's `ctx.clientSecrets`) lead the chain, and
 * are the whole chain when `exclusive`: a call from a client on this machine
 * resolves only what that client looked up, never this process's own working
 * directory or environment, which belong to whichever client started it.
 */
export function resolveSecretPlaceholders(
  text: string,
  options: SecretSourceOptions & { clientSecrets?: ClientSecrets } = {}
): ResolvedSecretText {
  const secrets: Array<{ name: string; value: string }> = [];
  const client = options.clientSecrets;
  const exclusive = client?.exclusive === true;
  let sources: SecretSource[] | undefined;
  const resolved = text.replace(SECRET_PLACEHOLDER_RE, (_placeholder, rawName: string) => {
    sources ??= [
      ...(client ? [clientSecretSource(client)] : []),
      ...(exclusive ? [] : secretSources(options)),
    ];
    const { name, value } = lookupPlaceholderSecret(rawName, sources);
    if (value === undefined) {
      if (exclusive) throw unknownCallerSecret(rawName, name, client);
      const names = secretNames(sources);
      // A linked client sends values with `forward-secrets` on, or only those of
      // its `--secrets-file` with it off; this host cannot tell which.
      const where = client
        ? `the required secret ${name} was not provided: the argent client sent secret values ` +
          `with this call but none for ${name}, and no source on the machine running the ` +
          `tool-server defines it either`
        : `no source on the machine running the tool-server defines ${name}`;
      throw new InvalidToolInputError(
        `Unknown secret "${rawName}" — ${where}. ` +
          `Available secrets: ${names.length ? names.join(", ") : "(none)"}.\n` +
          `Sources consulted, first match wins:\n${describeSecretSources(sources)}\n` +
          (client ? clientSecretPlacementAdvice(name) : secretPlacementAdvice(name, options)),
        {
          error_code: FAILURE_CODES.SECRET_PLACEHOLDER_UNKNOWN,
          failure_stage: "secret_placeholder_resolution",
          error_kind: "validation",
        }
      );
    }
    if (!secrets.some((s) => s.name === name)) secrets.push({ name, value });
    return value;
  });
  return { text: resolved, secrets };
}

/**
 * The error for a name the client on this machine did not define. It lists the
 * client's own sources, as `argent secrets` run where the call started would,
 * since those are the only ones this call reads.
 */
function unknownCallerSecret(
  rawName: string,
  name: string,
  client: ClientSecrets
): InvalidToolInputError {
  const sources = client.sources ?? [];
  const names = [...new Set([...secretNames(sources), ...client.keys()])].sort();
  const listed =
    sources.length > 0
      ? `Sources the client consulted, first match wins:\n${describeSecretSources(sources)}\n`
      : "";
  return new InvalidToolInputError(
    `Unknown secret "${rawName}" — the argent client that sent this call (the \`argent\` command, ` +
      `or the MCP server of the agent's session) found no ${name} in its environment, its ` +
      `project or the secrets.env of its Argent home. The tool-server does not read its own. ` +
      `Available secrets: ${names.length ? names.join(", ") : "(none)"}.\n` +
      listed +
      callerSecretPlacementAdvice(name),
    {
      error_code: FAILURE_CODES.SECRET_PLACEHOLDER_UNKNOWN,
      failure_stage: "secret_placeholder_resolution",
      error_kind: "validation",
    }
  );
}

/**
 * Shorter fragments would match ordinary text too often to redact by. Longer
 * ones still can (`postgres://` from a database URL) and are redacted anyway:
 * a marker where no secret was printed costs less than a leaked fragment.
 */
export const MIN_FRAGMENT = 6;

/**
 * Replace each secret in `text` with `{{secret:NAME}}`: the whole value, and
 * any fragment of it at least {@link MIN_FRAGMENT} characters long, since what
 * reaches a log is often wrapped, truncated or cut by a size limit. A shorter
 * value only matches whole. Best effort: it knows the raw, URL-encoded and
 * JSON-escaped spellings, not every encoding a caller could apply.
 */
export function redactSecrets(
  text: string,
  secrets: ReadonlyArray<{ name: string; value: string }>
): string {
  return secretRedactor(secrets)(text);
}

export interface SecretRedactor {
  (text: string, opts?: { cut?: boolean }): string;
  /** Which secret owns each position of `text`; opaque, for {@link SecretRedactor.render}. */
  claims(text: string, opts?: { cut?: boolean }): Int32Array;
  /** `text` with each run of positions one secret owns replaced by its marker. */
  render(text: string, owner: Int32Array): string;
  readonly names: ReadonlySet<string>;
}

export interface SecretRedactorOptions {
  /**
   * For ambient redaction of app output (network traffic, debugger console logs,
   * JS evaluation results, and Chromium storage/cookies), where the secret set
   * holds every value exposed to argent rather than only the secrets one step
   * named: only whole values are found, in the spellings of {@link spellingsOf}
   * plus those of {@link dataSpellingsOf}. No fragment is looked for inside the
   * text, since a 6-character fragment of an ambient password such as
   * `password1` would hit every `"password"` key or log word. A value shorter
   * than {@link MIN_FRAGMENT} counts only where it stands alone (see
   * {@link standsAlone}), so a PIN `4821` is not found in the id `14821`. A
   * marker already in the text is left as it is, so a second pass does not
   * nest markers. With `cut`, the longest start of a spelling that ends the
   * text is redacted, a start shorter than {@link MIN_FRAGMENT} only after a
   * character that is not a letter or a digit.
   */
  wholeValues?: boolean;
}

/**
 * {@link redactSecrets} with the secrets indexed once, for a caller that
 * redacts many strings. `cut` says the text ends where a size limit cut it: a
 * fragment of a secret shorter than {@link MIN_FRAGMENT} at the very end is
 * then redacted too, since the limit, not the script, decided where it stops.
 */
export function secretRedactor(
  secrets: ReadonlyArray<{ name: string; value: string }>,
  options: SecretRedactorOptions = {}
): SecretRedactor {
  const whole = options.wholeValues === true;
  // A lower index wins a contested position, so a value containing another (a
  // host inside a URL) is not split around the shorter one.
  const ordered = secrets
    .filter(({ value }) => value.length > 0)
    .sort((a, b) => b.value.length - a.value.length || (a.name < b.name ? -1 : +(a.name > b.name)));
  const none = ordered.length;
  const spellings = ordered.map(({ value }) => [
    ...(whole ? dataSpellingsOf(value) : spellingsOf(value)),
  ]);
  // Ids rise as entries are visited, so the first one a window records wins.
  const windows = new Map<string, number>();
  if (!whole)
    spellings.forEach((forms, id) => {
      for (const spelling of forms) {
        for (let i = 0; i + MIN_FRAGMENT <= spelling.length; i++) {
          const window = spelling.slice(i, i + MIN_FRAGMENT);
          if (!windows.has(window)) windows.set(window, id);
        }
      }
    });

  const wholeClaims = (
    text: string,
    cut: boolean,
    owner: Int32Array,
    claim: (from: number, to: number, id: number) => void
  ) => {
    spellings.forEach((forms, id) => {
      const short = ordered[id].value.length < MIN_FRAGMENT;
      for (const spelling of forms) {
        for (let at = text.indexOf(spelling); at !== -1; at = text.indexOf(spelling, at + 1)) {
          if (!short || standsAlone(text, at, at + spelling.length)) {
            claim(at, at + spelling.length, id);
          }
        }
        if (!cut) continue;
        for (let n = Math.min(spelling.length - 1, text.length); n > 0; n--) {
          const at = text.length - n;
          if (!text.endsWith(spelling.slice(0, n))) continue;
          if ((n >= MIN_FRAGMENT && !short) || startsAlone(text, at)) claim(at, text.length, id);
          break;
        }
      }
    });
    // A marker already in the text keeps its characters, whichever value they spell.
    for (const marker of text.matchAll(SECRET_PLACEHOLDER_RE)) {
      owner.fill(none, marker.index, marker.index + marker[0].length);
    }
  };

  const claims = (text: string, opts: { cut?: boolean } = {}): Int32Array => {
    const owner = new Int32Array(text.length).fill(none);
    if (none === 0) return owner;
    const claim = (from: number, to: number, id: number) => {
      for (let i = from; i < to; i++) owner[i] = Math.min(owner[i], id);
    };
    if (whole) {
      wholeClaims(text, opts.cut === true, owner, claim);
      return owner;
    }
    spellings.forEach((forms, id) => {
      for (const spelling of forms) {
        if (spelling.length >= MIN_FRAGMENT) continue;
        for (let at = text.indexOf(spelling); at !== -1; at = text.indexOf(spelling, at + 1)) {
          claim(at, at + spelling.length, id);
        }
      }
    });
    if (windows.size > 0) {
      for (let p = 0; p + MIN_FRAGMENT <= text.length; p++) {
        const id = windows.get(text.slice(p, p + MIN_FRAGMENT));
        if (id !== undefined) claim(p, p + MIN_FRAGMENT, id);
      }
    }
    if (opts.cut) {
      spellings.forEach((forms, id) => {
        for (const spelling of forms) {
          const longest = Math.min(MIN_FRAGMENT - 1, spelling.length - 1, text.length);
          for (let n = longest; n > 0; n--) {
            if (text.endsWith(spelling.slice(0, n))) {
              claim(text.length - n, text.length, id);
              break;
            }
          }
        }
      });
    }
    // A window can begin or end inside a surrogate pair; redact the whole
    // character rather than leave half of it.
    for (let i = 0; i + 1 < text.length; i++) {
      const high = text.charCodeAt(i);
      const low = text.charCodeAt(i + 1);
      if (high < 0xd800 || high > 0xdbff || low < 0xdc00 || low > 0xdfff) continue;
      const id = Math.min(owner[i], owner[i + 1]);
      owner[i] = id;
      owner[i + 1] = id;
      i++;
    }
    return owner;
  };

  const render = (text: string, owner: Int32Array): string => {
    let out = "";
    let copied = 0;
    for (let at = 0; at < text.length; at++) {
      if (owner[at] === none) continue;
      // By name, not entry: a caller may pass several spellings of one secret.
      const { name } = ordered[owner[at]];
      let end = at + 1;
      while (end < text.length && ordered[owner[end]]?.name === name) end++;
      out += `${text.slice(copied, at)}${SECRET_PLACEHOLDER_MARKER}${name}}}`;
      copied = end;
      at = end - 1;
    }
    return copied === 0 ? text : out + text.slice(copied);
  };

  const redact = ((text: string, opts?: { cut?: boolean }) =>
    none === 0 || text.length === 0 ? text : render(text, claims(text, opts))) as SecretRedactor;
  return Object.assign(redact, {
    claims,
    render,
    names: new Set(ordered.map(({ name }) => name)),
  });
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Whether `text[from, to)` has no ASCII letter or digit on either side. An
 * escape right before it (`\n`, `\u0026`, `%20`) stands for a character that is
 * not one, so it counts as a boundary too: `"code\n4821"` holds the value
 * `4821`. A letter outside ASCII is not a letter here.
 */
function standsAlone(text: string, from: number, to: number): boolean {
  return startsAlone(text, from) && (to === text.length || !isAsciiAlnum(text.charCodeAt(to)));
}

function startsAlone(text: string, from: number): boolean {
  if (from === 0 || !isAsciiAlnum(text.charCodeAt(from - 1))) return true;
  const before = text.slice(Math.max(0, from - 6), from);
  return /(?:\\[bfnrt]|\\u[0-9a-fA-F]{4}|%[0-9a-fA-F]{2})$/.test(before);
}

/**
 * The spellings of {@link spellingsOf} and those the common client stacks
 * write into a request: `/` written `\/` (Android's org.json, Foundation's
 * JSONSerialization), `<`, `>`, `&`, `=` and `'` written `\u003c` and so on
 * (Gson's default), DEL and every character outside ASCII written `\u` and 4
 * lowercase hex digits (Python's json), and a form body (`URLSearchParams`,
 * OkHttp's `FormBody`), which percent-encodes all but letters, digits and
 * `*-._` and writes a space `+`. A value the app put in a URL unencoded comes
 * back as a URL parser serializes it (Chrome's records, `new URL`), which
 * escapes only a few characters: see {@link urlSerialized}.
 */
function dataSpellingsOf(value: string): Set<string> {
  const spellings = spellingsOf(value);
  const json = JSON.stringify(value).slice(1, -1);
  const unicodeEscape = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  spellings.add(json.replaceAll("/", "\\/"));
  spellings.add(json.replace(/[<>&='\u2028\u2029]/g, unicodeEscape));
  spellings.add(json.replace(/[\u007f-\uffff]/g, unicodeEscape));
  spellings.add(new URLSearchParams([["", value]]).toString().slice(1));
  for (const escaped of URL_ESCAPED) spellings.add(urlSerialized(value, escaped));
  return spellings;
}

/**
 * The ASCII characters the WHATWG URL standard percent-encodes in a query of
 * an http(s) URL, in a path, with and without `^`, which newer parsers escape
 * too, and in the userinfo (`https://user:password@host`). Controls and
 * characters outside ASCII are escaped in all of them.
 */
const URL_ESCAPED = [/[ "#<>']/, /[ "#<>?`{}]/, /[ "#<>?`{}^]/, /[ "#<>?`{}/:;=@[\\\]^|]/];

/** `value` as a URL parser writes it where it escapes the ASCII characters `escaped` matches. */
function urlSerialized(value: string, escaped: RegExp): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code > 0x20 && code < 0x7f && !escaped.test(char)) {
      out += char;
      continue;
    }
    // encodeURIComponent leaves some of these as they are, such as `'`.
    if (code < 0x80) {
      out += `%${code.toString(16).toUpperCase().padStart(2, "0")}`;
      continue;
    }
    try {
      out += encodeURIComponent(char);
    } catch {
      // A lone surrogate, which a parser writes as the replacement character.
      out += "%EF%BF%BD";
    }
  }
  return out;
}

function spellingsOf(value: string): Set<string> {
  const spellings = new Set([value, JSON.stringify(value).slice(1, -1)]);
  try {
    spellings.add(encodeURIComponent(value));
  } catch {
    // A lone surrogate has no URL encoding, so nothing can print one.
  }
  return spellings;
}

/**
 * Scrub resolved secret values from an error before it propagates — a backend
 * failure can echo its input (Android typing surfaces the device-side
 * `input text` command line). Mutates message/stack in place to preserve the
 * error's class, and with it the HTTP status and telemetry mapping.
 */
export function redactSecretsFromError(
  err: unknown,
  secrets: ReadonlyArray<{ name: string; value: string }>
): unknown {
  // Each value is looked for as written and lowercased, since a URL's scheme
  // and host are case-insensitive and come back lowercased; each of those with
  // only its spaces and non-ASCII text escaped, as a device prints a URL; and
  // every one of these shell-quoted, as a command line carries each `'` as `'\''`.
  const forms = secrets.flatMap(({ name, value }) => {
    const values = new Set([value, value.toLowerCase()]);
    for (const v of [...values]) {
      try {
        values.add(encodeURI(v));
      } catch {
        // A lone surrogate has no URL encoding, so nothing can print one.
      }
    }
    for (const v of [...values]) values.add(v.replaceAll("'", "'\\''"));
    return [...values].map((v) => ({ name, value: v }));
  });
  const scrub = (s: string) => redactSecrets(s, forms);
  if (err instanceof Error) {
    err.message = scrub(err.message);
    if (err.stack) err.stack = scrub(err.stack);
    return err;
  }
  if (typeof err === "string") return scrub(err);
  return err;
}

/**
 * `redactSecretsFromError` on `err` and on each error of its cause chain, which
 * the agent sees too. The depth bound stops a cyclic chain.
 */
export function redactSecretsFromErrorChain(
  err: unknown,
  secrets: ReadonlyArray<{ name: string; value: string }>
): void {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 8; depth++) {
    redactSecretsFromError(e, secrets);
    e = e.cause;
  }
}
