import { spawn, type ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import { promises as fs } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import { traceConfigPath } from "@argent/native-devtools-android";
import { resolveAndroidBinary } from "../android-binary";
import { runAdb, adbArgv, adbShell } from "../adb";

const ON_DEVICE_TRACE_DIR = "/data/misc/perfetto-traces";
// `shell` can write here on every Android version. perfetto cannot read it, so
// the shell reads the file and pipes it in.
const ON_DEVICE_CONFIG_DIR = "/data/local/tmp";
const START_TIMEOUT_MS = 15_000;
const STOP_POLL_INTERVAL_MS = 200;
const STOP_TOTAL_TIMEOUT_MS = 30_000;
const BACKGROUND_LIVENESS_DELAY_MS = 500;
const CPU_SAMPLING_BEGIN = "# ARGENT_CPU_SAMPLING_BEGIN";
const CPU_SAMPLING_END = "# ARGENT_CPU_SAMPLING_END";
const TIMESTAMP_CLOCK_LINE = /^[ \t]*timestamp_clock:.*\n/m;
// The stop path makes several `adb shell` round-trips back-to-back, so adb's
// 30 s default would make one stop on a dead device block for minutes. Matches
// ENRICH_TIMEOUT_MS in adb.ts.
const STOP_PROBE_TIMEOUT_MS = 5_000;

// API levels. perfetto on a device is the one its Android release shipped.
// Android 10: first perfetto that reads a text config (`--txt`).
const ANDROID_10 = 29;
// Android 11: first release that lets `shell` delete files in ON_DEVICE_TRACE_DIR.
const ANDROID_11 = 30;
// Android 12: first perfetto with the `linux.perf` fields of the config, and
// first SurfaceFlinger with the frame timeline that the hang query reads.
const ANDROID_12 = 31;
// Android 13: first perfetto with `--background-wait` and `Timebase.timestamp_clock`.
const ANDROID_13 = 33;

const NO_CPU_AND_HANGS_NOTE =
  "On Android 10 and 11, perfetto cannot sample CPU call stacks and SurfaceFlinger has no " +
  "frame timeline, so this trace has no CPU hotspots and no UI hangs, only memory growth. " +
  "Profile on Android 12 or newer for CPU hotspots and UI hangs.";

// Perfetto can emit many warning lines, so failure messages carry only a tail —
// which is where the PID and the fatal error land.
function clip(s: string, max = 300): string {
  const t = s.trim();
  if (!t) return "<empty>";
  return t.length > max ? `…${t.slice(-max)}` : t;
}

/**
 * Fill the TARGET_*_PLACEHOLDER tokens in the bundled tracecfg. The package
 * also serves as the cmdline, unless the manifest sets `android:process=...`.
 */
export async function buildTraceConfig(
  appPackage: string,
  configTemplate: string | null = null
): Promise<string> {
  const tpl = configTemplate ?? (await fs.readFile(traceConfigPath(), "utf8"));
  return tpl
    .replaceAll("TARGET_CMDLINE_PLACEHOLDER", appPackage)
    .replaceAll("TARGET_PACKAGE_PLACEHOLDER", appPackage);
}

interface StartPerfettoOptions {
  serial: string;
  appPackage: string;
  /** Timestamp slug for the on-device filename. */
  timestamp: string;
}

interface StartPerfettoResult {
  /** The device's API level, which decides what the trace can contain. */
  apiLevel: number;
  /** What this device cannot record or clean up, for the start result. */
  warning?: string;
  pid: number;
  onDeviceTracePath: string;
  /** The host-side `adb shell`; it exits while the on-device daemon keeps running. */
  child: ChildProcess;
}

/** Push the config to {@link ON_DEVICE_CONFIG_DIR} for the on-device shell to read. */
async function pushTraceConfig(
  serial: string,
  cfgText: string,
  onDevicePath: string
): Promise<void> {
  const hostDir = await fs.mkdtemp(path.join(tmpdir(), "argent-perfetto-config-"));
  try {
    const hostPath = path.join(hostDir, path.posix.basename(onDevicePath));
    await fs.writeFile(hostPath, cfgText, "utf8");
    await runAdb(["-s", serial, "push", hostPath, onDevicePath]);
  } catch (err) {
    throw new FailureError(
      `Failed to push the perfetto config to ${onDevicePath}: ${clip(
        err instanceof Error ? err.message : String(err)
      )}`,
      {
        error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_PROCESS_ERROR,
        failure_stage: "android_profiler_perfetto_push",
        failure_area: "tool_server",
        error_kind: "subprocess",
        failure_command: "adb",
      },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  } finally {
    await fs.rm(hostDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Read the device's API level, and refuse a device whose perfetto cannot read a text config. */
async function readSupportedApiLevel(serial: string): Promise<number> {
  const out = await adbShell(serial, "getprop ro.build.version.sdk", {
    timeoutMs: START_TIMEOUT_MS,
  });
  const apiLevel = Number.parseInt(out.trim(), 10);
  if (!Number.isFinite(apiLevel)) {
    throw new FailureError(
      `Could not read the Android API level of ${serial}: getprop printed ${clip(out)}.`,
      {
        error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_PROCESS_ERROR,
        failure_stage: "android_profiler_api_level",
        failure_area: "tool_server",
        error_kind: "subprocess",
        failure_command: "adb",
      }
    );
  }
  if (apiLevel < ANDROID_10) {
    throw new FailureError(
      `Native profiling on Android needs Android 10 (API level ${ANDROID_10}) or newer, ` +
        `because older perfetto cannot read a text trace config. This device has API level ${apiLevel}.`,
      {
        error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_UNSUPPORTED,
        failure_stage: "android_profiler_perfetto_support",
        failure_area: "tool_server",
        error_kind: "unsupported",
        failure_command: "adb",
      }
    );
  }
  return apiLevel;
}

/**
 * Fit the config to the perfetto of this API level. One field that perfetto
 * does not know fails the whole config, so remove what it does not know:
 * - Android 10 and 11: the whole `linux.perf` data source, between
 *   {@link CPU_SAMPLING_BEGIN} and {@link CPU_SAMPLING_END}.
 * - Android 12 and 12L: only `timestamp_clock`, so the samples use perfetto's
 *   default clock.
 */
export function traceConfigForApiLevel(cfgText: string, apiLevel: number): string {
  if (apiLevel < ANDROID_12) {
    const start = cfgText.indexOf(CPU_SAMPLING_BEGIN);
    const end = cfgText.indexOf(CPU_SAMPLING_END);
    return cfgText.slice(0, start) + cfgText.slice(end + CPU_SAMPLING_END.length);
  }
  if (apiLevel < ANDROID_13) return cfgText.replace(TIMESTAMP_CLOCK_LINE, "");
  return cfgText;
}

/** Whether perfetto on this API level samples CPU call stacks with the config. */
export function hasCpuSampling(apiLevel: number): boolean {
  return apiLevel >= ANDROID_12;
}

/**
 * The data that a trace recorded on this API level lacks, as a note for the
 * start result and the report, or null when it has everything.
 */
export function missingTraceData(apiLevel: number): string | null {
  return apiLevel < ANDROID_12 ? NO_CPU_AND_HANGS_NOTE : null;
}

/**
 * `--background` prints the PID before the forked daemon has reached `traced`,
 * so unlike `--background-wait` the PID does not prove that tracing started.
 * A daemon that cannot start exits at once, for example when `traced` is
 * disabled, so check that it is still there a moment later.
 */
async function assertBackgroundedPerfettoAlive(serial: string, pid: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, BACKGROUND_LIVENESS_DELAY_MS));
  const state = await adbShell(serial, `[ -d /proc/${pid} ] && echo alive || echo gone`, {
    timeoutMs: STOP_PROBE_TIMEOUT_MS,
  }).catch(() => "");
  if (state.includes("gone")) {
    throw new FailureError(
      "perfetto stopped right after it started, so nothing is being recorded. The tracing " +
        "service may be off: on Android 10 it is off by default on many phones other than Pixels. " +
        "Ask the user to turn it on with the `persist.traced.enable` system property, then call " +
        "native-profiler-start again.",
      {
        error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_READY_EXITED,
        failure_stage: "android_profiler_perfetto_exited",
        failure_area: "tool_server",
        error_kind: "subprocess",
        failure_command: "adb",
      }
    );
  }
}

/**
 * Start a perfetto recording on the target device.
 *
 * The config is pushed to the device and piped in there: `cat <file> | perfetto
 * --txt -c -`. Piping it through `adb shell` from this side would need adb to
 * deliver end of input, which only the shell v2 protocol can do, so over a
 * transport without `shell_v2` perfetto would wait for more config forever.
 * perfetto cannot open the file itself: SELinux denies it /data/local/tmp, and
 * /data/misc/perfetto-configs only exists from Android 12.
 * @see ANDROID_PROFILER_REFERENCE.md "2. Capture"
 */
export async function startPerfetto(opts: StartPerfettoOptions): Promise<StartPerfettoResult> {
  const adbPath = await resolveAndroidBinary("adb");
  if (!adbPath) {
    throw new FailureError(
      "`adb` not found on PATH or under `$ANDROID_HOME/platform-tools`. " +
        "Install Android SDK Platform Tools or set `$ANDROID_HOME` to your SDK root.",
      {
        error_code: FAILURE_CODES.ANDROID_ADB_NOT_FOUND,
        failure_stage: "android_profiler_resolve_adb",
        failure_area: "tool_server",
        error_kind: "dependency_missing",
        failure_command: "adb",
      }
    );
  }

  const apiLevel = await readSupportedApiLevel(opts.serial);
  // `--background-wait` prints the PID once the data sources run; `--background`
  // prints it at once, so the trace can miss the first moments.
  const backgroundFlag = apiLevel >= ANDROID_13 ? "--background-wait" : "--background";
  const cfgText = traceConfigForApiLevel(await buildTraceConfig(opts.appPackage), apiLevel);
  const onDeviceTracePath = `${ON_DEVICE_TRACE_DIR}/argent-${opts.timestamp}.pftrace`;
  // Unique per start, so concurrent starts on one device never share a file.
  const onDeviceConfigPath = `${ON_DEVICE_CONFIG_DIR}/argent-${opts.timestamp}-${randomBytes(4).toString("hex")}.pbtxt`;

  await pushTraceConfig(opts.serial, cfgText, onDeviceConfigPath);
  let started: { pid: number; child: ChildProcess };
  try {
    started = await spawnPerfetto(adbPath, [
      "-s",
      opts.serial,
      "shell",
      `cat ${onDeviceConfigPath} | perfetto --txt -c - ${backgroundFlag} -o ${onDeviceTracePath}`,
    ]);
    if (backgroundFlag === "--background") {
      await assertBackgroundedPerfettoAlive(opts.serial, started.pid);
    }
  } catch (err) {
    // Killing adb on a timeout need not end the on-device process. Nothing
    // else knows its PID, and it would keep writing the trace. The bracket
    // stops the pattern from matching this shell's own command line.
    await adbShell(opts.serial, `pkill -f '[a]rgent-${opts.timestamp}.pftrace'`, {
      timeoutMs: STOP_PROBE_TIMEOUT_MS,
    }).catch(() => {});
    throw err;
  } finally {
    // perfetto has parsed the config before it forks the daemon, so the file
    // is no longer needed once the PID is out, or once the start has failed.
    await adbShell(opts.serial, `rm -f ${onDeviceConfigPath}`, {
      timeoutMs: STOP_PROBE_TIMEOUT_MS,
    }).catch(() => {});
  }

  const warning = [
    missingTraceData(apiLevel),
    apiLevel < ANDROID_11
      ? `Android 10 does not let adb delete the trace, so it stays on the device at ` +
        `${onDeviceTracePath} after native-profiler-stop.`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  return { ...started, onDeviceTracePath, apiLevel, ...(warning ? { warning } : {}) };
}

/** Run `adb shell ... | perfetto ...` and resolve with the PID it prints. */
async function spawnPerfetto(
  adbPath: string,
  args: string[]
): Promise<{ pid: number; child: ChildProcess }> {
  /**
   * Spawned rather than routed through `runAdb`, because the PID comes back on
   * stdout while the daemon keeps running, so the argv substitution `runAdb`
   * would have applied has to be applied here.
   */
  const child = spawn(adbPath, adbArgv(args), {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  const pid = await new Promise<number>((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      fail(
        new FailureError(
          `perfetto did not return a PID within ${START_TIMEOUT_MS} ms. ` +
            `stdout: ${clip(stdout)} | stderr: ${clip(stderr)}`,
          {
            error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_READY_TIMEOUT,
            failure_stage: "android_profiler_perfetto_ready",
            failure_area: "tool_server",
            error_kind: "timeout",
            failure_command: "adb",
          }
        )
      );
    }, START_TIMEOUT_MS);

    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
      reject(err);
    }

    function succeed(value: number): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }

    // An unlistened 'error' event throws as an uncaught exception that can take
    // down the whole server, so route both streams' failures into the promise.
    child.on("error", (err) =>
      fail(
        new FailureError(
          `Failed to launch adb for perfetto: ${err.message}`,
          {
            error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_PROCESS_ERROR,
            failure_stage: "android_profiler_perfetto_spawn",
            failure_area: "tool_server",
            error_kind: "subprocess",
            ...subprocessFailureMetadata(err, "adb"),
          },
          { cause: err }
        )
      )
    );
    // `final` comes only from the exit handler, where stdout is complete and a
    // PID with no trailing newline is safe to parse.
    const tryResolve = (final = false) => {
      const trimmed = stdout.trim();
      if (!trimmed) return;
      // A chunk split mid-number would otherwise resolve a truncated PID,
      // leaving the real daemon orphaned and unstoppable.
      if (!final && !stdout.endsWith("\n")) return;
      // Perfetto may print warnings before the PID.
      const lastLine = trimmed
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .pop();
      if (!lastLine) return;
      const parsed = parseInt(lastLine, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) return;
      succeed(parsed);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      tryResolve();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      // A signal kill leaves code=null.
      const reason = signal ? `signal ${signal}` : `code ${code ?? "?"}`;
      if (stdout.trim() === "") {
        fail(
          new FailureError(
            `perfetto exited (${reason}) before printing a PID. ` + `stderr: ${clip(stderr)}`,
            {
              error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_READY_EXITED,
              failure_stage: "android_profiler_perfetto_exited",
              failure_area: "tool_server",
              error_kind: "subprocess",
              ...subprocessFailureMetadata({ code, signal }, "adb"),
            }
          )
        );
        return;
      }
      tryResolve(true);
      // A no-op once tryResolve settled; otherwise fail now instead of hanging
      // until the start timeout fires.
      fail(
        new FailureError(
          `perfetto exited (${reason}) without a valid PID on its last stdout line. ` +
            `stdout: ${clip(stdout)} | stderr: ${clip(stderr)}`,
          {
            error_code: FAILURE_CODES.NATIVE_PROFILER_PERFETTO_READY_EXITED,
            failure_stage: "android_profiler_perfetto_exited",
            failure_area: "tool_server",
            error_kind: "subprocess",
            ...subprocessFailureMetadata({ code, signal }, "adb"),
          }
        )
      );
    });
  });

  return { pid, child };
}

interface StopPerfettoOptions {
  serial: string;
  pid: number;
  onDeviceTracePath: string;
  hostTracePath: string;
  /** True if the 10-min cap already fired and SIGTERM was already sent. */
  recordingTimedOut?: boolean;
}

interface StopPerfettoResult {
  hostTracePath: string;
  warning?: string;
}

/**
 * Stop a running perfetto recording, pull the .pftrace to the host, and clean
 * up the on-device file (SIGTERM → poll /proc/$pid → adb pull → rm). If the
 * daemon is already gone on the first poll, still pull and surface a
 * partial-trace warning (mirrors the iOS recordingExitedUnexpectedly path).
 */
export async function stopPerfetto(opts: StopPerfettoOptions): Promise<StopPerfettoResult> {
  let aliveBeforeSignal: boolean;
  try {
    const out = await adbShell(opts.serial, `[ -d /proc/${opts.pid} ] && echo alive || echo gone`, {
      timeoutMs: STOP_PROBE_TIMEOUT_MS,
    });
    aliveBeforeSignal = out.trim() === "alive";
  } catch {
    // probe failed — try SIGTERM anyway
    aliveBeforeSignal = true;
  }

  let warning: string | undefined;

  if (aliveBeforeSignal) {
    if (!opts.recordingTimedOut) {
      try {
        await adbShell(opts.serial, `kill -TERM ${opts.pid}`, {
          timeoutMs: STOP_PROBE_TIMEOUT_MS,
        });
      } catch {
        // the poll loop below surfaces the state
      }
    }
    const deadline = Date.now() + STOP_TOTAL_TIMEOUT_MS;
    let gone = false;
    while (Date.now() < deadline) {
      try {
        const out = await adbShell(
          opts.serial,
          `[ -d /proc/${opts.pid} ] && echo alive || echo gone`,
          { timeoutMs: STOP_PROBE_TIMEOUT_MS }
        );
        if (out.trim() === "gone") {
          gone = true;
          break;
        }
      } catch {
        // keep polling
      }
      await new Promise((r) => setTimeout(r, STOP_POLL_INTERVAL_MS));
    }
    if (!gone) {
      try {
        await adbShell(opts.serial, `kill -KILL ${opts.pid}`, {
          timeoutMs: STOP_PROBE_TIMEOUT_MS,
        });
      } catch {
        // best-effort escalation
      }
      warning =
        `perfetto did not exit after SIGTERM within ${STOP_TOTAL_TIMEOUT_MS} ms; ` +
        `escalated to SIGKILL. Trace may be truncated.`;
    } else if (opts.recordingTimedOut) {
      warning =
        "Recording timed out at 10 min cap; pulled the partial trace. " +
        "Call native-profiler-start again for a fresh recording.";
    }
  } else {
    warning =
      "perfetto exited before stop was called; pulled the partial trace. " +
      "Common causes: target app crashed, traced daemon restart, device hibernate.";
  }

  await runAdb(["-s", opts.serial, "pull", opts.onDeviceTracePath, opts.hostTracePath]);
  // Checked by output, not exit status: without shell_v2, `adb shell` exits 0
  // whatever the command did.
  const kept = await adbShell(
    opts.serial,
    `rm -f ${opts.onDeviceTracePath}; [ ! -e ${opts.onDeviceTracePath} ] || echo kept`
  ).catch(() => "");
  if (kept.includes("kept")) {
    warning = [
      warning,
      `adb could not delete the trace on the device, so it stays at ${opts.onDeviceTracePath}.`,
    ]
      .filter(Boolean)
      .join(" ");
  }

  return { hostTracePath: opts.hostTracePath, ...(warning ? { warning } : {}) };
}
