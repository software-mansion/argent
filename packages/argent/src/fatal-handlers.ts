// Process-level uncaughtException/unhandledRejection handlers.
//
// In MCP-server mode we do NOT exit on every uncaught error — many are
// transient and the editor expects the server to keep running. But the naive
// version (`stderr.write(...); if (!isMcp) exit`) burns 100% CPU when stderr
// itself is broken (e.g. the parent process is gone): the write emits an
// async 'error' event, which without a listener becomes another
// uncaughtException, which writes to the same broken stream, ...
//
// Hence: `'error'` listeners on stdout/stderr (broken stdio is fatal — exit
// before the failure round-trips into uncaughtException; this is what breaks
// the loop), try/catch around `stderr.write` for synchronous failures, and
// try/catch around the formatter, since a throwing `.stack` getter is what
// the production trace pointed at.
//
// With stdio unusable we cannot report to the parent, so we leave a
// breadcrumb at `<argent-home>/mcp-fatal.log`, next to the other persistent
// argent logs.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let installed = false;

// A copy of `@argent/configuration-core`'s `argentHomeDir`: the dispatcher's
// runtime files import only node builtins.
export function argentHomeDir(): string {
  const override = process.env.ARGENT_HOME_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".argent");
}

const FATAL_LOG_PATH = path.join(argentHomeDir(), "mcp-fatal.log");

function appendFatalLog(label: string, detail: string): void {
  try {
    fs.mkdirSync(path.dirname(FATAL_LOG_PATH), { recursive: true, mode: 0o700 });
    const line = `[${new Date().toISOString()}] pid=${process.pid} ${label}: ${detail}\n`;
    fs.appendFileSync(FATAL_LOG_PATH, line);
  } catch {
    // Last-resort log; if even this fails (read-only fs, missing home) there
    // is nothing left to try.
  }
}

export function installFatalHandlers(opts: { isMcpServer: boolean }): void {
  if (installed) return;
  installed = true;

  for (const stream of [process.stdout, process.stderr] as const) {
    const name = stream === process.stdout ? "stdout" : "stderr";
    stream.on("error", (err) => {
      appendFatalLog(`Broken ${name}`, String((err as Error)?.stack ?? err));
      process.exit(1);
    });
  }

  function reportFatal(label: string, getDetail: () => string): void {
    let detail: string;
    try {
      try {
        detail = getDetail();
      } catch {
        detail = "<failed to format>";
      }
      process.stderr.write(`[argent] ${label}: ${detail}\n`);
    } catch {
      appendFatalLog(label, detail!);
      process.exit(1);
    }
    if (!opts.isMcpServer) process.exit(1);
  }

  process.on("uncaughtException", (err) => {
    reportFatal("Uncaught exception", () => String((err as Error)?.stack ?? err));
  });
  process.on("unhandledRejection", (reason) => {
    reportFatal("Unhandled rejection", () =>
      reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
    );
  });
}
