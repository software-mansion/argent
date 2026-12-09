import { spawn, type ChildProcess } from "node:child_process";
import {
  constants as fsConstants,
  accessSync,
  closeSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import * as os from "node:os";
import { argentCloudClientEnv, resolveArgentCloudClient } from "@argent/configuration-core";

// Without `process.execve`, forwarded to the client, and handled here so
// `argent` outlives the client and reports its exit. A terminal sends SIGINT
// and SIGQUIT to the whole process group, so the client can get one twice:
// once from the terminal and once from here. Checked with the 1.6.0 client, a
// doubled SIGINT ends it as one does: its login prompt dies of the signal, and
// `daemon run` logs out and exits 0. Forwarding still matters when only
// `argent` gets the signal (`kill -INT <pid>`, a supervisor). Other signals
// reach only `argent`, and SIGKILL leaves the client running: execve avoids
// both.
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
// Signals Node does not die of: SIGUSR1 starts its inspector, SIGPIPE is ignored.
const NOT_FATAL_TO_NODE: ReadonlySet<NodeJS.Signals> = new Set(["SIGUSR1", "SIGPIPE"]);

/**
 * `argent cloud <args>`: runs the Argent Cloud client bundled with Argent (or
 * `ARGENT_DEV_CLOUD_BIN`) as `argent-cloud <args>`, with this terminal's stdio,
 * and exits the way it did. Never runs an `argent-cloud` from PATH.
 */
export async function cloud(args: string[]): Promise<void> {
  const client = await resolveArgentCloudClient();
  if (!client.ok) {
    console.error(`argent cloud: ${client.message}`);
    process.exit(1);
  }
  // `ARGENT_CLOUD_COMMAND_NAME` makes the client print `argent cloud …` in its
  // own hints, since the bundled binary is not on PATH.
  const env = argentCloudClientEnv();
  replaceProcess(client.path, args, env);
  const exit = await runInherited(client.path, args, env);
  process.exitCode = exit.code;
  // Die of the same signal, so the caller sees what the client saw. Where Node
  // would survive it, the shell's 128 + signal number stays the exit code.
  if (exit.signal && !NOT_FATAL_TO_NODE.has(exit.signal)) process.kill(process.pid, exit.signal);
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// What a file execve can run starts with: a script's `#!`, an ELF header, or
// a Mach-O header (thin, either byte order, or universal).
const RUNNABLE_MAGIC = [
  [0x23, 0x21],
  [0x7f, 0x45, 0x4c, 0x46],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xca, 0xfe, 0xba, 0xbe],
];

/** Whether the OS can run `file`, as far as its first bytes tell. */
function looksRunnable(file: string): boolean {
  const head = Buffer.alloc(4);
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const read = readSync(fd, head, 0, head.length, 0);
    return RUNNABLE_MAGIC.some(
      (magic) => read >= magic.length && magic.every((byte, i) => head[i] === byte)
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Replaces this process with the client where Node can (`process.execve`,
 * Node 22.15+ and 23.11+), as the `argent-cloud` npm shim does: the client
 * then gets every signal, its exit status is the exit status, and nothing is
 * left running when `argent` would have been killed. Returns only when it
 * could not.
 */
export function replaceProcess(bin: string, args: string[], env: NodeJS.ProcessEnv): void {
  const execve = (
    process as { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }
  ).execve;
  // A failed execve aborts Node 22 and 24 rather than throwing, so it is tried
  // only on a file that can run; otherwise spawning reports what is wrong. An
  // executable file the OS cannot load (ENOEXEC) would abort too, hence the
  // look at its first bytes.
  if (typeof execve !== "function" || !isExecutableFile(bin) || !looksRunnable(bin)) return;
  try {
    // argv[0] is the binary's own path: it picks its command set by that name.
    execve.call(process, bin, [bin, ...args], env);
  } catch {
    // Where execve throws instead, spawning reports why.
  }
}

function relaySignals(child: ChildProcess): () => void {
  const forward = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch {
      // Already gone; its exit handler finishes up.
    }
  };
  for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
  return () => {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
  };
}

/**
 * Runs `bin` by its path, so `argv[0]` keeps its `argent-cloud` name: the
 * binary picks its command set by that name.
 */
function runInherited(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ code: number; signal?: NodeJS.Signals }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: "inherit", env });
    const stopRelaying = relaySignals(child);
    child.on("error", (err) => {
      stopRelaying();
      console.error(`argent cloud: could not run ${bin}: ${err.message}`);
      resolve({ code: 1 });
    });
    child.on("exit", (code, signal) => {
      stopRelaying();
      if (signal) resolve({ code: 128 + (os.constants.signals[signal] ?? 0), signal });
      else resolve({ code: code ?? 1 });
    });
  });
}
