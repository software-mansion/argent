import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ARGENT_CLOUD_BIN_ENV,
  ARGENT_CLOUD_COMMAND,
  resolveArgentCloudClient,
  type ArgentCloudClient,
} from "@argent/configuration-core";

const execFileAsync = promisify(execFile);

const VERSION_TIMEOUT_MS = 5_000;
const STATUS_TIMEOUT_MS = 10_000;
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
  | { state: "logged-out" }
  | { state: "not-running" }
  | { state: "unknown"; reason: string };

export interface CloudProbe {
  client: ArgentCloudClient;
  /** `--version`'s output, or null when it did not answer. */
  version: string | null;
  login: CloudLogin | null;
}

// The client keeps its login in a daemon it starts on its first command. The
// daemon listens here; `status` would start one, and doctor changes nothing,
// so it asks only a daemon that already runs. A named session (the client's
// ARGENT_CLOUD_SESSION, or its legacy SIM_REMOTE_SESSION) has its own daemon.
// A daemon that exits between this probe and `status` still gets restarted.
export function daemonSocket(env: NodeJS.ProcessEnv = process.env): string {
  const session = env.ARGENT_CLOUD_SESSION || env.SIM_REMOTE_SESSION;
  const name = session ? `.sim-remote-daemon-${session}.sock` : ".sim-remote-daemon.sock";
  return path.join(os.homedir(), name);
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
    const { stdout } = await execFileAsync(bin, ["--version"], { timeout: VERSION_TIMEOUT_MS });
    return /(\d+\.\d+\.\d+\S*)/.exec(stdout)?.[1] ?? (firstLine(stdout) || null);
  } catch {
    return null;
  }
}

async function clientLogin(bin: string, env: NodeJS.ProcessEnv): Promise<CloudLogin> {
  if (!(await daemonListening(daemonSocket(env)))) return { state: "not-running" };
  try {
    await execFileAsync(bin, ["status", "--json"], { timeout: STATUS_TIMEOUT_MS });
    return { state: "logged-in" };
  } catch (err) {
    const e = err as { stderr?: unknown; killed?: boolean; message?: string };
    const line = firstLine(e.stderr).replace(/^error:\s*/i, "");
    if (/^not logged in\b/i.test(line)) return { state: "logged-out" };
    if (e.killed) return { state: "unknown", reason: "`status` did not answer in time" };
    return { state: "unknown", reason: line || firstLine(e.message) || "`status` failed" };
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
 * `ARGENT_CLOUD_BIN` override), why there is none, and its login. A standalone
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
            ? `Fix or unset ${ARGENT_CLOUD_BIN_ENV}`
            : "Reinstall Argent, with optional dependencies",
      },
    ];
  }

  const version = probe.version ? ` v${probe.version}` : "";
  const checks: CloudCheck[] = [
    client.source === "override"
      ? {
          status: "ok",
          label: `Argent Cloud client${version} from ${ARGENT_CLOUD_BIN_ENV}`,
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
      detail: `The client is not running. \`${ARGENT_CLOUD_COMMAND} status\` starts it and shows the login`,
    });
  } else if (login?.state === "unknown") {
    checks.push({
      status: "info",
      label: "Argent Cloud login: unknown",
      detail: login.reason,
    });
  }
  return checks;
}
