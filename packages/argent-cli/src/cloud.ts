import { spawn, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import { argentCloudClientEnv, resolveArgentCloudClient } from "@argent/configuration-core";

// Forwarded to the client, and handled here so `argent` outlives the client
// and reports its exit. A terminal sends SIGINT and SIGQUIT to the whole
// process group, so the client can get one twice: once from the terminal and
// once from here. Checked with the 1.6.0 client, a doubled SIGINT ends it as
// one does: its login prompt dies of the signal, and `daemon run` logs out and
// exits 0. Forwarding still matters when only `argent` gets the signal
// (`kill -INT <pid>`, a supervisor). Other signals reach only `argent`, and
// SIGKILL leaves the client running.
//
// Not `process.execve`, as the npm shim does: by now Node has made fds 0-2
// non-blocking (its stdout and stderr, and stdin for the prompts library), and
// execve keeps that, so the client's reads and writes fail with EAGAIN when a
// pipe is not ready. Node has no fcntl to undo it; libuv's spawn makes the
// child's stdio blocking again.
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
  const exit = await runInherited(client.path, args, env);
  process.exitCode = exit.code;
  // Die of the same signal, so the caller sees what the client saw. Where Node
  // would survive it, the shell's 128 + signal number stays the exit code.
  if (exit.signal && !NOT_FATAL_TO_NODE.has(exit.signal)) process.kill(process.pid, exit.signal);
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
