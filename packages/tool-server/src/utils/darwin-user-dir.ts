import { execFileSync } from "node:child_process";

/**
 * A per-user directory of macOS under `/var/folders/<2>/<28>/`, private to the
 * user and the same whatever HOME and TMPDIR are. Null when macOS does not name one.
 */
export function darwinUserDir(
  name: "DARWIN_USER_CACHE_DIR" | "DARWIN_USER_TEMP_DIR"
): string | null {
  try {
    const dir = execFileSync("/usr/bin/getconf", [name], { encoding: "utf8", timeout: 5_000 });
    return dir.trim() || null;
  } catch {
    return null;
  }
}
