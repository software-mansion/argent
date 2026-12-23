import { mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { argentHomeDir } from "@argent/configuration-core";

/** One file per AVD, and per port, since read-only instances of an AVD run side by side. */
export function emulatorLogPath(avdName: string, port?: number): string {
  const instance = port === undefined ? avdName : `${avdName}-${port}`;
  const fileName = `${instance.replace(/[^\w.-]/g, "_")}.log`;
  return join(argentHomeDir(), "android", "logs", fileName);
}

/** An fd on an empty log, or null when it cannot be written: the boot goes on without one. */
export function openEmulatorLog(logPath: string): number | null {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    // An emulator still running with the old log keeps writing to the unlinked
    // file instead of this one. Windows does not allow that for an open file.
    if (process.platform !== "win32") rmSync(logPath, { force: true });
    return openSync(logPath, "w", 0o600);
  } catch {
    return null;
  }
}

const WARNING_LINE = /^WARNING/;
const ERROR_LINE = /^(?:ERROR|FATAL|PANIC)|\b(?:error|panic|failed|cannot|corrupt)/i;
// The adb public key line also names the user and the computer.
const CREDENTIAL_LINE = /token|public key|pubkey|secret|password/i;
const LINES_SHOWN = 5;
const LINE_MAX_LENGTH = 300;

/**
 * The last errors the emulator printed, after the last warnings when there is
 * room for both, or its last lines when it printed neither.
 */
export function readEmulatorProblems(logPath: string): string[] {
  let text: string;
  try {
    text = readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/\s+\|\s+/, ": ")
        .slice(0, LINE_MAX_LENGTH)
    )
    .filter((line) => line !== "" && !CREDENTIAL_LINE.test(line));
  const warnings = lines.filter((line) => WARNING_LINE.test(line));
  const errors = lines.filter((line) => !WARNING_LINE.test(line) && ERROR_LINE.test(line));
  const problems = [...new Set([...warnings, ...errors])];
  return (problems.length > 0 ? problems : lines).slice(-LINES_SHOWN);
}
