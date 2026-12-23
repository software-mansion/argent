import { parseCommandArgs, UsageError, type OptionSpecs } from "./command-args.js";
import * as fs from "node:fs";
import * as readline from "node:readline";
import { constants, networkInterfaces } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import {
  assertPrivateArgentHome,
  killToolServer,
  clientCloudProfile,
  otherToolServersOfBundle,
  findFreePort,
  resolveToolsServerNode,
  spawnToolsServer,
  buildToolsServerEnv,
  isToolsServerHealthy,
  isToolsServerProcessAlive,
  readToolsServerState,
  readAllToolsServerStates,
  readDeviceUsageReport,
  writeToolsServerState,
  writeToolsServerStateSync,
  clearToolsServerState,
  stateFileForBundle,
  formatToolsServerUrl,
  formatLinkUrl,
  healthCheckHost,
  generateAuthToken,
  parseListeningPort,
  STATE_PATHS,
  type ToolsServerPaths,
} from "@argent/tools-client";

const { LOG_FILE } = STATE_PATHS;

// State records are per argent install (per tool-server bundle), so status/stop
// target THIS install's server, never another's.

/** One-line hint listing live tool-servers from other argent installs. */
async function describeForeignServers(ownBundlePath?: string): Promise<string | null> {
  const others = (await readAllToolsServerStates()).filter(
    ({ state }) => state.bundlePath !== ownBundlePath && isToolsServerProcessAlive(state.pid)
  );
  if (others.length === 0) return null;
  const list = others.map(({ state }) => `pid ${state.pid} (${state.bundlePath})`).join(", ");
  return `Note: ${others.length} tool-server(s) from other argent installs: ${list}`;
}

/**
 * The install's other servers, for the one line `status` and `stop` add. A
 * client whose environment names its own tool-server (see
 * `clientCloudProfile`) reaches that one; the others serve other clients.
 * Listed by pid only.
 */
async function describeOtherServersOfInstall(paths?: ToolsServerPaths): Promise<{
  line: string | null;
  servers: Array<{ pid: number; url: string }>;
}> {
  if (!paths) return { line: null, servers: [] };
  const others = await otherToolServersOfBundle(paths.bundlePath, clientCloudProfile());
  const servers = others.map((state) => ({
    pid: state.pid,
    url: formatToolsServerUrl(state.host ?? "127.0.0.1", state.port),
  }));
  if (servers.length === 0) return { line: null, servers };
  const list = servers.map((s) => `pid ${s.pid}`).join(", ");
  return {
    line:
      `Note: this install also runs ${servers.length} tool-server(s) for clients with another environment: ${list}. ` +
      "Run this command in that client's environment to reach one.",
    servers,
  };
}

async function statusCmd(json: boolean, paths?: ToolsServerPaths): Promise<void> {
  const state = await readToolsServerState(paths?.bundlePath, clientCloudProfile());
  const others = await describeOtherServersOfInstall(paths);
  if (!state) {
    const foreign = await describeForeignServers(paths?.bundlePath);
    if (json) {
      console.log(
        JSON.stringify(
          { running: false, ...(others.servers.length ? { otherServers: others.servers } : {}) },
          null,
          2
        )
      );
    } else {
      console.log("tool-server: not running (no state file for this install)");
      if (others.line) console.log(others.line);
      if (foreign) console.log(foreign);
    }
    return;
  }
  const host = state.host ?? "127.0.0.1";
  const alive = isToolsServerProcessAlive(state.pid);
  const healthy = alive ? await isToolsServerHealthy(state.port, host, 2000, state.token) : false;
  if (json) {
    // The token is a secret: report its presence, never its value.
    const { token, ...publicState } = state;
    console.log(
      JSON.stringify(
        {
          running: alive && healthy,
          ...publicState,
          hasToken: !!token,
          alive,
          healthy,
          ...(others.servers.length ? { otherServers: others.servers } : {}),
        },
        null,
        2
      )
    );
    return;
  }
  console.log(`tool-server:`);
  console.log(`  url:        ${formatToolsServerUrl(host, state.port)}`);
  console.log(`  pid:        ${state.pid}`);
  console.log(`  startedAt:  ${state.startedAt}`);
  console.log(`  process:    ${alive ? "alive" : "dead"}`);
  console.log(`  health:     ${healthy ? "ok" : "unreachable"}`);
  if (!alive || !healthy) {
    console.log(`\nState file is stale; next \`argent\` invocation will respawn the server.`);
  }
  if (others.line) console.log(`\n${others.line}`);
}

async function stopCmd(paths?: ToolsServerPaths): Promise<void> {
  const profile = clientCloudProfile();
  const state = await readToolsServerState(paths?.bundlePath, profile);
  const others = await describeOtherServersOfInstall(paths);
  if (!state) {
    console.log("tool-server: not running");
    if (others.line) console.log(others.line);
    const foreign = await describeForeignServers(paths?.bundlePath);
    if (foreign) console.log(`${foreign}\nStop one with: kill <pid>`);
    return;
  }
  if (await killToolServer(paths?.bundlePath, profile)) {
    console.log(`tool-server stopped (pid ${state.pid}).`);
    if (others.line) console.log(others.line);
  } else {
    console.log(
      `tool-server: not running (pid ${state.pid} is gone or not an argent tool-server).`
    );
  }
}

/**
 * When Argent last used each device, from every tool-server in the Argent home,
 * like `getDeviceUsage()` of the SDK. Starts no tool-server and resets no idle
 * timer. Exits 1 when a running tool-server was not read. Throws
 * `UnsafeArgentHomeError` for a refused home, as other commands do.
 */
async function usageCmd(json: boolean): Promise<void> {
  const { devices, unread } = await readDeviceUsageReport();
  devices.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  if (json) {
    console.log(JSON.stringify({ devices, unread }, null, 2));
  } else if (devices.length === 0) {
    // With a tool-server unread, the list is unknown, not empty.
    if (unread.length === 0) console.log("No devices used by a running tool-server.");
  } else {
    const rows = [
      ["DEVICE", "PLATFORM", "LAST USED", "BUSY", "HELD BY"],
      ...devices.map((d) => [
        d.id,
        d.platform ?? "-",
        new Date(d.lastUsedAt).toISOString(),
        d.busy ? "yes" : "no",
        d.heldBy ? `${d.heldBy.session} until ${new Date(d.heldBy.until).toISOString()}` : "-",
      ]),
    ];
    const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
    for (const row of rows) {
      console.log(
        row
          .map((cell, i) => cell.padEnd(widths[i]!))
          .join("  ")
          .trimEnd()
      );
    }
  }
  if (unread.length === 0) return;
  for (const { url, pid, bundlePath, reason } of unread) {
    console.error(
      `argent server usage: could not read the devices of ${url}, pid ${pid} (${bundlePath}): ${reason}.`
    );
  }
  // Not process.exit: it can cut off the JSON on a piped stdout.
  process.exitCode = 1;
}

function logsCmd(follow: boolean): void {
  if (!fs.existsSync(LOG_FILE)) {
    console.log(`No log file at ${LOG_FILE}`);
    return;
  }
  if (!follow) {
    let log: string;
    try {
      log = fs.readFileSync(LOG_FILE, "utf8");
    } catch (err) {
      console.error(`argent server logs: cannot read ${LOG_FILE} (${(err as Error).message}).`);
      process.exit(1);
    }
    process.stdout.write(log);
    return;
  }
  const cannotFollow = (err: Error) => {
    console.error(
      `argent server logs: cannot run \`tail\` to follow the log (${err.message}). ` +
        "Run `argent server logs` without -f to print it."
    );
    process.exit(1);
  };
  // Delegate follow to `tail` rather than reimplementing it; Ctrl-C then exits
  // the way a terminal user expects.
  let child: ChildProcess;
  try {
    child = spawn("tail", ["-f", LOG_FILE], { stdio: "inherit" });
  } catch (err) {
    // Only ENOENT, EACCES, EAGAIN, EMFILE and ENFILE arrive as `error`; Node
    // throws the rest (e.g. ENOEXEC, ELOOP) from spawn() itself.
    return cannotFollow(err as Error);
  }
  // A terminal's Ctrl-C or hangup signals our whole process group, tail
  // included; a SIGTERM or SIGHUP sent to our pid alone would orphan it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    });
  }
  // Mirror tail's exit; signal deaths use the conventional 128+signo code, as
  // runForeground does.
  child.on("exit", (code, signal) =>
    process.exit(code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 0))
  );
  child.on("error", cannotFollow);
}

interface StartFlags {
  port: number | null;
  host: string;
  idleTimeoutMinutes: number;
  detach: boolean;
  force: boolean;
  /** No token minted; the server accepts unauthenticated requests. */
  noAuth: boolean;
  json: boolean;
  help: boolean;
}

export class StartFlagError extends Error {}

const START_OPTIONS = {
  "help": { kind: "boolean", alias: "h" },
  "detach": { kind: "boolean", alias: "d" },
  "force": { kind: "boolean" },
  "no-auth": { kind: "boolean" },
  "json": { kind: "boolean" },
  "port": { kind: "value", alias: "p" },
  "host": { kind: "value" },
  "idle-timeout": { kind: "value" },
} as const satisfies OptionSpecs;

/** Run a parser and surface bad input as this command's error class. */
export function parseOrStartFlagError<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof UsageError) throw new StartFlagError(err.message);
    throw err;
  }
}

export function parseStartFlags(argv: string[]): StartFlags {
  const { positionals, options } = parseOrStartFlagError(() =>
    parseCommandArgs(argv, START_OPTIONS)
  );
  if (positionals.length > 0) {
    throw new StartFlagError(`Unexpected argument "${positionals[0]}"`);
  }
  return {
    port: options.port === undefined ? null : parsePort(options.port as string),
    host: (options.host as string | undefined)?.trim() || "127.0.0.1",
    idleTimeoutMinutes:
      options["idle-timeout"] === undefined ? 0 : parseIdle(options["idle-timeout"] as string),
    detach: options.detach === true,
    force: options.force === true,
    noAuth: options["no-auth"] === true,
    json: options.json === true,
    help: options.help === true,
  };
}

// Digits only: `Number` alone would accept "", signs, decimals, hex and `1e3`.
const NON_NEGATIVE_INT = /^\d+$/;

export function parsePort(raw: string): number {
  if (!NON_NEGATIVE_INT.test(raw) || Number(raw) > 65535) {
    throw new StartFlagError(`--port must be an integer 0..65535, got "${raw}"`);
  }
  return Number(raw);
}

export function parseIdle(raw: string): number {
  if (!NON_NEGATIVE_INT.test(raw)) {
    throw new StartFlagError(`--idle-timeout must be a non-negative integer, got "${raw}"`);
  }
  return Number(raw);
}

function printStartHelp(): void {
  console.log(`Usage: argent server start [flags]

Spawn a long-lived tool-server. Foreground by default so process supervisors
(systemd, Docker, supervisord) can own the lifecycle.

Flags:
  --port, -p <n>          Bind to port <n> (0 = pick a free port). Default: 3001
  --host <h>              Bind address. Default: 127.0.0.1
                          Use 0.0.0.0 to expose on every interface.
  --idle-timeout <m>      Auto-shutdown after <m> idle minutes (0 disables),
                          once no device claim is held until release.
                          Default: 0 (never auto-shutdown).
  --detach, -d            Run as a detached background process and return.
  --force                 If a tool-server is already running, kill it first.
  --no-auth               Disable authentication (no token). Anyone who can
                          reach the port can drive the server. Dev/trusted only.
  --json                  Once the server is listening, print one JSON line
                          with its url, port, pid and token.
  --help, -h              Show this help.

Auth:
  By default the server mints a bearer token and prints a one-line connection
  string. Pair a client by pasting it into \`argent link\`:
      argent link argent://<token>@<host>:<port>
  Pass --no-auth to run without a token (unauthenticated).

Examples:
  argent server start
  argent server start --port 4000
  argent server start --host 0.0.0.0 --port 4000
  argent server start --detach
  argent server start --port 0 --detach --json
  argent server start --host 0.0.0.0 --no-auth
`);
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function isWildcard(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "::0";
}

/** First non-internal IPv4, to suggest a reachable host when bound to a wildcard. */
function primaryLanIPv4(): string | null {
  const ifaces = networkInterfaces();
  for (const addrs of Object.values(ifaces)) {
    for (const ni of addrs ?? []) {
      if (ni.family === "IPv4" && !ni.internal) return ni.address;
    }
  }
  return null;
}

/** Host a client should connect to, given what the server bound to. */
function resolveConnectHost(bindHost: string): string {
  if (isWildcard(bindHost)) return primaryLanIPv4() ?? "127.0.0.1";
  return bindHost;
}

function printReadyJson(bindHost: string, port: number, pid: number, token?: string): void {
  const url = formatToolsServerUrl(healthCheckHost(bindHost), port);
  console.log(JSON.stringify({ url, port, pid, ...(token ? { token } : {}) }));
}

/** Pairing block: the `argent://` connection string plus an explicit-flags fallback. */
function printConnectionInfo(bindHost: string, port: number, token?: string): void {
  const connectHost = resolveConnectHost(bindHost);
  console.log("");
  console.log("  Connect a client:");
  console.log(`      argent link ${formatLinkUrl({ host: connectHost, port, token })}`);
  const flagsForm = token
    ? `argent link --host ${connectHost} --port ${port} --token ${token}`
    : `argent link --host ${connectHost} --port ${port}`;
  console.log(`      (or: ${flagsForm})${token ? "" : "   [unauthenticated]"}`);
  if (isWildcard(bindHost)) {
    console.log(
      `  note: bound to ${bindHost}; ${connectHost} is a best guess — replace it ` +
        `with the address clients actually reach this machine on.`
    );
  }
}

async function ensureNoExistingServer(force: boolean, paths: ToolsServerPaths): Promise<void> {
  const state = await readToolsServerState(paths.bundlePath);
  if (!state) return;
  const alive = isToolsServerProcessAlive(state.pid);
  // Pass the recorded token: an authed server 401s a tokenless probe and reads as
  // unhealthy, which would clear the state and orphan a live server.
  const healthy = alive
    ? await isToolsServerHealthy(state.port, state.host ?? "127.0.0.1", 2000, state.token)
    : false;
  if (alive && healthy && !force) {
    const url = formatToolsServerUrl(state.host ?? "127.0.0.1", state.port);
    throw new StartFlagError(
      `tool-server is already running at ${url} (pid ${state.pid}).\n` +
        `Use \`argent server stop\` first, or pass \`--force\` to replace it.`
    );
  }
  if (alive && force) {
    await killToolServer(paths.bundlePath);
  } else {
    await clearToolsServerState(paths.bundlePath);
  }
}

async function resolvePort(requested: number | null): Promise<number> {
  if (requested === null) return 3001;
  if (requested === 0) return findFreePort();
  return requested;
}

interface RunOptions {
  port: number;
  host: string;
  idleTimeoutMinutes: number;
  token?: string;
}

async function startCmd(argv: string[], paths: ToolsServerPaths | undefined): Promise<void> {
  if (!paths) {
    console.error("argent server start: bundled runtime paths missing — this build is incomplete.");
    process.exit(1);
  }

  let flags: StartFlags;
  try {
    flags = parseStartFlags(argv);
  } catch (err) {
    if (err instanceof StartFlagError) {
      console.error(`Error: ${err.message}\n`);
      printStartHelp();
      process.exit(2);
    }
    throw err;
  }

  if (flags.help) {
    printStartHelp();
    return;
  }
  if (process.env.ARGENT_CLOUD_URL && process.env.ARGENT_CLOUD_API_KEY) {
    console.error(
      "argent server start: ARGENT_CLOUD_URL and ARGENT_CLOUD_API_KEY are not passed to this server. " +
        "A client with them starts and joins a tool-server of its own."
    );
  }

  try {
    assertPrivateArgentHome();
  } catch (err) {
    console.error(`argent server start: ${(err as Error).message}`);
    process.exit(1);
  }

  try {
    await ensureNoExistingServer(flags.force, paths);
  } catch (err) {
    if (err instanceof StartFlagError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const port = await resolvePort(flags.port);

  // --no-auth leaves the token undefined: the tool-server then runs
  // unauthenticated and prints its own warning.
  const token = flags.noAuth ? undefined : generateAuthToken();

  if (!isLoopback(flags.host)) {
    if (token) {
      process.stderr.write(
        `Note: tool-server will be reachable on ${flags.host}:${port} over plain HTTP ` +
          `(bearer-token auth, no TLS). Clients on other machines need the token for ` +
          `every route, including /preview. Keep it to a trusted network or VPN.\n`
      );
    } else {
      process.stderr.write(
        `WARNING: tool-server will be reachable on ${flags.host}:${port} with NO auth ` +
          `(--no-auth) — anyone who can reach the port can drive it. Do not expose ` +
          `to untrusted networks.\n`
      );
    }
  }

  const run = { port, host: flags.host, idleTimeoutMinutes: flags.idleTimeoutMinutes, token };
  if (flags.detach) {
    await runDetached(paths, run, flags.json);
    return;
  }

  await runForeground(paths, run, flags.json);
}

async function runDetached(
  paths: ToolsServerPaths,
  { port, host, idleTimeoutMinutes, token }: RunOptions,
  json: boolean
): Promise<void> {
  const { port: actualPort, pid } = await spawnToolsServer(paths, port, {
    host,
    idleTimeoutMinutes,
    token,
    managed: "cli",
  });
  await writeToolsServerState({
    port: actualPort,
    pid,
    startedAt: new Date().toISOString(),
    bundlePath: paths.bundlePath,
    host,
    // Tags this as explicitly started (possibly supervisor-managed) so the MCP
    // auto-spawn path's kill-before-respawn never terminates it.
    managed: "cli",
    ...(token ? { token } : {}),
  });
  if (json) {
    printReadyJson(host, actualPort, pid, token);
    return;
  }
  const url = formatToolsServerUrl(host, actualPort);
  console.log(`tool-server started: ${url} (pid ${pid})`);
  printConnectionInfo(host, actualPort, token);
  console.log("");
  console.log(`  logs:   ${LOG_FILE}`);
  console.log(`  status: argent server status`);
  console.log(`  stop:   argent server stop`);
}

async function runForeground(
  paths: ToolsServerPaths,
  { port, host, idleTimeoutMinutes, token }: RunOptions,
  json: boolean
): Promise<void> {
  const env = buildToolsServerEnv(paths, port, process.env, {
    host,
    idleTimeoutMinutes,
    token,
    managed: "cli",
  });

  const cannotStart = (err: unknown): never => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`argent server start: failed to spawn tool-server: ${message}`);
    process.exit(1);
  };
  let child: ReturnType<typeof spawn>;
  try {
    // With --json, stdout carries only the ready line; the server's own output
    // moves to stderr.
    child = spawn(resolveToolsServerNode(), [paths.bundlePath, "start"], {
      stdio: json ? ["inherit", "pipe", "inherit"] : "inherit",
      env,
    });
  } catch (err) {
    // Some spawn failures (e.g. ENOEXEC, ELOOP) throw instead of emitting `error`.
    return cannotStart(err);
  }

  // The child has its own SIGINT/SIGTERM handlers that drain HTTP and dispose the
  // registry, so forwarding lets a supervisor stop us cleanly. SIGHUP is caught
  // only to keep us alive to remove the state file. The child has no SIGHUP
  // handler, so it dies as it would from the hangup itself: a graceful shutdown
  // logging to a hung-up terminal spins on EIO and never exits.
  const forward = (signal: NodeJS.Signals) => () => {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  };
  const onInt = forward("SIGINT");
  const onTerm = forward("SIGTERM");
  const onHup = forward("SIGHUP");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onHup);

  // Register state synchronously so a fast child exit (e.g. EADDRINUSE) cannot
  // race the write and leave a stale file pointing at a dead pid.
  let stateWritten = false;
  const childPid = child.pid;
  if (childPid !== undefined) {
    try {
      writeToolsServerStateSync({
        port,
        pid: childPid,
        startedAt: new Date().toISOString(),
        bundlePath: paths.bundlePath,
        host,
        // See runDetached: tag CLI-started servers so auto-spawn won't kill them.
        managed: "cli",
        ...(token ? { token } : {}),
      });
      stateWritten = true;
    } catch {
      /* non-fatal: the run works without the state file */
    }
  }

  let ready = false;
  if (json) {
    readline.createInterface({ input: child.stdout! }).on("line", (line) => {
      process.stderr.write(`${line}\n`);
      const listeningPort = parseListeningPort(line);
      if (ready || listeningPort === null || childPid === undefined) return;
      ready = true;
      printReadyJson(host, listeningPort, childPid, token);
    });
  } else {
    // Print before the child's inherited stdout starts streaming its own
    // "Tools server listening on…" banner and log lines.
    printConnectionInfo(host, port, token);
  }

  await new Promise<void>(() => {
    const cleanup = () => {
      process.removeListener("SIGINT", onInt);
      process.removeListener("SIGTERM", onTerm);
      process.removeListener("SIGHUP", onHup);
      if (stateWritten) {
        // Only while it still names our child: an auto-spawn or another `server
        // start` may have replaced it, and deleting theirs orphans that server.
        const file = stateFileForBundle(paths.bundlePath);
        try {
          const cur = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number };
          if (cur.pid === childPid) fs.unlinkSync(file);
        } catch {
          /* gone, unreadable or unlink failed: the exit code must still mirror the child's */
        }
      }
    };
    // Spawn-level failures (ENOENT, EACCES) emit `error` instead of `exit`; report
    // them as a message rather than an unhandled stack trace.
    child.on("error", (err) => {
      cleanup();
      cannotStart(err);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      // Mirror the child's exit; signal deaths use the conventional 128+signo code.
      const exitCode = code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 0);
      const neverReady = json && !ready;
      if (neverReady) {
        console.error("argent server start: tool-server exited before it was listening.");
      }
      process.exit(neverReady ? exitCode || 1 : exitCode);
    });
  });
}

function signalNumber(signal: NodeJS.Signals): number | null {
  return constants.signals[signal] ?? null;
}

const SUBCOMMAND_HELP = {
  status: `Usage: argent server status [--json]

Show the pid, port, and health of this install's tool-server.

Flags:
  --json                  Print machine-readable JSON.
  --help, -h              Show this help.
`,
  usage: `Usage: argent server usage [--json]

Show when Argent last used each device, from every tool-server running in the
Argent home (ARGENT_HOME_DIR, default ~/.argent). Starts no tool-server and
resets no idle timer.

Exits 1 when a running tool-server could not be read, for example because its
Argent version is too old. Its devices can be in use and are missing from the
list. With --json, those tool-servers are under "unread". To stop one, run
"argent server stop" from its own install, which the path in the message names.

Flags:
  --json                  Print machine-readable JSON: {"devices": [...], "unread": [...]}.
  --help, -h              Show this help.
`,
  stop: `Usage: argent server stop

Terminate this install's tool-server.

Flags:
  --help, -h              Show this help.
`,
  logs: `Usage: argent server logs [-f]

Print the tool-server log (${LOG_FILE}).

Flags:
  --follow, -f            Keep printing new lines until Ctrl-C.
  --help, -h              Show this help.
`,
};

const STATUS_OPTIONS = { json: { kind: "boolean" } } as const satisfies OptionSpecs;
const USAGE_OPTIONS = { json: { kind: "boolean" } } as const satisfies OptionSpecs;
const STOP_OPTIONS = {} as const satisfies OptionSpecs;
const LOGS_OPTIONS = { follow: { kind: "boolean", alias: "f" } } as const satisfies OptionSpecs;

/** The parsed options, or null when `--help` printed the help. */
function parseSubcommandArgs(
  sub: keyof typeof SUBCOMMAND_HELP,
  argv: string[],
  specs: OptionSpecs
): ReturnType<typeof parseCommandArgs>["options"] | null {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(SUBCOMMAND_HELP[sub]);
    return null;
  }
  try {
    const { positionals, options } = parseCommandArgs(argv, specs);
    if (positionals.length > 0) throw new UsageError(`Unexpected argument "${positionals[0]}"`);
    return options;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`Error: ${err.message}\n`);
    console.log(SUBCOMMAND_HELP[sub]);
    process.exit(2);
  }
}

function printServerHelp(): void {
  console.log(`Usage:
  argent server start [flags]     Spawn a long-lived tool-server
  argent server status [--json]   Show tool-server pid, port, and health
  argent server usage [--json]    Show when each device was last used
  argent server stop              Terminate the running tool-server
  argent server logs [-f]         Print (or follow) the tool-server log

Run \`argent server <subcommand> --help\` for its flags.
`);
}

export async function server(
  argv: string[],
  options?: { paths?: ToolsServerPaths }
): Promise<void> {
  const [sub, ...rest] = argv;

  if (!sub || sub === "--help" || sub === "-h") {
    printServerHelp();
    return;
  }

  switch (sub) {
    case "start":
      await startCmd(rest, options?.paths);
      return;
    case "status": {
      const parsed = parseSubcommandArgs("status", rest, STATUS_OPTIONS);
      if (parsed) await statusCmd(parsed.json === true, options?.paths);
      return;
    }
    case "usage": {
      const parsed = parseSubcommandArgs("usage", rest, USAGE_OPTIONS);
      if (parsed) await usageCmd(parsed.json === true);
      return;
    }
    case "stop":
      if (parseSubcommandArgs("stop", rest, STOP_OPTIONS)) await stopCmd(options?.paths);
      return;
    case "logs": {
      const parsed = parseSubcommandArgs("logs", rest, LOGS_OPTIONS);
      if (parsed) logsCmd(parsed.follow === true);
      return;
    }
    default:
      console.error(`Error: Unknown subcommand: server ${sub}\n`);
      printServerHelp();
      process.exit(2);
  }
}
