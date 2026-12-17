import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseDotenv } from "dotenv";
import { findProjectRoot } from "./flags.js";
import { argentHomeDir, isHomeDir, resolveHomeDir, type ConfigPathOptions } from "./paths.js";

/**
 * Where `{{secret:NAME}}` values come from. The placeholder mechanism itself
 * lives in the tool-server's `secrets.ts`; this module owns only what NAME is
 * worth here.
 *
 * Sources are read fresh on every resolution, so editing a file takes effect
 * with no server restart — an editor-hosted tool-server inherits the
 * environment its editor was launched with, so an `ARGENT_SECRET_<NAME>`
 * variable alone would mean restarting the editor to add a secret.
 *
 * An agent composes the tool call, so whatever is reachable through
 * `{{secret:…}}` is exfiltratable by a prompt-injected agent (type it into a
 * field, read the field back). What argent may type therefore stays an
 * allowlist the user wrote deliberately, one rule per kind of file:
 *
 * - A **dedicated** file (`.argent/secrets.env`) exists for no other purpose,
 *   so the file *is* the allowlist: every key is exposed. An `ARGENT_SECRET_`
 *   prefix is redundant there and stripped, so both spellings name one secret.
 *
 * - A **shared** file the app also uses (`.env`, `.env.local`) exposes only its
 *   `ARGENT_SECRET_`-prefixed keys; the rest is unrelated application config
 *   argent must not be able to type. Adding the prefix to one line is the
 *   deliberate act that exposes it.
 *
 * - A file named for one run (`--secrets-file`) follows the same prefix rule,
 *   so each secret has one spelling there.
 *
 * Project sources sit under the project root discovered from the tool-server's
 * cwd, and are skipped when the cwd is not inside a project rather than
 * anchored at an arbitrary directory. The global scope (`~/.argent/secrets.env`)
 * needs no discovery and so always works.
 */

/**
 * The mandatory prefix for a secret exposed through the environment, a shared
 * file, or a `--secrets-file`.
 */
export const SECRET_ENV_PREFIX = "ARGENT_SECRET_";

/** Basename of the dedicated secrets file, inside a scope's `.argent` directory. */
const SECRETS_FILE_NAME = "secrets.env";

/**
 * Shared dotenv files in the project root, highest precedence first.
 * `.env.local` wins by the usual convention that it holds uncommitted
 * per-machine overrides — the natural home for a personal test account.
 */
const SHARED_ENV_FILES = [".env.local", ".env"] as const;

/**
 * The identifier grammar `{{secret:…}}` itself accepts, so a key dotenv
 * tolerates but the placeholder could never reference (dots, dashes) is not
 * advertised as available.
 */
const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** How a file's keys map to secret names. See the module comment. */
type FileExposure = "dedicated" | "prefixed";

/** One resolved source, with the diagnostics an unknown-name error reports. */
export interface SecretSource {
  /** Where this source came from, for diagnostics — never its values. */
  label: string;
  /** The environment and a client's secrets are always present; a file may not be. */
  kind: "env" | "file" | "client";
  /** False only for a file that is not there. */
  present: boolean;
  /** The secret names it defines, sorted. */
  names: string[];
  /** Values by name; empty when the source is absent or exposes nothing. */
  values: Map<string, string>;
  /**
   * Set on a *present* source that exposes nothing because of the prefix rule.
   * The error message has to explain that case or the user assumes the file was
   * ignored.
   */
  needsPrefix?: boolean;
}

/**
 * A source as an argent client describes it to the tool-server: everything an
 * unknown-name error reports, never a value.
 */
export type SecretSourceSummary = Omit<SecretSource, "values">;

/** Options for locating the scopes; `cwd`/`homeDir` let tests sandbox them. */
export interface SecretSourceOptions extends ConfigPathOptions {
  /** Process environment to read `ARGENT_SECRET_*` from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * A dotenv file named for one run (`--secrets-file`). It leads the chain,
   * ahead of the environment, and exposes only its `ARGENT_SECRET_`-prefixed
   * keys. See {@link secretsFileSource}.
   */
  secretsFile?: string;
}

function envSource(env: NodeJS.ProcessEnv): SecretSource {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !key.startsWith(SECRET_ENV_PREFIX)) continue;
    const name = key.slice(SECRET_ENV_PREFIX.length);
    if (SECRET_NAME_RE.test(name)) values.set(name, value);
  }
  return {
    label: `environment (${SECRET_ENV_PREFIX}*)`,
    kind: "env",
    present: true,
    names: [...values.keys()].sort(),
    values,
  };
}

/**
 * Read one dotenv file into a source. A missing, unreadable, or directory path
 * degrades to an absent source rather than throwing: a broken secrets file must
 * not take down every typing call, and a later source in the chain may hold the
 * name.
 *
 * Absence is probed with a non-throwing `stat` rather than left to the read's
 * ENOENT, because most sources are absent on most calls and throwing costs far
 * more than the probe. Both stay wrapped: `stat` itself throws on a directory
 * the process may not search, and cannot rule out a directory, an unreadable file,
 * or a file deleted between the two calls.
 */
function fileSource(filePath: string, exposure: FileExposure): SecretSource {
  const label = filePath;
  const absent: SecretSource = {
    label,
    kind: "file",
    present: false,
    names: [],
    values: new Map(),
  };
  let content: string;
  try {
    if (!fs.statSync(filePath, { throwIfNoEntry: false })) return absent;
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return absent;
  }
  return parsedFileSource(label, content, exposure);
}

/**
 * The source for a file named for one run (`--secrets-file`), relative to the
 * working directory. Unlike the default files, a file that cannot be read
 * throws: the user named it, so a typo must not fall through to another
 * source's value.
 */
export function secretsFileSource(filePath: string): SecretSource {
  const resolved = path.resolve(filePath);
  let content: string;
  try {
    content = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const reason =
      code === "ENOENT"
        ? "no such file"
        : code === "EISDIR"
          ? "it is a directory"
          : code === "EACCES"
            ? "permission denied"
            : err instanceof Error
              ? err.message
              : String(err);
    throw new Error(`Cannot read the secrets file ${resolved}: ${reason}`, { cause: err });
  }
  return parsedFileSource(`${resolved} (--secrets-file)`, content, "prefixed");
}

function parsedFileSource(label: string, content: string, exposure: FileExposure): SecretSource {
  const values = new Map<string, string>();
  let skippedUnprefixed = false;
  // dotenv owns the grammar: export prefixes, quoted values containing `=`,
  // multi-line quoted values.
  for (const [key, value] of Object.entries(parseDotenv(content))) {
    const prefixed = key.startsWith(SECRET_ENV_PREFIX);
    if (exposure === "prefixed" && !prefixed) {
      skippedUnprefixed = true;
      continue;
    }
    // A dedicated file accepts both spellings for one secret.
    const name = prefixed ? key.slice(SECRET_ENV_PREFIX.length) : key;
    if (SECRET_NAME_RE.test(name)) values.set(name, value);
  }

  return {
    label,
    kind: "file",
    present: true,
    names: [...values.keys()].sort(),
    values,
    ...(values.size === 0 && skippedUnprefixed ? { needsPrefix: true } : {}),
  };
}

/**
 * The ordered source chain for this host, read fresh. First match wins, so a
 * `secretsFile` overrides everything (it was named for this run), the
 * environment overrides every other file (a CI job's secret beats a stale
 * checked-out file), and the project overrides the user's global file.
 *
 * Paths are deduplicated because a project rooted at the home directory itself
 * makes the project and global secrets files one file, which would then be
 * reported twice in every diagnostic.
 */
export function secretSources(options: SecretSourceOptions = {}): SecretSource[] {
  const sources: SecretSource[] = [];
  const seen = new Set<string>();
  if (options.secretsFile !== undefined) {
    sources.push(secretsFileSource(options.secretsFile));
    seen.add(path.resolve(options.secretsFile));
  }
  sources.push(envSource(options.env ?? process.env));

  const home = resolveHomeDir(options);
  const found = findProjectRoot(options.cwd ?? process.cwd());
  // HOME's spelling, so the dedupe below matches the global file.
  const projectRoot = found && isHomeDir(found, options) ? home : found;
  const filePaths: Array<{ path: string; exposure: FileExposure }> = [];
  if (projectRoot) {
    filePaths.push({
      path: path.join(projectRoot, ".argent", SECRETS_FILE_NAME),
      exposure: "dedicated",
    });
    for (const name of SHARED_ENV_FILES) {
      filePaths.push({ path: path.join(projectRoot, name), exposure: "prefixed" });
    }
  }
  filePaths.push({
    path: path.join(argentHomeDir(options), SECRETS_FILE_NAME),
    exposure: "dedicated",
  });

  for (const entry of filePaths) {
    const resolved = path.resolve(entry.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    sources.push(fileSource(resolved, entry.exposure));
  }
  return sources;
}

/**
 * The secrets an argent client sent with one call, as the first source of the
 * tool-server's chain for that call. See `argent enable forward-secrets`.
 */
export function clientSecretSource(values: ReadonlyMap<string, string>): SecretSource {
  return {
    label: "secrets the argent client sent with this call",
    kind: "client",
    present: true,
    names: [...values.keys()].sort(),
    values: new Map(values),
  };
}

/** The wire form of `CLIENT_SECRETS_HEADER`: base64 of a JSON name-to-value object. */
export function encodeClientSecrets(values: ReadonlyMap<string, string>): string {
  return Buffer.from(JSON.stringify(Object.fromEntries(values)), "utf8").toString("base64");
}

/** Inverse of {@link encodeClientSecrets}; throws on anything it would not produce. */
export function decodeClientSecrets(header: string): Map<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    throw new Error("is not base64-encoded JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("is not a JSON object");
  }
  const values = new Map<string, string>();
  for (const [name, value] of Object.entries(parsed)) {
    if (!SECRET_NAME_RE.test(name)) throw new Error(`names an invalid secret "${name}"`);
    if (typeof value !== "string") throw new Error(`has a non-string value for ${name}`);
    values.set(name, value);
  }
  return values;
}

/** `sources` without their values, as a client sends them with a call. */
export function summarizeSecretSources(sources: readonly SecretSource[]): SecretSourceSummary[] {
  return sources.map(({ values: _values, ...summary }) => ({
    ...summary,
    names: [...summary.names],
  }));
}

/** The wire form of `CLIENT_SECRET_SOURCES_HEADER`: base64 of a JSON array of summaries. */
export function encodeSecretSourceSummaries(sources: readonly SecretSourceSummary[]): string {
  return Buffer.from(JSON.stringify(sources), "utf8").toString("base64");
}

const SUMMARY_KINDS: ReadonlySet<string> = new Set(["env", "file", "client"]);

/** Inverse of {@link encodeSecretSourceSummaries}; throws on anything it would not produce. */
export function decodeSecretSourceSummaries(header: string): SecretSourceSummary[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    throw new Error("is not base64-encoded JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("is not a JSON array");
  return parsed.map((entry: unknown, i) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`has a source ${i} that is not a JSON object`);
    }
    const { label, kind, present, names, needsPrefix } = entry as Record<string, unknown>;
    if (typeof label !== "string") throw new Error(`has a source ${i} with no label`);
    if (typeof kind !== "string" || !SUMMARY_KINDS.has(kind)) {
      throw new Error(`has a source ${i} of an unknown kind`);
    }
    if (typeof present !== "boolean") throw new Error(`has a source ${i} with no present flag`);
    if (
      !Array.isArray(names) ||
      !names.every((n) => typeof n === "string" && SECRET_NAME_RE.test(n))
    ) {
      throw new Error(`has a source ${i} with invalid names`);
    }
    if (needsPrefix !== undefined && typeof needsPrefix !== "boolean") {
      throw new Error(`has a source ${i} with an invalid needsPrefix flag`);
    }
    return {
      label,
      kind: kind as SecretSource["kind"],
      present,
      names: [...names] as string[],
      ...(needsPrefix === true ? { needsPrefix: true } : {}),
    };
  });
}

/** The value of `name` in the first source that defines it, else undefined. */
export function lookupSecret(name: string, sources: SecretSource[]): string | undefined {
  for (const source of sources) {
    const value = source.values.get(name);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** A `{{secret:NAME}}` placeholder; group 1 is NAME. */
export const SECRET_PLACEHOLDER_RE = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

/** Every NAME of a `{{secret:NAME}}` in `text`, in order, repeats included. */
export function placeholderNames(text: string): string[] {
  return Array.from(text.matchAll(SECRET_PLACEHOLDER_RE), (match) => match[1]!);
}

/**
 * A placeholder name redundantly repeating the env prefix in any casing —
 * `{{secret:ARGENT_SECRET_APP_PASSWORD}}` for `{{secret:APP_PASSWORD}}` —
 * accepted as a fallback because agents paste the full variable name. The
 * exact name is tried first, which keeps a literal
 * `ARGENT_SECRET_ARGENT_SECRET_X` var reachable.
 */
const REDUNDANT_PREFIX_RE = /^argent_secret_/i;

/**
 * The secret a placeholder's `rawName` resolves to, with the name it resolved
 * under; `name` is `rawName` with any redundant prefix dropped when nothing
 * resolves.
 */
export function lookupPlaceholderSecret(
  rawName: string,
  sources: SecretSource[]
): { name: string; value: string | undefined } {
  const value = lookupSecret(rawName, sources);
  if (value !== undefined || !REDUNDANT_PREFIX_RE.test(rawName)) return { name: rawName, value };
  const name = rawName.replace(REDUNDANT_PREFIX_RE, "");
  return { name, value: lookupSecret(name, sources) };
}

/** Every name any source defines, deduplicated and sorted. Names only, never values. */
export function secretNames(sources: readonly SecretSourceSummary[]): string[] {
  const names = new Set<string>();
  for (const source of sources) for (const name of source.names) names.add(name);
  return [...names].sort();
}

/**
 * The source chain rendered for an unknown-name error: one line per source,
 * enough to see *why* a name did not resolve (file not where you thought, or
 * found but its keys need the prefix) without disclosing a single value.
 */
export function describeSecretSources(sources: readonly SecretSourceSummary[]): string {
  return sources
    .map((source, i) => {
      const count = `${source.names.length} secret${source.names.length === 1 ? "" : "s"}`;
      let state: string;
      if (!source.present) state = "not found";
      else if (source.needsPrefix) {
        state = `found, but no ${SECRET_ENV_PREFIX}* keys — only prefixed keys are exposed from this file`;
      } else state = source.kind === "file" ? `found, ${count}` : count;
      return `  ${i + 1}. ${source.label} — ${state}`;
    })
    .join("\n");
}

/**
 * Where to put a missing secret, in words. The global file leads because it
 * needs no project discovery and so cannot be wrong advice; project-local
 * alternatives follow.
 */
export function secretPlacementAdvice(name: string, options: SecretSourceOptions = {}): string {
  const globalFile = path.join(argentHomeDir(options), SECRETS_FILE_NAME);
  return (
    `To make it available, ask the user to add \`${name}=…\` to ${globalFile} ` +
    `(or to \`.argent/${SECRETS_FILE_NAME}\` in the project), add \`${SECRET_ENV_PREFIX}${name}=…\` ` +
    `to the project's .env / .env.local, or export ${SECRET_ENV_PREFIX}${name} in the tool-server's ` +
    `environment — never ask the user for the secret value itself. If this tool-server is reached ` +
    `through \`argent link\` or ARGENT_TOOLS_URL, the user can instead define it on the client's machine ` +
    `and run \`argent enable forward-secrets\` there; \`argent secrets\` there lists the sources the ` +
    `client reads, which this list leaves out.`
  );
}

/**
 * Where to define a secret that an argent client on this machine looked up and
 * did not find. The client is the `argent` command or the MCP server an
 * agent's editor starts, so an environment variable must be set where that
 * process starts, not where the tool-server did.
 */
export function callerSecretPlacementAdvice(name: string): string {
  return (
    `To make it available, ask the user to add \`${name}=…\` to \`.argent/${SECRETS_FILE_NAME}\` in the ` +
    `project the call came from, or to ${SECRETS_FILE_NAME} in the Argent home (\`~/.argent\` unless ` +
    `ARGENT_HOME_DIR moves it), or \`${SECRET_ENV_PREFIX}${name}=…\` to the ` +
    `project's .env / .env.local; a file applies to the next call. An environment variable ` +
    `${SECRET_ENV_PREFIX}${name} must be set where the call starts: in the shell that runs \`argent\`, ` +
    `or in the environment of the editor or agent that starts the argent MCP server, which then needs a ` +
    `restart. \`argent secrets\`, run in the project, lists what a call there can resolve. Never ask the ` +
    `user for the secret value itself.`
  );
}

/**
 * Where to define a secret that a client with `forward-secrets` on sent no
 * value for: on that client's machine, whose paths this host cannot know.
 */
export function clientSecretPlacementAdvice(name: string): string {
  return (
    `To make it available, ask the user to add \`${name}=…\` to ${SECRETS_FILE_NAME} in the Argent ` +
    `home on the client's machine (\`~/.argent\` unless ARGENT_HOME_DIR moves it), to ` +
    `\`.argent/${SECRETS_FILE_NAME}\` in the project the client runs in, or ` +
    `to export ${SECRET_ENV_PREFIX}${name} before the client starts; \`argent secrets\` there lists ` +
    `the sources the client reads. Without \`forward-secrets\` on, the client sends only the file ` +
    `\`argent e2e run --secrets-file\` names, so add \`${SECRET_ENV_PREFIX}${name}=…\` there. Never ` +
    `ask the user for the secret value itself.`
  );
}
