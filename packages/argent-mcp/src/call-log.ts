import {
  appendFileSync,
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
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

  // Narrows the mode and rotates the file when it is at the cap.
  function check(): void {
    sinceStat = 0;
    estimate = 0;
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (st.mode & 0o077) {
      try {
        // Drops group and other bits only, so a log its owner made read-only
        // stays read-only.
        chmodSync(file, st.mode & 0o700);
      } catch {
        /* not our file: keep logging */
      }
    }
    if (st.size < maxBytes) {
      estimate = st.size;
      return;
    }
    rotate(file, st);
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

/**
 * Moves the full log `measured` to `<file>.1`. Several MCP servers share the
 * file, so another one may rotate it between our stat and our rename, and the
 * path may then name a fresh, small file. The file is first moved aside and
 * checked to be the one measured; a fresh file is put back, so it never
 * replaces the full `.1`. Exported for tests.
 */
export function rotate(file: string, measured: Stats): void {
  const aside = `${file}.${process.pid}.rotating`;
  try {
    renameSync(file, aside);
  } catch {
    return; // ENOENT: another process rotated it
  }
  let moved: Stats;
  try {
    moved = statSync(aside);
  } catch {
    return;
  }
  if (moved.ino === measured.ino && moved.dev === measured.dev) {
    try {
      renameSync(aside, `${file}.1`);
    } catch {
      /* the lines stay in the aside file */
    }
    return;
  }
  // A link fails instead of replacing a file another process created
  // meanwhile; its lines then go after that file's. The aside name is removed
  // only once its lines are back in the log.
  try {
    linkSync(aside, file);
  } catch {
    try {
      appendFileSync(file, readFileSync(aside), { mode: 0o600 });
    } catch {
      return;
    }
  }
  rmSync(aside, { force: true });
}
