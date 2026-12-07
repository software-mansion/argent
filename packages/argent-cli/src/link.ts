import * as p from "@clack/prompts";
import * as path from "node:path";
import pc from "picocolors";
import { argentHomeDir } from "@argent/configuration-core";
import {
  assertPrivateArgentHome,
  readLinkConfig,
  writeLinkConfig,
  clearLinkConfig,
  formatToolsServerUrl,
  parseLinkTarget,
  type LinkConfig,
} from "@argent/tools-client";
import { parsePort, parseOrStartFlagError, StartFlagError } from "./server.js";
import { parseCommandArgs, type OptionSpecs } from "./command-args.js";
import { ARGENT_HOME_LEGEND } from "./argent-home-help.js";
import { syncLinkedServerPreferences } from "./remote-preferences.js";

interface LinkFlags {
  host: string | null;
  port: number | null;
  token: string | null;
  /** Canonical URL when a full http(s):// or argent:// target was given. */
  url: string | null;
  yes: boolean;
  noVerify: boolean;
  syncPreferences: boolean;
  help: boolean;
}

interface UnlinkFlags {
  yes: boolean;
  help: boolean;
}

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "::0", ""]);

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function validateHost(raw: string): string {
  const trimmed = raw.trim();
  if (WILDCARD_HOSTS.has(trimmed)) {
    throw new StartFlagError(
      `--host ${trimmed === "" ? '""' : trimmed} is a bind address, not a connect address — use 127.0.0.1 or the actual reachable host.`
    );
  }
  return trimmed;
}

function validateConnectPort(raw: string): number {
  // parsePort allows 0 (bind = "pick a free port"); you can't connect to port 0.
  const port = parsePort(raw);
  if (port === 0) {
    throw new StartFlagError(`--port must be 1..65535 for a connect target, got "${raw}"`);
  }
  return port;
}

const LINK_OPTIONS = {
  "help": { kind: "boolean", alias: "h" },
  "yes": { kind: "boolean", alias: "y" },
  "no-verify": { kind: "boolean" },
  "no-sync-preferences": { kind: "boolean" },
  "host": { kind: "value" },
  "port": { kind: "value", alias: "p" },
  "token": { kind: "value" },
} as const satisfies OptionSpecs;

export function parseLinkFlags(argv: string[]): LinkFlags {
  const { positionals, options } = parseOrStartFlagError(() =>
    parseCommandArgs(argv, LINK_OPTIONS)
  );
  const flags: LinkFlags = {
    host: null,
    port: null,
    token: null,
    url: null,
    yes: options.yes === true,
    noVerify: options["no-verify"] === true,
    syncPreferences: options["no-sync-preferences"] !== true,
    help: options.help === true,
  };

  // The one optional positional is a pairing string / URL. parseLinkTarget
  // throws on a malformed argent:// or http(s):// target and returns null for
  // anything it doesn't recognize.
  if (positionals.length > 1) {
    throw new StartFlagError(`Unexpected argument "${positionals[1]}"`);
  }
  const target = positionals[0];
  if (target !== undefined) {
    const parsed = parseLinkTarget(target);
    if (!parsed) {
      throw new StartFlagError(
        `Unrecognized argument "${target}". Expected an argent://… pairing string, ` +
          `an http(s):// URL, or flags (see --help).`
      );
    }
    flags.host = validateHost(parsed.host);
    flags.port = validateConnectPort(String(parsed.port));
    flags.url = parsed.url;
    if (parsed.token) flags.token = parsed.token;
  }
  // Explicit flags refine the target.
  if (options.host !== undefined) flags.host = validateHost(options.host as string);
  if (options.port !== undefined) flags.port = validateConnectPort(options.port as string);
  if (options.token === "") throw new StartFlagError("--token requires a value");
  if (options.token !== undefined) flags.token = options.token as string;

  return flags;
}

const UNLINK_OPTIONS = {
  help: { kind: "boolean", alias: "h" },
  yes: { kind: "boolean", alias: "y" },
} as const satisfies OptionSpecs;

export function parseUnlinkFlags(argv: string[]): UnlinkFlags {
  const { positionals, options } = parseOrStartFlagError(() =>
    parseCommandArgs(argv, UNLINK_OPTIONS)
  );
  if (positionals.length > 0) {
    throw new StartFlagError(`Unexpected argument "${positionals[0]}"`);
  }
  return { yes: options.yes === true, help: options.help === true };
}

function printLinkHelp(): void {
  console.log(`Usage: argent link [<target>] [flags]

Route argent client requests (argent tools / run / mcp) to a remote tool-server
instead of auto-spawning a local one. The target is persisted to <argent-home>/link.json
and survives shell restarts.

<target> may be:
  - argent://[<token>@]<host>:<port>   the string \`argent server start\` prints
  - http(s)://<host>[:<port>][/path]   a full URL — use this for a reverse proxy
                                       or tunnel (ngrok, cloudflared, nginx). The
                                       scheme and any path prefix are preserved;
                                       requests go to <url>/tools.

The easiest LAN path is to paste the connection string from \`argent server start\`:
  argent link argent://<token>@10.0.0.42:3001
For a tunnel, point at its public URL and pass the server's token:
  argent link https://argent.example.com --token <token>

Resolution order for the tool-server URL:
  1. ARGENT_TOOLS_URL environment variable (highest precedence)
  2. <argent-home>/link.json (this command)
  3. Auto-spawn a local tool-server (default)
${ARGENT_HOME_LEGEND}

Flags:
  --host <h>        Remote host or IP to connect to. Prompts interactively if
                    omitted. Wildcards (0.0.0.0, ::) are bind addresses, not
                    connect targets, and are rejected — use 127.0.0.1 or the
                    actual reachable host.
  --port, -p <n>    Remote port (1..65535). Defaults to 3001. Prompts if omitted.
  --token <t>       Bearer token for a server that enforces auth. Usually
                    supplied inside the argent:// string instead.
  --no-verify       Skip the pre-flight GET /tools health check.
  --no-sync-preferences
                    Do not overlay portable local preferences on the linked
                    server process. Sync is enabled by default.
  --yes, -y         Non-interactive. Requires --host (port defaults to 3001).
                    Fails if --host is missing.
  --help, -h        Show this help.

Examples:
  argent link argent://ab12…c2@10.0.0.42:3001   Pair from a server-start string.
  argent link https://argent.example.com --token ab12…c2
                                             Link through an HTTPS tunnel/proxy.
  argent link                                Interactive prompts for host and port.
  argent link --host 10.0.0.42 --port 3001   Confirms interactively, then saves.
  argent link --host 10.0.0.42 --token ab12…c2 --yes
                                             Non-interactive, authenticated.
  argent link --host 10.0.0.42 --yes --no-verify
                                             Saves immediately, no health check.

Security:
  The token (if any) is stored 0600 and sent as a bearer header. An http:// link
  has no TLS — treat any non-loopback http link as trusted-network-only. Prefer
  an https:// tunnel/proxy when crossing untrusted networks.

Notes:
  - If ARGENT_TOOLS_URL is also set in your environment, it overrides the link.
  - Portable, live server preferences are overlaid for the remote process
    lifetime by default. Remote config files are not changed. Server-owned,
    startup-only, and client-only settings are never copied.
  - To stop using the remote target, run \`argent unlink\`.
  - \`argent server start/stop/status\` manage the local tool-server lifecycle
    and are unaffected by linking.
  - Restart your editor (Claude / Cursor / VS Code) afterwards — a running
    \`argent mcp\` process caches the target at startup and won't pick up the
    new link until it's relaunched.
`);
}

function printUnlinkHelp(): void {
  console.log(`Usage: argent unlink [flags]

Remove the persisted remote tool-server link (<argent-home>/link.json) and return
to default local auto-spawn behaviour.
${ARGENT_HOME_LEGEND}

Flags:
  --yes, -y     Skip the confirmation prompt.
  --help, -h    Show this help.

Examples:
  argent unlink         Confirms, then removes the link.
  argent unlink --yes   Removes without confirmation. Safe in scripts.

Notes:
  - No-op (exit 0) if no link is currently set.
  - If ARGENT_TOOLS_URL is also set in your environment, it still takes
    precedence after unlinking — unset it manually for fully local behaviour.
  - This does not stop or start any tool-server process. Use
    \`argent server stop\` if you also want to terminate a running local server.
  - Preferences already synced to the remote process remain active until that
    process restarts or another \`argent link\` sync replaces them.
  - Restart your editor afterwards — a running \`argent mcp\` process won't
    revert to local auto-spawn until it's relaunched.
`);
}

async function promptHost(existing: LinkConfig | null, initial?: string): Promise<string> {
  const hostInput = await p.text({
    message: "Remote host or IP to connect to",
    placeholder: existing?.host ?? "127.0.0.1",
    initialValue: initial ?? existing?.host,
    validate(value) {
      if (!value || !value.trim()) return "Host cannot be empty.";
      const trimmed = value.trim();
      if (WILDCARD_HOSTS.has(trimmed)) {
        return `${trimmed} is a bind address, not a connect address — use 127.0.0.1 or the actual reachable host.`;
      }
    },
  });
  if (p.isCancel(hostInput)) {
    p.cancel("Link cancelled.");
    process.exit(0);
  }
  return (hostInput as string).trim();
}

async function promptPort(existing: LinkConfig | null, initial?: number): Promise<number> {
  const defaultPort = initial ?? existing?.port ?? 3001;
  const portInput = await p.text({
    message: "Remote port",
    placeholder: String(defaultPort),
    initialValue: String(defaultPort),
    validate(value) {
      if (!value || !value.trim()) return "Port cannot be empty.";
      try {
        validateConnectPort(value.trim());
      } catch (err) {
        if (err instanceof StartFlagError) return err.message;
        throw err;
      }
    },
  });
  if (p.isCancel(portInput)) {
    p.cancel("Link cancelled.");
    process.exit(0);
  }
  return validateConnectPort((portInput as string).trim());
}

async function preflightHealth(
  url: string,
  token?: string
): Promise<{ ok: boolean; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const res = await fetch(`${url}/tools`, {
      signal: controller.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    // Cancel the (large) /tools body so undici frees the keep-alive socket now;
    // an unread body keeps it ref'd until the server's ~5s idle keepAliveTimeout,
    // delaying process exit.
    await res.body?.cancel().catch(() => {});
    if (!res.ok) {
      const hint =
        res.status === 401
          ? " — the server requires a token; pass --token or use the argent:// link from `server start`"
          : res.status === 403
            ? " — the server refused this host (DNS-rebinding guard); reach it by its bind host or start it with --host"
            : "";
      return { ok: false, error: `${res.status} ${res.statusText}${hint}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function printRestartHint(): void {
  console.log(
    pc.dim("Restart your editor to apply the change to any running `argent mcp` session.")
  );
}

function printSecurityCaveat(host: string, token: string | undefined, url: string): void {
  if (isLoopback(host)) return;
  const tls = url.startsWith("https://");
  if (tls) {
    if (!token) {
      process.stderr.write(
        pc.yellow(
          `WARNING: ${host} is reached over HTTPS but with NO token — anyone who can ` +
            `reach the URL can drive the server. Pair with a token.\n`
        )
      );
    }
    return;
  }
  if (token) {
    process.stderr.write(
      pc.dim(
        `Note: ${host} is reached over plain HTTP (bearer-token auth, no TLS). ` +
          `Keep this link to a trusted network or VPN, or front it with an https:// tunnel.\n`
      )
    );
    return;
  }
  process.stderr.write(
    pc.yellow(
      `WARNING: linked target ${host} is non-loopback and has NO token — tool calls ` +
        `travel over plain HTTP with no auth. Treat this link as trusted-network-only, ` +
        `or pair with a token (start the server without --no-auth).\n`
    )
  );
}

export async function link(argv: string[]): Promise<void> {
  let flags: LinkFlags;
  try {
    flags = parseLinkFlags(argv);
  } catch (err) {
    if (err instanceof StartFlagError) {
      console.error(`Error: ${err.message}\n`);
      printLinkHelp();
      process.exit(2);
    }
    throw err;
  }

  if (flags.help) {
    printLinkHelp();
    return;
  }
  assertPrivateArgentHome();

  if (flags.yes && flags.host === null) {
    console.error("Error: --yes requires --host (port defaults to 3001).\n");
    printLinkHelp();
    process.exit(2);
  }

  const existing = await readLinkConfig();

  let host: string;
  if (flags.host !== null) {
    host = flags.host;
  } else {
    p.intro(pc.bgCyan(pc.black(" argent link ")));
    if (existing) {
      p.log.info(`Current link: ${pc.cyan(existing.url)} (${existing.createdAt})`);
    }
    host = await promptHost(existing);
  }

  let port: number;
  if (flags.port !== null) {
    port = flags.port;
  } else if (flags.yes) {
    port = 3001;
  } else {
    port = await promptPort(existing);
  }

  // Resolve token: an explicit --token / argent:// URL wins; otherwise reuse
  // the existing link's token when re-pointing at the same target, so a bare
  // `argent link` re-run doesn't silently drop authentication.
  const resolveToken = (): string | undefined =>
    flags.token ??
    (existing && existing.host === host && existing.port === port ? existing.token : undefined);
  let token = resolveToken();

  // A full http(s):// target keeps its own scheme and path prefix; --host/--port
  // builds a plain http://host:port.
  let url = flags.url ?? formatToolsServerUrl(host, port);

  // Overwrite confirmation (interactive only). Re-linking the same target with
  // the same token needs no confirmation: it re-syncs preferences.
  const sameUrl = existing?.url === url;
  if (!flags.yes && existing && !(sameUrl && existing.token === token)) {
    const overwrite = await p.confirm({
      message: sameUrl
        ? `Replace the token for ${pc.cyan(url)}?`
        : `Replace existing link ${pc.dim(existing.url)} with ${pc.cyan(url)}?`,
      initialValue: true,
    });
    if (p.isCancel(overwrite) || !overwrite) {
      p.cancel("Link cancelled.");
      process.exit(0);
    }
  }

  if (!flags.noVerify) {
    while (true) {
      const spinnerActive = !flags.yes;
      let spinner: ReturnType<typeof p.spinner> | null = null;
      if (spinnerActive) {
        spinner = p.spinner();
        spinner.start(`Verifying tool-server at ${url}...`);
      }
      const result = await preflightHealth(url, token);
      if (result.ok) {
        if (spinner) spinner.stop(pc.green("Tool-server reachable."));
        break;
      }

      if (spinner) spinner.stop(pc.red("Verification failed."));
      const detail = result.error ? ` (${result.error})` : "";

      if (flags.yes) {
        // Non-interactive: can't prompt, so fail fast.
        console.error(
          `Error: pre-flight GET ${url}/tools failed${detail}. ` +
            `Make sure the remote tool-server is running, or pass --no-verify to skip.`
        );
        process.exit(1);
      }

      p.log.error(`pre-flight GET ${url}/tools failed${detail}.`);

      const action = await p.select({
        message: "How would you like to proceed?",
        options: [
          { value: "retry", label: "Retry verification" },
          { value: "modify", label: "Modify host and port, then retry" },
          { value: "skip", label: "Skip verification and save anyway" },
          { value: "cancel", label: "Cancel" },
        ],
        initialValue: "retry",
      });

      if (p.isCancel(action) || action === "cancel") {
        p.cancel("Link cancelled.");
        process.exit(0);
      }
      if (action === "skip") break;
      if (action === "modify") {
        host = await promptHost(existing, host);
        port = await promptPort(existing, port);
        url = formatToolsServerUrl(host, port);
        // A token inherited from the old same-target link must not follow the
        // user to a different host. An explicitly supplied --token still wins.
        token = resolveToken();
      }
    }
  }

  // Verification may have changed the target through the interactive
  // "Modify host and port" path, so compare the final URL when reporting what
  // was saved rather than reusing the pre-verification result.
  const sameTarget = existing?.url === url;
  const cfg: LinkConfig = {
    url,
    host,
    port,
    createdAt: new Date().toISOString(),
    ...(token ? { token } : {}),
  };
  try {
    await writeLinkConfig(cfg);
  } catch (err) {
    const linkFile = path.join(argentHomeDir(), "link.json");
    const reason = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
    console.error(`argent: cannot write ${linkFile}: ${reason}`);
    process.exit(1);
  }

  if (sameTarget) {
    console.log(`${pc.green("✓")} Link refreshed: ${pc.cyan(url)}`);
  } else if (existing) {
    console.log(`${pc.green("✓")} Link updated: ${pc.dim(existing.url)} → ${pc.cyan(url)}`);
  } else {
    console.log(`${pc.green("✓")} Linked: ${pc.cyan(url)}`);
  }
  if (token)
    console.log(
      pc.dim(`  auth: token stored in ${path.join(argentHomeDir(), "link.json")} (0600)`)
    );
  if (flags.syncPreferences) {
    const syncResult = await syncLinkedServerPreferences(url, token);
    if (syncResult.status === "synced") {
      const detail = syncResult.telemetryDisabled ? " (including telemetry opt-out)" : "";
      console.log(pc.dim(`  preferences: synced${detail}`));
    } else if (syncResult.status === "unsupported") {
      console.log(pc.dim("  preferences: remote server does not support sync; link saved anyway"));
    } else {
      console.log(pc.yellow(`  preferences: sync failed (${syncResult.error}); link saved anyway`));
    }
  }
  printSecurityCaveat(host, token, url);
  if (process.env.ARGENT_TOOLS_URL) {
    console.log(
      pc.yellow(
        `Note: ARGENT_TOOLS_URL=${process.env.ARGENT_TOOLS_URL} is set in your environment ` +
          `and takes precedence over the link.`
      )
    );
  }
  printRestartHint();
}

export async function unlink(argv: string[]): Promise<void> {
  let flags: UnlinkFlags;
  try {
    flags = parseUnlinkFlags(argv);
  } catch (err) {
    if (err instanceof StartFlagError) {
      console.error(`Error: ${err.message}\n`);
      printUnlinkHelp();
      process.exit(2);
    }
    throw err;
  }

  if (flags.help) {
    printUnlinkHelp();
    return;
  }

  const existing = await readLinkConfig();
  if (!existing) {
    console.log("Not currently linked — already using local tool-server.");
    return;
  }

  if (!flags.yes) {
    const confirmed = await p.confirm({
      message: `Remove link to ${pc.cyan(existing.url)}?`,
      initialValue: true,
    });
    if (p.isCancel(confirmed) || !confirmed) {
      p.cancel("Unlink cancelled.");
      process.exit(0);
    }
  }

  await clearLinkConfig();

  console.log(`${pc.green("✓")} Unlinked from ${pc.dim(existing.url)}.`);
  if (process.env.ARGENT_TOOLS_URL) {
    console.log(
      pc.yellow(
        `The env var ARGENT_TOOLS_URL is also set in your shell (=${process.env.ARGENT_TOOLS_URL}) ` +
          `and takes precedence — unset it manually if you want fully local behaviour.`
      )
    );
  }
  printRestartHint();
}
