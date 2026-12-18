import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_EXEC_MAX_BUFFER } from "./ios-profiler/run-with-timeout";

const execFileAsync = promisify(execFile);

/** Convert a property list in any format plutil reads, old-style text included, to JSON text. */
export async function plistToJson(plist: string, timeoutMs: number): Promise<string> {
  const plutil = execFileAsync("plutil", ["-convert", "json", "-o", "-", "--", "-"], {
    timeout: timeoutMs,
    maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
  });
  plutil.child.stdin?.on("error", () => undefined);
  plutil.child.stdin?.end(plist);
  const { stdout } = await plutil;
  return stdout;
}
