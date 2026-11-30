import { chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Size at which the log moves to `<file>.1` and a fresh file starts. */
const CALL_LOG_MAX_BYTES = 10 * 1024 * 1024;

// Bytes this process writes between checks of the real size. Other MCP server
// processes append to the same file, so the count of this process alone is low.
const STAT_EVERY_BYTES = 1024 * 1024;

/**
 * Appends JSON lines to the MCP call log. The log holds full tool arguments
 * and results, so only its owner can read it: a directory created for it gets
 * 0700, the file 0600, and a file left readable by an older version is
 * narrowed at the first write. Errors are swallowed: logging never fails a
 * tool call.
 */
export function createCallLog(file: string, maxBytes = CALL_LOG_MAX_BYTES) {
  let dirReady = false;
  let checked = false;
  // Size at the last stat plus what this process wrote since.
  let estimate = 0;
  let sinceStat = 0;

  // Narrows the mode and rotates the file when it is at the cap. Several MCP
  // servers share the file. The stat and the rename run back to back without
  // yielding, so this process renames a fresh, small file over the `.1` of
  // another process only if that process rotates and some process creates the
  // fresh file in the microseconds between the two calls. ENOENT on the rename
  // means another process rotated first.
  function check(): void {
    sinceStat = 0;
    estimate = 0;
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (st.mode & 0o077) {
      try {
        chmodSync(file, 0o600);
      } catch {
        /* not our file: keep logging */
      }
    }
    if (st.size < maxBytes) {
      estimate = st.size;
      return;
    }
    try {
      renameSync(file, `${file}.1`);
    } catch {
      /* another process rotated it */
    }
  }

  return async function write(entry: Record<string, unknown>): Promise<void> {
    try {
      if (!dirReady) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      if (!checked || estimate >= maxBytes || sinceStat >= STAT_EVERY_BYTES) {
        checked = true;
        check();
      }
      const line = JSON.stringify(entry) + "\n";
      const bytes = Buffer.byteLength(line);
      estimate += bytes;
      sinceStat += bytes;
      await appendFile(file, line, { mode: 0o600 });
    } catch {
      /* non-fatal */
    }
  };
}
