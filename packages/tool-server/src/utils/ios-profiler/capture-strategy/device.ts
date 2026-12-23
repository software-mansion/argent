import type { IosCaptureStrategy, RecordArgsInput, CaptureTarget } from "./types";

// No Allocations: its recorder takes most of the CPU of an app that allocates a lot, which
// distorts hangs and hotspots, and its traces grow by gigabytes a minute.
const DEFAULT_INSTRUMENTS = ["--template", "Time Profiler", "--instrument", "Leaks"];

/**
 * `xctrace record --device <sim> --attach <pid|name>` — xctrace scopes the
 * recording to the target process, so no post-export filtering is needed.
 *
 * Correct on Xcode versions where the `--device` recording handshake works
 * (≤ 26.3, 27.1 and later); 26.4 to 27.0 deadlock at startup (see ./all-processes and ./select).
 */
export const deviceStrategy: IosCaptureStrategy = {
  name: "device",
  description: "xctrace --device <sim> --attach <app> (scoped to the simulator app)",
  attachesByName: true,

  buildRecordArgs(input: RecordArgsInput): string[] {
    // Xcode 26.5's `--attach` matches the display name, not CFBundleExecutable,
    // so prefer the PID. Fall back to the name when the target isn't running yet,
    // so the cold-start retry can still kick in.
    const attachTarget =
      input.target.pid != null ? String(input.target.pid) : input.target.executable;

    const args = [
      "record",
      ...(input.templatePath ? ["--template", input.templatePath] : DEFAULT_INSTRUMENTS),
      "--device",
      input.deviceId,
      "--attach",
      attachTarget,
      "--output",
      input.outputFile,
      "--no-prompt",
    ];
    if (input.notifyName) {
      args.push("--notify-tracing-started", input.notifyName);
    }
    return args;
  },

  cpuFilterPid(_target: CaptureTarget): number | null {
    // Already scoped to the target by --attach.
    return null;
  },
};
