import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ARGENT_CLOUD_COMMAND,
  ARGENT_DEV_CLOUD_BIN_ENV,
  argentCloudClientEnv,
  forArgentCloudUser,
  resolveArgentCloudClient,
  type ArgentCloudClient,
} from "@argent/configuration-core";

const execFileAsync = promisify(execFile);

const VERSION_TIMEOUT_MS = 5_000;
// A daemon that answers at all answers `status` at once; one that does not
// must not hold up the rest of the report.
const STATUS_TIMEOUT_MS = 3_000;
const SOCKET_PROBE_TIMEOUT_MS = 1_000;

type CheckStatus = "ok" | "warn" | "error" | "info";

export interface CloudCheck {
  status: CheckStatus;
  label: string;
  detail?: string;
  fix?: string;
}

type CloudLogin =
  | { state: "logged-in" }
  | { state: "pending"; loggedIn: boolean }
  | { state: "logged-out" }
  | { state: "not-running" }
  /** The session name the client refuses, from `variable`. */
  | { state: "bad-session"; variable: string; name: string }
  /** The daemon socket path is longer than the OS allows, so no daemon can listen. */
  | { state: "long-socket"; socket: string; bytes: number; variable: string | null }
  /**
   * `status` failed: a daemon that refuses this client (`refused`), a socket
   * owner that does not speak the protocol (`foreign`), no answer in time
   * (`timeout`), or anything else.
   */
  | {
      state: "unknown";
      reason: string;
      kind: "refused" | "foreign" | "timeout" | "other";
      socket: string;
    };

export interface CloudProbe {
  client: ArgentCloudClient;
  /** `--version`'s output, or null when it did not answer. */
  version: string | null;
  login: CloudLogin | null;
}

// Each session name has its own daemon socket.
export function daemonSocket(env: NodeJS.ProcessEnv = process.env): string {
  const session = env.ARGENT_CLOUD_SESSION || env.SIM_REMOTE_SESSION;
  const name = session ? `.sim-remote-daemon-${session}.sock` : ".sim-remote-daemon.sock";
  return path.join(os.homedir(), name);
}

/**
 * The longest daemon socket path, in bytes: macOS's `sun_path` holds 104 with
 * the closing NUL, and the client applies that limit on Linux too.
 */
const MAX_SOCKET_PATH_BYTES = 103;

// The client's rule for a session name; it refuses any other.
const SESSION_NAME = /^(?!\.)[a-z0-9._-]{1,32}$/;

/** The session name the client would refuse, or null. */
function invalidSession(
  env: NodeJS.ProcessEnv = process.env
): { variable: string; name: string } | null {
  const variable = env.ARGENT_CLOUD_SESSION
    ? "ARGENT_CLOUD_SESSION"
    : env.SIM_REMOTE_SESSION
      ? "SIM_REMOTE_SESSION"
      : null;
  if (!variable) return null;
  const name = env[variable]!;
  return SESSION_NAME.test(name) ? null : { variable, name };
}

function daemonListening(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect(socket);
    const done = (up: boolean) => {
      conn.destroy();
      resolve(up);
    };
    conn.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => done(false));
    conn.once("connect", () => done(true));
    conn.once("error", () => done(false));
  });
}

function firstLine(text: unknown): string {
  return typeof text === "string" ? (text.trim().split("\n")[0] ?? "") : "";
}

async function clientVersion(bin: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], {
      timeout: VERSION_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return /(\d+\.\d+\.\d+\S*)/.exec(stdout)?.[1] ?? (firstLine(stdout) || null);
  } catch {
    return null;
  }
}

async function clientLogin(bin: string, env: NodeJS.ProcessEnv): Promise<CloudLogin> {
  const bad = invalidSession(env);
  if (bad) return { state: "bad-session", ...bad };
  const socket = daemonSocket(env);
  const bytes = Buffer.byteLength(socket);
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    const variable = env.ARGENT_CLOUD_SESSION
      ? "ARGENT_CLOUD_SESSION"
      : env.SIM_REMOTE_SESSION
        ? "SIM_REMOTE_SESSION"
        : null;
    return { state: "long-socket", socket, bytes, variable };
  }
  // Without a daemon, `status` can renew and rewrite the saved sign-in.
  if (!(await daemonListening(socket))) return { state: "not-running" };
  try {
    const { stdout } = await execFileAsync(bin, ["status", "--json"], {
      timeout: STATUS_TIMEOUT_MS,
      // A hard deadline: a client that ignores SIGTERM must not hold the report.
      killSignal: "SIGKILL",
      env: argentCloudClientEnv(env),
    });
    // An existing login stays active until the user approves the new one.
    const result = JSON.parse(stdout) as { pending_login?: unknown };
    return result.pending_login ? { state: "pending", loggedIn: true } : { state: "logged-in" };
  } catch (err) {
    if (err instanceof SyntaxError) {
      // A parser error can quote the approval link or confirmation code.
      return { state: "unknown", kind: "other", socket, reason: "`status` returned invalid JSON" };
    }
    const e = err as { code?: number; stderr?: unknown; killed?: boolean; message?: string };
    if (e.code === 3) return { state: "pending", loggedIn: false };
    const line = firstLine(e.stderr).replace(/^error:\s*/i, "");
    // As the Android lease code reads it: an expired login is a logged-out one.
    if (/^(not logged in|your session is no longer valid)\b/i.test(line)) {
      return { state: "logged-out" };
    }
    if (e.killed) {
      return {
        state: "unknown",
        reason: `\`status\` did not answer within ${STATUS_TIMEOUT_MS / 1000} seconds`,
        kind: "timeout",
        socket,
      };
    }
    const reason = forArgentCloudUser(line || firstLine(e.message) || "`status` failed")
      // Its `pkill -f` would stop the daemons of every session.
      .replace(/;? *stop it \(`pkill[^`]*`\)( and retry)?/, "");
    const kind = /running daemon/i.test(reason)
      ? "refused"
      : /owns the daemon socket/i.test(reason)
        ? "foreign"
        : "other";
    return { state: "unknown", reason, kind, socket };
  }
}

export async function probeArgentCloud(env: NodeJS.ProcessEnv = process.env): Promise<CloudProbe> {
  const client = await resolveArgentCloudClient(env);
  if (!client.ok) return { client, version: null, login: null };
  const [version, login] = await Promise.all([
    clientVersion(client.path),
    clientLogin(client.path, env),
  ]);
  return { client, version, login };
}

/**
 * The Argent Cloud section: the client Argent runs (bundled, or the
 * `ARGENT_DEV_CLOUD_BIN` override), why there is none, and its login. A standalone
 * `argent-cloud` install is not Argent's and is not reported.
 */
export function argentCloudChecks(
  probe: CloudProbe,
  displayPath: (p: string) => string = (p) => p
): CloudCheck[] {
  const { client } = probe;
  if (!client.ok) {
    if (client.code === "UNSUPPORTED_PLATFORM") {
      return [
        {
          status: "info",
          label: "Argent Cloud client: not available on this platform",
          detail: client.message,
        },
      ];
    }
    return [
      {
        status: "warn",
        label: "Argent Cloud client cannot run",
        detail: client.message,
        fix:
          client.code === "OVERRIDE_UNUSABLE"
            ? `Fix or unset ${ARGENT_DEV_CLOUD_BIN_ENV}`
            : client.code === "UNSUPPORTED_NODE"
              ? "Install the arm64 build of Node.js, then reinstall Argent with it"
              : "Reinstall Argent, with optional dependencies",
      },
    ];
  }

  const version = probe.version ? ` v${probe.version}` : "";
  const checks: CloudCheck[] = [
    client.source === "override"
      ? {
          status: "ok",
          label: `Argent Cloud client${version} from ${ARGENT_DEV_CLOUD_BIN_ENV}`,
          detail: displayPath(client.path),
        }
      : {
          status: "ok",
          label: `Argent Cloud client${version}, bundled with Argent`,
          detail: displayPath(client.path),
        },
  ];
  if (!probe.version) {
    checks.push({
      status: "warn",
      label: "Argent Cloud client does not answer `--version`",
      detail: displayPath(client.path),
      fix: `${ARGENT_CLOUD_COMMAND} --version`,
    });
  }

  const login = probe.login;
  if (login?.state === "logged-in") {
    checks.push({ status: "ok", label: "Argent Cloud: logged in" });
  } else if (login?.state === "pending") {
    checks.push({
      status: "info",
      label: "Argent Cloud: sign-in pending",
      detail: login.loggedIn
        ? "The current login is still active. Wait for sign-in to finish before you reserve a session"
        : `After browser approval, run \`${ARGENT_CLOUD_COMMAND} status\` to check your sign-in`,
    });
  } else if (login?.state === "logged-out") {
    checks.push({
      status: "info",
      label: "Argent Cloud: not logged in",
      detail: `Run \`${ARGENT_CLOUD_COMMAND} login\` to use hosted simulators and emulators`,
    });
  } else if (login?.state === "not-running") {
    checks.push({
      status: "info",
      label: "Argent Cloud login: not checked",
      detail: `The daemon is not running. Run \`${ARGENT_CLOUD_COMMAND} status\` to check your sign-in`,
    });
  } else if (login?.state === "bad-session") {
    checks.push({
      status: "warn",
      label: `Argent Cloud: ${login.variable} is not a session name the client accepts`,
      detail: `"${login.name}": a name has 1 to 32 characters from a-z, 0-9, ".", "_", and "-", and does not start with "."`,
      fix: `Set ${login.variable} to a valid name, or unset it`,
    });
  } else if (login?.state === "long-socket") {
    checks.push({
      status: "warn",
      label: "Argent Cloud: the client daemon cannot start, because its socket path is too long",
      detail: `${displayPath(login.socket)} has ${login.bytes} bytes; the OS allows ${MAX_SOCKET_PATH_BYTES}`,
      fix: login.variable
        ? `Use a shorter ${login.variable}, or a shorter HOME`
        : "Use a shorter HOME",
    });
  } else if (login?.state === "unknown") {
    checks.push(unknownLoginCheck(login, displayPath));
  }
  return checks;
}

/** Advice for a `status` that failed, one that does not send the user in circles. */
function unknownLoginCheck(
  login: Extract<CloudLogin, { state: "unknown" }>,
  displayPath: (p: string) => string
): CloudCheck {
  const socket = displayPath(login.socket);
  const releases = "this ends the Argent Cloud session it holds and releases its machine";
  // `daemon stop` needs a daemon that answers; this one finds the process.
  const killOwner = `stop only the process that owns ${socket} (\`lsof ${shellQuote(login.socket)}\` names it; ${releases})`;
  switch (login.kind) {
    case "refused":
      return {
        status: "warn",
        label: "Argent Cloud: the running client daemon refuses this client",
        detail: login.reason,
        fix: `${ARGENT_CLOUD_COMMAND} daemon stop (${releases}), then ${ARGENT_CLOUD_COMMAND} status`,
      };
    case "foreign":
      return {
        status: "warn",
        label: "Argent Cloud: a process that is not this client's daemon owns the daemon socket",
        detail: login.reason,
        fix: `${killOwner}, then ${ARGENT_CLOUD_COMMAND} status`,
      };
    case "timeout":
      return {
        status: "warn",
        label: "Argent Cloud: the client daemon does not answer",
        detail: login.reason,
        fix:
          `Run ${ARGENT_CLOUD_COMMAND} status: a busy daemon answers it later. If it does not answer within 30 seconds, press Ctrl-C, then ` +
          `${ARGENT_CLOUD_COMMAND} daemon stop (${releases}); if that does not return within 10 seconds, ${killOwner}`,
      };
    case "other":
      return {
        status: "warn",
        label: "Argent Cloud: the client cannot read the login",
        detail: login.reason,
        fix: `${ARGENT_CLOUD_COMMAND} status shows the error with the client's advice`,
      };
  }
}

/** `text` as one shell word. */
function shellQuote(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}
