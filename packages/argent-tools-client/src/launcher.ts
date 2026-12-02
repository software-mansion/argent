import * as net from "node:net";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile, readdir, unlink } from "node:fs/promises";
import {
  argentHomeDir,
  cloudAndroidLeaseHolders,
  parseCloudAndroidCredential,
  writeFileAtomicSync,
} from "@argent/configuration-core";

const STATE_DIR = argentHomeDir();
// Legacy single-slot state file: read (and cleared) for older-argent compat,
// never written — each install now has its own file (see stateFileForBundle).
const STATE_FILE = path.join(STATE_DIR, "tool-server.json");
const LOG_FILE = path.join(STATE_DIR, "tool-server.log");
// Cross-process mutex guarding ensureToolsServer's "decide whether to spawn,
// then spawn" critical section (see acquireSpawnLock).
const LOCK_FILE = path.join(STATE_DIR, "tool-server.lock");

const AUTH_TOKEN_BYTES = 32;
export const AUTH_TOKEN_ENV = "ARGENT_AUTH_TOKEN";

// Idle shutdown for auto-spawned servers only; `argent server start` passes its
// own (0 = never).
const AUTOSPAWN_IDLE_TIMEOUT_MINUTES = 30;

/**
 * Argent Cloud Android credentials, read from the client's environment. Android
 * on Argent Cloud is invitation-only, so these are set only by invited users.
 *
 * A client that has them never talks to the shared tool-server about them:
 * it gets a tool-server of its own for that credential (see
 * {@linkcode ensureToolsServer}), started with the two variables in its
 * environment and authenticated like every auto-spawned server. Its state
 * file is named after an opaque digest of the credential, so another client
 * with the same two variables (an `argent run` in the user's shell) finds and
 * joins it, and a client without them never does. The key itself is never
 * written to a state file, a request or a log.
 */
const CLOUD_URL_ENV = "ARGENT_CLOUD_URL";
const CLOUD_API_KEY_ENV = "ARGENT_CLOUD_API_KEY";

export interface CloudCredential {
  url: string;
  apiKey: string;
}

/**
 * The client's Argent Cloud Android credential, in the spelling the
 * tool-server reads it in, or null when either variable is unset or the URL is
 * unusable. One spelling per router, so `https://h` and `https://h/` reach the
 * same server and its lease.
 */
export function cloudCredential(env: NodeJS.ProcessEnv = process.env): CloudCredential | null {
  const parsed = parseCloudAndroidCredential(env);
  return parsed ? { url: parsed.baseUrl, apiKey: parsed.apiKey } : null;
}

/**
 * The one line a client prints when it talks to a linked tool-server while it
 * has a credential: the link never carries it, so the linked server leases
 * nothing. Null without a credential, so nobody else ever sees it.
 */
export function linkedCloudCredentialNotice(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!cloudCredential(env)) return null;
  return (
    "[argent] ARGENT_CLOUD_URL and ARGENT_CLOUD_API_KEY are not used over a linked tool-server " +
    "(ARGENT_TOOLS_URL or `argent link`): it never receives them. Unlink to use them on this machine."
  );
}

/** Names a credential's tool-server without revealing the credential. */
export function cloudProfileId(credential: CloudCredential): string {
  return createHash("sha256")
    .update(`argent-cloud-android\u0000${credential.url}\u0000${credential.apiKey}`)
    .digest("hex")
    .slice(0, 12);
}

// Passed explicitly: the child inherits this process's env, so an exported
// ARGENT_HOST would bind it away from the url and state file recorded here.
const AUTOSPAWN_HOST = "127.0.0.1";

/**
 * Filesystem locations needed to spawn tool-server. Provided by the consuming
 * package (`@swmansion/argent`), which knows where its bundle lives.
 */
export interface ToolsServerPaths {
  /** Path to the bundled tool-server.cjs */
  bundlePath: string;
  /** Directory containing the simulator-server binary */
  simulatorServerDir: string;
  /** Directory containing the native devtools dylibs */
  nativeDevtoolsDir: string;
  /**
   * Package version frozen at module import. Only a fallback: the version gate
   * re-reads the bundle's package.json on every call (see reusableHandle).
   */
  version?: string;
  /**
   * Project-local devDependency vs global PATH install, classified by the
   * consuming package while its cwd is still meaningful and exported as
   * ARGENT_INSTALL_KIND, so update-argent need not re-infer it from the
   * tool-server's editor-chosen cwd (often `/` or `$HOME`).
   */
  installKind?: "global" | "local";
  /**
   * For a local install, the project root holding the package. Exported as
   * ARGENT_PROJECT_ROOT so `argent update --local` pins the right project
   * instead of the tool-server's editor-chosen cwd.
   */
  installProjectRoot?: string;
}

export interface BuildToolsServerEnvOptions {
  /** Bind host. Omit to keep `baseEnv`'s `ARGENT_HOST`. */
  host?: string;
  /** Idle-timeout minutes (0 disables). Omit to keep `baseEnv`'s value. */
  idleTimeoutMinutes?: number;
  /**
   * Auth token, exported as `ARGENT_AUTH_TOKEN` so the tool-server enforces
   * `Authorization: Bearer <token>`. Omit (or pass empty) to run it
   * unauthenticated (`argent server start --no-auth`).
   */
  token?: string;
  /** Who manages the server's lifecycle. `cli` servers keep the consent path for updates. */
  managed?: "autospawn" | "cli";
  /** Only for a credential's own tool-server; every other server runs without one. */
  cloud?: CloudCredential;
}

export function buildToolsServerEnv(
  paths: ToolsServerPaths,
  port: number,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: BuildToolsServerEnvOptions = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ARGENT_PORT: String(port),
    ARGENT_SIMULATOR_SERVER_DIR: paths.simulatorServerDir,
    ARGENT_NATIVE_DEVTOOLS_DIR: paths.nativeDevtoolsDir,
  };
  // Only a credential's own server holds it; the shared one never inherits it.
  delete env[CLOUD_API_KEY_ENV];
  delete env[CLOUD_URL_ENV];
  if (options.cloud) {
    env[CLOUD_URL_ENV] = options.cloud.url;
    env[CLOUD_API_KEY_ENV] = options.cloud.apiKey;
  }
  if (options.host !== undefined) env.ARGENT_HOST = options.host;
  if (options.idleTimeoutMinutes !== undefined) {
    env.ARGENT_IDLE_TIMEOUT_MINUTES = String(options.idleTimeoutMinutes);
  }
  // Never inherited: an exported token would authenticate a `--no-auth` server.
  env[AUTH_TOKEN_ENV] = options.token ?? "";
  env.ARGENT_SERVER_MANAGED = options.managed ?? "autospawn";
  if (paths.installKind) env.ARGENT_INSTALL_KIND = paths.installKind;
  if (paths.installProjectRoot) env.ARGENT_PROJECT_ROOT = paths.installProjectRoot;
  return env;
}

export interface ToolsServerState {
  port: number;
  pid: number;
  startedAt: string;
  bundlePath: string;
  /**
   * Version of the package that spawned this server. Absent in state files from
   * older versions, which reusableHandle reuses rather than forcing a respawn.
   */
  version?: string;
  /** Bind host. Absent in state files written by older versions. */
  host?: string;
  /**
   * Random token required as `Authorization: Bearer <token>` on every request.
   * Persisted 0600 so other users on the host can't read it. Absent when the
   * server runs unauthenticated (`argent server start --no-auth`).
   */
  token?: string;
  /**
   * Lifecycle owner. `autospawn` — spawned on demand by ensureToolsServer, safe
   * for that path to replace. `cli` — started by `argent server start`, possibly
   * supervisor-managed; the auto-spawn path must NOT terminate it. Absent on
   * legacy state files, which are treated as "not ours to kill".
   */
  managed?: "autospawn" | "cli";
  /**
   * {@linkcode cloudProfileId} of the credential this server was started with.
   * Absent on the shared server.
   */
  cloudProfile?: string;
}

/** Handle returned to clients: the base URL plus the matching auth token. */
export interface ToolsServerHandle {
  url: string;
  token: string;
}

function generateToken(): string {
  return randomBytes(AUTH_TOKEN_BYTES).toString("hex");
}

/** Mint a tool-server auth token. Exposed for `argent server start`. */
export function generateAuthToken(): string {
  return generateToken();
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Could not bind to find free port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
    srv.on("error", reject);
  });
}

/**
 * True iff semver `a` is strictly newer than `b`, prereleases included —
 * truncating the tag would rank 0.14.0-rc.1 and 0.14.0-rc.2 equal and keep
 * reusing a stale server. Unparseable compares as "not newer", so the caller
 * reuses rather than kills.
 */
export function isVersionNewer(a: string, b: string): boolean {
  const parse = (v: string): { nums: number[]; pre: string[] } | null => {
    // Strip build metadata; split into numeric core + prerelease ids.
    const [core = "", ...preParts] = v.split("+")[0]!.split("-");
    const nums = core.split(".").map((n) => Number.parseInt(n, 10));
    if (nums.length === 0 || nums.some((n) => Number.isNaN(n))) return null;
    return { nums, pre: preParts.length > 0 ? preParts.join("-").split(".") : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) {
    const x = pa.nums[i] ?? 0;
    const y = pb.nums[i] ?? 0;
    if (x !== y) return x > y;
  }
  // Equal core: per semver a release outranks its prereleases, and prerelease
  // ids compare field-by-field (numeric < alphanumeric; more fields wins a prefix).
  if (pa.pre.length === 0 && pb.pre.length === 0) return false;
  if (pa.pre.length === 0) return true;
  if (pb.pre.length === 0) return false;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return false; // a is a prefix of b → a is older
    if (y === undefined) return true;
    if (x === y) continue;
    const xn = /^\d+$/.test(x) ? Number.parseInt(x, 10) : null;
    const yn = /^\d+$/.test(y) ? Number.parseInt(y, 10) : null;
    if (xn !== null && yn !== null) return xn > yn;
    if (xn !== null) return false; // numeric < alphanumeric
    if (yn !== null) return true;
    return x > y;
  }
  return false;
}

/**
 * On-disk version of the bundle's install, from the package.json one level
 * above its dist/ dir. Never cached: `paths.version` is frozen at import, which
 * would leave a long-lived MCP process blind to in-place bumps or downgrades.
 */
function readBundlePackageVersion(bundlePath: string): string | undefined {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(path.dirname(bundlePath), "..", "package.json"), "utf8")
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isToolsServerProcessAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

/** Wildcard bind hosts (`0.0.0.0`, `::`) cannot be connected to; use loopback. */
export function healthCheckHost(host: string): string {
  if (host === "0.0.0.0" || host === "") return "127.0.0.1";
  if (host === "::" || host === "::0") return "::1";
  return host;
}

function formatUrl(host: string, port: number): string {
  // Bracket IPv6 literals in URLs.
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function isToolsServerHealthy(
  port: number,
  host: string = "127.0.0.1",
  timeoutMs = 2000,
  token?: string
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${formatUrl(healthCheckHost(host), port)}/tools`, {
      signal: controller.signal,
      headers: authHeaders(token),
    });
    // Only the status matters, and an unread body keeps undici's keep-alive
    // socket ref'd until the server closes it, hanging a natural-exit CLI
    // command (`argent run …`, `argent tools`) seconds after it printed.
    await res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface SpawnToolsServerOptions extends BuildToolsServerEnvOptions {
  /**
   * Ms to wait for the "listening" banner. Defaults to
   * {@link SPAWN_READY_TIMEOUT_MS}; exposed so tests can exercise the
   * kill-on-timeout path without a 15s wait.
   */
  readyTimeoutMs?: number;
}

const SPAWN_READY_TIMEOUT_MS = 15_000;

/**
 * SIGKILL the child's whole process group: it is spawned `detached`, so it
 * leads its own group and `kill(-pid)` reaps anything it spawned too.
 * Best-effort — the child may already be gone.
 */
function killSpawnedChild(child: ReturnType<typeof spawn>, pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export function resolveToolsServerNode(): string {
  // Bun, Deno and Electron need a separate Node executable for the tool-server.
  const { bun, deno, electron } = process.versions;
  return !(bun || deno || electron) && fs.existsSync(process.execPath) ? process.execPath : "node";
}

/** The port in the tool-server's "listening" banner line, or null for any other line. */
export function parseListeningPort(line: string): number | null {
  // Greedy `.+` backtracks to the trailing `:port`, so hostnames, IPv4 and
  // bracketed IPv6 (`[::1]`) all match.
  const match = line.match(/Tools server listening on http:\/\/.+:(\d+)/);
  return match ? parseInt(match[1]!, 10) : null;
}

export function spawnToolsServer(
  paths: ToolsServerPaths,
  port: number,
  options: SpawnToolsServerOptions = {}
): Promise<{ port: number; pid: number }> {
  return new Promise((resolve, reject) => {
    let logFd: number;
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      logFd = fs.openSync(LOG_FILE, "a");
    } catch {
      logFd = fs.openSync("/dev/null", "w");
    }

    const nodeBin = resolveToolsServerNode();
    const child = spawn(nodeBin, [paths.bundlePath, "start"], {
      detached: true,
      stdio: ["ignore", "pipe", logFd],
      env: buildToolsServerEnv(paths, port, process.env, options),
    });
    fs.closeSync(logFd);

    const pid = child.pid;
    if (!pid) {
      // A failed spawn emits `error` (ENOENT/EACCES) on the next tick; with no
      // listener it is an unhandled event that crashes the host process.
      child.once("error", (err: NodeJS.ErrnoException) =>
        reject(
          new Error(
            err.code === "ENOENT" && nodeBin === "node"
              ? "Could not start the argent tool-server: `node` was not found on PATH. Install Node.js 22.18+ or add it to PATH."
              : `Could not start the argent tool-server: ${err.message}`
          )
        )
      );
      return;
    }

    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    // Reject AND reap: the child is detached + unref'd, so a bare reject leaves
    // it to bind its port seconds later as an untracked orphan.
    const rejectAndKill = (err: Error) =>
      settle(() => {
        killSpawnedChild(child, pid);
        reject(err);
      });

    const rl = readline.createInterface({ input: child.stdout! });

    rl.on("line", (line) => {
      const actualPort = parseListeningPort(line);
      if (actualPort !== null) {
        rl.close();
        // Keep the pipe draining so the child's writes don't back up once
        // readline stops consuming it.
        child.stdout?.resume();
        // ...but unref the pipe: `child.unref()` detaches only the process
        // handle, and the still-ref'd stdout pipe would hang a short-lived
        // caller like `argent run <tool>` forever on a drained-but-open pipe.
        // At runtime it is a net.Socket with unref(); the ChildProcess type
        // widens it to Readable, hence the narrowing.
        (child.stdout as { unref?: () => void } | null)?.unref?.();
        // Unref only once ready, so a short-lived caller still sees an early exit.
        child.unref();
        settle(() => resolve({ port: actualPort, pid }));
      }
    });

    child.on("error", (err) => {
      rl.close();
      // A spawn-level error (ENOENT/EACCES) usually means no child exists; the
      // kill is a no-op then, but reaps a half-started one.
      rejectAndKill(err);
    });

    child.on("exit", (code) => {
      rl.close();
      // Child already exited — nothing to reap, just surface it.
      settle(() => reject(new Error(`tool-server exited with code ${code} before becoming ready`)));
    });

    const timer = setTimeout(() => {
      rl.close();
      rejectAndKill(new Error("Timed out waiting for tools server to become ready"));
    }, options.readyTimeoutMs ?? SPAWN_READY_TIMEOUT_MS);

    rl.on("close", () => clearTimeout(timer));
  });
}

/**
 * Per-bundle state file: each install has a distinct bundlePath and so its own
 * slot, so spawning one install's server never clobbers another's record and
 * orphans that server.
 */
export function stateFileForBundle(bundlePath: string, cloudProfile?: string): string {
  const key = createHash("sha256").update(bundlePath).digest("hex").slice(0, 12);
  const profile = cloudProfile ? `-cloud-${cloudProfile}` : "";
  return path.join(STATE_DIR, `tool-server-${key}${profile}.json`);
}

async function readStateFile(file: string): Promise<ToolsServerState | null> {
  try {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw) as ToolsServerState;
  } catch {
    return null;
  }
}

/**
 * With `bundlePath`, THAT install's record: per-bundle file first, then the
 * legacy single-slot file when it records the same bundle. Without, the legacy
 * file only.
 */
export async function readToolsServerState(
  bundlePath?: string,
  cloudProfile?: string
): Promise<ToolsServerState | null> {
  if (bundlePath === undefined) return readStateFile(STATE_FILE);
  if (cloudProfile) {
    const own = await readStateFile(stateFileForBundle(bundlePath, cloudProfile));
    return own?.cloudProfile === cloudProfile ? own : null;
  }
  const own = await readStateFile(stateFileForBundle(bundlePath));
  if (own) return own;
  const legacy = await readStateFile(STATE_FILE);
  return legacy && legacy.bundlePath === bundlePath ? legacy : null;
}

/**
 * The passwd primary group, which `sg` and `newgrp` do not change. A uid with no
 * passwd entry, as in `docker run --user`, falls back to the process group.
 */
function primaryGid(): number | undefined {
  try {
    return os.userInfo().gid;
  } catch {
    return process.getgid?.();
  }
}

class UnsafeArgentHomeError extends Error {
  override name = "UnsafeArgentHomeError";
}

/** Creates a missing home as 0700. Null when it cannot be created: nothing can be planted in it then. */
function statHome(): fs.Stats | null {
  try {
    fs.mkdirSync(path.dirname(STATE_DIR), { recursive: true });
    fs.mkdirSync(STATE_DIR, { mode: 0o700 });
  } catch {
    // Already there, or reported by whatever later needs the directory.
  }
  try {
    return fs.statSync(STATE_DIR);
  } catch {
    return null;
  }
}

function isWritable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isSharedWritable(stat: fs.Stats): boolean {
  // A home made under umask 002 is group-writable on Linux systems that give
  // each user a private primary group. On macOS every user shares `staff`.
  const ownPrivateGroup = process.platform === "linux" && stat.gid === primaryGid();
  const groupCanWrite = (stat.mode & 0o020) !== 0 && !ownPrivateGroup;
  return (stat.mode & 0o002) !== 0 || groupCanWrite;
}

const TRUSTED_HOME_FILE = /^(link\.json|flags\.json|cli\.json|secrets\.env|tool-server.*\.json)$/;

function isPlanted(file: string, stat: fs.Stats, uid: number): boolean {
  if (stat.uid !== uid) return true;
  if (!stat.isDirectory() && stat.nlink > 1) return true;
  const trusted = path.dirname(file) === STATE_DIR && TRUSTED_HOME_FILE.test(path.basename(file));
  return trusted && stat.isSymbolicLink();
}

/** With `tighten`, removes group and other write access from each directory before reading it. */
function plantedEntry(dir: string, uid: number, tighten: boolean): string | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of entries) {
    const file = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (isPlanted(file, stat, uid)) return path.relative(STATE_DIR, file);
    if (!stat.isDirectory()) continue;
    if (tighten) fs.chmodSync(file, stat.mode & 0o7755);
    const nested = plantedEntry(file, uid, tighten);
    if (nested) return nested;
  }
  return undefined;
}

function plantedFileRefusal(name: string): string {
  return `The Argent home ${STATE_DIR} is writable by other users and its ${name} belongs to another user or is a link. Set ARGENT_HOME_DIR to a new private directory.`;
}

function homeRefusal(stat: fs.Stats, uid: number): string | null {
  if (stat.uid !== uid && !(stat.uid === 0 && isWritable(STATE_DIR))) {
    return `The Argent home ${STATE_DIR} belongs to another user. Change its owner or set ARGENT_HOME_DIR to a directory you own.`;
  }
  if (!isSharedWritable(stat)) return null;
  if (stat.uid !== uid) {
    return `The Argent home ${STATE_DIR} is writable by other users. Set ARGENT_HOME_DIR to a new private directory.`;
  }
  const planted = plantedEntry(STATE_DIR, uid, false);
  return planted ? plantedFileRefusal(planted) : null;
}

/**
 * Looks for planted entries only after closing each directory, so none can be
 * added in between, and restores the home's mode on a refusal so later runs
 * still see the problem. A file another user already holds open stays writable.
 */
function makeHomePrivate(stat: fs.Stats, uid: number): void {
  fs.chmodSync(STATE_DIR, 0o700);
  const planted = plantedEntry(STATE_DIR, uid, true);
  if (planted) {
    fs.chmodSync(STATE_DIR, stat.mode & 0o7777);
    throw new UnsafeArgentHomeError(plantedFileRefusal(planted));
  }
  process.stderr.write(
    `argent: made the Argent home ${STATE_DIR} private (0700): other users could write it\n`
  );
}

/**
 * Refuses a home that another user owns or can write: it holds the auth token,
 * the server records and the link that clients trust. Root may own a home that
 * the user can write. The user's own home that is only too open is made private
 * when nothing in it comes from someone else.
 */
export function assertPrivateArgentHome(): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const stat = statHome();
  if (!stat) return;
  if (stat.uid === uid && isSharedWritable(stat)) return makeHomePrivate(stat, uid);
  const refusal = homeRefusal(stat, uid);
  if (refusal) throw new UnsafeArgentHomeError(refusal);
}

/** The refusal `assertPrivateArgentHome` would raise, without creating or repairing the home. */
export function argentHomeRefusal(): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  try {
    return homeRefusal(fs.statSync(STATE_DIR), uid);
  } catch {
    return null;
  }
}

export async function writeToolsServerState(state: ToolsServerState): Promise<void> {
  writeToolsServerStateSync(state);
}

/** 0600: the record may hold an auth token. */
export function writeToolsServerStateSync(state: ToolsServerState): void {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  writeFileAtomicSync(
    stateFileForBundle(state.bundlePath, state.cloudProfile),
    JSON.stringify(state, null, 2) + "\n",
    0o600
  );
}

/**
 * With `bundlePath`, remove that install's per-bundle file plus the legacy file
 * when it records the same bundle; without, the legacy file only.
 */
export async function clearToolsServerState(
  bundlePath?: string,
  cloudProfile?: string
): Promise<void> {
  const files = [STATE_FILE];
  if (bundlePath !== undefined && cloudProfile) {
    files[0] = stateFileForBundle(bundlePath, cloudProfile);
  } else if (bundlePath !== undefined) {
    files[0] = stateFileForBundle(bundlePath);
    const legacy = await readStateFile(STATE_FILE);
    if (legacy && legacy.bundlePath === bundlePath) files.push(STATE_FILE);
  }
  for (const file of files) {
    try {
      await unlink(file);
    } catch {
      // already gone
    }
  }
}

const STATE_FILE_RE = /^tool-server(-[0-9a-f]{12}(-cloud-[0-9a-f]{12})?)?\.json$/;

/**
 * Every tracked record: the legacy single-slot file plus all per-bundle files.
 * Dead-pid records included — callers decide what a stale entry means.
 */
export async function readAllToolsServerStates(): Promise<
  Array<{ file: string; state: ToolsServerState }>
> {
  let names: string[];
  try {
    names = await readdir(STATE_DIR);
  } catch {
    return [];
  }
  const out: Array<{ file: string; state: ToolsServerState }> = [];
  for (const name of names) {
    if (!STATE_FILE_RE.test(name)) continue;
    const file = path.join(STATE_DIR, name);
    const state = await readStateFile(file);
    if (state) out.push({ file, state });
  }
  return out;
}

// Swept opportunistically from ensureToolsServer's slow path: records for
// installs that no longer run anything are junk (bundle paths change across
// versions), and a LIVE server whose recorded bundle is GONE from disk can
// never serve current code again (version-pinned install dirs are replaced
// wholesale on upgrade, stranding that server at a dead path).
export async function sweepDeadStateFiles(): Promise<void> {
  for (const { file } of await readAllToolsServerStates()) {
    if (file === STATE_FILE) continue; // legacy slot is handled by its owners
    // Re-read before acting: `argent server start --detach` writes without the
    // spawn lock, so a fresh LIVE record may have been rename()'d over this slot
    // since the snapshot, and deleting it would orphan a running server.
    const fresh = await readStateFile(file);
    if (!fresh) continue;
    if (!isProcessAlive(fresh.pid)) {
      await unlink(file).catch(() => {});
      continue;
    }
    if (fs.existsSync(fresh.bundlePath)) continue;
    // Same identity guard as killToolServerForInstallDir: never signal a
    // recycled pid, and keep an unidentifiable-but-live record reachable by
    // `server stop`/status (swept once its pid dies).
    if (!couldBeOurToolServer(fresh.pid, fresh.bundlePath)) continue;
    // Unlink first, then terminate WITHOUT awaiting the grace window: the sweep
    // runs under the spawn lock while a session waits for tools, so a wedged
    // orphan must not add its multi-second SIGTERM grace to that wait.
    // terminatePid delivers the guarded SIGTERM synchronously before its first
    // await and never rejects; only the SIGKILL escalation outlives this call,
    // and its pending poll keeps a short-lived process alive until it lands.
    await unlink(file).catch(() => {});
    void terminatePid(fresh.pid, () => couldBeOurToolServer(fresh.pid, fresh.bundlePath));
  }
}

const readState = readToolsServerState;
const writeState = writeToolsServerState;

// Matches tool-server's own PROCESS_TIMEOUT_MS (5 s) plus a buffer, so its
// graceful shutdown finishes before we escalate; otherwise a fast restart races
// the OS releasing the listening port and the next spawn hits EADDRINUSE.
const SIGTERM_GRACE_MS = 6_000;
const SIGKILL_GRACE_MS = 1_000;
const KILL_POLL_MS = 100;

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise<void>((r) => setTimeout(r, KILL_POLL_MS));
  }
  return !isProcessAlive(pid);
}

/**
 * SIGTERM, wait out the graceful-shutdown window, then SIGKILL if still up.
 * No-op when the pid is already gone.
 *
 * `stillOurs` re-confirms the pid's identity immediately before each signal, so
 * a pid recycled onto an unrelated process (notably across the multi-second
 * SIGTERM grace window) aborts the kill instead of hitting a bystander.
 */
async function terminatePid(pid: number, stillOurs?: () => boolean): Promise<void> {
  if (!isProcessAlive(pid)) return;
  if (stillOurs && !stillOurs()) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Disappeared between the alive check and the signal — done.
    return;
  }
  if (await waitForExit(pid, SIGTERM_GRACE_MS)) return;
  // SIGTERM ignored or shutdown hung. Re-confirm identity: the pid could have
  // been recycled during the grace window.
  if (stillOurs && !(isProcessAlive(pid) && stillOurs())) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
  await waitForExit(pid, SIGKILL_GRACE_MS);
}

/**
 * Terminate the tracked tool-server and drop its record. With `bundlePath`,
 * THAT install's server; without, the legacy single-slot record only.
 * Resolves true when a live tool-server was stopped, false when the record was
 * missing or stale. A live pid that is not verifiably our tool-server (a
 * recycled pid) is left alone, and its record kept, as in
 * killToolServerForInstallDir.
 */
export async function killToolServer(bundlePath?: string, cloudProfile?: string): Promise<boolean> {
  // One server only: another credential's server holds another session's
  // billed emulator, and only `argent update` / `uninstall` stop them all.
  const state = await readState(bundlePath, cloudProfile);
  if (!state) return false;
  const stillOurs = () => couldBeOurToolServer(state.pid, state.bundlePath);
  const alive = isProcessAlive(state.pid);
  if (alive && !stillOurs()) return false;
  if (alive) await terminatePid(state.pid, stillOurs);
  await clearToolsServerState(bundlePath ?? state.bundlePath, cloudProfile);
  return alive;
}

/**
 * Which server of a bundle a client with `env` uses: a credential's own
 * (its {@linkcode cloudProfileId}), or `undefined` for the shared one.
 */
export function clientCloudProfile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const cloud = cloudCredential(env);
  return cloud ? cloudProfileId(cloud) : undefined;
}

/** The live servers of `bundlePath` other than the one `cloudProfile` names. */
export async function otherToolServersOfBundle(
  bundlePath: string,
  cloudProfile: string | undefined
): Promise<ToolsServerState[]> {
  return (await readAllToolsServerStates())
    .map(({ state }) => state)
    .filter(
      (state) =>
        state.bundlePath === bundlePath &&
        state.cloudProfile !== cloudProfile &&
        isProcessAlive(state.pid)
    );
}

function isPathWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Terminate every tracked tool-server whose bundle lives inside `packageDir`
 * and drop their records. Teardown for `argent update` / `argent uninstall`,
 * scoped to the one install they replace — a different install's server may be
 * serving another editor session. Symlinked layouts are compared via realpath.
 * Returns the number of records cleaned up (killed only when the pid still
 * verifiably belongs to that install's tool-server).
 */
export async function killToolServerForInstallDir(packageDir: string): Promise<number> {
  const parents = new Set([path.resolve(packageDir), tryRealpath(packageDir)]);
  let killed = 0;
  for (const { file, state } of await readAllToolsServerStates()) {
    const bundles = new Set([path.resolve(state.bundlePath), tryRealpath(state.bundlePath)]);
    const matches = [...bundles].some((b) => [...parents].some((p) => isPathWithin(b, p)));
    if (!matches) continue;
    // The snapshot may be stale (another launcher can have republished this
    // slot), so decide on the file's current contents and never kill/unlink a
    // record we didn't match. Same reasoning as sweepDeadStateFiles.
    const fresh = await readStateFile(file);
    if (!fresh || fresh.pid !== state.pid || fresh.bundlePath !== state.bundlePath) continue;
    // A long-lived record's pid may have been recycled onto an unrelated
    // process — same guard as the wedged-server kill in ensureToolsServer.
    const alive = isProcessAlive(fresh.pid);
    if (alive && !couldBeOurToolServer(fresh.pid, fresh.bundlePath)) {
      // Unidentifiable live pid: keep the record, since unlinking a live
      // server orphans it for `server stop`/status. A truly stale record is
      // swept once its pid dies.
      continue;
    }
    if (alive) {
      await terminatePid(fresh.pid, () => couldBeOurToolServer(fresh.pid, fresh.bundlePath));
    }
    await unlink(file).catch(() => {});
    killed += 1;
  }
  return killed;
}

// Absolute path to `ps`, resolved once. An MCP server launched from a GUI /
// launchd context inherits a sanitized PATH that omits `/bin`, so a bare `"ps"`
// spawn ENOENTs — and the guard below reads that as "not one of ours" for every
// live server, skipping the kill and orphaning it. Same pin as tool-server's
// PS_BIN; bare `"ps"` stays the fallback for an atypical layout.
const PS_BIN = ["/bin/ps", "/usr/bin/ps"].find((p) => fs.existsSync(p)) ?? "ps";

// `-ww` disables ps's width truncation. Without it procps-ng clips the command
// to $COLUMNS, so a bundle path longer than that never matches its own marker,
// the guard returns false, and the kill-before-respawn is skipped — orphaning
// the live server. Same flag tool-server's vega-process PS_ARGS uses.
const PS_WIDTH_FLAGS = ["-ww"] as const;

// Outside a UTF-8 locale ps escapes every non-ASCII byte (`M-E` on macOS, `?`
// on procps), so a bundle path under e.g. `/Users/Łukasz` never matches its own
// marker and the guard vetoes the kill. A launchd-, systemd- or container-
// spawned process often has no locale at all. macOS always ships en_US.UTF-8;
// Linux ships C.UTF-8 as a locale file, which a stripped image can lack.
const PS_LOCALE = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";

/**
 * `pid`'s full command line from `ps`. Throws whatever `ps` failed with, its
 * stderr included. `flags` replaces the width flags, so a caller can measure
 * what this host's `ps` truncates without them. `env` replaces the UTF-8 one.
 */
export function readProcessCommandLine(
  pid: number,
  flags: readonly string[] = PS_WIDTH_FLAGS,
  env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: PS_LOCALE }
): string {
  return execFileSync(PS_BIN, [...flags, "-p", String(pid), "-o", "command="], {
    env,
    encoding: "utf8",
    timeout: 2_000,
    // A recycled pid can sit on a process with an argv past Node's 1 MiB exec
    // default, where the overrun surfaces as ENOBUFS instead of a command line.
    // Same ceiling as tool-server's vega-process ps probes.
    maxBuffer: 16 * 1024 * 1024,
    // Piping ps's stderr is what puts a rejected flag ("ps: invalid option --
    // 'w'") into the thrown error's message.
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Whether `pid` may be signalled as one of OUR tool-servers, matching its
 * command line against `marker` (the bundle path recorded when we spawned it).
 * Guards kills against PID reuse. A command line `ps` declines to produce
 * answers false — fail safe, don't kill.
 */
function couldBeOurToolServer(pid: number, marker: string | undefined): boolean {
  if (!marker) return false;
  // Windows ships no `ps`: the check can never confirm anything there, and a
  // false would veto every kill and leave the servers running. Callers there
  // decide on the record alone.
  if (process.platform === "win32") return true;
  // Our servers run `<any node path> <bundlePath> start`. Requiring the path at an
  // argument boundary followed by `start` keeps a mention that is not being run
  // from matching, though a command line embedding the pair mid-argv — a
  // `sh -c` wrapper — still does; matching the raw command string rather than
  // split argv keeps bundle paths containing spaces working. Only ASCII
  // whitespace is a boundary: ps joins argv with spaces, and the UTF-8 read must
  // not turn a no-break space inside some other argv into one.
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ours = new RegExp(`(?:^|[\\t\\n\\v\\f\\r ])${escaped} start(?:[\\t\\n\\v\\f\\r ]|$)`);
  // The UTF-8 read, then the read in the caller's own locale that this guard
  // made before: a host without PS_LOCALE renders a non-ASCII path escaped where
  // the caller's locale may not, and a failed UTF-8 read may work without it. An
  // ASCII path renders the same in every locale, so one read answers for it.
  const nonAscii = [...marker].some((c) => c.charCodeAt(0) > 0x7f);
  let failure: string | undefined;
  for (const env of [undefined, process.env]) {
    try {
      if (ours.test(readProcessCommandLine(pid, PS_WIDTH_FLAGS, env))) return true;
      failure = undefined;
      if (!nonAscii) break;
    } catch (err) {
      failure = String(err);
      // A ps that timed out once would time out again.
      if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") break;
    }
  }
  if (failure !== undefined) {
    // Say why: a rejected flag, or a bare-`"ps"` ENOENTing under a sanitized
    // PATH, orphans every live server — silently, without this.
    process.stderr.write(
      `[launcher] ps could not read pid ${pid}'s command line; leaving it alone: ${failure}\n`
    );
  }
  return false;
}

// ensureToolsServer's "is there a healthy server? no → spawn one" is a
// read-modify-write across independent processes. Without serialization two
// launchers both observe "no server", both spawn a detached tool-server on its
// own free port, and the last writer to the state file orphans the rest. An
// O_EXCL lock file lets the kernel arbitrate so exactly one launcher spawns.
// Sized above the worst-case legitimate hold of the critical section (~2s health
// + ~2s ps + 6s SIGTERM grace + 1s SIGKILL grace + 15s spawn ≈ 26s), so a waiter
// never proceeds unlocked while a peer is mid-respawn. STALE must exceed WAIT so
// a live-but-slow holder is never judged stale and stolen from underneath.
const LOCK_WAIT_TIMEOUT_MS = 30_000;
const LOCK_STALE_MS = 45_000;
const LOCK_POLL_MS = 100;

interface SpawnLock {
  release: () => void;
}

function spawnLockIsStale(): boolean {
  try {
    const { pid, ts } = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8")) as {
      pid?: number;
      ts?: number;
    };
    if (typeof pid === "number" && pid > 0 && !isProcessAlive(pid)) return true;
    if (typeof ts === "number" && Date.now() - ts > LOCK_STALE_MS) return true;
    return false;
  } catch {
    // Corrupt / half-written lock — fall back to its age on disk.
    try {
      return Date.now() - fs.statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS;
    } catch {
      return true; // vanished underneath us — treat as unlocked
    }
  }
}

/**
 * Acquire the spawn lock. Null when it can't be taken (FS error, or a peer held
 * it past LOCK_WAIT_TIMEOUT_MS) and the caller should proceed WITHOUT it: the
 * lock is best-effort and must never deadlock ensureToolsServer.
 */
async function acquireSpawnLock(): Promise<SpawnLock | null> {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  } catch {
    return null;
  }
  // Per-acquisition nonce so release() can tell our lock from a peer's, after a
  // stale-steal under suspend / clock skew.
  const nonce = randomBytes(8).toString("hex");
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  for (;;) {
    try {
      // wx === O_CREAT | O_EXCL | O_WRONLY: atomic "create iff absent".
      const fd = fs.openSync(LOCK_FILE, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, nonce, ts: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          // Only remove the lock if it is still OURS: after a peer's
          // stale-steal, deleting it would let a third contender spawn too.
          try {
            const cur = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8")) as {
              pid?: number;
              nonce?: string;
            };
            if (cur.pid === process.pid && cur.nonce === nonce) fs.unlinkSync(LOCK_FILE);
          } catch {
            /* unreadable / already gone — nothing safe to remove */
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
      if (spawnLockIsStale()) {
        // Holder died mid-spawn (or the lock is ancient). Try to reclaim it.
        try {
          fs.unlinkSync(LOCK_FILE);
        } catch {
          /* couldn't remove (perms / immutable / a peer beat us to it) */
        }
        // Reclaimed → loop and recreate it. Still present → fall through to the
        // bounded wait below, so an unremovable lock can't busy-spin the CPU.
        if (!fs.existsSync(LOCK_FILE)) continue;
      }
      if (Date.now() >= deadline) return null;
      await new Promise<void>((r) => setTimeout(r, LOCK_POLL_MS));
    }
  }
}

/**
 * Handle for the server described by `state`, or null when it is absent, dead,
 * or fails its health check. Side-effect free, so both the lock-free fast path
 * and the double-check inside the lock can use it.
 *
 * With `wantBundlePath`, only a server running that SAME bundle is reused — a
 * different bundlePath is a different install, and reusing it would silently
 * run the wrong version. The caller spawns its own and leaves that server up:
 * another session may depend on it, and the tools-client does not recover from
 * a killed server.
 */
async function reusableHandle(
  state: ToolsServerState | null,
  wantBundlePath?: string,
  wantVersion?: string
): Promise<ToolsServerHandle | null> {
  if (!state || !isProcessAlive(state.pid)) return null;
  if (wantBundlePath !== undefined && state.bundlePath !== wantBundlePath) return null;
  // Same path, different version → the bundle was rewritten in place, so the
  // server runs code that no longer exists and must be retired in BOTH
  // directions (upgrade-only would keep a stale server after a downgrade).
  // Comparing disk-vs-state rather than caller-vs-state also stops two
  // long-lived sessions with different frozen versions from ping-ponging
  // SIGTERMs. Only when the disk is unreadable do we fall back to the caller's
  // frozen version, and then only when it is newer. A server with no recorded
  // version is reused.
  // A credential's server holding a billed emulator keeps serving, on its old
  // code, until the lease ends: replacing it would end the lease and its app
  // state. Its next client after that starts the new version.
  const holdsLease = state.cloudProfile !== undefined && cloudAndroidLeaseHolders().has(state.pid);
  if (wantBundlePath !== undefined && state.version !== undefined && !holdsLease) {
    const diskVersion = readBundlePackageVersion(wantBundlePath);
    if (diskVersion !== undefined) {
      if (diskVersion !== state.version) return null;
    } else if (
      wantVersion !== undefined &&
      state.version !== wantVersion &&
      isVersionNewer(wantVersion, state.version)
    ) {
      return null;
    }
  }
  const host = state.host ?? "127.0.0.1";
  const healthy = await isToolsServerHealthy(state.port, host, 2000, state.token);
  if (!healthy) return null;
  return { url: formatUrl(healthCheckHost(host), state.port), token: state.token ?? "" };
}

export async function ensureToolsServer(
  paths: ToolsServerPaths,
  env: NodeJS.ProcessEnv = process.env
): Promise<ToolsServerHandle> {
  assertPrivateArgentHome();
  // A client with an Argent Cloud Android credential gets that credential's
  // own server; everyone else the bundle's shared one, exactly as before.
  const cloud = cloudCredential(env) ?? undefined;
  const cloudProfile = clientCloudProfile(env);
  const readOwnState = () => readState(paths.bundlePath, cloudProfile);
  // Fast path: a healthy server running OUR bundle is already tracked — reuse
  // it without paying for the spawn lock. Records are per bundle, so another
  // install's server is neither considered nor disturbed.
  const fast = await reusableHandle(await readOwnState(), paths.bundlePath, paths.version);
  if (fast) return fast;

  // Slow path: a spawn is likely needed. Serialize it across processes so two
  // launchers can't each spawn their own detached tool-server and orphan all
  // but the last.
  const lock = await acquireSpawnLock();
  try {
    // A peer may have spawned a healthy server of our bundle while we waited.
    const state = await readOwnState();
    const reuse = await reusableHandle(state, paths.bundlePath, paths.version);
    if (reuse) return reuse;

    // Kill a wedged server WE auto-spawned from OUR OWN bundle before spawning
    // its replacement, so it is never left running, untracked, on a leaked port.
    // Guards against signalling the wrong process:
    //   • managed === "autospawn" — never a `argent server start` (cli) server,
    //     which may be supervisor-managed and is just slow to start;
    //   • bundlePath === ours — never a different version's server, which may be
    //     healthy and serving another project's session;
    //   • a command-line identity match, re-confirmed by terminatePid right
    //     before each signal.
    if (
      state &&
      state.managed === "autospawn" &&
      state.bundlePath === paths.bundlePath &&
      isProcessAlive(state.pid) &&
      couldBeOurToolServer(state.pid, state.bundlePath)
    ) {
      await terminatePid(state.pid, () => couldBeOurToolServer(state.pid, state.bundlePath));
    }
    // Retire only OUR OWN record — another install's must survive so its server
    // stays reachable by its owner. The sweep then clears per-bundle files whose
    // pid is gone or whose bundle was deleted from disk.
    await clearToolsServerState(paths.bundlePath, cloudProfile);
    await sweepDeadStateFiles();

    // A missing bundle means the install serving this session was replaced (a
    // layout that changes dirs across versions) or removed outright. Fail with
    // guidance instead of a cryptic "exited before becoming ready" timeout.
    if (!fs.existsSync(paths.bundlePath)) {
      throw new Error(
        `The argent install serving this session is gone from disk (${paths.bundlePath}) — ` +
          `it was likely updated or removed. Restart the editor's MCP connection to reconnect.`
      );
    }

    // Auto-spawned servers always authenticate; the token is local to this user
    // and persisted 0600.
    //
    // Record the DISK version, not the caller's import-time one, or a stale
    // caller would make the next disk-vs-state comparison kill the server it
    // just spawned. Reading BEFORE the spawn keeps a mid-spawn in-place bump
    // safe: the record carries the pre-bump version, so the next call retires
    // the old-code server — one redundant respawn at worst, never a stale reuse.
    const diskVersion = readBundlePackageVersion(paths.bundlePath) ?? paths.version;
    const token = generateToken();
    const port = await findFreePort();
    const { port: actualPort, pid } = await spawnToolsServer(paths, port, {
      token,
      host: AUTOSPAWN_HOST,
      idleTimeoutMinutes: AUTOSPAWN_IDLE_TIMEOUT_MINUTES,
      ...(cloud ? { cloud } : {}),
    });

    await writeState({
      ...(cloudProfile ? { cloudProfile } : {}),
      port: actualPort,
      pid,
      startedAt: new Date().toISOString(),
      bundlePath: paths.bundlePath,
      version: diskVersion,
      host: AUTOSPAWN_HOST,
      token,
      managed: "autospawn",
    });

    return { url: formatUrl(AUTOSPAWN_HOST, actualPort), token };
  } finally {
    lock?.release();
  }
}

export const STATE_PATHS = { STATE_DIR, STATE_FILE, LOG_FILE, LOCK_FILE };

export { formatUrl as formatToolsServerUrl };
