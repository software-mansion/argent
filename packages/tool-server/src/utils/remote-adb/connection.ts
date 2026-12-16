import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FailureError, type FailureCode } from "@argent/registry";
import { disconnectOrphanedCloudSerial, runAdb } from "../adb";
import { adbServerAddress } from "../adb-server";

/**
 * The adb side of a device a cloud hands out at a network serial
 * (`127.0.0.1:<port>` from a local tunnel, or `<host>:<port>`): connect,
 * wait for the boot, and check that it still answers. Argent Cloud Android
 * and every {@linkcode RemoteAdbCloud} adapter share it.
 */

const ADB_TIMEOUT_MS = 5_000;
const ATTACH_POLL_MS = 2_000;
/** How long a held device may take to answer over adb before it counts as lost. */
const REUSE_CHECK_MS = 10_000;

/** The adb calls a leased device needs, swappable in tests. */
export interface RemoteAdb {
  /** The adb public key the device is authorized for. */
  readPublicKey(): Promise<string>;
  connect(serial: string): Promise<void>;
  disconnect(serial: string): Promise<void>;
  /** The serial's state in `adb devices`, or null when it is not listed. */
  state(serial: string): Promise<string | null>;
  bootCompleted(serial: string): Promise<boolean>;
  /** `adb disconnect` for a serial another tool-server left behind. */
  disconnectOrphan(serial: string): Promise<void>;
}

export function adbKeyPath(): string {
  return join(homedir(), ".android", "adbkey.pub");
}

export const defaultRemoteAdb: RemoteAdb = {
  async readPublicKey() {
    const path = adbKeyPath();
    const read = () => readFile(path, "utf8");
    try {
      return await read();
    } catch {
      // adb creates its key pair when its server first starts.
      await runAdb(["start-server"], { timeoutMs: 15_000 }).catch(() => {});
      return read();
    }
  },
  async connect(serial) {
    await runAdb(["connect", serial], { timeoutMs: ADB_TIMEOUT_MS });
  },
  async disconnect(serial) {
    await runAdb(["disconnect", serial], { timeoutMs: ADB_TIMEOUT_MS });
  },
  async state(serial) {
    const { stdout } = await runAdb(["devices"], { timeoutMs: ADB_TIMEOUT_MS });
    for (const line of stdout.split("\n")) {
      const [listed, state] = line.trim().split(/\s+/);
      if (listed === serial) return state ?? null;
    }
    return null;
  },
  async bootCompleted(serial) {
    const { stdout } = await runAdb(["-s", serial, "shell", "getprop", "sys.boot_completed"], {
      timeoutMs: ADB_TIMEOUT_MS,
    });
    return stdout.trim() === "1";
  },
  disconnectOrphan: (serial) => disconnectOrphanedCloudSerial(serial),
};

/** How failures of one cloud's devices are worded and coded. */
export interface RemoteAdbFailures {
  /** The device as a sentence names it, e.g. "The Argent Cloud Android emulator". */
  device: string;
  /** Prefix of every `failure_stage`, e.g. `cloud_android`. */
  stage: string;
  connectFailed: FailureCode;
  adbServerRemote: FailureCode;
}

export function remoteAdbFailure(
  message: string,
  error_code: FailureCode,
  failure_stage: string,
  error_kind: "network" | "not_found" | "timeout" | "unknown" | "unsupported" | "dependency_missing"
): FailureError {
  return new FailureError(message, {
    error_code,
    failure_stage,
    failure_area: "tool_server",
    error_kind,
  });
}

/** A loopback serial on this host means nothing to an adb server on another one. */
export function assertLocalAdbServer(failures: RemoteAdbFailures, needs: string): void {
  const { host } = adbServerAddress(process.env);
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return;
  throw remoteAdbFailure(
    `${needs} needs the adb server on this host, but adb is configured to use one on ${host}.`,
    failures.adbServerRemote,
    `${failures.stage}_adb_server`,
    "unsupported"
  );
}

async function pauseUntil(ms: number, deadline: number, signal: AbortSignal): Promise<void> {
  const wait = Math.min(ms, Math.max(0, deadline - Date.now()));
  await delay(wait, undefined, { signal });
}

/**
 * Connects adb to `serial` and waits for the device to finish booting.
 * `endReason` answers non-null once the lease ended under the wait.
 */
export async function attachOverAdb(
  adb: RemoteAdb,
  serial: string,
  options: {
    deadline: number;
    signal: AbortSignal;
    endReason: () => string | null;
    failures: RemoteAdbFailures;
  }
): Promise<void> {
  const { deadline, signal, endReason, failures } = options;
  const connectFailed = (
    message: string,
    stage: string,
    kind: Parameters<typeof remoteAdbFailure>[3]
  ) => remoteAdbFailure(message, failures.connectFailed, `${failures.stage}_${stage}`, kind);
  const throwIfEnded = () => {
    const reason = endReason();
    if (reason !== null) {
      throw connectFailed(
        `${failures.device} was released while Argent connected to it: ${reason}.`,
        "lease_ended",
        "unknown"
      );
    }
  };
  while (true) {
    signal.throwIfAborted();
    throwIfEnded();
    await adb.connect(serial).catch(() => {});
    const state = await adb.state(serial).catch(() => null);
    if (state === "device") break;
    if (state === "unauthorized") {
      throw connectFailed(
        `${serial} refused this host's adb key. Argent authorized ${adbKeyPath()}; check that adb uses that key.`,
        "adb_unauthorized",
        "unknown"
      );
    }
    if (Date.now() + ATTACH_POLL_MS > deadline) {
      throw connectFailed(
        `${failures.device} did not come online over adb at ${serial} within the boot timeout.`,
        "adb_connect",
        "timeout"
      );
    }
    await pauseUntil(ATTACH_POLL_MS, deadline, signal);
  }
  while (true) {
    signal.throwIfAborted();
    throwIfEnded();
    if (await adb.bootCompleted(serial).catch(() => false)) return;
    if (Date.now() + ATTACH_POLL_MS > deadline) {
      throw connectFailed(
        `${failures.device} at ${serial} did not finish booting within the boot timeout.`,
        "boot_completed",
        "timeout"
      );
    }
    await pauseUntil(ATTACH_POLL_MS, deadline, signal);
  }
}

/**
 * Whether a held device still answers over adb, dialing it again when adb
 * lost it. Waits at most {@linkcode REUSE_CHECK_MS}.
 */
export async function answersOverAdb(
  adb: RemoteAdb,
  serial: string,
  ended: () => boolean,
  signal: AbortSignal
): Promise<boolean> {
  const until = Date.now() + REUSE_CHECK_MS;
  while (!ended()) {
    const state = await adb.state(serial).catch(() => null);
    if (state === "device") return true;
    if (Date.now() + ATTACH_POLL_MS > until) return false;
    if (state !== null) await adb.disconnect(serial).catch(() => {});
    await adb.connect(serial).catch(() => {});
    await pauseUntil(ATTACH_POLL_MS, until, signal);
  }
  return false;
}

/** Rejects when `signal` aborts, leaving `work` to finish on its own. */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // A rejection after the caller gave up has nobody to report to.
  work.catch(() => {});
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}
