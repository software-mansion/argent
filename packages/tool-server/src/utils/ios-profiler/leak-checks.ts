import { promises as fs } from "fs";
import * as path from "path";
import type { NativeProfilerSessionApi } from "../../blueprints/native-profiler-session";
import { readZipEntry } from "../apk-package";
import type { MemoryLeak } from "./types";

export interface LeakChecks {
  /** The trace has the Leaks instrument, so a check can have paused the app. */
  instrumented: boolean;
  /** A check finished, so an empty `memoryLeaks` means that it found no leak. */
  finished: boolean;
}

/**
 * Whether a leaks export holds the trace's Leaks detail, also when it has no row.
 * Measured with `template_path: "Time Profiler"`, which has no Leaks instrument: the
 * xctrace of Xcode 26.6 (Mac app) and 27.1 (iOS simulator) exports `<trace-query-result>`
 * with no node in it and exits 0. The xctrace of Xcode 27.2 fails that export.
 */
async function leaksDetailExported(leaksFile: string): Promise<boolean> {
  try {
    return /<node[\s>]/.test(await fs.readFile(leaksFile, "utf8"));
  } catch {
    return false;
  }
}

async function readInstrumentRun(instrumentDir: string): Promise<Buffer | null> {
  try {
    return await readZipEntry(path.join(instrumentDir, "run_data", "1.run.zip"), "1.run");
  } catch {
    return null;
  }
}

/**
 * The leaks export is the same table with no row when no check finished and when a check
 * found no leak. The trace bundle tells them apart: the Leaks instrument archives one
 * XRLeakSnapshotInfo for each finished check. Measured with Xcode 27.1 and 27.3, where the
 * first check of an iOS 27.0 simulator app finished about 7 s into the recording.
 */
async function finishedCheckInTrace(traceFile: string): Promise<boolean> {
  const instrumentsDir = path.join(traceFile, "instrument_data");
  const instruments = await fs.readdir(instrumentsDir).catch(() => []);
  const runs = await Promise.all(
    instruments.map((name) => readInstrumentRun(path.join(instrumentsDir, name)))
  );
  return runs.some((run) => run?.includes("XRLeakSnapshotInfo"));
}

/**
 * `leaksFile` is the `_raw_leaks.xml` that native-profiler-stop wrote next to its trace. A Mac
 * app's report judges by the recorded time whether a check finished (SHORT_LEAK_RECORDING_MS).
 */
export async function readLeakChecks(
  platform: NativeProfilerSessionApi["platform"],
  leaksFile: string | null | undefined,
  leaks: MemoryLeak[]
): Promise<LeakChecks> {
  if (leaks.length > 0) return { instrumented: true, finished: true };
  if (!leaksFile || !(await leaksDetailExported(leaksFile))) {
    return { instrumented: false, finished: false };
  }
  if (platform === "macos") return { instrumented: true, finished: true };
  const traceFile = leaksFile.replace(/_raw_leaks\.xml$/, ".trace");
  return { instrumented: true, finished: await finishedCheckInTrace(traceFile) };
}
