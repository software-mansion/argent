import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PGREP_TIMEOUT_MS = 5_000;

/**
 * Whether any simulator may be booted on this host. Every booted simulator, in
 * any device set, runs a `launchd_sim`, and `pgrep` finds one without the
 * CoreSimulator round-trip of `simctl list`.
 *
 * Only exit 1, pgrep's "no process matched", answers false. Any other failure
 * (pgrep missing, a timeout, a signal) proves nothing, so it answers true and
 * the caller asks `simctl` as before.
 */
export async function anySimulatorProcessRunning(): Promise<boolean> {
  try {
    await execFileAsync("pgrep", ["-x", "launchd_sim"], { timeout: PGREP_TIMEOUT_MS });
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code !== 1;
  }
}
